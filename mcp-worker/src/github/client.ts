import { PublicationError } from "../publication/repository.ts";
import { createHash } from "node:crypto";
import {
  GitHubRequestContext,
  GitHubTransportError,
  githubRequest,
} from "./transport.ts";
import { frontmatter, shared, visibility } from "../publication/content.ts";
import {
  isVaultDirectoryName,
  normalizeNotePath,
  PathValidationError,
  toRepoPath,
  toVaultSubdir,
  validateVaultName,
} from "../../../shared/src/paths.ts";
import {
  findMatches,
  extractTags,
  replaceSection,
  backlinkMatches,
} from "../../../shared/src/markdown.ts";
import { fail, ok, type ToolResult } from "../../../shared/src/response.ts";

export type GitHubRepoConfig = {
  token: string;
  owner: string;
  repo: string;
  branch: string;
  context?: GitHubRequestContext;
};

type GitHubContentFile = {
  type: "file";
  name: string;
  path: string;
  sha: string;
  size: number;
  content?: string;
  encoding?: string;
  download_url: string | null;
  html_url?: string;
};

type GitHubContentDir = {
  type: "dir";
  name: string;
  path: string;
  sha: string;
};

type GitHubContentEntry =
  | GitHubContentFile
  | GitHubContentDir
  | {
      type: string;
      name: string;
      path: string;
      sha: string;
    };

type GitTreeEntry = {
  path?: string;
  mode?: string;
  type?: string;
  sha?: string;
  size?: number;
  url?: string;
};

type GitTreeResponse = {
  sha: string;
  truncated: boolean;
  tree: GitTreeEntry[];
};

type CommitInfo = {
  sha: string;
  message: string;
  author?: { name?: string; date?: string };
  committer?: { name?: string; date?: string };
};

export class GitHubApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
    message: string,
    readonly code = "GITHUB_ERROR",
    readonly retryAfter?: number,
    readonly outcomeUnknown = false,
  ) {
    super(message);
    this.name = "GitHubApiError";
  }
}

export class GitHubObsidianClient {
  readonly config: GitHubRepoConfig;
  readonly context: GitHubRequestContext;
  constructor(config: GitHubRepoConfig) {
    this.context = config.context ?? new GitHubRequestContext();
    this.config = { ...config, context: this.context };
  }
  private get apiBase(): string {
    return `https://api.github.com/repos/${encodeURIComponent(this.config.owner)}/${encodeURIComponent(this.config.repo)}`;
  }
  private async request<T>(
    path: string,
    init: RequestInit = {},
  ): Promise<{ data: T; status: number; headers: Headers }> {
    const headers = new Headers(init.headers);
    headers.set("Accept", "application/vnd.github+json");
    headers.set("Authorization", `Bearer ${this.config.token}`);
    headers.set("X-GitHub-Api-Version", "2026-03-10");
    headers.set("User-Agent", "obsidian-mcp-worker");
    headers.set("Content-Type", "application/json");
    const url = path.startsWith("https://") ? path : `${this.apiBase}${path}`;
    if (!url.startsWith("https://api.github.com/"))
      throw new Error("Untrusted GitHub endpoint");
    const gitResource = path.startsWith("/git/")
      ? path.split("/")[2]
      : undefined;
    const operation = path.includes("/search/code")
      ? "search.code"
      : path.startsWith("/contents")
        ? "repository.contents"
        : path.startsWith("/commits")
          ? "repository.history"
          : path.startsWith("/branches")
            ? "repository.branch"
            : gitResource &&
                ["ref", "refs", "commits", "trees", "blobs"].includes(
                  gitResource,
                )
              ? `git.${gitResource}`
              : "repository.git";
    try {
      return await githubRequest(
        this.context,
        url,
        { ...init, headers },
        operation,
        async (response) => {
          const body = await response.text();
          return {
            data: (body ? JSON.parse(body) : null) as T,
            status: response.status,
            headers: response.headers,
          };
        },
      );
    } catch (e) {
      if (e instanceof GitHubTransportError)
        throw new GitHubApiError(
          e.status,
          "",
          e.message,
          e.code,
          e.retryAfter,
          e.outcomeUnknown,
        );
      throw e;
    }
  }

  async listVaults(): Promise<ToolResult> {
    try {
      const { data } = await this.request<GitHubContentEntry[]>(
        `/contents/?ref=${encodeURIComponent(this.config.branch)}`,
      );
      if (!Array.isArray(data)) {
        return fail(
          "UNEXPECTED",
          "Repository root is not a directory listing.",
        );
      }
      const vaults = data
        .filter(
          (entry) => entry.type === "dir" && isVaultDirectoryName(entry.name),
        )
        .map((entry) => entry.name)
        .sort((a, b) => a.localeCompare(b));
      return ok({ vaults });
    } catch (error) {
      return this.mapError(error);
    }
  }

  async listNotes(input: {
    vault: string;
    path?: string;
    recursive?: boolean;
  }): Promise<ToolResult> {
    try {
      const vault = validateVaultName(input.vault);
      const prefix = toVaultSubdir(vault, input.path);
      await this.assertVaultExists(vault);

      const recursive = input.recursive !== false;
      if (recursive) {
        const notes = await this.listMarkdownViaTree(prefix);
        return ok({ vault, path: input.path ?? "", recursive: true, notes });
      }

      const { data } = await this.request<GitHubContentEntry[]>(
        `/contents/${encodeURIComponent(prefix).replace(/%2F/g, "/")}?ref=${encodeURIComponent(this.config.branch)}`,
      );
      if (Array.isArray(data) && data.length >= 1000)
        return fail(
          "LIST_INCOMPLETE",
          "一覧の完全性を確認できません。recursive:trueで取得してください。",
        );
      if (!Array.isArray(data)) {
        return fail("NOT_A_DIRECTORY", "The given path is not a directory.");
      }
      const notes = data
        .filter(
          (entry) =>
            entry.type === "file" && entry.name.toLowerCase().endsWith(".md"),
        )
        .map((entry) => ({
          path: entry.path.slice(vault.length + 1),
          name: entry.name,
          sha: entry.sha,
          size:
            "size" in entry && typeof entry.size === "number"
              ? entry.size
              : undefined,
        }));
      return ok({ vault, path: input.path ?? "", recursive: false, notes });
    } catch (error) {
      return this.mapError(error);
    }
  }

  async readNote(
    input: { vault: string; path: string },
    skipVault = false,
  ): Promise<ToolResult> {
    try {
      const vault = validateVaultName(input.vault);
      const notePath = normalizeNotePath(input.path);
      const repoPath = toRepoPath(vault, notePath);
      if (!skipVault) await this.assertVaultExists(vault);
      const file = await this.getFile(repoPath);
      if (!file) {
        return fail("NOT_FOUND", `Note not found: ${vault}/${notePath}`);
      }
      const content = decodeFileContent(file);
      const commit = await this.latestCommitForPath(repoPath);
      return ok({
        vault,
        path: notePath,
        content,
        sha: file.sha,
        size: file.size,
        htmlUrl: file.html_url,
        ...(commit ? {} : { metadataWarning: "LAST_COMMIT_UNAVAILABLE" }),
        lastCommit: commit
          ? {
              sha: commit.sha,
              message: commit.message,
              author: commit.author?.name,
              date: commit.author?.date ?? commit.committer?.date,
            }
          : undefined,
      });
    } catch (error) {
      return this.mapError(error);
    }
  }

  async readNotes(input: {
    notes: Array<{ vault: string; path: string }>;
  }): Promise<ToolResult> {
    if (!input.notes.length || input.notes.length > 20)
      return fail("INVALID_INPUT", "Provide 1 to 20 notes.");
    // Validate the whole batch before making requests. Individual read errors remain in results.
    try {
      const notes = input.notes.map((note) => ({
        vault: validateVaultName(note.vault),
        path: normalizeNotePath(note.path),
      }));
      const results: Array<{
        vault: string;
        path: string;
        result: ToolResult;
      }> = [];
      const checked = new Set<string>();
      const read = new Map<string, ToolResult>();
      for (const note of notes) {
        const skipVault = checked.has(note.vault);
        const key = `${note.vault}/${note.path}`;
        const result = read.get(key) ?? (await this.readNote(note, skipVault));
        read.set(key, result);
        if (result.ok) checked.add(note.vault);
        results.push({ ...note, result });
      }
      return ok({ count: results.length, results });
    } catch (error) {
      return this.mapError(error);
    }
  }

  async updateNoteSection(input: {
    vault: string;
    path: string;
    heading: string;
    content: string;
    expectedSha: string;
    occurrence?: number;
    commitMessage?: string;
  }): Promise<ToolResult> {
    if (!input.expectedSha?.trim())
      return fail("INVALID_INPUT", "expectedSha from read_note is required.");
    try {
      const vault = validateVaultName(input.vault),
        path = normalizeNotePath(input.path);
      await this.assertVaultExists(vault);
      const current = await this.getFile(toRepoPath(vault, path));
      if (!current) return fail("NOT_FOUND", "Note not found.");
      if (current.sha !== input.expectedSha)
        return fail("CONFLICT", "The note changed after it was read.", {
          currentSha: current.sha,
        });
      const replacement = replaceSection(
        decodeFileContent(current),
        input.heading,
        input.content,
        input.occurrence,
      );
      if (!replacement.ok) return fail(replacement.error, replacement.message);
      return this.updateNote(
        { ...input, content: replacement.content },
        current,
      );
    } catch (error) {
      return this.mapError(error);
    }
  }

  async searchNotes(input: {
    query: string;
    vault?: string;
    limit?: number;
    folder?: string;
    tags?: string[];
    updatedAfter?: string;
    updatedBefore?: string;
    scanOffset?: number;
    scanHead?: string;
  }): Promise<ToolResult> {
    try {
      const query = input.query?.trim();
      if (!query) return fail("INVALID_QUERY", "query is required.");
      const limit = Math.min(Math.max(input.limit ?? 20, 1), 50);
      const vault = input.vault ? validateVaultName(input.vault) : undefined;
      if (vault) await this.assertVaultExists(vault);
      const folder = input.folder
        ? normalizeNotePath(input.folder, { requireMarkdown: false })
        : undefined;
      const after =
        input.updatedAfter === undefined
          ? undefined
          : Date.parse(input.updatedAfter);
      const before =
        input.updatedBefore === undefined
          ? undefined
          : Date.parse(input.updatedBefore);
      if (
        (after !== undefined && !Number.isFinite(after)) ||
        (before !== undefined && !Number.isFinite(before)) ||
        (after !== undefined && before !== undefined && after > before)
      )
        return fail("INVALID_INPUT", "Invalid updated date range.");
      const offset = input.scanOffset ?? 0;
      if (!Number.isInteger(offset) || offset < 0)
        return fail(
          "INVALID_INPUT",
          "scanOffset must be a nonnegative integer.",
        );
      const tags = (input.tags ?? []).map((tag) =>
        tag.replace(/^#/, "").toLowerCase(),
      );
      if (tags.some((tag) => !tag || /\s/.test(tag)))
        return fail(
          "INVALID_INPUT",
          "Tags must be nonempty and contain no spaces.",
        );
      if (
        !folder &&
        !tags.length &&
        after === undefined &&
        before === undefined &&
        input.scanOffset === undefined
      ) {
        const codeSearch = await this.tryCodeSearch(query, vault, limit);
        if (codeSearch?.length) {
          const results = [];
          for (const candidate of codeSearch) {
            if (this.context.remaining < 5)
              return ok({
                query,
                vault: vault ?? null,
                method: "code_search",
                count: results.length,
                results,
                truncated: true,
                limitation:
                  "通信予算内の検索結果です。scanOffset:0で範囲を分けて検索してください。",
              });
            const file = await this.getFile(
              `${candidate.vault}/${candidate.path}`,
            );
            if (!file || file.size > 1_000_000) continue;
            const matches = findMatches(decodeFileContent(file), query);
            if (
              !matches.length &&
              !candidate.path.toLowerCase().includes(query.toLowerCase())
            )
              continue;
            results.push({
              ...candidate,
              sha: file.sha,
              match: matches.length ? "content" : "filename",
              matches,
              snippet: matches[0]?.snippet,
              lineNumber: matches[0]?.lineNumber,
            });
          }
          if (results.length)
            return ok({
              query,
              vault: vault ?? null,
              method: "code_search",
              count: results.length,
              results,
              truncated: codeSearch.length >= limit,
            });
        }
      }
      const scan = await this.scanNotes(vault, folder, input.scanHead);
      const results = [];
      let next = offset;
      let scanned = 0;
      while (
        next < scan.notes.length &&
        scanned < 80 &&
        this.context.remaining >= 4 &&
        results.length < limit
      ) {
        const candidate = scan.notes[next++]!;
        scanned++;
        if ((candidate.size ?? 0) > 1_000_000) continue;
        const file = await this.getFile(
          `${candidate.vault}/${candidate.path}`,
          scan.head,
        );
        if (!file) continue;
        const content = decodeFileContent(file);
        const matches = findMatches(content, query);
        const filenameMatch = candidate.path
          .toLowerCase()
          .includes(query.toLowerCase());
        if (!matches.length && !filenameMatch) continue;
        const noteTags = extractTags(content);
        if (!tags.every((tag) => noteTags.includes(tag))) continue;
        let updatedAt: string | undefined;
        if (after !== undefined || before !== undefined) {
          const commit = await this.latestCommitForPath(
            `${candidate.vault}/${candidate.path}`,
            true,
            scan.head,
          );
          updatedAt = commit?.committer?.date ?? commit?.author?.date;
          const date = updatedAt ? Date.parse(updatedAt) : NaN;
          if (
            !Number.isFinite(date) ||
            (after !== undefined && date < after) ||
            (before !== undefined && date > before)
          )
            continue;
        }
        results.push({
          ...candidate,
          name: candidate.path.split("/").pop(),
          sha: file.sha,
          match: matches.length ? "content" : "filename",
          matches,
          snippet: matches[0]?.snippet,
          lineNumber: matches[0]?.lineNumber,
          tags: noteTags,
          updatedAt,
        });
      }
      return ok({
        query,
        vault: vault ?? null,
        method: "tree_scan",
        count: results.length,
        results,
        scanned,
        scanHead: scan.head,
        truncated: scan.truncated || next < scan.notes.length,
        nextScanOffset: next < scan.notes.length ? next : null,
      });
    } catch (error) {
      return this.mapError(error);
    }
  }

  async getBacklinks(input: {
    vault: string;
    path: string;
    limit?: number;
    scanOffset?: number;
    scanHead?: string;
  }): Promise<ToolResult> {
    try {
      const vault = validateVaultName(input.vault);
      const path = normalizeNotePath(input.path);
      await this.assertVaultExists(vault);
      if (!(await this.getFile(`${vault}/${path}`)))
        return fail("NOT_FOUND", "Target note does not exist.");
      const scan = await this.scanNotes(vault, undefined, input.scanHead);
      const paths = scan.notes.map((note) => note.path);
      const limit = Math.min(Math.max(input.limit ?? 20, 1), 50);
      const offset = input.scanOffset ?? 0;
      if (!Number.isInteger(offset) || offset < 0)
        return fail(
          "INVALID_INPUT",
          "scanOffset must be a nonnegative integer.",
        );
      const results = [];
      let next = offset;
      let scanned = 0;
      while (
        next < scan.notes.length &&
        scanned < 80 &&
        this.context.remaining >= 4 &&
        results.length < limit
      ) {
        const candidate = scan.notes[next++]!;
        scanned++;
        if (candidate.path === path || (candidate.size ?? 0) > 1_000_000)
          continue;
        const file = await this.getFile(
          `${vault}/${candidate.path}`,
          scan.head,
        );
        if (!file) continue;
        const matches = backlinkMatches(
          decodeFileContent(file),
          candidate.path,
          path,
          paths,
        );
        if (matches.length)
          results.push({ vault, path: candidate.path, sha: file.sha, matches });
      }
      return ok({
        vault,
        path,
        count: results.length,
        results,
        scanned,
        scanHead: scan.head,
        truncated: scan.truncated || next < scan.notes.length,
        nextScanOffset: next < scan.notes.length ? next : null,
      });
    } catch (error) {
      return this.mapError(error);
    }
  }

  private async scanNotes(
    vault?: string,
    folder?: string,
    head?: string,
  ): Promise<{
    notes: Array<{ vault: string; path: string; sha?: string; size?: number }>;
    truncated: boolean;
    head: string;
  }> {
    if (head !== undefined && !/^[a-f0-9]{40}$/.test(head))
      throw new GitHubApiError(
        0,
        "",
        "scanHead must be a commit SHA.",
        "INVALID_INPUT",
      );
    head ??= (
      await this.request<{ commit: { sha: string } }>(
        `/branches/${encodeURIComponent(this.config.branch)}`,
      )
    ).data.commit.sha;
    const { data: tree } = await this.request<GitTreeResponse>(
      `/git/trees/${head}?recursive=1`,
    );
    const notes = [];
    for (const entry of tree.tree) {
      if (entry.type !== "blob" || !entry.path?.toLowerCase().endsWith(".md"))
        continue;
      const slash = entry.path.indexOf("/");
      if (slash < 1) continue;
      const v = entry.path.slice(0, slash);
      const path = entry.path.slice(slash + 1);
      if (
        !isVaultDirectoryName(v) ||
        (vault && vault !== v) ||
        (folder && !path.startsWith(`${folder}/`))
      )
        continue;
      try {
        normalizeNotePath(path);
      } catch {
        continue;
      }
      notes.push({ vault: v, path, sha: entry.sha, size: entry.size });
    }
    notes.sort((a, b) =>
      `${a.vault}/${a.path}`.localeCompare(`${b.vault}/${b.path}`),
    );
    return { notes, truncated: tree.truncated, head };
  }

  async createNote(input: {
    vault: string;
    path: string;
    content: string;
    commitMessage?: string;
  }): Promise<ToolResult> {
    try {
      const vault = validateVaultName(input.vault);
      const notePath = normalizeNotePath(input.path);
      const repoPath = toRepoPath(vault, notePath);
      await this.assertVaultExists(vault);

      if (shared(notePath)) {
        return fail(
          "PUBLICATION_REQUIRED",
          "Use prepare_publication and publish_note to create shared notes atomically.",
        );
      }
      const existing = await this.getFile(repoPath);
      if (existing) {
        return fail(
          "ALREADY_EXISTS",
          `Note already exists: ${vault}/${notePath}`,
          {
            currentSha: existing.sha,
          },
        );
      }

      const message =
        input.commitMessage?.trim() || `MCP: create ${vault}/${notePath}`;
      const created = await this.putFile({
        path: repoPath,
        content: input.content,
        message,
      });
      return ok({
        vault,
        path: notePath,
        sha: created.content.sha,
        commitSha: created.commit.sha,
        htmlUrl: created.content.html_url,
      });
    } catch (error) {
      return this.mapError(error);
    }
  }

  async updateNote(
    input: {
      vault: string;
      path: string;
      content: string;
      expectedSha?: string;
      commitMessage?: string;
    },
    observed?: GitHubContentFile,
  ): Promise<ToolResult> {
    if (!input.expectedSha?.trim())
      return fail(
        "EXPECTED_SHA_REQUIRED",
        "最新のread_noteで取得したexpectedShaが必要です。",
        { mutationOutcome: "not_attempted" },
      );
    try {
      const vault = validateVaultName(input.vault);
      const notePath = normalizeNotePath(input.path);
      const repoPath = toRepoPath(vault, notePath);
      if (!observed) await this.assertVaultExists(vault);
      const current = observed ?? (await this.getFile(repoPath));
      if (!current) {
        return fail("NOT_FOUND", `Note not found: ${vault}/${notePath}`);
      }

      if (input.expectedSha && input.expectedSha !== current.sha) {
        return fail("CONFLICT", "The note changed after it was read.", {
          currentSha: current.sha,
        });
      }

      if (shared(notePath)) {
        const before = frontmatter(decodeFileContent(current)).id;
        const after = frontmatter(input.content).id;
        if (
          visibility(decodeFileContent(current)) !== visibility(input.content)
        )
          return fail(
            "PUBLICATION_REQUIRED",
            "公開範囲の変更にはset_publication_visibilityを使用してください。",
          );
        if (!before || before !== after) {
          return fail(
            "ID_IMMUTABLE",
            "Shared doc_id must be preserved. Use publication tools for registration.",
          );
        }
      }

      const message =
        input.commitMessage?.trim() || `MCP: update ${vault}/${notePath}`;
      try {
        const updated = await this.putFile({
          path: repoPath,
          content: input.content,
          message,
          sha: current.sha,
        });
        return ok({
          vault,
          path: notePath,
          sha: updated.content.sha,
          commitSha: updated.commit.sha,
          htmlUrl: updated.content.html_url,
        });
      } catch (error) {
        if (error instanceof GitHubApiError && error.status === 409) {
          const latest = await this.getFile(repoPath).catch(() => null);
          return fail("CONFLICT", "The note changed after it was read.", {
            currentSha: latest?.sha ?? current.sha,
          });
        }
        throw error;
      }
    } catch (error) {
      return this.mapError(error);
    }
  }

  async appendNote(input: {
    vault: string;
    path: string;
    content: string;
    expectedSha?: string;
    commitMessage?: string;
  }): Promise<ToolResult> {
    if (!input.expectedSha?.trim())
      return fail(
        "EXPECTED_SHA_REQUIRED",
        "最新のread_noteで取得したexpectedShaが必要です。",
        { mutationOutcome: "not_attempted" },
      );
    try {
      const vault = validateVaultName(input.vault);
      const notePath = normalizeNotePath(input.path);
      const repoPath = toRepoPath(vault, notePath);
      await this.assertVaultExists(vault);
      const current = await this.getFile(repoPath);
      if (!current) {
        return fail("NOT_FOUND", `Note not found: ${vault}/${notePath}`);
      }

      if (input.expectedSha && input.expectedSha !== current.sha) {
        return fail("CONFLICT", "The note changed after it was read.", {
          currentSha: current.sha,
        });
      }

      const existingContent = decodeFileContent(current);
      const separator =
        existingContent.length === 0 || existingContent.endsWith("\n")
          ? ""
          : "\n";
      const nextContent = `${existingContent}${separator}${input.content}`;
      if (shared(notePath)) {
        if (visibility(existingContent) !== visibility(nextContent))
          return fail(
            "PUBLICATION_REQUIRED",
            "公開範囲の変更にはset_publication_visibilityを使用してください。",
          );
        const before = frontmatter(existingContent).id;
        if (!before || before !== frontmatter(nextContent).id) {
          return fail("ID_IMMUTABLE", "Shared doc_id must be preserved.");
        }
      }
      const message =
        input.commitMessage?.trim() || `MCP: append ${vault}/${notePath}`;

      const latest = current;
      try {
        const updated = await this.putFile({
          path: repoPath,
          content: nextContent,
          message,
          sha: latest.sha,
        });
        return ok({
          vault,
          path: notePath,
          sha: updated.content.sha,
          commitSha: updated.commit.sha,
          htmlUrl: updated.content.html_url,
        });
      } catch (error) {
        if (error instanceof GitHubApiError && error.status === 409) {
          const again = await this.getFile(repoPath).catch(() => null);
          return fail("CONFLICT", "The note changed after it was read.", {
            currentSha: again?.sha ?? latest.sha,
          });
        }
        throw error;
      }
    } catch (error) {
      return this.mapError(error);
    }
  }

  async deleteNote(input: {
    vault: string;
    path: string;
    expectedSha?: string;
    commitMessage?: string;
  }): Promise<ToolResult> {
    if (!input.expectedSha?.trim())
      return fail(
        "EXPECTED_SHA_REQUIRED",
        "最新のread_noteで取得したexpectedShaが必要です。",
        { mutationOutcome: "not_attempted" },
      );
    try {
      const vault = validateVaultName(input.vault);
      const path = normalizeNotePath(input.path);
      const repoPath = toRepoPath(vault, path);
      await this.assertVaultExists(vault);
      if (shared(path)) {
        return fail(
          "PUBLICATION_REQUIRED",
          "Use unpublish_note to preserve the source and retire its ID.",
        );
      }
      const current = await this.getFile(repoPath);
      if (!current) return fail("NOT_FOUND", `Note not found: ${repoPath}`);
      if (input.expectedSha && input.expectedSha !== current.sha) {
        return fail("CONFLICT", "The note changed after it was read.", {
          currentSha: current.sha,
        });
      }
      this.context.assertCapacity(5);
      const marker = `Obsidian-Operation: ${crypto.randomUUID()}`;
      let commitSha: string;
      try {
        const { data } = await this.request<{ commit: { sha: string } }>(
          `/contents/${encodeURIComponent(repoPath).replace(/%2F/g, "/")}`,
          {
            method: "DELETE",
            body: JSON.stringify({
              branch: this.config.branch,
              sha: current.sha,
              message: `${input.commitMessage?.trim() || `MCP: delete ${repoPath}`}\n\n${marker}`,
            }),
          },
        );
        if (typeof data?.commit?.sha !== "string")
          throw new GitHubApiError(
            200,
            "",
            "GitHubの削除応答を確認できません。",
            "GITHUB_INVALID_RESPONSE",
            undefined,
            true,
          );
        commitSha = data.commit.sha;
      } catch (error) {
        if (!(error instanceof GitHubApiError) || !error.outcomeUnknown)
          throw error;
        try {
          const file = await this.getFile(repoPath),
            commit = await this.latestCommitForPath(repoPath, true);
          if (file || !commit?.message.split("\n").includes(marker))
            throw error;
          commitSha = commit.sha;
        } catch {
          throw new GitHubApiError(
            error.status,
            "",
            error.message,
            "OUTCOME_UNKNOWN",
            error.retryAfter,
            true,
          );
        }
      }
      return ok({ vault, path, deleted: true, sha: current.sha, commitSha });
    } catch (error) {
      return this.mapError(error);
    }
  }

  async moveNote(input: {
    vault: string;
    path: string;
    destinationPath: string;
    destinationVault?: string;
    expectedSha?: string;
    commitMessage?: string;
  }): Promise<ToolResult> {
    if (!input.expectedSha?.trim())
      return fail(
        "EXPECTED_SHA_REQUIRED",
        "最新のread_noteで取得したexpectedShaが必要です。",
        { mutationOutcome: "not_attempted" },
      );
    try {
      const vault = validateVaultName(input.vault);
      const path = normalizeNotePath(input.path);
      const destinationVault = validateVaultName(
        input.destinationVault ?? vault,
      );
      const destinationPath = normalizeNotePath(input.destinationPath);
      if (shared(path) || shared(destinationPath)) {
        return fail(
          "PUBLICATION_REQUIRED",
          "Use publication tools for shared-note moves.",
        );
      }
      const source = toRepoPath(vault, path);
      const destination = toRepoPath(destinationVault, destinationPath);
      if (source === destination)
        return fail("INVALID_PATH", "Source and destination must differ.");

      // All checks use one immutable snapshot; publish both changes together.
      const branch = encodeURIComponent(this.config.branch).replace(
        /%2F/g,
        "/",
      );
      const { data: ref } = await this.request<{ object: { sha: string } }>(
        `/git/ref/heads/${branch}`,
      );
      const head = ref.object.sha;
      const { data: commit } = await this.request<{ tree: { sha: string } }>(
        `/git/commits/${head}`,
      );
      const { data: tree } = await this.request<GitTreeResponse>(
        `/git/trees/${commit.tree.sha}?recursive=1`,
      );
      if (tree.truncated)
        return fail(
          "TREE_TRUNCATED",
          "Cannot safely move a note with an incomplete repository tree.",
        );
      const entries = new Map(tree.tree.map((entry) => [entry.path, entry]));
      for (const name of new Set([vault, destinationVault])) {
        if (entries.get(name)?.type !== "tree")
          return fail("INVALID_VAULT", `Vault not found: ${name}`);
      }
      const current = entries.get(source);
      if (!current || current.type !== "blob")
        return fail("NOT_FOUND", `Note not found: ${source}`);
      if (
        !current.sha ||
        (current.mode !== "100644" && current.mode !== "100755")
      ) {
        return fail(
          "INVALID_PATH",
          "Only regular Markdown files can be moved.",
        );
      }
      if (input.expectedSha && input.expectedSha !== current.sha) {
        return fail("CONFLICT", "The note changed after it was read.", {
          currentSha: current.sha,
        });
      }
      if (entries.has(destination))
        return fail(
          "ALREADY_EXISTS",
          `Destination already exists: ${destination}`,
        );
      const parts = destination.split("/");
      for (let i = 1; i < parts.length; i += 1) {
        const parent = entries.get(parts.slice(0, i).join("/"));
        if (parent && parent.type !== "tree")
          return fail(
            "NOT_A_DIRECTORY",
            "Destination parent is not a directory.",
          );
      }
      this.context.assertCapacity(6);
      const { data: nextTree } = await this.request<{ sha: string }>(
        "/git/trees",
        {
          method: "POST",
          body: JSON.stringify({
            base_tree: commit.tree.sha,
            tree: [
              { path: source, mode: current.mode, type: "blob", sha: null },
              {
                path: destination,
                mode: current.mode,
                type: "blob",
                sha: current.sha,
              },
            ],
          }),
        },
      );
      const { data: nextCommit } = await this.request<{ sha: string }>(
        "/git/commits",
        {
          method: "POST",
          body: JSON.stringify({
            message:
              input.commitMessage?.trim() ||
              `MCP: move ${source} to ${destination}`,
            tree: nextTree.sha,
            parents: [head],
          }),
        },
      );
      try {
        await this.request(`/git/refs/heads/${branch}`, {
          method: "PATCH",
          body: JSON.stringify({ sha: nextCommit.sha, force: false }),
        });
      } catch (error) {
        if (error instanceof GitHubApiError && error.outcomeUnknown) {
          try {
            const { data: latest } = await this.request<{
              object: { sha: string };
            }>(`/git/ref/heads/${branch}`);
            let confirmed = latest.object.sha === nextCommit.sha;
            if (!confirmed) {
              const { data: comparison } = await this.request<{
                merge_base_commit: { sha: string };
              }>(`/compare/${nextCommit.sha}...${latest.object.sha}`);
              confirmed = comparison.merge_base_commit.sha === nextCommit.sha;
            }
            if (confirmed)
              return ok({
                vault,
                path,
                destinationVault,
                destinationPath,
                sha: current.sha,
                commitSha: nextCommit.sha,
              });
          } catch {
            /* Result remains unknown; do not send another PATCH. */
          }
        }
        // GitHub uses 422 for a rejected non-fast-forward ref update.
        if (
          error instanceof GitHubApiError &&
          (error.status === 409 || error.status === 422)
        ) {
          return fail(
            "CONFLICT",
            "The branch changed or rejected the move. Read the note again before retrying.",
          );
        }
        throw error;
      }
      return ok({
        vault,
        path,
        destinationVault,
        destinationPath,
        sha: current.sha,
        commitSha: nextCommit.sha,
      });
    } catch (error) {
      return this.mapError(error);
    }
  }

  private async assertVaultExists(vault: string): Promise<void> {
    try {
      // GitHub Contents API returns an array for directories, a single object for files.
      const { data } = await this.request<
        GitHubContentEntry | GitHubContentEntry[]
      >(
        `/contents/${encodeURIComponent(vault)}?ref=${encodeURIComponent(this.config.branch)}`,
      );
      const isDirectory =
        Array.isArray(data) ||
        (!!data && !Array.isArray(data) && data.type === "dir");
      if (!isDirectory) {
        throw new PathValidationError(
          "INVALID_VAULT",
          `Vault not found: ${vault}`,
        );
      }
    } catch (error) {
      if (error instanceof GitHubApiError && error.status === 404) {
        throw new PathValidationError(
          "INVALID_VAULT",
          `Vault not found: ${vault}`,
        );
      }
      throw error;
    }
  }

  private async getFile(
    repoPath: string,
    ref = this.config.branch,
  ): Promise<GitHubContentFile | null> {
    try {
      const { data } = await this.request<GitHubContentFile>(
        `/contents/${encodeURIComponent(repoPath).replace(/%2F/g, "/")}?ref=${encodeURIComponent(ref)}`,
      );
      if (!data || data.type !== "file") return null;
      return data;
    } catch (error) {
      if (error instanceof GitHubApiError && error.status === 404) return null;
      throw error;
    }
  }

  private async putFile(input: {
    path: string;
    content: string;
    message: string;
    sha?: string;
  }): Promise<{
    content: { sha: string; html_url?: string };
    commit: { sha: string };
  }> {
    this.context.assertCapacity(5);
    const marker = `Obsidian-Operation: ${crypto.randomUUID()}`;
    const body: Record<string, string> = {
      message: `${input.message}\n\n${marker}`,
      content: encodeBase64Utf8(input.content),
      branch: this.config.branch,
    };
    if (input.sha) body.sha = input.sha;

    try {
      const { data } = await this.request<{
        content: { sha: string; html_url?: string };
        commit: { sha: string };
      }>(`/contents/${encodeURIComponent(input.path).replace(/%2F/g, "/")}`, {
        method: "PUT",
        body: JSON.stringify(body),
      });
      if (
        typeof data?.content?.sha !== "string" ||
        typeof data?.commit?.sha !== "string"
      )
        throw new GitHubApiError(
          200,
          "",
          "GitHubの更新応答を確認できません。",
          "GITHUB_INVALID_RESPONSE",
          undefined,
          true,
        );
      return data;
    } catch (error) {
      if (!(error instanceof GitHubApiError) || !error.outcomeUnknown)
        throw error;
      try {
        const file = await this.getFile(input.path);
        const commit = await this.latestCommitForPath(input.path, true);
        const expected = createHash("sha1")
          .update(`blob ${Buffer.byteLength(input.content)}\0`)
          .update(input.content)
          .digest("hex");
        if (
          file?.sha === expected &&
          commit?.message.split("\n").includes(marker)
        )
          return {
            content: { sha: file.sha, html_url: file.html_url },
            commit: { sha: commit.sha },
          };
      } catch {
        /* Preserve uncertainty; never resubmit a mutation. */
      }
      throw new GitHubApiError(
        error.status,
        "",
        error.message,
        "OUTCOME_UNKNOWN",
        error.retryAfter,
        true,
      );
    }
  }

  private async latestCommitForPath(
    repoPath: string,
    required = false,
    ref = this.config.branch,
  ): Promise<CommitInfo | null> {
    try {
      const { data } = await this.request<
        Array<{ sha: string; commit: Omit<CommitInfo, "sha"> }>
      >(
        `/commits?path=${encodeURIComponent(repoPath)}&sha=${encodeURIComponent(ref)}&per_page=1`,
      );
      const latest = Array.isArray(data) ? data[0] : undefined;
      return latest?.commit ? { sha: latest.sha, ...latest.commit } : null;
    } catch (error) {
      if (required) throw error;
      return null;
    }
  }

  private async listMarkdownViaTree(
    prefix: string,
  ): Promise<Array<{ path: string; sha?: string; size?: number }>> {
    const { data } = await this.request<{ commit: { sha: string } }>(
      `/branches/${encodeURIComponent(this.config.branch)}`,
    );
    const treeSha = data.commit.sha;
    const { data: tree } = await this.request<GitTreeResponse>(
      `/git/trees/${treeSha}?recursive=1`,
    );
    if (tree.truncated) {
      throw new GitHubApiError(
        0,
        "",
        "不完全なGit treeでは一覧を確定できません。",
        "TREE_TRUNCATED",
      );
    }
    const vault = prefix.split("/")[0] ?? "";
    return tree.tree
      .filter(
        (entry) =>
          entry.type === "blob" &&
          typeof entry.path === "string" &&
          entry.path.startsWith(`${prefix}/`) &&
          entry.path.toLowerCase().endsWith(".md"),
      )
      .map((entry) => ({
        path: (entry.path as string).slice(vault.length + 1),
        sha: entry.sha,
        size: entry.size,
      }))
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  private async tryCodeSearch(
    query: string,
    vault: string | undefined,
    limit: number,
  ): Promise<Array<{
    vault: string;
    path: string;
    name: string;
    htmlUrl?: string;
    score?: number;
  }> | null> {
    const qParts = [
      query,
      `repo:${this.config.owner}/${this.config.repo}`,
      "extension:md",
    ];
    if (vault) qParts.push(`path:${vault}`);

    const url = `https://api.github.com/search/code?q=${encodeURIComponent(qParts.join(" "))}&per_page=${limit}`;
    try {
      const { data } = await this.request<{
        items?: Array<{
          name: string;
          path: string;
          html_url?: string;
          score?: number;
        }>;
      }>(url);
      const items = data.items ?? [];
      return items
        .map((item) => {
          const slash = item.path.indexOf("/");
          if (slash <= 0) return null;
          const itemVault = item.path.slice(0, slash);
          if (!isVaultDirectoryName(itemVault)) return null;
          if (vault && itemVault !== vault) return null;
          try {
            normalizeNotePath(item.path.slice(slash + 1));
          } catch {
            return null;
          }
          return {
            vault: itemVault,
            path: item.path.slice(slash + 1),
            name: item.name,
            htmlUrl: item.html_url,
            score: item.score,
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);
    } catch (error) {
      if (error instanceof GitHubApiError) {
        if (
          [401, 403, 404, 422].includes(error.status) &&
          !["GITHUB_RATE_LIMITED", "GITHUB_AUTH_FAILED"].includes(error.code)
        )
          return null;
        throw error;
      }
      throw error;
    }
  }

  private mapError(error: unknown): ToolResult {
    if (error instanceof PublicationError)
      return fail(error.code, error.message);
    if (error instanceof PathValidationError) {
      return fail(error.code, error.message);
    }
    if (error instanceof GitHubTransportError)
      return fail(error.code, error.message, {
        requestId: this.context.requestId,
        retryAfter: error.retryAfter,
        retryable: error.retryable,
        mutationOutcome: "not_attempted",
      });
    if (error instanceof GitHubApiError) {
      const code = error.outcomeUnknown
        ? "OUTCOME_UNKNOWN"
        : error.status === 409
          ? "CONFLICT"
          : error.code;
      return fail(
        code,
        error.outcomeUnknown
          ? "更新の成否を確認できません。expectedShaを変更せず状態を確認してください。"
          : error.message,
        {
          requestId: this.context.requestId,
          httpStatus: error.status,
          retryAfter: error.retryAfter,
          mutationOutcome: error.outcomeUnknown ? "unknown" : undefined,
        },
      );
    }
    console.error("github_api_failure", {
      requestId: this.context.requestId,
      code: "INTERNAL",
    });
    return fail("INTERNAL", "GitHub応答を確認できません。", {
      requestId: this.context.requestId,
    });
  }
}

function decodeFileContent(file: GitHubContentFile): string {
  const encoding = file.encoding ?? "base64";
  if (encoding !== "base64") {
    throw new GitHubApiError(
      0,
      "",
      `Unsupported content encoding: ${encoding}`,
    );
  }
  if (file.content === undefined && file.size > 0)
    throw new GitHubApiError(
      0,
      "",
      "GitHub did not return the note content (file may exceed the Contents API limit).",
    );
  return decodeBase64Utf8((file.content ?? "").replace(/\n/g, ""));
}

function encodeBase64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function decodeBase64Utf8(b64: string): string {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}
