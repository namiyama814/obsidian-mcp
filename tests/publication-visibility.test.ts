import { afterEach, expect, it, vi } from "vitest";
import { PublicationService } from "../mcp-worker/src/publication/service.ts";
import {
  frontmatter,
  visibility,
  withVisibility,
} from "../mcp-worker/src/publication/content.ts";
import { FakeGitHub, blobSha } from "./publication-fixture.ts";

const A = "ABcdEFghIJkl",
  B = "BCdeFGhiJKlm";
const config = {
  owner: "dummy",
  repo: "private",
  branch: "main",
  token: "dummy",
};
let fake: FakeGitHub;
function fixture(initial = "", other = "") {
  fake = new FakeGitHub({
    "main/社内共有/A.md": `---\ndoc_id: ${A}\n# keep comment\ntitle: Dummy\n${initial}---\n\n![Image](image.png)\n[[B]]\n`,
    "main/社内共有/B.md": `---\ndoc_id: ${B}\n${other}---\n![Image](image.png)\n`,
    "main/社内共有/image.png": "dummy image",
    "main/.docs-id-registry.json": JSON.stringify({
      version: 1,
      ids: {
        [A]: { path: "社内共有/A.md", retired: false },
        [B]: { path: "社内共有/B.md", retired: false },
      },
    }),
  });
  fake.install();
  return new PublicationService({
    source: config,
    office: config,
    planSecret: "a-test-only-signing-secret-32-characters",
  });
}
function input(target: "public" | "internal" = "public") {
  return {
    vault: "main",
    path: "社内共有/A.md",
    expectedSha: blobSha(fake.files()["main/社内共有/A.md"]!),
    visibility: target,
  };
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("prepares without writes and requires approval for every exposed attachment", async () => {
  const s = fixture();
  const head = fake.refs.get("main");
  const plan = await s.setVisibility(input());
  expect(plan).toMatchObject({
    ok: true,
    ready: true,
    changed: true,
    previousVisibility: "internal",
    visibility: "public",
    doc_id: A,
    attachments: [{ source: "社内共有/image.png", approvalRequired: true }],
    linkedDocuments: [{ doc_id: B, visibility: "internal" }],
  });
  expect(fake.refs.get("main")).toBe(head);
  expect(
    fake.calls.every((c) => c.method === "GET" || c.route === "/graphql"),
  ).toBe(true);
  const planToken = String(plan.ok && plan.planToken);
  expect(await s.setVisibility({ planToken, confirm: false })).toMatchObject({
    ok: false,
    error: "CONFIRMATION_REQUIRED",
  });
  expect(await s.setVisibility({ planToken, confirm: true })).toMatchObject({
    ok: false,
    error: "ATTACHMENT_APPROVAL_REQUIRED",
  });
  expect(fake.refs.get("main")).toBe(head);
  const files = fake.files();
  const result = await s.setVisibility({
    planToken,
    confirm: true,
    approvedAttachments: ["社内共有/image.png"],
  });
  expect(result).toMatchObject({
    ok: true,
    registration: "原本の公開範囲変更成功",
    visibility: "public",
    doc_id: A,
    synchronization: { started: true },
  });
  expect(visibility(fake.files()["main/社内共有/A.md"]!)).toBe("public");
  expect(frontmatter(fake.files()["main/社内共有/A.md"]!).body).toBe(
    frontmatter(files["main/社内共有/A.md"]!).body,
  );
  expect(fake.files()["main/社内共有/A.md"]).toContain("# keep comment");
  expect(frontmatter(fake.files()["main/社内共有/A.md"]!).id).toBe(A);
  expect(fake.files()["main/.docs-id-registry.json"]).toBe(
    files["main/.docs-id-registry.json"],
  );
  expect(fake.files()["main/社内共有/B.md"]).toBe(files["main/社内共有/B.md"]);
  const retry = await s.setVisibility({
    planToken,
    confirm: true,
    approvedAttachments: ["社内共有/image.png"],
  });
  expect(retry).toMatchObject({
    ok: true,
    replayed: true,
    sourceCommit: result.ok && result.sourceCommit,
    synchronization: { reason: "REPLAY_NOT_DISPATCHED" },
  });
  expect(fake.calls.filter((c) => c.method === "PATCH")).toHaveLength(1);
  expect(
    fake.calls.filter((c) => c.route.endsWith("/dispatches")),
  ).toHaveLength(1);
});

it("internalizes without retiring ID and reports attachments still exposed by other documents", async () => {
  const s = fixture("public: true\n", "public: true\n");
  const plan = await s.setVisibility(input("internal"));
  expect(plan).toMatchObject({
    ok: true,
    ready: true,
    attachments: [
      { approvalRequired: false, remainsPublicVia: ["社内共有/B.md"] },
    ],
  });
  const result = await s.setVisibility({
    planToken: String(plan.ok && plan.planToken),
    confirm: true,
  });
  expect(result).toMatchObject({ ok: true, visibility: "internal", doc_id: A });
  expect(visibility(fake.files()["main/社内共有/A.md"]!)).toBe("internal");
  expect(
    JSON.parse(fake.files()["main/.docs-id-registry.json"]!).ids[A].retired,
  ).toBe(false);
});

it("does not write or dispatch when already set", async () => {
  const s = fixture();
  expect(await s.setVisibility(input("internal"))).toMatchObject({
    ok: true,
    changed: false,
    planToken: null,
  });
  expect(
    fake.calls.some(
      (c) => c.method === "PATCH" || c.route.endsWith("/dispatches"),
    ),
  ).toBe(false);
});

it("rejects stale SHA and branch changes after review including attachment changes", async () => {
  const s = fixture();
  expect(
    await s.setVisibility({ ...input(), expectedSha: "stale" }),
  ).toMatchObject({ ok: false, error: "CONFLICT" });
  const plan = await s.setVisibility(input());
  fake.modify({ "main/社内共有/image.png": "changed after approval" });
  expect(
    await s.setVisibility({
      planToken: String(plan.ok && plan.planToken),
      confirm: true,
      approvedAttachments: ["社内共有/image.png"],
    }),
  ).toMatchObject({ ok: false, error: "CONFLICT" });
  expect(visibility(fake.files()["main/社内共有/A.md"]!)).toBe("internal");
});

it("rejects tampered, expired and cross-action plans", async () => {
  const s = fixture();
  const plan = await s.setVisibility(input());
  const planToken = String(plan.ok && plan.planToken);
  expect(
    await s.setVisibility({ planToken: planToken + "x", confirm: true }),
  ).toMatchObject({ ok: false, error: "INVALID_PLAN" });
  expect(await s.publish({ planToken, confirm: true })).toMatchObject({
    ok: false,
    error: "INVALID_PLAN",
  });
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31 * 60000);
  expect(await s.setVisibility({ planToken, confirm: true })).toMatchObject({
    ok: false,
    error: "PLAN_EXPIRED",
  });
});

it.each([
  'public: "true"\n',
  "public: null\n",
  "public: [true]\n",
  "public: true\npublic: false\n",
])("rejects malformed visibility %s", async (initial) => {
  const s = fixture(initial);
  expect(await s.setVisibility(input())).toMatchObject({
    ok: false,
    error: "INVALID_FRONTMATTER",
  });
  expect(fake.calls.some((c) => c.method === "PATCH")).toBe(false);
});

it("rejects non-shared notes, unknown vaults, retired IDs and unsafe references", async () => {
  const s = fixture();
  expect(
    await s.setVisibility({ ...input(), path: "Private.md" }),
  ).toMatchObject({ ok: false, error: "INVALID_PATH" });
  expect(await s.setVisibility({ ...input(), vault: "other" })).toMatchObject({
    ok: false,
    error: "INVALID_VAULT",
  });
  fake.modify({
    "main/社内共有/A.md": fake.files()["main/社内共有/A.md"] + "[[Missing]]\n",
  });
  expect(await s.setVisibility(input())).toMatchObject({
    ok: true,
    ready: false,
    planToken: null,
  });
  expect(fake.calls.some((c) => c.method === "PATCH")).toBe(false);
});

it("preserves BOM, CRLF, comments, body and identity", () => {
  const original = `\uFEFF---\r\ndoc_id: ${A}\r\n# keep\r\npublic: false # scope\r\n---\r\n\r\nbody\r\n`;
  const updated = withVisibility(original, "public");
  expect(updated.startsWith("\uFEFF---\r\n")).toBe(true);
  expect(updated).toContain("public: true # scope");
  expect(updated.replace(/\r\n/g, "")).not.toContain("\n");
  expect(frontmatter(updated).body).toBe(frontmatter(original).body);
  expect(frontmatter(updated).id).toBe(A);
});
