// The guarantees of the shared driver, proven through the real GitHub binding.
// Lost replies, pages, labels and originals are `quality-github-writer.test.ts`.
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { config, finding, nativeFixture, nativeIssue, original } from "./quality-github-fixture";
import { GitHubPending } from "./quality-github-transport";
import { GitHubQualityWriter } from "./quality-github-writer";
import { findingSchema } from "./quality-writer";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function setup() {
  const f = nativeFixture(),
    dir = mkdtempSync(join(tmpdir(), "quality-writer-"));
  roots.push(dir);
  const mutations = () => f.calls.filter((c) => c === "upload" || !/^(GET|download)/.test(c));
  return {
    ...f,
    dir,
    writer: (checkpoint?: () => void) =>
      new GitHubQualityWriter(f.transport(), config, dir, { checkpoint }),
    // The parent of an issue is a GraphQL read, which travels as a POST.
    mutations: () => mutations().filter((c) => c !== "POST /graphql"),
    creates: () => f.calls.filter((c) => c === "POST /repos/test/repo/issues"),
  };
}

test("two concurrent calls are serialized into one issue, original and report", async () => {
  const f = setup(),
    writer = f.writer(),
    input = finding();
  const [first, second] = await Promise.all([
    writer.run(input, original),
    writer.run(input, original),
  ]);
  expect(first.state).toBe("complete");
  expect(second).toEqual(first);
  expect(f.issues).toHaveLength(1);
  expect(f.assets).toHaveLength(1);
  expect(f.comments).toHaveLength(1);
  expect(f.comments[0]?.body).toMatch(/^quality-report:[^\n]+\nquality-operation:/);
});

test.each(["title", "body"] as const)(
  "a lost create whose %s was changed since is never adopted",
  async (field) => {
    const f = setup(),
      input = finding();
    f.lose.add("create");
    expect((await f.writer().run(input, original)).state).toBe("pending");
    const issue = f.issues[0]!;
    if (field === "title") issue.title = "Changed by another actor";
    else issue.body = String(issue.body).replace('"violations": 1', '"violations": 3');
    expect(await f.writer().run(input, original)).toMatchObject({
      state: "pending",
      reason: "created-fields-mismatch",
    });
    expect(f.creates()).toHaveLength(1);
    expect(f.calls).not.toContain("upload");
  },
);

test("an acknowledged create whose first read failed cannot adopt foreign fields on resume", async () => {
  const f = setup(),
    input = finding();
  f.override((method, path) => {
    if (method === "GET" && path === "/repos/test/repo/issues/1")
      throw new Error("read unavailable");
    return undefined;
  });
  expect((await f.writer().run(input, original)).state).toBe("pending");
  f.override(undefined);
  f.issues[0]!.title = "Foreign title";
  expect(await f.writer().run(input, original)).toMatchObject({
    state: "pending",
    reason: "created-fields-mismatch",
  });
  expect(f.creates()).toHaveLength(1);
  expect(f.calls).not.toContain("upload");
});

test("a relation that appears with the final report stays pending and is not rolled back", async () => {
  const f = setup(),
    input = finding();
  f.issues.push({ ...nativeIssue(), body: `quality-cause:${input.cause.identity}` });
  f.override((method, path) => {
    if (method === "POST" && path.endsWith("/comments")) {
      f.issues.push({ ...nativeIssue(102, 2), labels: [] });
      f.blocks.set(101, [102]);
    }
    if (method === "GET" && path.includes("/issues?"))
      return { status: 200, data: [f.issues[0]], link: null };
    return undefined;
  });
  expect(await f.writer().run(input, original)).toMatchObject({
    state: "pending",
    reason: "foreign-owner-change",
  });
  expect(f.blocks.get(101)).toEqual([102]);
  expect(f.comments).toHaveLength(1);
});

test("changed bytes are refused before any call, and no failure text reaches a result or a file", async () => {
  const f = setup(),
    input = finding();
  expect((await f.writer().run(input, Buffer.from("changed"))).state).toBe("pending");
  expect(f.calls).toEqual([]);
  f.override((method) => {
    if (method === "POST") throw new Error("private token secret-value");
    return undefined;
  });
  const result = await f.writer().run(input, original);
  expect(result).toMatchObject({ state: "pending", reason: "writer-unconfirmed" });
  expect(JSON.stringify(result)).not.toContain("secret-value");
  expect(readdirSync(f.dir).length).toBeGreaterThan(0);
  for (const name of readdirSync(f.dir))
    expect(readFileSync(join(f.dir, name), "utf8")).not.toContain("secret-value");
});

test("unknown files count toward capacity before an external write", async () => {
  const f = setup();
  writeFileSync(join(f.dir, "unknown"), Buffer.alloc(64 * 1024 * 1024));
  expect(await f.writer().run(finding(), original)).toMatchObject({
    state: "pending",
    reason: "storage-capacity-exceeded",
  });
  expect(f.mutations()).toEqual([]);
});

test("an unresolved scope retains the original and writes nothing", async () => {
  const f = setup(),
    input = finding();
  f.override((_method, path) =>
    path === "/repos/test/repo" ? { status: 404, data: {}, link: null } : undefined,
  );
  expect((await f.writer().run(input, original)).state).toBe("pending");
  expect(
    readFileSync(join(f.dir, `${input.occurrence}-${input.originalDigest.slice(7, 23)}.json`)),
  ).toEqual(original);
  expect(f.mutations()).toEqual([]);
});

test("a checkpoint that cannot be published blocks the next mutation", async () => {
  const f = setup();
  const writer = f.writer(() => {
    throw new Error("checkpoint capacity");
  });
  expect((await writer.run(finding(), original)).state).toBe("pending");
  expect(f.mutations()).toEqual([]);
});

test("a finding admits no wider field and no path outside the repository", () => {
  expect(findingSchema.safeParse(finding()).success).toBe(true);
  for (const extra of [
    { selection: "elsewhere" },
    { command: "anything" },
    { cause: { ...finding().cause, path: "../outside" } },
  ])
    expect(findingSchema.safeParse({ ...finding(), ...extra }).success).toBe(false);
});

test("an existing owner keeps its own state, and two owners of one cause stay pending", async () => {
  const f = setup(),
    input = finding();
  const existing = {
    ...nativeIssue(),
    title: "Existing owner",
    body: `quality-cause:${input.cause.identity}`,
    assignees: [{ id: 7 }],
    milestone: { id: 8 },
  };
  f.issues.push(existing);
  const before = structuredClone(existing);
  expect((await f.writer().run(input, original)).state).toBe("complete");
  expect(f.issues).toEqual([before]);
  f.issues.push({ ...nativeIssue(102, 2), body: before.body });
  expect(await f.writer().run(finding(), original)).toMatchObject({
    state: "pending",
    reason: "ambiguous-owner",
  });
  expect(f.creates()).toEqual([]);
});

test("a tracker's own safe code is kept as the reason, and any other failure is a bare word", async () => {
  const f = setup(),
    input = finding();
  f.override(() => {
    throw new GitHubPending("connection");
  });
  expect(await f.writer().run(input, original)).toMatchObject({
    state: "pending",
    reason: "github-connection",
  });
  expect(await f.writer().inspect(input.occurrence, input.cause.identity)).toEqual({
    state: "pending",
    reason: "owner-search-unavailable:github-connection",
  });
  f.override(() => {
    throw new Error("private token secret-value");
  });
  expect(await f.writer().inspect(input.occurrence, input.cause.identity)).toEqual({
    state: "pending",
    reason: "owner-search-unavailable",
  });
});

test("an operational reference stays on the private rail without a tracker call or a file", async () => {
  const f = setup();
  expect(
    await f
      .writer()
      .run(
        { kind: "private", source: "sentry", reference: "BACKEND-42" },
        Buffer.from("private payload"),
      ),
  ).toEqual({ state: "routed", route: "private", reference: "BACKEND-42" });
  expect(f.calls).toEqual([]);
  expect(readdirSync(f.dir)).toEqual([]);
});

test.each(["description", "comment-operation", "comment-report"])(
  "an owner rediscovered by its %s after the local checkpoint is lost has its fields checked",
  async (surface) => {
    const f = setup(),
      input = finding();
    expect((await f.writer().run(input, original)).state).toBe("complete");
    for (const name of readdirSync(f.dir).filter((n) => n.startsWith("writer-")))
      rmSync(join(f.dir, name));
    if (surface === "description") f.comments.splice(0);
    else {
      f.issues[0]!.body = "Edited by another owner";
      const prefix = surface === "comment-operation" ? "quality-operation:" : "quality-report:";
      f.comments[0]!.body = f.comments[0]!.body.split("\n").find((line) =>
        line.startsWith(prefix),
      )!;
    }
    f.issues[0]!.assignees = [{ id: 99 }];
    const issue = structuredClone(f.issues[0]),
      before = f.mutations();
    expect(await f.writer().run(input, original)).toMatchObject({
      state: "pending",
      reason: "created-fields-mismatch",
    });
    expect(f.issues[0]).toEqual(issue);
    expect(f.mutations()).toEqual(before);
  },
);

test.each(["description", "comment", "asset-name"])(
  "an oversized native %s stays pending before any mutation",
  async (field) => {
    const f = setup(),
      input = finding(),
      oversized = "x".repeat(70_000);
    f.issues.push({ ...nativeIssue(), body: `quality-cause:${input.cause.identity}` });
    if (field === "description") f.issues[0]!.body += oversized;
    if (field === "comment")
      f.comments.push({
        id: 201,
        body: oversized,
        issue_url: "https://api.github.com/repos/test/repo/issues/1",
        url: "https://api.github.com/repos/test/repo/issues/comments/201",
      });
    if (field === "asset-name")
      f.assets.push({
        id: 999,
        name: oversized,
        size: 10,
        state: "uploaded",
        created_at: new Date(0).toISOString(),
        url: "https://api.github.com/repos/test/repo/releases/assets/999",
      });
    expect((await f.writer().run(input, original)).state).toBe("pending");
    expect(f.mutations()).toEqual([]);
  },
);

test("the report ceiling leaves room for every JSON escape of a valid finding", async () => {
  const f = setup(),
    input = finding();
  input.expected = input.actual = input.cause.rationale = "\u0001".repeat(2048);
  expect((await f.writer().run(input, original)).state).toBe("complete");
  expect(String(f.issues[0]?.body).length).toBeGreaterThan(10_000);
});
