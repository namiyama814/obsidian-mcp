import { afterEach, expect, it, vi } from "vitest";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { createObsidianMcpServer } from "../mcp-worker/src/mcp-server.ts";
import { GitHubObsidianClient } from "../mcp-worker/src/github/client.ts";
import { PublicationService } from "../mcp-worker/src/publication/service.ts";
import { FakeGitHub, blobSha } from "./publication-fixture.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
it("lists and executes the two-phase visibility tool through the real MCP HTTP transport", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const id = "ABcdEFghIJkl";
  const path = "社内共有/A.md";
  const content = `---\ndoc_id: ${id}\n---\n# Fabricated document\n`;
  const fake = new FakeGitHub({
    [`main/${path}`]: content,
    "main/.docs-id-registry.json": JSON.stringify({
      version: 1,
      ids: { [id]: { path, retired: false } },
    }),
  });
  fake.install();
  const config = {
    owner: "dummy",
    repo: "private",
    branch: "main",
    token: "dummy",
  };
  let requestId = 0;
  async function rpc(
    method: string,
    params: Record<string, unknown>,
    scopes = ["obsidian.read", "obsidian.write"],
  ) {
    const server = createObsidianMcpServer({
      client: new GitHubObsidianClient(config),
      publication: new PublicationService({
        source: config,
        planSecret: "a-test-only-signing-secret-32-characters",
      }),
      resourceMetadataUrl: "https://dummy.local/metadata",
    });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    try {
      const response = await transport.handleRequest(
        new Request("https://dummy.local/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "MCP-Protocol-Version": "2025-11-25",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: ++requestId,
            method,
            params,
          }),
        }),
        {
          authInfo: {
            token: "verified-test-context",
            clientId: "dummy-test",
            scopes,
          },
        },
      );
      expect(response.status).toBe(200);
      return (await response.json()) as {
        result?: {
          tools?: { name: string; inputSchema: { type: string } }[];
          structuredContent?: Record<string, unknown>;
          isError?: boolean;
        };
        error?: unknown;
      };
    } finally {
      await server.close();
    }
  }
  const listed = await rpc("tools/list", {});
  expect(listed.error).toBeUndefined();
  expect(
    listed.result?.tools?.find((t) => t.name === "set_publication_visibility")
      ?.inputSchema.type,
  ).toBe("object");
  const name = "set_publication_visibility";
  const args = {
    vault: "main",
    path,
    expectedSha: blobSha(content),
    visibility: "public",
  };
  for (const scopes of [[], ["obsidian.read"], ["obsidian.write"]]) {
    const denied = await rpc("tools/call", { name, arguments: args }, scopes);
    expect(denied.result?.structuredContent).toMatchObject({
      ok: false,
      error: "INSUFFICIENT_SCOPE",
    });
  }
  const prepared = await rpc("tools/call", { name, arguments: args });
  expect(prepared.error).toBeUndefined();
  expect(prepared.result?.structuredContent).toMatchObject({
    ok: true,
    ready: true,
    visibility: "public",
  });
  const planToken = prepared.result?.structuredContent?.planToken;
  const mixed = await rpc("tools/call", {
    name,
    arguments: { ...args, planToken, confirm: true },
  });
  expect(mixed.result?.isError).toBe(true);
  const applied = await rpc("tools/call", {
    name,
    arguments: { planToken, confirm: true },
  });
  expect(applied.error).toBeUndefined();
  expect(applied.result?.structuredContent).toMatchObject({
    ok: true,
    visibility: "public",
    doc_id: id,
    synchronization: { started: false, reason: "OFFICE_TOKEN_NOT_CONFIGURED" },
  });
  expect(fake.files()[`main/${path}`]).toContain("public: true");
});
