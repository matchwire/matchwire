import { mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import {
  GitHubQualityWriter,
  GitHubWriterAdapter,
  githubProgressSchema,
  githubOperationFor,
} from "./quality-github-writer";
import {
  config,
  finding,
  operationScope,
  original,
  nativeFixture,
  nativeIssue,
  status,
} from "./quality-github-fixture";
import { TrackerQualityWriter } from "./quality-writer";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function setup() {
  const f = nativeFixture(),
    dir = mkdtempSync(join(tmpdir(), "github-writer-"));
  roots.push(dir);
  const writer = () => new GitHubQualityWriter(f.transport(), config, dir);
  const checkpoint = () => join(dir, readdirSync(dir).find((p) => p.startsWith("writer-")) ?? "");
  return { ...f, dir, writer, checkpoint };
}
test.each(["create", "upload", "comment", "download"])(
  "lost %s reply resumes through fresh adapter with one owner, original and report",
  async (boundary) => {
    const f = setup(),
      input = finding();
    f.lose.add(boundary);
    expect((await f.writer().run(input, original)).state).toBe("pending");
    const checkpoint = githubProgressSchema.parse(JSON.parse(readFileSync(f.checkpoint(), "utf8")));
    const a = new GitHubWriterAdapter(f.transport(), config);
    expect(a.encode(a.decode(checkpoint))).toEqual(checkpoint);
    const writes = () => f.calls.filter((c) => c === "upload" || c.startsWith("POST /repos"));
    const before = writes();
    await f.writer().recover(input, original);
    expect(writes()).toEqual(before);
    const result = await f.writer().run({ ...input, mainSha: "c".repeat(40) }, original);
    expect(result).toMatchObject({
      state: "complete",
      owner: "github:11:101:1",
      originalReference: "github-asset:11:22:301",
    });
    expect((await f.writer().run(input, original)).state).toBe("complete");
    expect(f.issues).toHaveLength(1);
    expect(f.comments).toHaveLength(1);
    expect(f.assets).toHaveLength(1);
    expect(f.contents.get(301)).toEqual(original);
    expect(JSON.parse(readFileSync(f.checkpoint(), "utf8")).finding).toEqual(input);
  },
);
test("cause occurrences in reverse order reuse owner/digest original", async () => {
  const f = setup(),
    a = finding(),
    b = finding();
  for (const input of [b, a, b, a])
    expect((await f.writer().run(input, original)).state).toBe("complete");
  expect(f.issues).toHaveLength(1);
  expect(f.comments).toHaveLength(2);
  expect(f.assets).toHaveLength(1);
  expect(await f.writer().inspect(a.occurrence, a.cause.identity)).toEqual({
    state: "ready",
    owners: ["github:11:101:1"],
  });
});
test.each(["create", "upload", "comment"])(
  "unresolved unknown %s is never resent",
  async (boundary) => {
    const f = setup(),
      input = finding();
    f.lose.add(boundary);
    await f.writer().run(input, original);
    if (boundary === "create") f.issues.length = 0;
    if (boundary === "upload") f.assets.length = 0;
    if (boundary === "comment") f.comments.length = 0;
    const before = f.calls.filter((c) => c === "upload" || c.startsWith("POST /repos"));
    expect((await f.writer().run(input, original)).state).toBe("pending");
    expect(f.calls.filter((c) => c === "upload" || c.startsWith("POST /repos"))).toEqual(before);
  },
);
test.each([
  "backend",
  "repositoryId",
  "releaseId",
  "scope",
  "unqualified-owner",
  "commentId",
  "preparedReference",
])("checkpoint %s substitution refuses before mutation", async (field) => {
  const f = setup(),
    input = finding();
  f.lose.add("create");
  await f.writer().run(input, original);
  const p = JSON.parse(readFileSync(f.checkpoint(), "utf8"));
  if (field === "backend") p.backend = "another";
  else if (field === "scope") p.scope.selection.id++;
  else if (field === "unqualified-owner") p.owner = "issue-1";
  else if (field === "commentId") p.commentId = `github-comment:11:${"1".repeat(257)}`;
  else if (field === "preparedReference")
    p.preparedReference = `github-upload:11:22:quality-${"a".repeat(1001)}-101-${"b".repeat(64)}.json`;
  else p.scope[field]++;
  writeFileSync(f.checkpoint(), JSON.stringify(p));
  const before = f.calls.length;
  expect((await f.writer().run(input, original)).state).toBe("pending");
  expect(
    f.calls.slice(before).filter((c) => c === "upload" || c.startsWith("POST /repos")),
  ).toEqual([]);
});
test.each(["assignees", "labels", "milestone", "body", "state"])(
  "foreign %s edits survive with pending",
  async (field) => {
    const f = setup(),
      input = finding();
    f.lose.add("upload");
    await f.writer().run(input, original);
    const i = f.issues[0];
    if (!i) throw Error("missing owner");
    if (field === "assignees") i.assignees = [{ id: 99 }];
    if (field === "labels") i.labels.push({ id: 99, name: "foreign" });
    if (field === "milestone") i.milestone = { id: 99 };
    if (field === "body") i.body += "foreign";
    if (field === "state") i.state = "closed";
    const before = structuredClone(i);
    expect((await f.writer().run(input, original)).state).toBe("pending");
    expect(i).toEqual(before);
  },
);
test("known native original is not replaced after disappearance, including expiry", async () => {
  const f = setup(),
    input = finding();
  expect((await f.writer().run(input, original)).state).toBe("complete");
  const a = f.assets[0];
  if (!a) throw Error("missing asset");
  f.assets[0] = { ...a, id: 999, url: a.url.replace("301", "999") };
  f.contents.set(999, original);
  expect(await f.writer().run(input, original)).toMatchObject({
    state: "pending",
    reason: "original-identity-changed",
  });
  f.assets.length = 0;
  expect((await f.writer().run(input, original)).state).toBe("pending");
});
test.each(["starter", "ambiguous", "corrupt", "truncated", "denied"])(
  "native original %s does not complete",
  async (fault) => {
    const f = setup(),
      input = finding();
    f.lose.add("upload");
    await f.writer().run(input, original);
    const a = f.assets[0];
    if (!a) throw Error("missing asset");
    if (fault === "starter") a.state = "starter";
    if (fault === "ambiguous") f.assets.push({ ...a, id: 999, url: a.url.replace("301", "999") });
    if (fault === "corrupt") f.contents.set(a.id, Buffer.alloc(original.length));
    if (fault === "truncated") f.contents.set(a.id, original.subarray(1));
    if (fault === "denied") f.lose.add("download");
    expect((await f.writer().run(input, original)).state).toBe("pending");
    expect(f.comments).toHaveLength(0);
  },
);
test("single Issue never widens, PR/foreign scope and incomplete reads never create", async () => {
  const f = setup();
  f.issues.push(nativeIssue());
  const single = new GitHubQualityWriter(
    f.transport(),
    { ...config, selection: { kind: "issue", id: 101, number: 1 } },
    f.dir,
  );
  expect((await single.run(finding(), original)).state).toBe("pending");
  expect(f.issues).toHaveLength(1);
  expect(f.assets).toHaveLength(0);
  f.issues[0] = { ...nativeIssue(), pull_request: {} };
  expect((await single.run(finding(), original)).state).toBe("pending");
  f.issues.length = 0;
  f.override((_method, path) =>
    path.includes("/assets?") ? { status: 200, data: {}, link: null } : undefined,
  );
  expect((await f.writer().run(finding(), original)).state).toBe("pending");
  expect(f.issues).toHaveLength(0);
});
test("last report is followed by native opposite relation reads", async () => {
  const f = setup(),
    input = finding();
  f.issues.push(
    { ...nativeIssue(), body: `quality-cause:${input.cause.identity}` },
    { ...nativeIssue(102, 2), labels: [] },
  );
  f.blocks.set(101, [102]);
  // Label-scoped enumeration must not include the opposite owner.
  f.override((method, path) => {
    if (method === "GET" && path.includes("/issues?"))
      return { status: 200, data: [f.issues[0]], link: null };
    if (f.comments.length && path.includes("/issues/2/dependencies/blocked_by"))
      return { status: 200, data: [], link: null };
    return undefined;
  });
  expect(await f.writer().run(input, original)).toMatchObject({
    state: "pending",
    reason: "relation-readback-incomplete",
  });
  expect(f.comments).toHaveLength(1);
});
test("publication read loss rediscovers uploaded bytes before report", async () => {
  const f = setup(),
    input = finding();
  let lists = 0;
  f.override((_method, path) => {
    if (path.includes("/assets?") && f.assets.length && ++lists === 2)
      throw Error("publication reply lost");
    return undefined;
  });
  expect((await f.writer().run(input, original)).state).toBe("pending");
  f.override(undefined);
  expect((await f.writer().run(input, original)).state).toBe("complete");
  expect(f.assets).toHaveLength(1);
});

test("same configuration with reordered keys reuses the exact owner/digest asset", async () => {
  const f = setup();
  expect((await f.writer().run(finding(), original)).state).toBe("complete");
  const reordered = {
    selection: { name: "quality-bug", id: 33, kind: "label" as const },
    releaseId: 22,
    repositoryId: 11,
    repository: "test/repo",
  };
  expect(
    (await new GitHubQualityWriter(f.transport(), reordered, f.dir).run(finding(), original)).state,
  ).toBe("complete");
  expect(f.assets).toHaveLength(1);
});
test.each(["url", "repository_url", "labels"])(
  "foreign listed %s is rejected before a scoped refetch can mask it",
  async (field) => {
    const f = setup(),
      input = finding();
    const issue = { ...nativeIssue(), body: `quality-cause:${input.cause.identity}` };
    f.issues.push(issue);
    f.override((method, path) =>
      method === "GET" && path.includes("/issues?")
        ? {
            status: 200,
            data: [
              {
                ...issue,
                [field]:
                  field === "labels" ? [] : "https://api.github.com/repos/foreign/repo/issues/1",
              },
            ],
            link: null,
          }
        : undefined,
    );
    expect((await f.writer().run(input, original)).state).toBe("pending");
    expect(f.calls).not.toContain("upload");
    expect(f.comments).toHaveLength(0);
  },
);

test.each(["issues", "comments", "unread-comments", "unread-assets"])(
  "later-page recovery preserves unknown intent: %s",
  async (boundary) => {
    const f = setup(),
      input = finding();
    f.lose.add(boundary === "issues" ? "create" : "comment");
    expect((await f.writer().run(input, original)).state).toBe("pending");
    const before = f.calls.filter((c) => c === "upload" || c.startsWith("POST /repos"));
    f.override((method, path) => {
      if (method !== "GET") return undefined;
      const url = new URL(path, "https://api.github.com");
      const suffix =
        boundary === "issues"
          ? "/issues"
          : boundary === "unread-assets"
            ? "/releases/22/assets"
            : "/issues/1/comments";
      if (!url.pathname.endsWith(suffix)) return undefined;
      const data =
        boundary === "issues" ? f.issues : boundary === "unread-assets" ? f.assets : f.comments;
      if (url.searchParams.get("page") === "2")
        return { status: boundary.startsWith("unread") ? 404 : 200, data, link: null };
      const filler = Array.from({ length: 100 }, (_, i) =>
        boundary === "issues"
          ? { ...nativeIssue(1000 + i, 1000 + i), body: "neutral", pull_request: {} }
          : boundary === "unread-assets"
            ? {
                ...f.assets[0],
                id: 1000 + i,
                name: "neutral",
                url: `https://api.github.com/repos/test/repo/releases/assets/${1000 + i}`,
              }
            : {
                ...f.comments[0],
                id: 1000 + i,
                body: "neutral",
                url: `https://api.github.com/repos/test/repo/issues/comments/${1000 + i}`,
              },
      );
      url.pathname = `/repositories/11${suffix}`;
      url.searchParams.set("page", "2");
      if (boundary === "issues") url.searchParams.set("after", "opaque");
      return { status: 200, data: filler, link: `<${url.href}>; rel="next"` };
    });
    const result = await f.writer().run(input, original);
    expect(result.state).toBe(boundary.startsWith("unread") ? "pending" : "complete");
    const after = f.calls.filter((c) => c === "upload" || c.startsWith("POST /repos"));
    if (boundary === "issues") {
      expect(f.issues).toHaveLength(1);
      expect(f.comments).toHaveLength(1);
      expect(after.filter((c) => c === "POST /repos/test/repo/issues")).toHaveLength(1);
    } else expect(after).toEqual(before);
    expect(f.calls.some((c) => c.includes("/repositories/11"))).toBe(true);
  },
);

test("persisted legacy operation hash survives scope reader extraction", () => {
  expect(
    githubOperationFor(config, {
      occurrence: "00000000-0000-4000-8000-000000000001",
      originalDigest: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    }),
  ).toBe("sha256:f07af0f75bfd198129c7bda71cbbb9d608938d7c9d539d4fd40e279b51bed94a");
});

function legacy(boundary: "create" | "comment") {
  const f = setup();
  const frozen = JSON.parse(
    readFileSync(
      new URL(`./fixtures/quality-github-legacy-${boundary}.json`, import.meta.url),
      "utf8",
    ),
  );
  for (const issue of frozen.issues) f.issues.push({ ...issue, status: status.todo });
  f.comments.push(...frozen.comments);
  f.assets.push(...frozen.assets);
  for (const [id, bytes] of frozen.contents) f.contents.set(id, Buffer.from(bytes, "base64"));
  const p = githubProgressSchema.parse(frozen.progress);
  writeFileSync(join(f.dir, `writer-${p.operation.slice(7)}.json`), JSON.stringify(p));
  return { ...f, p };
}
test.each(["create", "comment"] as const)(
  "frozen legacy %s intent needs no lifecycle lookup",
  async (boundary) => {
    const f = legacy(boundary),
      before = JSON.stringify(f.p.scope);
    f.labels.length = 0;
    await f.writer().recover(f.p.finding, original);
    const result = await f.writer().run(f.p.finding, original);
    expect(result).toMatchObject({
      state: "complete",
      scope: config,
      operation: f.p.operation,
      owner: "github:11:101:1",
      originalReference: "github-asset:11:22:301",
    });
    expect(
      JSON.stringify(
        githubProgressSchema.parse(JSON.parse(readFileSync(f.checkpoint(), "utf8"))).scope,
      ),
    ).toBe(before);
    expect(f.issues).toHaveLength(1);
    expect(f.comments).toHaveLength(1);
    expect(f.assets).toHaveLength(1);
    expect(f.contents.get(301)).toEqual(original);
    expect(f.issues[0]?.labels).toEqual([{ id: 33, name: "quality-bug" }]);
    expect(f.calls.some((c) => c.includes("/labels?"))).toBe(false);
  },
);
/** Retained operations name the `todo` label that their issue was created with. */
const labelled = (f: ReturnType<typeof setup>) =>
  new TrackerQualityWriter(
    Object.assign(new GitHubWriterAdapter(f.transport(), config), {
      scope: async () => operationScope,
    }),
    f.dir,
  );
test.each(["retained-first", "new-first"])(
  "operations from before and after issue statuses share the destination asset: %s",
  async (order) => {
    const f = setup(),
      retained = finding(),
      next = finding();
    for (const input of order === "retained-first" ? [retained, next] : [next, retained]) {
      const result = await (input === retained ? labelled(f) : f.writer()).run(input, original);
      expect(result).toMatchObject({
        state: "complete",
        owner: "github:11:101:1",
        originalReference: "github-asset:11:22:301",
      });
      if (result.state !== "complete") throw Error("completion");
      expect(result.scope).toEqual(input === retained ? operationScope : config);
      expect(result.operation).toBe(githubOperationFor(result.scope, input));
      expect(await f.writer().run(input, original)).toEqual(result);
    }
    expect(f.issues).toHaveLength(1);
    expect(f.comments).toHaveLength(2);
    expect(f.assets).toHaveLength(1);
  },
);
test("a retained create that lost its reply accepts the issue with its Todo label", async () => {
  const f = setup(),
    input = finding();
  f.lose.add("create");
  expect((await labelled(f).run(input, original)).state).toBe("pending");
  f.issues[0]!.status = status.backlog;
  expect((await f.writer().run(input, original)).state).toBe("pending");
  f.issues[0]!.labels.push(operationScope.todo);
  expect((await f.writer().run(input, original)).state).toBe("complete");
  expect(f.issues).toHaveLength(1);
});
test.each(["exact", "extra-label", "status-ignored"])(
  "a new issue has exactly its quality label and the Todo status: %s",
  async (mode) => {
    const f = setup(),
      input = finding();
    f.lose.add("create");
    await f.writer().run(input, original);
    const issue = f.issues[0]!;
    expect(issue.labels).toEqual([{ id: 33, name: "quality-bug" }]);
    expect(issue.status).toEqual(status.todo);
    if (mode === "extra-label") issue.labels.push({ id: 90, name: "needs-human" });
    if (mode === "status-ignored") issue.status = status.backlog;
    const result = await f.writer().run(input, original);
    expect(result.state).toBe(mode === "exact" ? "complete" : "pending");
    expect(f.issues).toHaveLength(1);
    expect(f.comments).toHaveLength(mode === "exact" ? 1 : 0);
  },
);

test.each(["create", "comment"] as const)(
  "legacy unresolved %s remains pending without resend",
  async (boundary) => {
    const f = legacy(boundary);
    if (boundary === "create") f.issues.length = 0;
    else f.comments.length = 0;
    expect((await f.writer().run(f.p.finding, original)).state).toBe("pending");
    expect(f.calls.filter((c) => c === "upload" || c.startsWith("POST /repos"))).toEqual([]);
  },
);
