import { expect, it } from "vitest";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

it("constructs publication requests in real workerd (Node fetch mocks missed unsupported redirect mode)", async () => {
  const repository = (
    await build({
      entryPoints: ["mcp-worker/src/publication/repository.ts"],
      bundle: true,
      write: false,
      platform: "neutral",
      format: "esm",
      target: "es2022",
      external: ["node:crypto"],
    })
  ).outputFiles![0]!.text;
  const script = `import { PublicationRepository } from './repository.js';
    export default { async fetch() {
      const requests = [];
      globalThis.fetch = async (url, init) => {
        // Use workerd's Request validation, not Node's implementation.
        const request = new Request(url, init);
        requests.push({redirect:request.redirect, aborted:request.signal.aborted});
        return Response.json({private:true});
      };
      const repo = new PublicationRepository({owner:'dummy',repo:'private',branch:'main',token:'dummy'});
      await repo.assertPrivate();
      return Response.json(requests);
    }};`;
  const mf = new Miniflare({
    workers: [
      {
        config: {
          name: "publication-runtime-test",
          compatibilityDate: "2026-10-06",
          compatibilityFlags: ["nodejs_compat"],
          manifest: {
            mainModule: "index.js",
            modulesRoot: process.cwd(),
            modules: {
              "index.js": { type: "esm", contents: script },
              "repository.js": { type: "esm", contents: repository },
            },
          },
        },
      },
    ],
  });
  try {
    const response = await mf.dispatchFetch("http://localhost/");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([
      { redirect: "manual", aborted: false },
    ]);
  } finally {
    await mf.dispose();
  }
}, 15000);

it("persists commit-scoped dispatch leases and serializes concurrent claims in workerd", async () => {
  const coordinator = (
    await build({
      entryPoints: ["mcp-worker/src/publication/sync-coordinator.ts"],
      bundle: true,
      write: false,
      platform: "neutral",
      format: "esm",
      target: "es2022",
      external: ["cloudflare:workers"],
    })
  ).outputFiles![0]!.text;
  const script = `import { PublicationSyncCoordinator } from './coordinator.js';
    export { PublicationSyncCoordinator };
    export default { async fetch(request, env) {
      const stub = env.SYNC.getByName('fabricated-source-commit');
      const ids = [crypto.randomUUID(), crypto.randomUUID()];
      const first = await Promise.all(ids.map(id => stub.claim(id)));
      const owner = first.find(x => x.claimed).receipt.attemptId;
      await stub.complete(owner, 'accepted', 42, 'https://github.com/dummy/run/42');
      const replay = await stub.claim(crypto.randomUUID());
      return Response.json({first, replay});
    }};`;
  const mf = new Miniflare({
    workers: [
      {
        config: {
          name: "sync-coordinator-runtime-test",
          compatibilityDate: "2026-10-06",
          compatibilityFlags: ["nodejs_compat"],
          manifest: {
            mainModule: "index.js",
            modulesRoot: process.cwd(),
            modules: {
              "index.js": { type: "esm", contents: script },
              "coordinator.js": { type: "esm", contents: coordinator },
            },
          },
          exports: {
            PublicationSyncCoordinator: {
              type: "durable-object",
              storage: "sqlite",
            },
          },
          env: {
            SYNC: {
              type: "durable-object",
              worker: "sync-coordinator-runtime-test",
              exportName: "PublicationSyncCoordinator",
            },
          },
        },
      },
    ],
  });
  try {
    const response = await mf.dispatchFetch("http://localhost/");
    const result = (await response.json()) as {
      first: { claimed: boolean }[];
      replay: { claimed: boolean; receipt: { status: string; runId: number } };
    };
    expect(response.status).toBe(200);
    expect(result.first.filter((x) => x.claimed)).toHaveLength(1);
    expect(result.replay).toMatchObject({
      claimed: false,
      receipt: { status: "accepted", runId: 42 },
    });
  } finally {
    await mf.dispose();
  }
}, 15000);
