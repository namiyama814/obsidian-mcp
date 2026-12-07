import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { READ_SCOPE, WRITE_SCOPE } from "../../shared/src/scopes.ts";
import {
  fail,
  jsonToolResult,
  type ToolResult,
} from "../../shared/src/response.ts";
import type { PublicationService } from "./publication/service.ts";
import type { GitHubObsidianClient } from "./github/client.ts";

type AuthInfoLike = {
  scopes?: string[];
};

type ToolExtra = {
  http?: { authInfo?: AuthInfoLike };
};

function hasScope(extra: ToolExtra | undefined, scope: string): boolean {
  const scopes = extra?.http?.authInfo?.scopes ?? [];
  return scopes.includes(scope);
}

function scopeDenied(
  missing: string[],
  resourceMetadataUrl: string,
): ReturnType<typeof jsonToolResult> {
  const result = fail(
    "INSUFFICIENT_SCOPE",
    `Missing required OAuth scope(s): ${missing.join(", ")}`,
  );
  return {
    ...jsonToolResult(result),
    // OpenAI Custom MCP: trigger step-up / re-auth UI
    _meta: {
      "mcp/www_authenticate": [
        `Bearer resource_metadata="${resourceMetadataUrl}", error="insufficient_scope", error_description="Missing scope ${missing.join(" ")}", scope="${missing.join(" ")}"`,
      ],
    },
  } as ReturnType<typeof jsonToolResult> & {
    _meta: Record<string, unknown>;
  };
}

function logToolCall(name: string, args: Record<string, unknown>): void {
  // Only a fixed tool label; paths, identities and arguments stay out of logs.
  console.log("mcp_tool_call", { tool: name });
}

export type PublicationApi = Pick<PublicationService,
  "prepare" | "publish" | "status" | "unpublish" | "trigger" | "setVisibility">;

export type CreateObsidianMcpServerOptions = {
  client: GitHubObsidianClient;
  resourceMetadataUrl: string;
  publication?: PublicationApi;
};

export function createObsidianMcpServer(
  options: CreateObsidianMcpServerOptions,
): McpServer {
  const { client, resourceMetadataUrl } = options;
  const server = new McpServer({
    name: "obsidian-mcp",
    version: "1.0.0",
  });

  const requireRead = (extra: ToolExtra | undefined) => {
    if (!hasScope(extra, READ_SCOPE)) {
      return scopeDenied([READ_SCOPE], resourceMetadataUrl);
    }
    return null;
  };

  const requireWrite = (extra: ToolExtra | undefined) => {
    const missing = [READ_SCOPE, WRITE_SCOPE].filter(
      (s) => !hasScope(extra, s),
    );
    if (missing.length > 0) {
      return scopeDenied(
        missing.length === 2 ? [READ_SCOPE, WRITE_SCOPE] : missing,
        resourceMetadataUrl,
      );
    }
    return null;
  };

  const run = async (
    name: string,
    args: Record<string, unknown>,
    extra: ToolExtra | undefined,
    needed: "read" | "write",
    fn: () => Promise<ToolResult>,
  ) => {
    logToolCall(name, args);
    const denied = needed === "read" ? requireRead(extra) : requireWrite(extra);
    if (denied) return denied;
    const result = await fn();
    console.log("mcp_tool_complete", {
      tool: name,
      ...client.context.diagnostics(),
      ok: result.ok,
      code: result.ok ? undefined : result.error,
      mutationOutcome: result.ok
        ? needed === "write" &&
          (typeof result.commitSha === "string" ||
            (typeof result.registration === "string" &&
              typeof result.sourceCommit === "string"))
          ? "succeeded"
          : "not_attempted"
        : result.mutationOutcome,
      synchronization:
        result.ok &&
        typeof result.synchronization === "object" &&
        result.synchronization !== null &&
        "started" in result.synchronization
          ? result.synchronization.started
          : undefined,
    });
    return jsonToolResult({ ...result, requestId: client.context.requestId });
  };

  server.registerTool(
    "list_vaults",
    {
      title: "List Obsidian vaults",
      description:
        "READ-ONLY. List top-level Obsidian vault directories in the connected GitHub repository. Does not include .obsidian or other hidden directories. Requires OAuth scope obsidian.read.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        securitySchemes: [{ type: "oauth2", scopes: [READ_SCOPE] }],
      },
    },
    async (_args, extra) =>
      run("list_vaults", {}, extra as ToolExtra, "read", () =>
        client.listVaults(),
      ),
  );

  server.registerTool(
    "list_notes",
    {
      title: "List notes in a vault",
      description:
        "READ-ONLY. List Markdown (.md) notes inside a vault. Optional path limits listing to a subdirectory. recursive defaults to true. Requires OAuth scope obsidian.read.",
      inputSchema: z.object({
        vault: z
          .string()
          .describe('Vault name (top-level directory), e.g. "main"'),
        path: z
          .string()
          .optional()
          .describe("Optional subdirectory inside the vault"),
        recursive: z
          .boolean()
          .optional()
          .describe("If true (default), list notes recursively"),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        securitySchemes: [{ type: "oauth2", scopes: [READ_SCOPE] }],
      },
    },
    async (args, extra) =>
      run("list_notes", args, extra as ToolExtra, "read", () =>
        client.listNotes(args),
      ),
  );

  server.registerTool(
    "read_note",
    {
      title: "Read a Markdown note",
      description:
        "READ-ONLY. Read one Markdown note from a vault. Returns content, sha (needed for safe updates), and last commit metadata when available. Requires OAuth scope obsidian.read. Always pass the returned sha as expectedSha when updating or appending.",
      inputSchema: z.object({
        vault: z.string().describe('Vault name, e.g. "main"'),
        path: z
          .string()
          .describe('Note path inside the vault, e.g. "Projects/test.md"'),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        securitySchemes: [{ type: "oauth2", scopes: [READ_SCOPE] }],
      },
    },
    async (args, extra) =>
      run("read_note", args, extra as ToolExtra, "read", () =>
        client.readNote(args),
      ),
  );

  server.registerTool(
    "search_notes",
    {
      title: "Search Markdown notes",
      description:
        "READ-ONLY. Search Markdown note filenames and bodies. Returns matched snippets and one-based line numbers. Supports Japanese queries. Optional folder, tags (all required), and inclusive Git commit date filters use a bounded scan. Continue with nextScanOffset and scanHead when truncated. Optionally limit to one vault. Uses GitHub Code Search when available, otherwise a bounded tree scan (not unbounded full-repo download). Requires OAuth scope obsidian.read.",
      inputSchema: z.object({
        query: z
          .string()
          .min(1)
          .describe("Literal search text (Japanese or English)"),
        folder: z
          .string()
          .optional()
          .describe("Vault-relative folder, includes descendants"),
        tags: z
          .array(z.string().min(1))
          .max(20)
          .optional()
          .describe(
            "All tags must match; inline and frontmatter tags, optional # prefix",
          ),
        updatedAfter: z.iso
          .datetime({ offset: true })
          .optional()
          .describe(
            "Inclusive Git commit timestamp lower bound (ISO 8601 with timezone)",
          ),
        updatedBefore: z.iso
          .datetime({ offset: true })
          .optional()
          .describe(
            "Inclusive Git commit timestamp upper bound (ISO 8601 with timezone)",
          ),
        scanHead: z
          .string()
          .regex(/^[a-f0-9]{40}$/)
          .optional()
          .describe(
            "Commit SHA returned with the previous scan; preserve it when continuing",
          ),
        scanOffset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Continue bounded tree scan with previous nextScanOffset"),
        vault: z
          .string()
          .optional()
          .describe("Optional vault to restrict the search"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("Max results (default 20, max 50)"),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        securitySchemes: [{ type: "oauth2", scopes: [READ_SCOPE] }],
      },
    },
    async (args, extra) =>
      run("search_notes", args, extra as ToolExtra, "read", () =>
        client.searchNotes(args),
      ),
  );

  server.registerTool(
    "read_notes",
    {
      title: "Read multiple Markdown notes",
      description:
        "READ-ONLY. Read 1 to 20 notes, including content, SHA and commit metadata. Results preserve request order and individual errors. Requires obsidian.read.",
      inputSchema: z.object({
        notes: z
          .array(z.object({ vault: z.string(), path: z.string() }))
          .min(1)
          .max(20),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: [READ_SCOPE] }] },
    },
    async (args, extra) =>
      run("read_notes", args, extra as ToolExtra, "read", () =>
        client.readNotes(args),
      ),
  );

  server.registerTool(
    "get_backlinks",
    {
      title: "Find incoming links to a note",
      description:
        "READ-ONLY. Find wikilinks and inline Markdown links (including embeds) to a note within its vault. Returns snippets and line numbers. Ignores fenced/inline code and ambiguous basename links. Scans within the request communication budget; continue with nextScanOffset when truncated. Requires obsidian.read.",
      inputSchema: z.object({
        vault: z.string(),
        path: z.string(),
        limit: z.number().int().min(1).max(50).optional(),
        scanOffset: z.number().int().min(0).optional(),
        scanHead: z
          .string()
          .regex(/^[a-f0-9]{40}$/)
          .optional()
          .describe(
            "Commit SHA returned with the previous scan; preserve it when continuing",
          ),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: [READ_SCOPE] }] },
    },
    async (args, extra) =>
      run("get_backlinks", args, extra as ToolExtra, "read", () =>
        client.getBacklinks(args),
      ),
  );

  server.registerTool(
    "update_note_section",
    {
      title: "Replace a heading section",
      description:
        "WRITE. Replace the body beneath an ATX (#) or Setext heading, including subsections, until the next heading at the same or higher level. Keeps the selected heading. Exact heading title without #; occurrence resolves duplicates. Requires expectedSha from read_note, obsidian.read and obsidian.write.",
      inputSchema: z.object({
        vault: z.string(),
        path: z.string(),
        heading: z.string().min(1),
        content: z.string(),
        expectedSha: z.string().min(1),
        occurrence: z.number().int().min(1).optional(),
        commitMessage: z.string().optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        securitySchemes: [
          { type: "oauth2", scopes: [READ_SCOPE, WRITE_SCOPE] },
        ],
      },
    },
    async (args, extra) =>
      run("update_note_section", args, extra as ToolExtra, "write", () =>
        client.updateNoteSection(args),
      ),
  );

  server.registerTool(
    "create_note",
    {
      title: "Create a Markdown note",
      description:
        "WRITE. Create a new Markdown (.md) note in a vault via GitHub commit on the configured branch. Fails with ALREADY_EXISTS if the path already exists (never overwrites). Requires OAuth scope obsidian.write. Prefer update_note or append_note for existing files.",
      inputSchema: z.object({
        vault: z.string().describe('Vault name, e.g. "main"'),
        path: z
          .string()
          .describe('New note path ending in .md, e.g. "Inbox/idea.md"'),
        content: z.string().describe("Full Markdown content for the new note"),
        commitMessage: z
          .string()
          .optional()
          .describe("Optional Git commit message"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        securitySchemes: [{ type: "oauth2", scopes: [WRITE_SCOPE] }],
      },
    },
    async (args, extra) =>
      run("create_note", args, extra as ToolExtra, "write", () =>
        client.createNote(args),
      ),
  );

  server.registerTool(
    "update_note",
    {
      title: "Update a Markdown note",
      description:
        "WRITE. Replace the full content of an existing Markdown note. Pass expectedSha from the latest read_note to prevent overwriting concurrent edits; mismatches return CONFLICT. Requires OAuth scope obsidian.write. Does not create new files.",
      inputSchema: z.object({
        vault: z.string().describe('Vault name, e.g. "main"'),
        path: z.string().describe("Existing note path ending in .md"),
        content: z.string().describe("Full replacement Markdown content"),
        expectedSha: z
          .string()
          .min(1)
          .describe("SHA from read_note; required for safe concurrent edits"),
        commitMessage: z
          .string()
          .optional()
          .describe("Optional Git commit message"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        securitySchemes: [{ type: "oauth2", scopes: [WRITE_SCOPE] }],
      },
    },
    async (args, extra) =>
      run("update_note", args, extra as ToolExtra, "write", () =>
        client.updateNote(args),
      ),
  );

  server.registerTool(
    "append_note",
    {
      title: "Append to a Markdown note",
      description:
        "WRITE. Append text to the end of an existing Markdown note. Commits conditionally using the observed SHA. Requires expectedSha from the latest read_note. Requires OAuth scope obsidian.write.",
      inputSchema: z.object({
        vault: z.string().describe('Vault name, e.g. "main"'),
        path: z.string().describe("Existing note path ending in .md"),
        content: z.string().describe("Text to append to the end of the note"),
        expectedSha: z
          .string()
          .min(1)
          .describe("SHA from the latest read_note"),
        commitMessage: z
          .string()
          .optional()
          .describe("Optional Git commit message"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        securitySchemes: [{ type: "oauth2", scopes: [WRITE_SCOPE] }],
      },
    },
    async (args, extra) =>
      run("append_note", args, extra as ToolExtra, "write", () =>
        client.appendNote(args),
      ),
  );

  server.registerTool(
    "move_note",
    {
      title: "Move or rename a Markdown note",
      description:
        "WRITE. Atomically move or rename an existing Markdown note, optionally to another existing vault. Never overwrites a destination. Pass expectedSha from read_note to detect stale content. Does not rewrite links in other notes. Requires obsidian.read and obsidian.write.",
      inputSchema: z.object({
        vault: z.string().describe("Source vault name"),
        path: z.string().describe("Source note path ending in .md"),
        destinationPath: z
          .string()
          .describe("Destination vault-relative path ending in .md"),
        destinationVault: z
          .string()
          .optional()
          .describe("Destination vault; defaults to source vault"),
        expectedSha: z
          .string()
          .min(1)
          .describe("SHA from the latest read_note"),
        commitMessage: z
          .string()
          .optional()
          .describe("Optional Git commit message"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        securitySchemes: [
          { type: "oauth2", scopes: [READ_SCOPE, WRITE_SCOPE] },
        ],
      },
    },
    async (args, extra) =>
      run("move_note", args, extra as ToolExtra, "write", () =>
        client.moveNote(args),
      ),
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete a Markdown note",
      description:
        "WRITE. Delete an existing Markdown note from the repository in a Git commit. Pass expectedSha from read_note to detect stale content; the current SHA is always checked by GitHub when deleting. Requires obsidian.read and obsidian.write.",
      inputSchema: z.object({
        vault: z.string().describe("Vault name"),
        path: z.string().describe("Existing note path ending in .md"),
        expectedSha: z
          .string()
          .min(1)
          .describe("SHA from the latest read_note"),
        commitMessage: z
          .string()
          .optional()
          .describe("Optional Git commit message"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        securitySchemes: [
          { type: "oauth2", scopes: [READ_SCOPE, WRITE_SCOPE] },
        ],
      },
    },
    async (args, extra) =>
      run("delete_note", args, extra as ToolExtra, "write", () =>
        client.deleteNote(args),
      ),
  );

  const publication = options.publication;
  const unavailable = async () =>
    fail(
      "PUBLICATION_NOT_CONFIGURED",
      "Publication service is not configured.",
    );
  const publicationTools = [
    {
      name: "prepare_publication",
      writing: false,
      description:
        "READ-ONLY. Prepare publication without modifying the source. Shared notes default to Access-authenticated @zuikaku.biz readers; public:true exposes them without login. Return blockers and a signed plan; do not automatically publish non-shared references. Request approval for each listed private attachment before publish_note.",
      schema: z.object({
        vault: z.string(),
        path: z.string(),
        destinationPath: z.string().optional(),
        expectedSha: z.string().min(1),
        mode: z.enum(["move", "copy"]),
      }),
      execute: (args: unknown) =>
        publication
          ? publication.prepare(
              args as Parameters<PublicationService["prepare"]>[0],
            )
          : unavailable(),
    },
    {
      name: "publish_note",
      writing: true,
      description:
        "WRITE. Apply the exact confirmed publication plan in one source Git commit, then automatically dispatch officeSystem sync.yml with force:false. Requires explicit publication approval and all private attachment approvals. Report registration and synchronization separately; dispatch acceptance is not production deployment success. Retry with the SAME planToken after an uncertain response; accepted or uncertain dispatches never repeat; replay may recover sync that was never attempted.",
      schema: z.object({
        planToken: z.string().min(1),
        confirm: z.literal(true),
        approvedAttachments: z.array(z.string()).default([]),
      }),
      execute: (args: unknown) =>
        publication
          ? publication.publish(
              args as Parameters<PublicationService["publish"]>[0],
            )
          : unavailable(),
    },
    {
      name: "get_publication_status",
      writing: false,
      description:
        "READ-ONLY. Determine per-document status from deploy-state and immutable source content. An unauthenticated Access redirect does not prove deployment. Return uncertainty when evidence is missing.",
      schema: z
        .object({
          vault: z.string(),
          path: z.string().optional(),
          doc_id: z.string().optional(),
        })
        .refine(
          (a) => !!a.path !== !!a.doc_id,
          "Provide exactly one of path or doc_id",
        ),
      execute: (args: unknown) =>
        publication
          ? publication.status(
              args as Parameters<PublicationService["status"]>[0],
            )
          : unavailable(),
    },
    {
      name: "unpublish_note",
      writing: true,
      description:
        "WRITE. First call prepares a stop plan without mutation. After confirmation call with planToken and confirm:true. Preserve source outside shared folder and retire ID atomically, then automatically dispatch officeSystem sync.yml with force:false. Stop on broken public incoming links. Previous production content remains until successful sync. Accepted or uncertain dispatches never repeat; replay may recover sync that was never attempted.",
      schema: z
        .object({
          vault: z.string().optional(),
          path: z.string().optional(),
          destinationPath: z.string().optional(),
          expectedSha: z.string().min(1).optional(),
          planToken: z.string().min(1).optional(),
          confirm: z.literal(true).optional(),
        })
        .refine(
          (a) =>
            a.planToken
              ? a.confirm === true &&
                !a.vault &&
                !a.path &&
                !a.destinationPath &&
                !a.expectedSha
              : !!a.vault &&
                !!a.path &&
                !!a.destinationPath &&
                !!a.expectedSha &&
                a.confirm === undefined,
          "Provide a stop plan input, or only planToken and confirm:true",
        ),
      execute: (args: unknown) =>
        publication
          ? publication.unpublish(
              args as Parameters<PublicationService["unpublish"]>[0],
            )
          : unavailable(),
    },
    {
      name: "set_publication_visibility",
      writing: true,
      description:
        "WRITE. Set a registered document's visibility to public (anyone without login) or internal (Access-authenticated @zuikaku.biz). First call with vault, path, expectedSha and visibility prepares a read-only signed plan listing attachments and linked documents. After explicit approval of the audience and every listed attachment requiring approval, call with only planToken, confirm:true and approvedAttachments. Preserve document ID, URL and body. Apply atomically and automatically dispatch sync; report source change separately from deployment. Internalizing a document does not hide attachments referenced by other public documents. Retry the SAME planToken after an uncertain response; accepted or uncertain dispatches never repeat; replay may recover sync that was never attempted.",
      schema: z
        .strictObject({
          vault: z.string().optional(),
          path: z.string().optional(),
          expectedSha: z.string().min(1).optional(),
          visibility: z.enum(["public", "internal"]).optional(),
          planToken: z.string().min(1).optional(),
          confirm: z.literal(true).optional(),
          approvedAttachments: z.array(z.string()).optional(),
        })
        .refine(
          (a) =>
            a.planToken
              ? a.confirm === true &&
                a.vault === undefined &&
                a.path === undefined &&
                a.expectedSha === undefined &&
                a.visibility === undefined
              : !!a.vault &&
                !!a.path &&
                !!a.expectedSha &&
                !!a.visibility &&
                a.confirm === undefined &&
                a.approvedAttachments === undefined,
          "Provide vault, path, expectedSha and visibility, or only planToken, confirm:true and optional approvedAttachments",
        ),
      execute: (args: unknown) =>
        publication
          ? publication.setVisibility(
              args as Parameters<PublicationService["setVisibility"]>[0],
            )
          : unavailable(),
    },
    {
      name: "trigger_publication_sync",
      writing: true,
      description:
        "WRITE. Only on explicit request, dispatch officeSystem sync.yml using a separately configured credential. force defaults false. Report dispatch separately from registration; never retry an uncertain dispatch automatically.",
      schema: z.object({
        expectedSourceCommit: z.string().regex(/^[a-f0-9]{40}$/),
        force: z.boolean().default(false),
      }),
      execute: (args: unknown) =>
        publication
          ? publication.trigger(
              args as Parameters<PublicationService["trigger"]>[0],
            )
          : unavailable(),
    },
  ];
  for (const tool of publicationTools) {
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.schema,
        annotations: {
          readOnlyHint: !tool.writing,
          destructiveHint: tool.writing,
          idempotentHint: tool.name !== "trigger_publication_sync",
          openWorldHint: false,
        },
        _meta: {
          securitySchemes: [
            {
              type: "oauth2",
              scopes: tool.writing ? [READ_SCOPE, WRITE_SCOPE] : [READ_SCOPE],
            },
          ],
        },
      },
      async (args: unknown, extra: unknown) =>
        run(
          tool.name,
          args as Record<string, unknown>,
          extra as ToolExtra,
          tool.writing ? "write" : "read",
          () => tool.execute(args),
        ),
    );
  }

  return server;
}
