# prepare_publication の CPU 時間超過を修正

2026年12月7日、指定された `main` Vault の営業案内を `mode: move` で準備すると、MCP が `-32603 Internal error` を返すことを再現した。原本文書の変更・公開は行っていない。

## 原因

本番バージョン `4fcd2ae1-d625-4e0d-a274-6418f2b22a3b` の Workers Logs で、同じ呼び出しの GitHub metadata/ref/commit/tree/blob 取得がすべて HTTP 200 の後、`Worker exceeded CPU time limit.` を確認した。呼び出しの outcome は `exceededCpu`、HTTP 503、CPU 20ms、wall time 2538ms。Cloudflare requestId は `5ccc44d48d4376005068cfba27329e06`、アプリ側 requestId は `eb5e2537-f362-4aac-840e-298b2c583efa`。

公開準備はリポジトリ履歴・台帳・参照グラフを検証するため、通常のノート取得より CPU を使う。ランタイムによる強制終了なのでサービスの catch は実行を完了できず、通常の構造化エラーも返らなかった。ネットワーク障害や GitHub の権限エラーではない。

Cloudflare の [Workers limits](https://developers.cloudflare.com/workers/platform/limits/#cpu-time) は Free の HTTP リクエストを CPU 10ms に制限する。契約情報の API は接続権限不足で参照できなかったため、現在の課金契約自体は確認していない。

## 修正

公開 API の6操作を `PublicationExecutor` の Durable Object RPC で実行する。Durable Objects は [既定でリクエストごとに CPU 30秒](https://developers.cloudflare.com/durable-objects/platform/limits/) を利用できる。公開検証を通常の HTTP Worker の CPU 枠から分離する。プラン変更や CPU 上限設定の引き上げは行っていない。

OAuth と操作別スコープ検証は MCP 入口で実行し、検証通過後にのみ内部 binding を呼ぶ。各呼び出しに独立した Object と GitHubRequestContext を割り当て、文書・署名付きプラン・認証情報をストレージに保存しない。SHA・参照・履歴・添付承認の検証、原本の条件付き更新、既存のコミット単位の同期 dispatch lease は従来どおり実行する。

RPC 通信の例外は `PUBLICATION_EXECUTION_FAILED` として返し、更新結果が不明な場合は `mutationOutcome: unknown` とする。自動再試行はしない。公開処理内の診断ログは実際の GitHub 通信予算・所要時間を記録する。

## 検証と反映

- `npm run typecheck` 成功。
- `npm test`: 19ファイル、221件すべて成功。
- 追加した実 workerd の RPC テストで、準備が読み取り専用であること、SHA 不一致の拒否、移動登録、同じ planToken の再実行を確認。専用の架空データのみ使用。
- Wrangler dry-run 成功。既存の本番 `obsidian-mcp` に反映し、Secrets と既存の変数を維持。auth Worker はデプロイしていない。
- 本番バージョン: `9ec39ba2-5c4e-4f9e-8bfb-f2149644ca95`。
- 利用者指定と同じ SHA・移動元・移動先・mode で再実行し、`ok: true` と requestId `008d247b-3f18-4708-8eca-7cc7862a46b5` を取得。Internal error は解消した。

## 準備結果に残った検証ブロッカー

実行基盤の障害が解消し、準備結果は `ready: false` と5件の `REFERENCE_SCAN_FAILED` を返した。各ノートを読み取り専用で取得し、同じ参照パーサーで次の原因を確認した。

| ノート | 参照パーサーのエラー |
| --- | --- |
| 事業・戦略/ズイカクエディット/LOL_Japan_配送法人パートナー調査_2026-12-03.md | UNSUPPORTED_REFERENCE: リンクの原文位置を安全に特定できない |
| 営業・案件獲得/営業リスト/2026-11-13_動画編集営業リスト_選定根拠付き.md | UNSAFE_CONTENT: 生HTMLを検出 |
| 営業・案件獲得/営業リスト/2026-12-02_求人起点_動画編集営業候補30社.md | UNSAFE_CONTENT: 生HTMLを検出 |
| 営業・案件獲得/見込み客調査/TENPO be_2026-11-07.md | UNSUPPORTED_REFERENCE: リンクの原文位置を安全に特定できない |
| 営業・案件獲得/見込み客調査/税理士法人ぷらす_2026-11-08.md | UNSUPPORTED_REFERENCE: リンクの原文位置を安全に特定できない |

移動は Vault 全体の入リンクを検証するため、移動対象以外の文書も検証される。これらを無視する変更や、原本ノートの編集・移動・公開は行っていない。署名付きプランは発行されず `publish_note` は実行していない。

## 追加修正: 移動時の参照検証

上記5件を調べた結果、停止には参照パーサーの次の2つの問題があった。

1. GFM のメールアドレス自動リンクは AST で `mailto:` が付くが、原文には付かない。従来の原文位置検索はこれを扱えず `UNSUPPORTED_REFERENCE` にしていた。自動リンクの原文を厳密に照合し、実在する範囲を返すよう修正した。
2. 移動時に公開しない既存ノートの入リンクを調べる際も、公開本文用の HTML 禁止ルールを使っていた。参照を含まない `<a id="…"></a>` の目次アンカーで停止していた。非共有ノートの入リンク走査に限り、id/name 属性だけのアンカーマーカーを許可する。href/src など URL を持つ HTML は引き続き拒否し、公開する本文の HTML 禁止も維持する。

既存ノートの本文は変更していない。アンカーとメールアドレスの後ろにある入リンクも走査し、移動で壊れる場合は引き続き `BROKEN_INCOMING_LINK` として拒否する回帰テストを追加した。該当5ノートを修正後のパーサーで検証し、すべて読み取れることを確認した。

型検査・全224テスト・Wrangler dry-run が成功。本番バージョン `30277a35-e05f-4f64-8c38-a86760940f3c` に追加修正を反映した。

追加修正後、本番で元のリクエストを再実行し、`ok: true`、`ready: true`、`issues: []`、`warnings: []` と署名付き planToken の発行を確認した。requestId は `c83ee811-910b-4fa7-aa40-76cf2f651c1d`。元の SHA とブランチ先頭は検証前後で同一。`publish_note` は実行していない。

## 公開登録時の通信予算を確保

公開の依頼を受けて登録を実行すると、原本更新前の予約チェックで `REQUEST_BUDGET_EXCEEDED` が返った。本番ログは準備・適用の再検証とも `requestCount: 45` で、更新用の通信を確保できていなかった。状態確認により原本先頭が不変・対象IDが未登録であることを確認した。

不変Gitオブジェクトと本文のGraphQL一括取得を20件から40件にまとめた。通信予算45回、取得量・サイズ・SHA検証・検証対象は変更していない。800件の架空ノートで準備と登録がそれぞれ45回以内に完了するテストへ拡張し、全224テスト・型検査が成功した。本番バージョン `8404ac57-8257-40f8-a5a7-8acba5996b3a` に反映し、同じ planToken を使って登録を再実行した。
