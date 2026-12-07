import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  GitHubRequestContext,
  GitHubTransportError,
  githubRequest,
} from "../shared/src/github-transport.ts";
import { PublicationRepository } from "../mcp-worker/src/publication/repository.ts";
import { GitHubObsidianClient } from "../mcp-worker/src/github/client.ts";
const url = "https://api.github.com/repos/dummy/private";
const config = {
  owner: "dummy",
  repo: "private",
  branch: "main",
  token: "private-token",
};
beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
it.each(["repository.contents", "actions.api", "auth.user"])(
  "explains 401 recovery for %s without retrying or disclosing upstream data",
  async (operation) => {
    const fetcher = vi.fn(async () => Response.json(
      { message: "private-token private-note" }, { status: 401 },
    ));
    vi.stubGlobal("fetch", fetcher);
    const context = new GitHubRequestContext();
    const failure = await githubRequest(
      context, url, {}, operation, (r) => r.json(),
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(GitHubTransportError);
    expect(failure).toMatchObject({ code: "GITHUB_AUTH_FAILED", status: 401, retryable: false });
    expect((failure as Error).message).toContain(
      operation.startsWith("auth.") ? "GitHubログインをやり直して" : "MCPへの再ログインでは復旧しません",
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(context.retries).toBe(0);
    const output = JSON.stringify([failure, vi.mocked(console.error).mock.calls]);
    expect(output).not.toContain("private-token");
    expect(output).not.toContain("private-note");
  },
);
it("retries a temporary GET 502, then returns success within the same budget", async () => {
  const fetcher = vi
    .fn()
    .mockImplementationOnce(async () => new Response(null, { status: 502 }))
    .mockImplementationOnce(async () => Response.json({ private: true }));
  vi.stubGlobal("fetch", fetcher);
  const context = new GitHubRequestContext();
  await expect(
    githubRequest(context, url, {}, "repository.metadata", (r) => r.json()),
  ).resolves.toEqual({ private: true });
  expect(context.attempts).toBe(2);
  expect(context.retries).toBe(1);
});
it.each(["GET", "POST"])(
  "honors Retry-After on %s without waiting or issuing more requests",
  async (method) => {
    const fetcher = vi.fn(
      async () =>
        new Response(null, { status: 429, headers: { "Retry-After": "120" } }),
    );
    vi.stubGlobal("fetch", fetcher);
    await expect(
      githubRequest(
        new GitHubRequestContext(),
        url,
        { method },
        "repository.metadata",
        (r) => r.json(),
      ),
    ).rejects.toMatchObject({ code: "GITHUB_RATE_LIMITED", retryAfter: 120 });
    expect(fetcher).toHaveBeenCalledTimes(1);
  },
);
it("classifies secondary limit 403 from safe bounded error data without logging it", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json(
        { message: "secondary rate limit private-token private-note" },
        { status: 403 },
      ),
    ),
  );
  await expect(
    githubRequest(
      new GitHubRequestContext(),
      url,
      {},
      "repository.metadata",
      (r) => r.json(),
    ),
  ).rejects.toMatchObject({ code: "GITHUB_RATE_LIMITED", retryAfter: 60 });
  expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(
    "private-token",
  );
});
it("never retries a POST after response loss", async () => {
  const fetcher = vi.fn(async () => {
    throw new TypeError("private-token body private-note");
  });
  vi.stubGlobal("fetch", fetcher);
  await expect(
    githubRequest(
      new GitHubRequestContext(),
      url,
      { method: "POST" },
      "actions.api",
      (r) => r.json(),
    ),
  ).rejects.toMatchObject({ code: "GITHUB_UNAVAILABLE", outcomeUnknown: true });
  expect(fetcher).toHaveBeenCalledTimes(1);
  const logs = JSON.stringify([
    vi.mocked(console.log).mock.calls,
    vi.mocked(console.error).mock.calls,
  ]);
  for (const secret of ["private-token", "private-note", url])
    expect(logs).not.toContain(secret);
});
it("shares the same attempts across ordinary, source, office and signed-log requests", async () => {
  const context = new GitHubRequestContext(10);
  const fetcher = vi.fn(async (input: string) =>
    String(input).endsWith("/logs")
      ? new Response(null, {
          status: 302,
          headers: {
            Location: "https://logs.blob.core.windows.net/x?sig=private-token",
          },
        })
      : String(input).includes("blob.core")
        ? new Response("dummy")
        : Response.json([]),
  );
  vi.stubGlobal("fetch", fetcher);
  const source = new PublicationRepository({ ...config, context });
  const office = new PublicationRepository({
    ...config,
    repo: "office",
    context,
  });
  await new GitHubObsidianClient({ ...config, context }).listVaults();
  await source.api("");
  await office.api("");
  await office.jobLog(1);
  expect(context.attempts).toBe(5);
  expect(fetcher).toHaveBeenCalledTimes(5);
  expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toContain(
    "private-token",
  );
});
it("stops before a fetch when the common budget or total deadline is exhausted", async () => {
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  const context = new GitHubRequestContext(10);
  context.attempts = 10;
  await expect(
    githubRequest(context, url, {}, "repository.metadata", (r) => r.json()),
  ).rejects.toMatchObject({ code: "REQUEST_BUDGET_EXCEEDED" });
  await expect(
    githubRequest(
      new GitHubRequestContext(10, -1),
      url,
      {},
      "repository.metadata",
      (r) => r.json(),
    ),
  ).rejects.toMatchObject({ code: "REQUEST_TIMEOUT" });
  expect(fetcher).not.toHaveBeenCalled();
});
it("bounds body consumption even if headers already arrived", async () => {
  vi.useFakeTimers();
  const context = new GitHubRequestContext();
  const controller = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("header received")),
  );
  const outcome = githubRequest(
    context,
    url,
    { method: "PUT" },
    "repository.contents",
    async () => new Promise(() => {}),
  );
  const assertion = expect(outcome).rejects.toMatchObject({
    code: "GITHUB_TIMEOUT",
    outcomeUnknown: true,
  });
  controller.abort();
  await assertion;
});
it("rejects large responses before consuming them", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response("dummy", {
          headers: { "Content-Length": String(21 * 1024 * 1024) },
        }),
    ),
  );
  await expect(
    githubRequest(
      new GitHubRequestContext(),
      url,
      {},
      "repository.metadata",
      (r) => r.json(),
    ),
  ).rejects.toMatchObject({ code: "GITHUB_RESPONSE_TOO_LARGE" });
});
it("preserves domain validation errors rather than retrying them as network failures", async () => {
  const fetcher = vi.fn(async () => Response.json({}));
  vi.stubGlobal("fetch", fetcher);
  const error = Object.assign(new Error("safety failure"), {
    code: "UNSAFE_FILE",
  });
  await expect(
    githubRequest(
      new GitHubRequestContext(),
      url,
      {},
      "repository.metadata",
      async () => {
        throw error;
      },
    ),
  ).rejects.toBe(error);
  expect(fetcher).toHaveBeenCalledTimes(1);
});
