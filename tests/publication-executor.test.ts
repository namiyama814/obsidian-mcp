import { expect, it } from "vitest";
import { build } from "esbuild";
import { Miniflare, Response as RuntimeResponse } from "miniflare";
import { FakeGitHub, blobSha } from "./publication-fixture.ts";

it("prepares and applies a move through DO RPC, preserving SHA checks and read-only preparation", async () => {
  const content = "# 架空営業案内\n\n| 料金 | 内容 |\n| --- | --- |\n| 100 | 動画 |\n";
  const fake = new FakeGitHub({
    "main/料金・収益/案内.md": content,
    "main/Research.md": '<a id="営業先01"></a>\ninfo@example.test\n',
  });
  const bundle = (await build({
    stdin: {
      contents: `import { PublicationExecutor } from './mcp-worker/src/publication/executor.ts';
        import { publicationExecutor } from './mcp-worker/src/publication/executor-client.ts';
        export { PublicationExecutor };
        export default { async fetch(request, env) {
          const api = publicationExecutor(env.PUBLICATION_EXECUTOR);
          const {method, input} = await request.json();
          return Response.json(await api[method](input));
        }};`,
      resolveDir: process.cwd(),
    },
    bundle: true, write: false, platform: "neutral", format: "esm",
    target: "es2022", external: ["cloudflare:workers", "node:*"],
  })).outputFiles![0]!.text;
  const mf = new Miniflare({ workers: [{
    config: {
      name: "executor-test", compatibilityDate: "2026-10-06",
      compatibilityFlags: ["nodejs_compat"],
      manifest: { mainModule: "index.js", modulesRoot: process.cwd(),
        modules: { "index.js": { type: "esm", contents: bundle } } },
      exports: { PublicationExecutor: { type: "durable-object", storage: "sqlite" } },
      env: {
        PUBLICATION_EXECUTOR: { type: "durable-object", worker: "executor-test", exportName: "PublicationExecutor" },
        GITHUB_OWNER: { type: "json", value: "dummy" },
        GITHUB_REPO: { type: "json", value: "private" },
        GITHUB_BRANCH: { type: "json", value: "main" },
        GITHUB_REPO_TOKEN: { type: "json", value: "dummy-token" },
        PUBLICATION_PLAN_SECRET: { type: "json", value: "x".repeat(40) },
      },
    },
    dev: { outboundService: { type: "fetcher", handler: async (request) => {
      const response = await fake.fetch(request.url, {
        method: request.method,
        ...(request.method !== "GET" ? { body: await request.text() } : {}),
      });
      return new RuntimeResponse(await response.text(), { status: response.status, headers: { "content-type": "application/json" } });
    } } },
  }] });
  const call = async (method: string, input: unknown) => {
    const response = await mf.dispatchFetch("http://localhost/", {
      method: "POST", body: JSON.stringify({ method, input }),
    });
    expect(response.status).toBe(200);
    return await response.json() as Record<string, unknown>;
  };
  try {
    const input = { vault: "main", path: "料金・収益/案内.md", expectedSha: blobSha(content), mode: "move" };
    const plan = await call("prepare", input);
    expect(plan).toMatchObject({ ok: true, ready: true });
    expect(typeof plan.planToken).toBe("string");
    expect(fake.calls.every(c => c.method === "GET" || c.route === "/graphql")).toBe(true);
    expect(await call("prepare", { ...input, expectedSha: "stale" })).toMatchObject({ ok: false, error: "CONFLICT" });
    expect(await call("publish", { planToken: plan.planToken, confirm: true })).toMatchObject({ ok: true });
    expect(fake.files()["main/料金・収益/案内.md"]).toBeUndefined();
    expect(fake.files()["main/社内共有/案内.md"]).toContain(content);
    expect(await call("publish", { planToken: plan.planToken, confirm: true })).toMatchObject({ ok: true, replayed: true });
  } finally {
    await mf.dispose();
  }
}, 20000);
