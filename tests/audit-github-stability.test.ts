import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GitHubObsidianClient } from "../mcp-worker/src/github/client.ts";
import { PublicationRepository } from "../mcp-worker/src/publication/repository.ts";
import { PublicationService } from "../mcp-worker/src/publication/service.ts";
import { FakeGitHub, blobSha } from "./publication-fixture.ts";

// Investigation only: all credentials, documents and responses are fabricated.
const config = {
  owner: "dummy",
  repo: "private",
  branch: "main",
  token: "dummy",
};
const id = "ABcdEFghIJkl",
  path = "社内共有/A.md",
  full = `main/${path}`;
beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
function publication(history = 0, links = 0, attachments = 0) {
  const body =
    "[[A]]\n".repeat(links) +
    Array.from({ length: attachments }, (_, i) => `![dummy](a${i}.png)\n`).join(
      "",
    );
  const fake = new FakeGitHub({
    [full]: `---\ndoc_id: ${id}\n---\n${body}revision 0`,
    "main/.docs-id-registry.json": JSON.stringify({
      version: 1,
      ids: { [id]: { path, retired: false } },
    }),
    ...Object.fromEntries(
      Array.from({ length: attachments }, (_, i) => [
        `main/社内共有/a${i}.png`,
        "dummy",
      ]),
    ),
  });
  for (let i = 1; i <= history; i++)
    fake.modify({ [full]: `---\ndoc_id: ${id}\n---\n${body}revision ${i}` });
  fake.install();
  const service = new PublicationService({
    source: config,
    office: config,
    planSecret: "test-only-secret-longer-than-32-characters",
  });
  const input = {
    vault: "main",
    path,
    expectedSha: blobSha(fake.files()[full]!),
    visibility: "public" as const,
  };
  return { fake, service, input };
}
function ordinary(
  options: {
    status?: number;
    lostWrite?: boolean;
    conflict?: boolean;
    evidence?: boolean;
    invalidResponse?: boolean;
    initialText?: string;
  } = {},
) {
  let text = options.initialText ?? "old\n",
    writes = 0,
    message = "";
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes("/contents/main?")) return Response.json([]);
    if (url.includes("/commits?"))
      return Response.json(
        options.evidence && message
          ? [{ sha: "commit", commit: { message } }]
          : [],
      );
    if (init?.method === "PUT") {
      writes++;
      if (options.status)
        return Response.json(
          {},
          {
            status: options.status,
            headers: { "retry-after": "60", "x-ratelimit-remaining": "0" },
          },
        );
      if (options.conflict) return Response.json({}, { status: 409 });
      message = JSON.parse(String(init.body)).message;
      text = Buffer.from(
        JSON.parse(String(init.body)).content,
        "base64",
      ).toString();
      if (options.lostWrite) throw new TypeError("fabricated lost response");
      if (options.invalidResponse) return Response.json({});
      return Response.json({
        content: { sha: blobSha(text) },
        commit: { sha: "commit" },
      });
    }
    return Response.json({
      type: "file",
      sha: blobSha(text),
      size: Buffer.byteLength(text),
      encoding: "base64",
      content: Buffer.from(text).toString("base64"),
    });
  });
  vi.stubGlobal("fetch", fetcher);
  return {
    client: new GitHubObsidianClient(config),
    fetcher,
    text: () => text,
    writes: () => writes,
  };
}
it("ordinary update, append and section update use 3 calls each", async () => {
  const t = ordinary();
  expect(
    await t.client.updateNote({
      vault: "main",
      path: "A.md",
      expectedSha: blobSha(t.text()),
      content: "new",
    }),
  ).toMatchObject({ ok: true });
  expect(t.fetcher).toHaveBeenCalledTimes(3);
  t.fetcher.mockClear();
  expect(
    await t.client.appendNote({
      vault: "main",
      path: "A.md",
      expectedSha: blobSha(t.text()),
      content: "tail",
    }),
  ).toMatchObject({ ok: true });
  expect(t.fetcher).toHaveBeenCalledTimes(3);
  t.fetcher.mockClear();
  await t.client.updateNote({
    vault: "main",
    path: "A.md",
    expectedSha: blobSha(t.text()),
    content: "# A\nold",
  });
  t.fetcher.mockClear();
  expect(
    await t.client.updateNoteSection({
      vault: "main",
      path: "A.md",
      heading: "A",
      content: "new",
      expectedSha: blobSha(t.text()),
    }),
  ).toMatchObject({ ok: true });
  expect(t.fetcher).toHaveBeenCalledTimes(3);
});
it("detects concurrent SHA conflict without retrying the write", async () => {
  const t = ordinary({ conflict: true });
  expect(
    await t.client.updateNote({
      vault: "main",
      path: "A.md",
      expectedSha: blobSha(t.text()),
      content: "new",
    }),
  ).toMatchObject({ ok: false, error: "CONFLICT" });
  expect(t.writes()).toBe(1);
  expect(t.fetcher).toHaveBeenCalledTimes(4);
});
it.each([
  [502, "OUTCOME_UNKNOWN"],
  [403, "GITHUB_RATE_LIMITED"],
  [429, "GITHUB_RATE_LIMITED"],
])("does not retry ordinary HTTP %i", async (status, error) => {
  const t = ordinary({ status: Number(status) });
  expect(
    await t.client.updateNote({
      vault: "main",
      path: "A.md",
      expectedSha: blobSha(t.text()),
      content: "new",
    }),
  ).toMatchObject({ ok: false, error });
  expect(t.writes()).toBe(1);
});
it.each(["lost", "invalid"])(
  "recovers a successful append with %s response using its commit marker; stale replay never duplicates text",
  async (kind) => {
    const t = ordinary({
      lostWrite: kind === "lost",
      invalidResponse: kind === "invalid",
      evidence: true,
    });
    const input = {
      vault: "main",
      path: "A.md",
      content: "tail",
      expectedSha: blobSha(t.text()),
    };
    expect(await t.client.appendNote(input)).toMatchObject({
      ok: true,
      commitSha: "commit",
    });
    expect(await t.client.appendNote(input)).toMatchObject({
      ok: false,
      error: "CONFLICT",
    });
    expect(t.text()).toBe("old\ntail");
    expect(t.writes()).toBe(1);
    expect(
      t.fetcher.mock.calls.every(
        ([, init]) => init?.signal instanceof AbortSignal,
      ),
    ).toBe(true);
  },
);
it("classifies 403 rate-limit response separately from permission failure", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json(
        {},
        { status: 403, headers: { "x-ratelimit-remaining": "0" } },
      ),
    ),
  );
  await expect(new PublicationRepository(config).api("")).rejects.toMatchObject(
    { code: "GITHUB_RATE_LIMITED" },
  );
});
it.each([0, 10, 20, 200])(
  "measures visibility verification with %i subsequent shared revisions",
  async (history) => {
    const { fake, service, input } = publication(history);
    expect(await service.setVisibility(input)).toMatchObject({
      ok: true,
      ready: true,
    });
    expect(fake.calls.length).toBe(
      new Map([
        [0, 8],
        [10, 9],
        [20, 10],
        [200, 30],
      ]).get(history),
    );
  },
);
it.each([
  [1000, 0],
  [0, 500],
])(
  "many direct links (%i) / attachments (%i) add no fetches to visibility preparation",
  async (links, attachments) => {
    const { fake, service, input } = publication(0, links, attachments);
    expect(await service.setVisibility(input)).toMatchObject({
      ok: true,
      ready: true,
    });
    expect(fake.calls.length).toBe(8);
  },
);
it("completes the incident scenario under a simulated 50-fetch invocation budget", async () => {
  const { fake, service, input } = publication(20);
  let attempts = 0;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (++attempts > 50) throw new Error("Too many subrequests.");
    return fake.fetch(url, init);
  });
  expect(await service.setVisibility(input)).toMatchObject({
    ok: true,
    ready: true,
  });
  expect(attempts).toBeLessThan(40);
  expect(
    fake.calls.every((c) => c.method === "GET" || c.route === "/graphql"),
  ).toBe(true);
});
it("a fresh invocation does not inherit earlier verification counts", async () => {
  const { fake, service, input } = publication();
  expect((await service.setVisibility(input)).ok).toBe(true);
  const count = fake.calls.length;
  expect((await service.setVisibility(input)).ok).toBe(true);
  expect(fake.calls.length).toBe(count * 2);
});
it("commit succeeds and dispatch 403 fails separately", async () => {
  const { fake, service, input } = publication();
  const p = await service.setVisibility(input);
  const beforeApply = fake.calls.length;
  fake.dispatchDenied = true;
  expect(
    await service.setVisibility({
      planToken: String(p.ok && p.planToken),
      confirm: true,
    }),
  ).toMatchObject({
    ok: true,
    registration: "原本の公開範囲変更成功",
    synchronization: { started: false, reason: "PERMISSION_DENIED" },
  });
  expect(fake.calls.length - beforeApply).toBe(18); // R=8 + atomic=6 + sync=4; no replay scan at the unchanged head
  expect(fake.files()[full]).toContain("public: true");
});
it("dispatch response timeout remains unknown and is never retried", async () => {
  const { fake, service } = publication();
  let accepted = 0;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url.endsWith("/dispatches")) {
      accepted++;
      throw new DOMException("fabricated timeout", "TimeoutError");
    }
    return fake.fetch(url, init);
  });
  expect(
    await service.trigger({ expectedSourceCommit: fake.refs.get("main")! }),
  ).toMatchObject({
    ok: true,
    synchronization: { started: null, reason: "DISPATCH_OUTCOME_UNKNOWN" },
  });
  expect(accepted).toBe(1);
});
it("recovers lost successful publication ref response and never dispatches twice on replay", async () => {
  const { fake, service, input } = publication();
  const p = await service.setVisibility(input),
    planToken = String(p.ok && p.planToken);
  fake.lostPatch = true;
  expect(
    await service.setVisibility({ planToken, confirm: true }),
  ).toMatchObject({ ok: true, replayed: false });
  expect(
    await service.setVisibility({ planToken, confirm: true }),
  ).toMatchObject({
    ok: true,
    replayed: true,
    synchronization: { reason: "REPLAY_NOT_DISPATCHED" },
  });
  expect(fake.calls.filter((c) => c.method === "PATCH")).toHaveLength(1);
  expect(
    fake.calls.filter((c) => c.route.endsWith("/dispatches")),
  ).toHaveLength(1);
});

it("ordinary update cannot bypass visibility approval even with the same doc_id", async () => {
  const text = `---\ndoc_id: ${id}\n---\n![dummy](a.png)`;
  const t = ordinary({ initialText: text });
  expect(
    await t.client.updateNote({
      vault: "main",
      path,
      expectedSha: blobSha(text),
      content: text.replace("---\n![", "public: true\n---\n!["),
    }),
  ).toMatchObject({ ok: false, error: "PUBLICATION_REQUIRED" });
  expect(t.text()).toBe(text);
  expect(t.writes()).toBe(0);
});
it("a failed conflict refresh preserves the original known 409", async () => {
  const t = ordinary({ conflict: true });
  const original = t.fetcher.getMockImplementation()!;
  let reads = 0;
  t.fetcher.mockImplementation(async (url, init) => {
    if (url.includes("/contents/main/A.md?") && ++reads >= 2)
      throw new TypeError("fabricated refresh failure");
    return original(url, init);
  });
  expect(
    await t.client.updateNote({
      vault: "main",
      path: "A.md",
      expectedSha: blobSha(t.text()),
      content: "new",
    }),
  ).toMatchObject({ ok: false, error: "CONFLICT" });
});

function syncCoordinator() {
  let receipt:
    | import("../mcp-worker/src/publication/sync-coordinator.ts").SyncReceipt
    | undefined;
  return {
    async claim(attemptId: string) {
      if (receipt && receipt.status !== "rejected")
        return { claimed: false, receipt };
      receipt = { attemptId, status: "attempted" };
      return { claimed: true, receipt };
    },
    async complete(
      attemptId: string,
      status: "accepted" | "rejected",
      runId?: number,
      runUrl?: string,
    ) {
      if (receipt?.attemptId !== attemptId) throw new Error("Lease mismatch");
      receipt = { attemptId, status, runId, runUrl };
    },
  };
}
it("coordinates concurrent manual syncs for the same source commit", async () => {
  const { fake, service } = publication();
  const coordinator = syncCoordinator();
  service.options.syncCoordinator = () => coordinator;
  const result = await Promise.all([
    service.trigger({ expectedSourceCommit: fake.refs.get("main")! }),
    service.trigger({ expectedSourceCommit: fake.refs.get("main")! }),
  ]);
  expect(result.every((r) => r.ok)).toBe(true);
  expect(
    fake.calls.filter((c) => c.route.endsWith("/dispatches")),
  ).toHaveLength(1);
});
it("persists uncertainty after lost dispatch response and never redispatches it", async () => {
  const { fake, service } = publication();
  const coordinator = syncCoordinator();
  service.options.syncCoordinator = () => coordinator;
  let dispatches = 0;
  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
    if (String(url).endsWith("/dispatches")) {
      dispatches++;
      throw new TypeError("lost response");
    }
    return fake.fetch(url, init);
  });
  for (let i = 0; i < 2; i++)
    expect(
      await service.trigger({ expectedSourceCommit: fake.refs.get("main")! }),
    ).toMatchObject({
      ok: true,
      synchronization: { started: null, reason: "DISPATCH_OUTCOME_UNKNOWN" },
    });
  expect(dispatches).toBe(1);
});
it("an explicitly retried definite dispatch rejection can acquire a fresh lease", async () => {
  const { fake, service } = publication();
  const coordinator = syncCoordinator();
  service.options.syncCoordinator = () => coordinator;
  fake.dispatchDenied = true;
  expect(
    await service.trigger({ expectedSourceCommit: fake.refs.get("main")! }),
  ).toMatchObject({
    synchronization: { started: false, reason: "PERMISSION_DENIED" },
  });
  fake.dispatchDenied = false;
  expect(
    await service.trigger({ expectedSourceCommit: fake.refs.get("main")! }),
  ).toMatchObject({ synchronization: { started: true } });
  expect(
    fake.calls.filter((c) => c.route.endsWith("/dispatches")),
  ).toHaveLength(2);
});
it("replaying a committed publication can recover sync that was never attempted", async () => {
  const { fake, service, input } = publication();
  const coordinator = syncCoordinator();
  service.options.syncCoordinator = () => coordinator;
  const plan = await service.setVisibility(input),
    planToken = String(plan.ok && plan.planToken);
  const fetcher = fake.fetch;
  let patched = false;
  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
    if (patched && String(url).endsWith("/private") && init?.method === "GET")
      return Response.json({}, { status: 403 });
    const response = await fetcher(url, init);
    if (init?.method === "PATCH") patched = true;
    return response;
  });
  expect(
    await service.setVisibility({ planToken, confirm: true }),
  ).toMatchObject({ ok: true, synchronization: { started: false } });
  expect(
    fake.calls.filter((c) => c.route.endsWith("/dispatches")),
  ).toHaveLength(0);
  fake.install();
  expect(
    await service.setVisibility({ planToken, confirm: true }),
  ).toMatchObject({
    ok: true,
    replayed: true,
    synchronization: { started: true },
  });
  expect(fake.calls.filter((c) => c.method === "PATCH")).toHaveLength(1);
  expect(
    fake.calls.filter((c) => c.route.endsWith("/dispatches")),
  ).toHaveLength(1);
});
it("rejects incomplete or altered batched historical trees instead of trusting partial entries", async () => {
  const { fake, service, input } = publication(10);
  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
    const response = await fake.fetch(url, init);
    if (
      String(url).endsWith("/graphql") &&
      String(init?.body).includes("on Tree")
    ) {
      const body = (await response.json()) as {
        data: { repository: Record<string, { entries: unknown[] }> };
      };
      const first = Object.values(body.data.repository)[0]! as {
        entries?: unknown[];
        tree?: { entries: unknown[] };
      };
      const tree = first.entries ? first : first.tree!;
      tree.entries!.pop();
      return Response.json(body);
    }
    return response;
  });
  expect(await service.setVisibility(input)).toMatchObject({
    ok: false,
    error: "GITHUB_INVALID_RESPONSE",
  });
  expect(fake.calls.some((c) => c.method === "PATCH")).toBe(false);
});
it("rejects omitted expectedSha before any ordinary mutation or network request", async () => {
  const t = ordinary();
  expect(
    await t.client.appendNote({ vault: "main", path: "A.md", content: "tail" }),
  ).toMatchObject({ error: "EXPECTED_SHA_REQUIRED" });
  expect(
    await t.client.updateNote({ vault: "main", path: "A.md", content: "tail" }),
  ).toMatchObject({ error: "EXPECTED_SHA_REQUIRED" });
  expect(t.fetcher).not.toHaveBeenCalled();
});
it("returns unknown when the lost write cannot be proven, and a stale retry cannot duplicate the append", async () => {
  const t = ordinary({ lostWrite: true });
  const input = {
    vault: "main",
    path: "A.md",
    content: "tail",
    expectedSha: blobSha(t.text()),
  };
  expect(await t.client.appendNote(input)).toMatchObject({
    error: "OUTCOME_UNKNOWN",
    mutationOutcome: "unknown",
  });
  expect(await t.client.appendNote(input)).toMatchObject({ error: "CONFLICT" });
  expect(t.text()).toBe("old\ntail");
  expect(t.writes()).toBe(1);
});
