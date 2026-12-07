# Obsidian MCP：GitHub通信・更新処理の調査報告

本書は修正前の調査記録。実装後の変更と検証結果は[修正内容](github-stability-fix-2026-10-20.md)を参照。

調査日：2026年10月20日。対象：この作業ツリーの全ソース、設定、テスト、実行スクリプト。基準コミット：`daf96e5d9f87e673615bfb68b3ccbc69740385e9`。

開始時から未コミットの変更が存在したため、それらを含む現在のコードを調査した。本番デプロイとの一致は未確認。本番ノート、契約書、公開設定、認証情報は取得・変更していない。追加物は本報告と架空データの調査用テストだけで、アプリケーションの実装は変更していない。

## A. 結論：通信量と失敗後の結果管理に構造的な問題がある

日常の読み書きでは、通信の再試行・期限・結果照合が不足している。公開操作では、履歴が増えるほど毎回の検証通信が増える。いずれも共通基盤で対処すべき設計上の問題である。ただし、本番のエラーログや発生頻度は取得していないため、実際の障害の何割を各原因が占めるかは断定できない。

今回のエラー文「Workerの通信回数上限に達しました。検証を省略せず停止しました。」は、`PublicationRepository.request()`が実行環境の例外 `Too many subrequests` または `Too many API requests` を受けた場合に生成する。**調査対象の実装では、この文言は実行環境の通信上限を示す例外から生成される。** 独自の800回上限とは別の経路である。 独自上限でも同じ `VERIFICATION_LIMIT` コードを使うが、メッセージが異なる。

架空の登録済み共有文書1件で、公開範囲の事前検証は初回履歴だけなら10回、その後の文書更新10件で40回、20件で70回の外部通信になった。50回の上限を模擬すると51回目で提示されたエラー文を再現した。検証の中心にある「台帳と共有文書の全履歴の再走査」が有力な増加要因である。実際の契約書について、どのAPIで上限に達したか、適用プランと上限、デプロイされた版は未確認である。

MCPを4回呼んだという事実は、この結果と矛盾しない。各HTTPリクエスト内で多数のGitHub API呼び出しが発生する。過去の別MCPリクエストのWorker通信数や独自カウンターを引き継ぐ実装はない。一方、GitHub側の時間単位の利用枠は、同じ認証主体の他の通信とも共有し得る。

既存の署名付き承認、SHA競合検出、複数ファイルの原子的コミット、添付ごとの承認、ID再利用禁止は維持できる。必要なのは、日常操作の通信基盤と結果管理の改善、および履歴検証を安全に継続・再利用できる方式への変更である。制限値の引き上げだけでは履歴増加と応答喪失を解決しない。

### CloudflareとGitHubの制限は別々に扱う

現行のCloudflare公式仕様では、サブリクエストは1 invocationにつきFree 50回、Paid既定10,000回。リダイレクトも数える。内部サービスには別の枠がある。接続開始時に応答ヘッダー待ちとなる接続は同時6件で、超過分は待機する。メモリはisolate全体で128MB。HTTP実行は接続継続中の一律の壁時計時間上限を設けず、CPU制限は別に適用する。[Cloudflare Workers Limits](https://developers.cloudflare.com/workers/platform/limits/)

このリポジトリのWrangler設定にはプランも `limits.subrequests` も記載されていない。ソースの「Freeの予算内」というコメントから本番プランを断定してはいけない。Paidも現在の公式値を使うべきで、旧来の「1,000回」を無条件に当てはめない。

GitHub RESTの通常のユーザー認証枠は5,000回/時が基本だが、トークン種別・組織条件で異なる。検索とGraphQLは別枠も持つ。二次制限は並列数、短時間の通信や書き込み量などにも依存する。403と429はいずれも制限時に返り得る。`Retry-After` と `x-ratelimit-*` を使って待機を判断する。[GitHub REST rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)、[GraphQL limits](https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api)

## B. 発見した問題：優先すべきは結果の誤報と日常操作の不安定さ

以下の「確認」は静的解析またはモックで確認した事実を示す。「懸念」は実装から導ける条件付きの影響で、本番で発生したと断定していない。重要度は、現在の利用者限定の認証構成と、公開情報への影響を踏まえた評価である。Criticalと断定する問題は確認していない。

コード位置の略記：`client`＝`mcp-worker/src/github/client.ts`、`repo`＝`mcp-worker/src/publication/repository.ts`、`service`＝同`service.ts`、`content`＝同`content.ts`、`history`＝同`history.ts`、`state`＝同`state.ts`。行番号は調査時点。

| ID・重要度 | 問題・確認区分 | 発生条件 | 根本原因・コード位置（関数・行） | 改善案 | 影響範囲 |
| --- | --- | --- | --- | --- | --- |
| F01 High | 確認：書き込み済みの応答喪失を一般エラーと報告する。追記の再実行で本文が重複する | PUT/DELETE/ref PATCHの適用後に通信が途絶える。追記重複はexpectedShaを省略して再実行した場合 | `client.request` 100–133、`appendNote` 518–542、`moveNote` 647–657。操作結果照合・操作IDがない | 書き込み意図と操作IDを固定し、失われた応答を読み取りで照合。証拠不足は `OUTCOME_UNKNOWN`。追記を再計算して盲目的に送らない | 作成・更新・追記・節更新・移動・削除 |
| F02 High | 確認：通常更新から公開範囲変更の承認・添付検証を迂回できる | 共有文書のIDを保持したまま `public: true` を `update_note` で追加 | `client.updateNote` 427–432はIDだけを比較。公開属性の変更を制止しない | 通常編集では公開属性の変化を拒否し専用ツールへ誘導。節更新・追記も最終的な属性を比較 | `update_note`、同経路を使う節更新。追記にも統一ガードを適用 |
| F03 High | 確認：日常操作に明示的タイムアウトも安全な読み取り再試行もない | ネットワーク不調、GitHub 5xx、本文受信の停止 | `client.request` 100–133。fetchだけをcatchし、本文受信・JSON解釈は外側 | 本文消費を含む期限、操作全体の期限、GET限定の予算付き再試行。書き込みはF01と併せて設計 | 通常ツール全体 |
| F04 High | 確認：全履歴検証の通信量が履歴とともに増え、50回を超える | 公開履歴・台帳履歴が増えた状態で準備・適用・状態照会 | `history.verifyHistory` 87–128、`repo.commits` 491–499、`snapshot` 281–298。各履歴でcommit/treeを再取得 | SHA単位の重複排除、検証済み履歴の証拠付き再利用、継続可能な検証ジョブ | 公開準備・公開適用・公開停止・公開範囲変更・状態照会 |
| F05 High | 確認：上限カウンターがinvocation全体を表さない | 原本・office・状態確認をまたぐ処理 | `repo.api` 154–159はインスタンスごと800回。`readState` 83、`observeSync` 228、`service.trigger` 1142/1158で新インスタンス。署名ログURLの2回目fetch（repo 234）は加算しない | HTTPリクエスト共通の通信予算を注入し、全attempt・全接続先を計測。内部サービス通信とGitHub利用枠は別メトリクス | 公開全体 |
| F06 High | 確認：同期dispatchのタイムアウトを受付失敗と表示する | GitHubが受理した後に30秒経過・本文異常など | `service.trigger` 1180–1197は `GITHUB_UNAVAILABLE` だけを成否不明にする | dispatch送信後のtimeout・不正応答・結果不明な5xx等を段階に応じて `started:null` に分類。再dispatchせず照合 | 手動同期、公開・公開停止・範囲変更後の自動同期 |
| F07 High | 確認：検索のフォールバックが通信上限や制限を悪化させる | Code Searchが403/429/5xx、検索候補に有効な一致がない、日付条件検索 | `client.tryCodeSearch` 816–822は全GitHubApiErrorを握ってscanへ進む。`searchNotes` 282–308は80本文＋必要時80履歴 | レート制限では停止、検索不可と一時障害を区別。取得数を共通予算で制限し継続カーソルを返す | `search_notes`、80本文走査の `get_backlinks` |
| F08 Medium | 確認：HTTPエラー分類が両クライアントで食い違い、原因を失う | 401/403/429/422/5xx、本文切断 | `client.mapError` 828–845は403/429を一括RATE_LIMITED、401はGITHUB_ERROR。`repo.checkResponse` 129–152は403を全て権限不足、422を全て競合 | status・安全に抽出したGitHub分類・レートヘッダー・処理段階を保存。422は入力/保護規則/競合等を区別 | 全GitHub経路 |
| F09 Medium | 確認：公開側も一時障害から自動回復しない | GET/GraphQL読取で5xx、接続切断 | `repo.request` 57–127に再試行なし。全履歴を次のMCP呼び出しでやり直す | GETと副作用のないGraphQL queryを限定して再試行。残時間・残通信数・Retry-Afterを尊重 | 公開全体 |
| F10 Medium | 確認：重複取得で日常操作の待ち時間・障害点が増える | 通常読み書き、複数読取、節更新、追記 | `client.readNote` 195–201、`readNotes` 229、`updateNoteSection` 239–244、`appendNote` 502–516、`assertVaultExists` 665 | 同一リクエストのVault確認を共用。節更新の既読内容を安全に使う。追記の直前GETは既存SHAをPUTに渡す方式で削減可能 | 読み書き・一覧 |
| F11 Medium | 確認：既知の409が追加読取失敗で一般通信エラーに置換される | PUTが409、その直後の最新SHA取得が失敗 | `client.updateNote` 451–455、`appendNote` 533–537 | 最新SHA取得失敗でも元のCONFLICTを保持。SHAは不明のまま返す | 更新・追記・節更新 |
| F12 Medium | 確認：不完全な一覧・履歴を扱う規則が統一されていない | recursive treeがtruncated、ディレクトリが大きい、履歴付随取得が失敗 | `client.listMarkdownViaTree` 749–751はログのみ、非再帰一覧170、`latestCommitForPath` 734–735は全例外をnullへ | 一覧の不完全性を明示し継続取得。任意の履歴取得失敗を警告として分離。検索の日付判定で不明を単なる不一致にしない | 一覧・検索・読取。移動/公開は既にtruncatedで安全停止 |
| F13 High | 確認：ログにユーザー名、文書パス、検索文字列を含むAPIパス、素の例外が出る | 通常のアクセス・エラー記録 | `mcp-server.logToolCall` 46–61、`index.ts` 66–70/136–138、`client.request` 112–115/121–124、`mapError` 842–844、auth 333–335/366–369 | 操作種別とランダムIDだけを基本ログにする。パス等は削除、必要なら秘密鍵付き相関値。SDK/自動traceの収集設定も点検 | 全ツール・認証 |
| F14 Medium | 確認：結果と通信を対応付ける計測情報が不足 | 障害解析全般 | `mcp-server.run` 99–110に完了ログ・request IDなし。公開ログは一部のAPI失敗だけ計測 | 相関ID、段階、HTTP status、GitHub request ID、attempt、経過時間、予算、mutation/sync結果を構造化 | 全体 |
| F15 Medium | 懸念：大規模データでCPU・メモリ・総時間が先に尽きる | 大きいtree、多い履歴・参照・添付、複数同時リクエスト | `repo.blob` 335–354、`prefetchText` 417–468、`state.deployedNotes` 158–184、`content.resolve` 429–548。受信後にサイズを検査 | 応答上限の早期検査・stream上限、解析結果の再利用、実測に基づく小分け処理 | 公開・状態照会・検索・移動 |
| F16 Medium | 確認：同期dispatchの重複防止と未実行回復が永続化されない | コミット後dispatch前の切断、別の手動同期呼出し | `service.apply` 277–292/`success` 350–361は同一plan再適用のdispatchを常に抑止。`trigger`自体は操作IDなし | 原本コミットに対応する永続outboxとdispatch状態照合。照合不能な受付を自動再送しない | 公開後同期・手動同期 |

### エラー分類の現状

| 原因 | 日常操作の返却 | 公開側の返却 | 誤解・不足 |
| --- | --- | --- | --- |
| fetch接続失敗・Worker上限 | `GITHUB_ERROR`（内部status 0） | 接続は `GITHUB_UNAVAILABLE`、特定の上限例外は `VERIFICATION_LIMIT` | 日常操作では原因も書込結果も不明 |
| 受信中切断・JSON不正 | `INTERNAL`等 | `GITHUB_UNAVAILABLE` / `GITHUB_TIMEOUT` / `GITHUB_INVALID_RESPONSE` | 日常操作のfetch用catch対象外 |
| 401 | `GITHUB_ERROR` | `PERMISSION_DENIED` | 失効と権限不足の区別なし |
| 403 | `RATE_LIMITED` | `PERMISSION_DENIED` | どちらもヘッダーを使った切り分けなし |
| 429 | `RATE_LIMITED` | `GITHUB_RATE_LIMITED` | 待機時刻を返さない |
| 409 | `CONFLICT` | `CONFLICT` | 更新側の再取得失敗で上書きされる場合あり |
| 422 | 移動ref更新のみ `CONFLICT`、他は `GITHUB_ERROR` | 一律 `CONFLICT` | 422は検証失敗・spam等もあり競合とは限らない |
| 500/502/503/504 | `GITHUB_ERROR` | `GITHUB_ERROR` | 自動再試行なし。書込後の成否不明を区別しない |
| HTTP 200のGraphQL errors | 使用しない | 一律 `GITHUB_ERROR` | GraphQL側の制限・部分失敗を区別しない |

GitHubの404は、非存在に加えて非公開リポジトリへの認証不備でも返り得る。現在の `getFile()` は404を非存在として扱うため、診断時は権限も確認する必要がある。[GitHub REST troubleshooting](https://docs.github.com/en/rest/using-the-rest-api/troubleshooting-the-rest-api)

## C. ツール別評価：18ツールの通信数と失敗条件

表は認証済みの正常な入力で実行する外部fetchの回数を示す。GitHubの一次レートポイント数とは異なる。リダイレクト先への通信と再試行は追加で数える。OAuthのService Binding/KVによる内部通信は、この表に含めない。入力・権限で事前拒否されれば0回の場合がある。

`V`＝Vault指定時1、それ以外0、`K`＝Code Search候補から本文取得した件数、`S`＝走査した本文取得件数（最大80）、`M`＝日付判定用履歴取得件数（最大S）。

| ツール | 通常の外部通信回数・内訳 | 失敗しやすい条件／必要な改善 |
| --- | --- | --- |
| `list_vaults` | 1：root Contents | 認証・API障害。期限と安全なGET再試行 |
| `list_notes` | 非再帰2：Vault確認＋Contents。再帰3：Vault確認＋branch＋recursive tree | 全repo treeの大きさ、不完全一覧。取得範囲と不完全性の扱いを改善 |
| `read_note` | 3：Vault確認＋Contents本文＋最新commit | 任意の履歴API障害を隠す。本文とlastCommitも同一snapshot保証なし |
| `read_notes` | n件で3n、1〜20件、最大60。直列実行 | 20件はFree 50を超え得る。重複Vault・履歴取得を整理。個別失敗入りでも外側はokなので結果全件の確認が必要 |
| `search_notes` | Code Search成功：V＋1＋K。scan：V＋2＋S＋M。先行検索も試した場合はさらに1＋K | フィルター付き日付検索は最大163。先行候補50件が全て無効ならscan含め最大134。予算付きscan必須 |
| `get_backlinks` | 4＋S：Vault＋対象本文＋branch/tree＋他本文、最大84 | 80走査固定枠はFreeと不整合。継続取得・インデックス検討 |
| `create_note` | 3：Vault＋対象不存在確認＋PUT | 事前GET後の競合、PUT応答喪失。結果照合 |
| `update_note` | 3：Vault＋現SHA/本文＋PUT。事前SHA不一致なら2。PUT409後は＋1 | 一時障害、競合、成否不明、公開属性迂回。F01/F02/F03 |
| `append_note` | 4：Vault＋現本文＋再GET＋PUT。409後は＋1 | 再GETでも書込直前の競合は防ぎきれず、PUTのSHAが最終防衛。結果不明時の再実行重複 |
| `update_note_section` | 6：readNote 3＋updateNote 3。途中拒否なら減る | 余分な履歴/Vault/本文取得。expectedShaは維持する |
| `move_note` | 6：ref＋commit＋tree＋新tree＋新commit＋ref PATCH | 無関係な同時コミットでも非fast-forward競合。最終応答喪失を照合しない。ファイル移動自体は原子的 |
| `delete_note` | 3：Vault＋現SHA＋DELETE | 応答喪失後の再実行はNOT_FOUND。削除済みと元々不存在を区別しない |
| `prepare_publication` | 下記の共通検証R＋元本文未取得分＋office状態取得O＋移動時の全Vault読取追加分 | コピーより移動の入リンク検証が広い。承認前なので書込はしない |
| `publish_note` | 再適用検出2＋全repo履歴ページP_all＋snapshot 2＋build検証＋原子適用m＋5＋同期T | prepareと別requestで再検証。元head変更なら停止。正常新規操作でも全repo履歴を検索する |
| `get_publication_status` | 共通R＋O＋同期観察J＋旧source snapshot 2＋旧本文/添付/台帳の未取得分 | 状態確認でも全履歴を検証。旧デプロイの全添付を読むので添付数・bytesにも比例 |
| `unpublish_note` | 準備：共通R＋元本文未取得分＋O。適用：publish同型 | 入リンク、台帳退役、元本文維持を検証。停止反映は同期成功後 |
| `set_publication_visibility` | 準備：共通R。適用：共通R＋P_all＋6＋T（本文書込1件の場合） | 本文変更が少なくても全履歴が支配。指定済みの範囲でも履歴検証後にno-op判定 |
| `trigger_publication_sync` | T＝office設定時4：原本private/ref＋office private＋dispatch。未設定時2。原本head不一致も2で停止 | 単独呼出しの重複防止なし。受付とデプロイ成功は分離されているがtimeout分類に欠陥 |

公開系の式の補足：`P_all` は原本リポジトリ全体のcommit履歴のページ数、`m` はcontent付きChangeの件数（作成するblob数）。`O` はofficeの成功状態取得で、未設定なら0、正常完了なら5（private＋ref＋commit＋tree＋state blob）。`J` は同期観察で、未設定なら0、通常は最新run取得の1。失敗runの詳細確認ではjobs取得1と、候補jobごとのログ取得1〜2が加わる。途中失敗・証拠なしの場合はこれらより少ない。

「build検証」は、prepareと同じ本体検証から先頭のprivate/ref/commit/tree 4回を除いた分で、通常はR−4に、元本文・O・入リンク検証の未取得分が加わる。`atomic` は前後のhead確認2＋blob作成m＋tree作成1＋commit作成1＋ref PATCH 1でm＋5。再適用で成功済みと判定された場合はprivate/ref＋P_allだけで終了し、build・atomic・同期を呼ばない。正常系以外の結果照合通信はこれらに加算される。

通常の更新・追記・移動・削除ではexpectedShaが省略可能である。GitHubへ渡す直前取得SHAはあるため、取得後の競合は検出するが、利用者が前にread_noteした時点からの変更を検出できるのはexpectedShaを渡した場合に限る。省略を許すAPI契約も見直し対象とし、少なくともChatGPTの通常更新では必須にする方針を検討する。節更新と公開操作では既に必須である。

通信の主経路は直列のawait/forで、無制限の並列fetchは確認していない。`state.deployedNotes` 172のPromise.allは、先にloadNotesが取得・cacheしたMarkdownのBuffer化が中心である。ただし別のMCP HTTPリクエスト同士は同時実行され得る。repo全体の書込キューやトークン単位の流量制御はなく、同時変更はSHA条件や非fast-forward拒否で競合になる。並列化による高速化は、GitHubの二次制限とWorkerの接続上限を踏まえて上限付きにする。

### 公開範囲の準備が通信を増やす順序

`service.prepareAction` 215–218 → `buildVisibility` 859–884 → `verifyHistory` の順に呼び出す。

1. 原本リポジトリがprivateか取得：1回。
2. 現在のref、commit、recursive tree取得：3回。
3. 現在の台帳本文：通常1回。
4. 台帳変更履歴を100件単位で取得し、各履歴のcommit/treeと未取得台帳blobを検証。
5. 共有フォルダ変更履歴を100件単位で取得し、各履歴のcommit/treeと共有Markdownを検証。
6. 現在の共有Markdownを取得し、ID、参照、添付metadata、公開範囲と添付の他利用者を検証。
7. 問題がなければ署名付きplanを返す。この段階ではGitHub書込も同期もない。

台帳履歴件数をL、共有履歴件数をHとする。100件ちょうどの場合も次の空ページを読むため、ページ数は `P(n)=floor(n/100)+1`。共有履歴に現在headを含むときI＝1、含まなければ0。全履歴と現行の本文取得に使ったREST blob回数＋GraphQL batch回数をBとすると、正常完走時の共通検証は次式になる。

```
R = 4 + P(L) + 2L + P(H) + 2(H − I) + B
```

Bでは同じSHAのblobをインスタンス内で再利用する。`loadNotes` は未取得の異なるSHAが8件未満なら個別REST、8件以上なら20件ずつGraphQLで取得する。commit/treeのsnapshotは再利用しない。台帳履歴と共有履歴で同じcommitを再び取得する場合もある。

既存コードにはSHAで本文のbytesを照合する一括取得がすでにあるため、「公開側はすべて1ファイル1通信」という説明は誤り。ただし履歴ごとの変更が1〜7 blobならバッチ化は効かず、履歴snapshot取得の2回も残る。

### 再現計測

`tests/audit-github-stability.test.ts` の架空文書1件、台帳履歴1件、office設定ありを使った測定。visibility準備はoffice APIを呼ばない。Hは初回登録を含み、後続更新数hに対してH＝h＋1。このfixtureでは `R=10+3h`。

| 条件 | 外部fetch回数 | 結果 |
| --- | --- | --- |
| 後続更新0件 | 10 | plan準備成功 |
| 後続更新10件 | 40 | plan準備成功 |
| 後続更新20件 | 70 | 制限を課さないモックでは成功 |
| 後続更新20件＋50回上限を模擬 | 成功した通信50、51回目を拒否 | 提示されたVERIFICATION_LIMIT文言で停止、書込なし |
| 後続更新0件＋自己リンク1,000件 | 10 | 成功 |
| 後続更新0件＋異なる添付500件 | 10 | 成功、全添付が承認対象 |
| 同一serviceで独立した準備を2回 | 10＋10 | 累積カウンターによる停止なし |

上限のテストはNode上でfetch制限を注入したものであり、実Cloudflare上で50回制限を発火させた実験ではない。リンク試験は同じ文書への自己リンク1,000件、添付試験は別々の500パスを対象とする。リンク先文書の数が増えれば共有Markdown取得も増える。既存の `publication-batch.test.ts` では25件をGraphQL 2回で取得し、同一request内の再読取は追加通信0回になることも確認済み。

### 添付やリンクが増える影響は処理によって違う

`validateGraph` はsnapshot内のパス・mode・sizeとメモリ上の本文で参照を解決する。リンクごとのHTTPアクセスや外部URLの疎通確認は行わず、リンクされた非共有文書を自動公開しない。visibility準備では添付の実体をダウンロードしない。したがって添付500件だけで500通信になるわけではない。

一方、公開statusの `deployedNotes` は成功状態に含まれる全添付の実体をblobで読み、全体ハッシュを照合する。未取得の異なるblob SHAがA件あれば最大A回の追加REST通信が発生する。共有添付のcopy自体は既存SHAをtreeに使うので、バイナリのupload通信は不要。

参照解決は候補パス配列を検索し、同じ本文を複数箇所で構文解析する。リンク数・候補数が増えるとCPUとメモリ上の処理が増える。通信数だけの評価では不十分である。

### 認証・管理スクリプトを含む通信経路

- **日常操作**：`GitHubObsidianClient.request` にContents、branch、tree、commits、code search、blob参照を含まないGit Data更新が集約される。すべてサーバー設定の `GITHUB_REPO_TOKEN` を使う。
- **公開操作**：`PublicationRepository.request` に原本/officeのREST、GraphQL、Actions、署名ログ取得が集約される。署名URLへの2回目の通信にGitHub認証を転送しない。通常APIの3xxは拒否する。
- **GitHubログイン**：`auth-worker/src/index.ts` の `exchangeGithubCode` 130–163と `fetchGithubUser` 166–186でtoken交換と `/user` の計2回。GitHubログイン用tokenは本人確認後に破棄する（329–331）。ノート操作用tokenの更新とは無関係。ブラウザーからGitHub認可画面への遷移もあるが、WorkerのGitHub API fetchではない。
- **MCP認証**：`index.ts` 62はService Binding経由でauthの `validateToken`（auth 420–422）を呼ぶ。通常のツール呼出しごとにGitHubのtoken交換や `/user` を呼ぶ設計ではない。OAuthライブラリにはCIMD/JWKS等の通信実装もあり、設定・認証方式次第で認証側の外部通信が発生する。これらをGitHubノート操作数と混同しない。
- **token管理**：原本用とoffice用はWorker secretとして注入され、コードに失効時刻管理・自動更新はない。実際の種別、期限、組織SSO承認、repo/Contents/Actions権限は未確認。ChatGPTの再ログインだけでは原本用tokenの失効を解決しない。
- **管理用スクリプト**：`scripts/test-publication-live.ts` は明示的opt-inで専用repoへの架空データ書込・読取と公開準備・適用・停止の確認を行い、officeSystemへの同期dispatchは行わない。失敗時に同一planで最大3回・固定2秒待機する補助関数があるが、本番Workerには適用されない。`test-publication-office.ts` はgh cloneによる専用repo読取と外部office実装の検証。両方とも今回実行していない。

このrepoにGitHub Actionsワークフロー自体は含まれない。officeSystemの同期・Access設定を本番で検証した結果ではなく、dispatchとdeploy-stateを消費するMCP側の評価である。

### 時間・メモリの評価限界

全体のテスト実行はローカルで4.88秒。これはモックを並列実行した時間であり、本番レイテンシではない。履歴検証は主に直列で、例えば1通信100msなら70回の待ちだけで約7秒になる（試算）。公開側の30秒は各fetch単位で、処理全体の期限ではない。日常操作側にはその期限すらない。

公開側の32MiBは読み取ったblob元bytesの累計で、実メモリ上限ではない。base64、JSON、UTF-8本文、tree、構文木、ハッシュ検証時のBufferが同時に存在する。GraphQLは最大20文書をまとめて受信し、サイズ検査はJSON受信後。状態確認では全添付を保持してハッシュを作る。128MB枠に収まるかは実workerdでのheap/CPU測定が必要であり、今回ピークメモリと本番CPUは実測していない。

Contentsのディレクトリ取得は最大1,000項目で、1MB超のファイルはmedia type制約がある。Git treeの再帰取得にもtruncated条件がある。現在の通常読取は大きな本文を安全な代替APIで読む設計ではなく、encoding不対応等のエラーになる。[GitHub Contents API](https://docs.github.com/en/rest/repos/contents)、[Git Trees API](https://docs.github.com/en/rest/git/trees)

## D. 改善の優先順位：日常の更新を先に安定させる

| 順位 | 対応 | 効果 | コスト・依存 |
| --- | --- | --- | --- |
| P0 | F02の公開属性変更ガード、F06のdispatch結果分類 | 承認迂回と「失敗したので再送」の危険を防ぐ | 小〜中。公開属性の意味を既存parserで比較 |
| P0 | F13のログ削減とF14の相関ID・結果記録 | 機密を含めずに原因と操作結果を追える | 小〜中。自動traceも検査 |
| P1 | F01/F03/F08/F11：共通通信層・期限・結果照合・読み取り再試行 | 日常更新の一時障害回復と重複追記防止 | 中〜大。書込の操作ID・照合方式を先に定義 |
| P1 | F07/F10：重複取得と検索/複数読取の予算整理 | 日常操作の待ち時間と上限エラーを削減 | 中。read_note 3→2、append 4→3、節更新6→通常3を目標にできる |
| P1 | F04/F05：request全体の予算とsnapshot再利用 | 検証を省略せず、早期に継続処理へ切り替え | 中。履歴全走査の増加自体は残る |
| P2 | F04：全履歴検証の証拠付き再利用と非同期継続 | 履歴増加に耐える公開処理 | 大。force-push、履歴改変、parser更新時の失効条件が重要 |
| P2 | F16：同期outbox・照合・明示的回復操作 | コミット後の同期欠落と二重dispatchを抑える | 大。office workflow側の操作ID対応を含む |
| P2 | F12/F15：一覧完全性、大規模status、CPU/メモリ対策 | 大規模Vaultへの対応 | 中〜大。負荷試験と境界値定義が必要 |

GETは、短い指数バックオフとjitterで合計最大3 attempt程度を初期案とする。回数固定だけで決めず、残りの通信予算と総期限で打ち切る。長い `Retry-After` はHTTP処理内で待ち続けず、再開可能時刻を返すかジョブへ引き継ぐ。GitHubも制限時の待機と指数的な待機延長を推奨する。[GitHub API best practices](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api)

## E. 推奨する実装方針：検証の証拠と更新結果を保持する

### 通信層を共通化し、書き込みの再送条件を限定する

新しい共通transportに `client.ts` と `publication/repository.ts` を接続する。責務はfetchの実行、応答本文の受信完了までを対象とするタイムアウト、許可した応答サイズ、許可した遷移先、エラー分類、安全なヘッダー抽出、通信予算、観測情報とする。APIごとの404の意味や、公開承認・Git tree変更は上位に残す。

HTTPリクエストごとにランダムな相関IDと共通budgetを `index.ts` で作り、日常client・原本repo・office repo・state関数へ渡す。全attemptを数え、書込後の照合通信に余裕を予約する。limitの数値は適用プランを確認した設定に基づかせる。SDK認証やリダイレクトもあるため、アプリのカウンターはプラットフォームの実測値と完全一致するとは限らない。

再試行は操作の意味で判断する。GETと副作用のないGraphQL queryは、一時的な接続障害・502/503/504等を限定して再実行できる。401・権限403・入力不正422・SHA競合・検証失敗・上限超過は自動再試行しない。403/429の制限時は安全に抽出した情報から待機を決める。競合時に最新SHAへ差し替えて上書きする処理は追加しない。

同じexpectedShaを保持して追記を再試行すれば、更新済みの場合は通常CONFLICTとなり、今回の二重追記を防げる。ただしそれだけでは「前の操作が成功した」とは証明できない。追加テストの重複再現はexpectedShaを省略した呼出しであり、schemaが現在この省略を許可している。

PUT/DELETE/ref PATCHは、応答喪失後に結果を照合してから判断する。意図した本文hashだけでは他の操作者の同一内容更新と区別できない場合があるため、操作ID、元SHA、作成予定commitと到達可能性を証拠にする。証明できない結果は `unknown` として返す。追記には同じ操作IDを再使用し、読み直した本文への再追記を防ぐ。Git Data APIへ統一するかは、増える通信数と照合の容易さを比較して決定する。

### 重複取得を減らしてもSHA条件は維持する

`client.updateNoteSection` はVault・本文を一度だけ取得して節を編集し、そのblob SHAを条件にPUTする。既に得た本文の再利用は同一操作内に限定する。`appendNote` の再GETを省く場合も最初に得たSHAを必ずPUTへ渡す。競合時は本文を勝手に再結合しない。

`readNotes` では同じVaultと同じノートの取得をrequest内で共用する。最終更新履歴が不要な内部処理では取得しない。利用者向けの `read_note` で履歴を省略・任意化するならAPI契約を明示する。同じrequestの可変branch情報を、途中で書込した後まで古いまま使うキャッシュにはしない。

`searchNotes` と `getBacklinks` は取得予算に応じた件数を返し、head SHAを含むカーソルで継続する。可変branchの本文と別headの索引を混在させない。索引・検索の欠落は `partial` として明示し、更新用SHAは必ず最新の対象から確認する。

### 公開の全履歴検証を、安全に再利用できる単位へ分ける

まず `repo.snapshot(head)` のPromiseをrequest内でhead SHAごとに共用する。台帳履歴と共有履歴の同じhead取得もまとめる。blobのSHA検証と現在のrequest限定cacheは維持する。これは履歴検証の省略を伴わない、小さい改善から始められる。

次に、既に完全検証した不変commitについて検証結果を保存する。キーにはrepo・vault・head/tree・検証器versionを含め、現在のledgerとの関係も証明する。正常な祖先関係と、台帳の追記専用性、廃止IDの集合を確認した上で差分を検証する。force-push、非祖先、mergeの未検証parent、検証器変更では再検証する。単に「前回ここまで成功した」というフラグやTTL付きcurrent SHAでは代替しない。

HTTP中に完了できない検証はsnapshotを固定したjobとして分割し、全検証完了後にだけ署名planを発行する。適用時にも原本head・対象SHA・台帳・添付・必要なdeploy-state条件の一致を確認する。古いplanは競合で拒否する。準備・適用間のbranch全体一致条件を緩める変更は、本調査では推奨しない。

この変更は `history.ts`、`repository.ts`、`service.ts`、`state.ts` が中心となる。状態照会の全添付ハッシュは、検証済みの不変snapshot証拠を使って再利用できるが、最初の完全照合を省かない。

### 承認、コミット、同期、デプロイの結果を別々に返す

`shared/src/response.ts` と `mcp-server.ts` で返却形式を拡張し、少なくとも `requestId`、`stage`、`retryable`、`retryAfter`、`mutationOutcome`（not_attempted/succeeded/failed/unknown）、`commitSha`、`syncOutcome` を返す。HTTPエラーとツール全体の結果を同じ失敗フラグだけに圧縮しない。

公開側の署名plan、公開対象と添付の個別承認、ID/URLの維持、非共有参照の拒否、private repo確認、通常ファイル確認、force:falseと原子的ref変更は残す。加えて通常更新から公開属性を変えられないようにする。サイトのアクセス権限の根拠はこのrepoだけでは確定しないため、別工程でofficeSystemのroute/Access設定とdeploy-state生成の信頼境界も検証する。現在のstatusも「Accessの現在設定は検査していない」と明示している。

同期は原本commitと別の永続レコードに `pending/attempted/accepted/unknown/observed` を保存し、同じ操作IDで管理する。元commitとdispatch待ちの意図を同一の原子的更新に入れるoutbox方式を検討する。workflow側も操作IDを受け取り、実行記録から照合できるようにする。MCP側の状態保存とGitHub側の受付を単一のトランザクションにはできない。MCP側だけで厳密な一回実行を保証することは難しく、受付結果が不明なら照合してから再送を判断する。

### 検証結果と今後の受け入れ条件

プロジェクトルートから `npx vitest run tests/audit-github-stability.test.ts` で調査用19件だけを再現できる。fetchはすべてモックで、実GitHubへの接続は行わない。

実行済み：`npm test` は17ファイル・195テスト成功（既存176＋追加19）、`npm run typecheck` 成功。既存の実workerdテストはRequest構築の互換性を確認するもので、実GitHubの制限やプランを検証するものではない。

| ケース | 今回の検証・結果 | 修正時の受け入れ条件 |
| --- | --- | --- |
| 通常更新・追記・節更新 | 3/4/6通信を計測、正常更新成功 | SHAを維持したまま目標回数を削減 |
| 同時更新 | 409をCONFLICT、書込1回。追加読取障害で誤分類も再現 | 409を保持し、最新SHAへの無断上書きなし |
| 一時的502、403/429制限 | 現状は更新1回で停止。公開403の誤分類も再現 | GETのみ適切に回復。待機ヘッダー尊重、予算内 |
| 通信timeout | 既存repoテストでヘッダー/本文timeout分類、追加テストでdispatch誤報 | 総期限も導入し、送信後の結果不明を区別 |
| 多数リンク・添付 | 自己リンク1,000、添付500で準備成功・通信増加なし | 全添付承認と全参照検証を維持。複数リンク先文書や大bytesも追加負荷試験 |
| 公開範囲変更 | 既存テストで承認・ID/本文維持・再適用・競合、追加で履歴増加と50回停止 | 検証完了前にplan/commitを発行しない |
| commit成功→同期403 | 原本成功と同期失敗を別々に返す | 原本を取り消さず、同期だけ明示的回復 |
| 通常更新成功→応答切断 | 追記の再実行で `tail` が二重になることを再現 | 同一操作IDで重複追記なし、不明ならunknown |
| 公開ref更新成功→応答切断 | 照合で成功回復。同一plan再適用でもPATCH/dispatch各1回 | 上限・照合失敗・直後の別commitでも整合性維持 |
| 通常更新による公開属性変更 | doc_id維持で迂回成功を再現 | 専用承認なしの属性変化を拒否 |

追加テストは現在の欠陥を「現在こう動く」と確認する調査用テストである。修正後は、重複追記や誤分類を期待するassertを望ましい動作へ更新する必要がある。

未実測なのは、本番の各エラー頻度、実適用の通信上限、GitHubの実残枠、token期限、ChatGPT側の待ち時間、実workerのCPU/peak heapである。次の実装着手前に、安全な計測を入れた隔離環境でこれらを測る。本番の診断を行う場合も、契約書本文やパス、token、個人情報をログへ出さず、公開設定を変更しない。まず日常操作の結果照合と通信基盤を直し、その後に公開履歴の継続検証へ進む方針を推奨する。
