import {
  GitHubRequestContext,
  GitHubTransportError,
  githubRequest,
} from "../github/transport.ts";
import type { GitHubRepoConfig } from "../github/client.ts";
import { createHash } from "node:crypto";

export class PublicationError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details?: { candidates?: string[] },
    readonly transport?: GitHubTransportError,
  ) {
    super(message);
  }
}
export type Entry = {
  path: string;
  mode: string;
  type: string;
  sha: string;
  size?: number;
};
export type Snapshot = {
  head: string;
  tree: string;
  entries: Map<string, Entry>;
};
export type Change = {
  path: string;
  content?: string;
  sha?: string | null;
  mode?: string;
};
export type HistoryCommit = {
  sha: string;
  commit: { message: string };
  parents: { sha: string }[];
};

// Labels must never contain document paths, query strings, or signed URLs.
function apiOperation(route: string): string {
  if (!route) return "repository.metadata";
  if (route.startsWith("/git/")) {
    const resource = route.split("/")[2];
    if (["ref", "refs", "commits", "trees", "blobs"].includes(resource ?? ""))
      return `git.${resource}`;
  }
  if (route.startsWith("/commits")) return "repository.history";
  if (route.startsWith("/actions/")) return "actions.api";
  return "repository.api";
}

/** Each instance belongs to one MCP request. No cross-user caches or credentials. */
export class PublicationRepository {
  readonly context: GitHubRequestContext;
  private bytesRead = 0;
  private blobs = new Map<string, Promise<string>>();
  private snapshots = new Map<string, Snapshot>();
  constructor(readonly config: GitHubRepoConfig) {
    this.context = config.context ?? new GitHubRequestContext();
  }
  private async request<T>(
    url: string | URL,
    init: RequestInit,
    operation: string,
    consume: (response: Response) => Promise<T>,
  ): Promise<T> {
    try {
      return await githubRequest(
        this.context,
        url,
        init,
        operation,
        consume,
        operation === "git.blobs_batch" ||
          operation === "git.objects_batch" ||
          (init.method ?? "GET") === "GET",
      );
    } catch (error) {
      if (error instanceof PublicationError) throw error;
      if (error instanceof GitHubTransportError)
        throw new PublicationError(
          error.code === "GITHUB_VALIDATION_FAILED" &&
          init.method === "PATCH" &&
          operation === "git.refs"
            ? "CONFLICT"
            : error.code,
          error.message,
          undefined,
          error,
        );
      throw error;
    }
  }
  private async checkResponse(response: Response, _operation: string) {
    if (!response.ok)
      throw new PublicationError(
        "GITHUB_ERROR",
        `GitHub APIに失敗しました (${response.status})。`,
      );
  }
  async api<T>(route: string, method = "GET", body?: unknown): Promise<T> {
    if (route && (!route.startsWith("/") || route.startsWith("//")))
      throw new PublicationError("INVALID_PATH", "API route rejected");
    const operation = apiOperation(route);
    return this.request(
      `https://api.github.com/repos/${encodeURIComponent(this.config.owner)}/${encodeURIComponent(this.config.repo)}${route}`,
      {
        method,
        headers: {
          Authorization: `Bearer ${this.config.token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2026-03-10",
          "User-Agent": "obsidian-mcp-worker",
          "Content-Type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      operation,
      async (response) => {
        await this.checkResponse(response, operation);
        if (response.status === 204) return undefined as T;
        return (await response.json()) as T;
      },
    );
  }
  async jobLog(jobId: number): Promise<string> {
    if (!Number.isSafeInteger(jobId) || jobId <= 0)
      throw new PublicationError(
        "VERIFICATION_LIMIT",
        "同期ログを取得できません。",
      );
    const result = await this.request<string | URL>(
      `https://api.github.com/repos/${encodeURIComponent(this.config.owner)}/${encodeURIComponent(this.config.repo)}/actions/jobs/${jobId}/logs`,
      {
        headers: {
          Authorization: `Bearer ${this.config.token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2026-03-10",
          "User-Agent": "obsidian-mcp-worker",
        },
      },
      "actions.job_log",
      async (response) => {
        if (response.status === 302) {
          const location = response.headers.get("Location");
          await response.body?.cancel();
          let url: URL | undefined;
          try {
            url = location ? new URL(location) : undefined;
          } catch {
            /* rejected below */
          }
          if (
            !url ||
            url.protocol !== "https:" ||
            url.username ||
            url.password ||
            url.port ||
            !(
              url.hostname.endsWith(".blob.core.windows.net") ||
              url.hostname.endsWith(".actions.githubusercontent.com")
            )
          )
            throw new PublicationError(
              "UNTRUSTED_LOG_URL",
              "同期ログの取得先を検証できません。",
            );
          return url;
        }
        await this.checkResponse(response, "actions.job_log");
        return this.readLog(response);
      },
    );
    if (typeof result === "string") return result;
    // Signed URL only. Never forward the GitHub Authorization header.
    return this.request(result, {}, "actions.signed_log", async (response) => {
      await this.checkResponse(response, "actions.signed_log");
      return this.readLog(response);
    });
  }
  private async readLog(response: Response): Promise<string> {
    if (!response.ok || !response.body)
      throw new PublicationError(
        "LOG_UNAVAILABLE",
        "同期ログを取得できません。",
      );
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = "",
      bytes = 0;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > 2 * 1024 * 1024)
          throw new PublicationError(
            "VERIFICATION_LIMIT",
            "同期ログが検証上限を超えました。",
          );
        text += decoder.decode(chunk.value, { stream: true });
      }
    } finally {
      await reader.cancel();
    }
    return text + decoder.decode();
  }
  async assertPrivate() {
    const repo = await this.api<{ private: boolean }>("");
    if (!repo.private)
      throw new PublicationError(
        "PUBLIC_REPOSITORY",
        "非公開リポジトリだけを操作できます。",
      );
  }
  async head(branch = this.config.branch) {
    return (
      await this.api<{ object: { sha: string } }>(
        `/git/ref/heads/${encodeURIComponent(branch)}`,
      )
    ).object.sha;
  }
  async snapshot(head?: string): Promise<Snapshot> {
    head ??= await this.head();
    const cached = this.snapshots.get(head);
    if (cached) return cached;
    const commit = await this.api<{ tree: { sha: string } }>(
      `/git/commits/${head}`,
    );
    const tree = await this.api<{ truncated: boolean; tree: Entry[] }>(
      `/git/trees/${commit.tree.sha}?recursive=1`,
    );
    if (tree.truncated)
      throw new PublicationError(
        "TREE_TRUNCATED",
        "不完全なGit treeでは安全に検証できません。",
      );
    const snapshot = {
      head,
      tree: commit.tree.sha,
      entries: new Map(tree.tree.map((e) => [e.path, e])),
    };
    this.snapshots.set(head, snapshot);
    return snapshot;
  }
  /** Batch complete immutable historical trees. Git tree hashes prove no entries were omitted. */
  async prefetchSnapshots(heads: string[]): Promise<void> {
    const missing = [...new Set(heads)].filter(
      (head) => !this.snapshots.has(head),
    );
    if (missing.length < 4) return;
    type ObjectResult = {
      __typename: string;
      oid: string;
      tree?: ObjectResult;
      entries?: {
        name: string;
        oid: string;
        mode: number;
        type: string;
        size: number;
        object?: ObjectResult;
      }[];
    };
    const objects = async (
      ids: string[],
      selection: string,
    ): Promise<ObjectResult[]> => {
      const results: ObjectResult[] = [];
      for (let offset = 0; offset < ids.length; offset += 20) {
        const batch = ids.slice(offset, offset + 20);
        const variables: Record<string, string> = {
          owner: this.config.owner,
          name: this.config.repo,
        };
        batch.forEach((sha, i) => {
          variables[`s${i}`] = sha;
        });
        const query = `query($owner:String!,$name:String!,${batch.map((_, i) => `$s${i}:GitObjectID!`).join(",")}) { repository(owner:$owner,name:$name) { ${batch.map((_, i) => `o${i}:object(oid:$s${i}) { __typename oid ${selection} }`).join("\n")} } }`;
        const response = await this.request(
          "https://api.github.com/graphql",
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${this.config.token}`,
              "User-Agent": "obsidian-mcp-worker",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ query, variables }),
          },
          "git.objects_batch",
          async (response) =>
            response.json() as Promise<{
              errors?: { type?: string }[];
              data?: { repository?: Record<string, ObjectResult> };
            }>,
        );
        if (response.errors?.length || !response.data?.repository)
          throw new PublicationError(
            response.errors?.some((e) => e.type === "RATE_LIMITED")
              ? "GITHUB_RATE_LIMITED"
              : "GITHUB_INVALID_RESPONSE",
            "Git履歴の一括取得を確認できません。検証を省略せず停止しました。",
          );
        const verified: ObjectResult[] = [];
        for (const [i, sha] of batch.entries()) {
          const result = response.data.repository[`o${i}`];
          if (!result || result.oid !== sha)
            throw new PublicationError(
              "GITHUB_INVALID_RESPONSE",
              "GitオブジェクトのSHAが一致しません。",
            );
          verified.push(result);
        }
        results.push(...verified);
      }
      return results;
    };
    const treeFields = (depth: number): string =>
      `__typename oid entries { name oid mode type size ${depth > 0 ? `object { ... on Tree { ${treeFields(depth - 1)} } }` : ""} }`;
    const commits = await objects(
      missing,
      `... on Commit { tree { ${treeFields(2)} } }`,
    );
    const trees = new Map<string, Entry[]>();
    const inlineTrees = new Map<string, ObjectResult>();
    const collect = (tree: ObjectResult, depth = 0) => {
      if (depth > 256)
        throw new PublicationError(
          "GITHUB_INVALID_RESPONSE",
          "Git tree応答が深すぎます。",
        );
      if (tree.__typename !== "Tree" || !Array.isArray(tree.entries)) return;
      inlineTrees.set(tree.oid, tree);
      for (const entry of tree.entries)
        if (entry.object?.__typename === "Tree") {
          if (entry.object.oid !== entry.oid)
            throw new PublicationError(
              "GITHUB_INVALID_RESPONSE",
              "子treeのSHAが一致しません。",
            );
          collect(entry.object, depth + 1);
        }
    };
    for (const commit of commits) if (commit.tree) collect(commit.tree);
    let pending: string[] = [];
    for (const commit of commits) {
      if (
        commit.__typename !== "Commit" ||
        !/^[a-f0-9]{40}$/.test(commit.tree?.oid ?? "")
      )
        throw new PublicationError(
          "GITHUB_INVALID_RESPONSE",
          "完全なcommitを確認できません。",
        );
      pending.push(commit.tree!.oid);
    }
    let total = 0;
    while (pending.length) {
      const ids = [...new Set(pending)].filter((sha) => !trees.has(sha));
      if (!ids.length) break;
      pending = [];
      const supplied = ids
        .filter((sha) => inlineTrees.has(sha))
        .map((sha) => inlineTrees.get(sha)!);
      const fetched = await objects(
        ids.filter((sha) => !inlineTrees.has(sha)),
        "... on Tree { entries { name oid mode type size } }",
      );
      for (const object of [...supplied, ...fetched]) {
        if (object.__typename !== "Tree" || !Array.isArray(object.entries))
          throw new PublicationError(
            "GITHUB_INVALID_RESPONSE",
            "完全なtreeを確認できません。",
          );
        const entries: Entry[] = [],
          names = new Set<string>();
        for (const entry of object.entries) {
          if (
            !entry.name ||
            /[\0/]/.test(entry.name) ||
            [".", ".."].includes(entry.name) ||
            names.has(entry.name) ||
            !/^[a-f0-9]{40}$/.test(entry.oid) ||
            !["blob", "tree", "commit"].includes(entry.type) ||
            !Number.isInteger(entry.mode) ||
            !Number.isSafeInteger(entry.size) ||
            entry.size < 0
          )
            throw new PublicationError(
              "GITHUB_INVALID_RESPONSE",
              "Git tree entryが不正です。",
            );
          names.add(entry.name);
          const mode = entry.mode.toString(8).padStart(6, "0");
          if (
            (entry.type === "tree" && mode !== "040000") ||
            (entry.type === "blob" &&
              !["100644", "100755", "120000"].includes(mode)) ||
            (entry.type === "commit" && mode !== "160000")
          )
            throw new PublicationError(
              "GITHUB_INVALID_RESPONSE",
              "Git tree modeが不正です。",
            );
          entries.push({
            path: entry.name,
            sha: entry.oid,
            type: entry.type,
            mode,
            size: entry.size,
          });
        }
        // Git orders directories as if their names end in '/'. Hash raw names and binary SHA bytes.
        const ordered = [...entries].sort((a, b) =>
          Buffer.compare(
            Buffer.from(a.path + (a.type === "tree" ? "/" : "")),
            Buffer.from(b.path + (b.type === "tree" ? "/" : "")),
          ),
        );
        const raw = Buffer.concat(
          ordered.map((e) =>
            Buffer.concat([
              Buffer.from(`${e.mode.replace(/^0+/, "")} ${e.path}\0`),
              Buffer.from(e.sha, "hex"),
            ]),
          ),
        );
        const digest = createHash("sha1")
          .update(`tree ${raw.length}\0`)
          .update(raw)
          .digest("hex");
        if (digest !== object.oid)
          throw new PublicationError(
            "GITHUB_INVALID_RESPONSE",
            "Git treeの内容・完全性を確認できません。",
          );
        total += entries.length;
        if (total > 200000)
          throw new PublicationError(
            "VERIFICATION_LIMIT",
            "Git履歴の展開量が検証上限を超えました。",
          );
        trees.set(object.oid, entries);
        pending.push(
          ...entries.filter((e) => e.type === "tree").map((e) => e.sha),
        );
      }
    }
    const snapshots: Snapshot[] = [];
    let expanded = 0;
    for (const commit of commits) {
      const entries = new Map<string, Entry>();
      const walk = (sha: string, prefix: string, depth: number) => {
        if (depth > 256)
          throw new PublicationError(
            "VERIFICATION_LIMIT",
            "Git treeが深すぎます。",
          );
        const children = trees.get(sha);
        if (!children)
          throw new PublicationError(
            "GITHUB_INVALID_RESPONSE",
            "Git treeが不完全です。",
          );
        for (const e of children) {
          if (++expanded > 200000)
            throw new PublicationError(
              "VERIFICATION_LIMIT",
              "履歴snapshotの合計展開量が上限を超えました。",
            );
          const path = prefix + e.path;
          entries.set(path, { ...e, path });
          if (e.type === "tree") walk(e.sha, path + "/", depth + 1);
        }
      };
      walk(commit.tree!.oid, "", 0);
      snapshots.push({ head: commit.oid, tree: commit.tree!.oid, entries });
    }
    // Install only after every tree has passed hash/completeness validation.
    for (const snapshot of snapshots)
      this.snapshots.set(snapshot.head, snapshot);
  }
  async prefetchHistoryText(
    snapshots: Snapshot[],
    vault: string,
  ): Promise<void> {
    const entries = new Map<string, Entry>();
    for (const snapshot of snapshots)
      for (const entry of snapshot.entries.values()) {
        if (
          entry.path === `${vault}/.docs-id-registry.json` ||
          (entry.path.startsWith(`${vault}/社内共有/`) &&
            entry.path.endsWith(".md") &&
            !entry.path.split("/").some((p) => p.startsWith(".")))
        ) {
          // Validate original path/mode even when identical blob SHA is already cached.
          this.regular(snapshot, entry.path);
          entries.set(entry.sha, { ...entry, path: entry.sha });
        }
      }
    const combined: Snapshot = { head: "", tree: "", entries };
    await this.prefetchText(combined, [...entries.keys()]);
  }

  regular(snapshot: Snapshot, path: string): Entry {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      if (snapshot.entries.get(parts.slice(0, i).join("/"))?.type !== "tree")
        throw new PublicationError(
          "INVALID_PATH",
          "親フォルダが通常のGit treeではありません。",
        );
    }
    const entry = snapshot.entries.get(path);
    if (!entry)
      throw new PublicationError("NOT_FOUND", `ファイルがありません: ${path}`);
    if (entry.type !== "blob" || !["100644", "100755"].includes(entry.mode))
      throw new PublicationError(
        "UNSAFE_FILE",
        `通常ファイル以外は禁止です: ${path}`,
      );
    return entry;
  }
  destination(snapshot: Snapshot, path: string, allowExisting = false) {
    if (!allowExisting && snapshot.entries.has(path))
      throw new PublicationError(
        "ALREADY_EXISTS",
        "配置先が存在します。上書きしません。",
      );
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const parent = snapshot.entries.get(parts.slice(0, i).join("/"));
      if (parent && parent.type !== "tree")
        throw new PublicationError(
          "UNSAFE_FILE",
          "配置先の親が通常フォルダではありません。",
        );
    }
  }
  blob(sha: string): Promise<string> {
    let pending = this.blobs.get(sha);
    if (!pending) {
      pending = this.api<{ encoding: string; content: string; size: number }>(
        `/git/blobs/${sha}`,
      ).then((blob) => {
        if (blob.encoding !== "base64" || blob.size > 25 * 1024 * 1024)
          throw new PublicationError(
            "UNSAFE_FILE",
            "添付の形式または25MiB上限を確認できません。",
          );
        const encoded = blob.content.replace(/\s/g, "");
        const bytes = Buffer.from(encoded, "base64");
        if (
          bytes.length !== blob.size ||
          createHash("sha1")
            .update(`blob ${bytes.length}\0`)
            .update(bytes)
            .digest("hex") !== sha
        )
          throw new PublicationError(
            "GITHUB_INVALID_RESPONSE",
            "Git blobの内容・SHAを確認できません。",
          );
        this.bytesRead += blob.size;
        if (this.bytesRead > 32 * 1024 * 1024)
          throw new PublicationError(
            "VERIFICATION_LIMIT",
            "一つの処理で読み込むGit blobの合計32MiB上限を超えました。",
          );
        return encoded;
      });
      this.blobs.set(sha, pending);
    }
    return pending;
  }
  /** Batch immutable Markdown blobs; every note is still scanned for incoming links.
   * A move across a real vault must fit Workers Free's external request budget.
   * Validate bytes against the snapshot's Git SHA before trusting GraphQL text.
   */
  async prefetchText(snapshot: Snapshot, paths: string[]): Promise<void> {
    const missing = new Map<string, Entry>();
    for (const path of paths) {
      const entry = this.regular(snapshot, path);
      if ((entry.size ?? 0) > 1_000_000)
        throw new PublicationError(
          "VERIFICATION_LIMIT",
          "Markdown・台帳の検証上限は1MBです。",
        );
      if (!this.blobs.has(entry.sha)) missing.set(entry.sha, entry);
    }
    // Small scans use the existing REST API without an extra batching request.
    if (missing.size < 8) return;
    const entries = [...missing.values()];
    for (let start = 0; start < entries.length; start += 20) {
      const batch = entries.slice(start, start + 20);
      const variables: Record<string, string> = {
        owner: this.config.owner,
        name: this.config.repo,
      };
      batch.forEach((e, i) => {
        variables[`s${i}`] = e.sha;
      });
      const query = `query($owner:String!,$name:String!,${batch.map((_, i) => `$s${i}:GitObjectID!`).join(",")}) {
        repository(owner:$owner,name:$name) {
          ${batch.map((_, i) => `b${i}:object(oid:$s${i}) { __typename oid ... on Blob { byteSize isBinary isTruncated text } }`).join("\n")}
        }
      }`;
      await this.request(
        "https://api.github.com/graphql",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.config.token}`,
            "User-Agent": "obsidian-mcp-worker",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ query, variables }),
        },
        "git.blobs_batch",
        async (response) => {
          await this.checkResponse(response, "git.blobs_batch");
          type BlobResult = {
            __typename: string;
            oid: string;
            byteSize: number;
            isBinary: boolean | null;
            isTruncated: boolean;
            text: string | null;
          };
          const result = (await response.json()) as {
            errors?: { type?: string }[];
            data?: { repository?: Record<string, BlobResult | null> | null };
          };
          if (result.errors?.length || !result.data?.repository)
            throw new PublicationError(
              result.errors?.some((e) => e.type === "RATE_LIMITED")
                ? "GITHUB_RATE_LIMITED"
                : "GITHUB_ERROR",
              "GitHubの一括読み取りを確認できません。検証を省略せず停止しました。",
            );
          const verified: [string, string][] = [];
          let bytes = 0;
          for (const [i, entry] of batch.entries()) {
            const blob = result.data.repository[`b${i}`];
            if (
              !blob ||
              blob.__typename !== "Blob" ||
              blob.oid !== entry.sha ||
              blob.isTruncated !== false ||
              blob.isBinary !== false ||
              typeof blob.text !== "string"
            )
              throw new PublicationError(
                "GITHUB_INVALID_RESPONSE",
                "Git blobの完全なテキストを確認できません。",
              );
            const content = Buffer.from(blob.text, "utf8");
            if (content.length > 1_000_000)
              throw new PublicationError(
                "VERIFICATION_LIMIT",
                "Markdown・台帳の検証上限は1MBです。",
              );
            if (
              content.length !== blob.byteSize ||
              (entry.size !== undefined && content.length !== entry.size) ||
              createHash("sha1")
                .update(`blob ${content.length}\0`)
                .update(content)
                .digest("hex") !== entry.sha
            )
              throw new PublicationError(
                "GITHUB_INVALID_RESPONSE",
                "Git blobのサイズ・SHAが原本と一致しません。",
              );
            bytes += content.length;
            verified.push([entry.sha, content.toString("base64")]);
          }
          if (this.bytesRead + bytes > 32 * 1024 * 1024)
            throw new PublicationError(
              "VERIFICATION_LIMIT",
              "Git blobの合計32MiB上限を超えました。",
            );
          this.bytesRead += bytes;
          // Cache only fully verified responses, within this MCP request.
          for (const [sha, content] of verified)
            this.blobs.set(sha, Promise.resolve(content));
        },
      );
    }
  }
  async text(snapshot: Snapshot, path: string) {
    const entry = this.regular(snapshot, path);
    if ((entry.size ?? 0) > 1_000_000)
      throw new PublicationError(
        "VERIFICATION_LIMIT",
        "Markdown・台帳の検証上限は1MBです。",
      );
    const bytes = Buffer.from(await this.blob(entry.sha), "base64");
    if (bytes.length > 1_000_000)
      throw new PublicationError(
        "VERIFICATION_LIMIT",
        "Markdown・台帳の検証上限は1MBです。",
      );
    return bytes.toString("utf8");
  }
  async commits(
    head: string,
    path?: string,
    stop?: (commit: HistoryCommit) => boolean,
  ): Promise<HistoryCommit[]> {
    const all: HistoryCommit[] = [];
    for (let page = 1; ; page++) {
      const batch = await this.api<HistoryCommit[]>(
        `/commits?sha=${head}&per_page=100&page=${page}${path ? `&path=${encodeURIComponent(path)}` : ""}`,
      );
      all.push(...batch);
      if (batch.length < 100 || (stop && batch.some(stop))) return all;
    }
  }
  async atomic(
    snapshot: Snapshot,
    changes: Change[],
    marker: string,
  ): Promise<string> {
    this.context.assertCapacity(
      changes.filter((c) => c.content !== undefined).length + 12,
    );
    if ((await this.head()) !== snapshot.head)
      throw new PublicationError(
        "CONFLICT",
        "ブランチ先頭が変更されました。再確認してください。",
      );
    const treeChanges: {
      path: string;
      mode: string;
      type: string;
      sha: string | null;
    }[] = [];
    for (const change of changes) {
      let sha = change.sha;
      if (change.content !== undefined)
        sha = (
          await this.api<{ sha: string }>("/git/blobs", "POST", {
            content: change.content,
            encoding: "utf-8",
          })
        ).sha;
      if (sha === undefined)
        throw new PublicationError("INVALID_INPUT", "Empty tree change");
      treeChanges.push({
        path: change.path,
        mode: change.mode ?? "100644",
        type: "blob",
        sha,
      });
    }
    const tree = await this.api<{ sha: string }>("/git/trees", "POST", {
      base_tree: snapshot.tree,
      tree: treeChanges,
    });
    const commit = await this.api<{ sha: string }>("/git/commits", "POST", {
      message: `MCP: publication\n\nPublication-Operation: ${marker}`,
      tree: tree.sha,
      parents: [snapshot.head],
    });
    if ((await this.head()) !== snapshot.head)
      throw new PublicationError(
        "CONFLICT",
        "ブランチ先頭が変更されました。再確認してください。",
      );
    try {
      await this.api(
        `/git/refs/heads/${encodeURIComponent(this.config.branch)}`,
        "PATCH",
        { sha: commit.sha, force: false },
      );
    } catch (error) {
      // The ref PATCH may have succeeded despite a lost response. Never issue another ID.
      try {
        const head = await this.head();
        if (
          head === commit.sha ||
          (await this.commits(head)).some((c) => c.sha === commit.sha)
        )
          return commit.sha;
      } catch {
        throw new PublicationError(
          "OUTCOME_UNKNOWN",
          "原本登録の成否を確認できません。同じ確認トークンで再確認してください。",
        );
      }
      throw error;
    }
    return commit.sha;
  }
}
