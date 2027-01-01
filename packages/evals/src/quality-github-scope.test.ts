import { expect, test } from "vitest";
import { ZodError } from "zod";
import { WriterFault } from "./quality-writer-contract";
import { config, nativeIssue, status } from "./quality-github-scope-fixture";
import {
  issueSchema,
  ownerId,
  ownerRef,
  relations,
  resolveScope,
  validateIssue,
} from "./quality-github-scope";
import { API, type GitHubReply, type GitHubTransport } from "./quality-github-transport";
const path = `/repos/${config.repository}`;
const ref = { repository: config.repository, repositoryId: 11, id: 101, number: 1 };

test("identity extraction preserves writer fault and schema-error boundaries", () => {
  expect(() => ownerRef("github:12:101:1", config)).toThrow(WriterFault);
  expect(() => ownerRef("github:11:0:1", config)).toThrow(WriterFault);
  expect(() => ownerRef("github:11:9007199254740992:1", config)).toThrow(ZodError);
  expect(() => ownerRef("issue-1", config)).toThrow(WriterFault);
  expect(() => validateIssue({ ...nativeIssue(), id: 102 }, ref)).toThrow(WriterFault);
  expect(() => validateIssue({ ...nativeIssue(), id: 0 }, ref)).toThrow(ZodError);
  expect(validateIssue(nativeIssue(), ref).id).toBe(101);
});
function service() {
  const rows = new Map<string, unknown>([
    [path, { id: 11, full_name: config.repository, archived: false, has_issues: true }],
    [`${path}/labels/quality-bug`, { id: 33, name: "quality-bug" }],
    [`${path}/issues/1`, nativeIssue()],
    [
      `${path}/releases/22`,
      {
        id: 22,
        url: `${API}${path}/releases/22`,
        upload_url: `https://uploads.github.com${path}/releases/22/assets{?name,label}`,
      },
    ],
    ["/graphql", { data: { node: { id: "I_101", parent: null } } }],
  ]);
  const replies = new Map<string, GitHubReply>(),
    calls: string[] = [];
  for (const suffix of ["sub_issues", "dependencies/blocking", "dependencies/blocked_by"])
    rows.set(`${path}/issues/1/${suffix}?per_page=100&page=1`, []);
  const transport: GitHubTransport = {
    async json(method, url) {
      calls.push(`${method} ${url}`);
      return (
        replies.get(url) ?? { status: rows.has(url) ? 200 : 404, data: rows.get(url), link: null }
      );
    },
    async upload() {
      throw Error("unexpected upload");
    },
    async download() {
      throw Error("unexpected download");
    },
  };
  return { rows, replies, calls, transport };
}
test("label and single-Issue scope resolve exact native identity without writes", async () => {
  const f = service();
  expect(await resolveScope(f.transport, config)).toEqual(config);
  const single = { ...config, selection: { kind: "issue" as const, id: 101, number: 1 } };
  expect(await resolveScope(f.transport, single)).toEqual(single);
  expect(f.calls.every((call) => call.startsWith("GET "))).toBe(true);
  expect(ownerRef(ownerId(ref), config)).toEqual(ref);
});
test.each([
  [path, { id: 12, full_name: config.repository, archived: false, has_issues: true }],
  [`${path}/labels/quality-bug`, { id: 34, name: "quality-bug" }],
  [`${path}/labels/quality-bug`, { id: 33, name: "foreign" }],
  [
    `${path}/releases/22`,
    {
      id: 22,
      url: `${API}${path}/releases/22`,
      upload_url: "https://uploads.github.com/repos/foreign/repo/releases/22/assets{?name,label}",
    },
  ],
])("scope identity mismatch at %s is refused", async (url, value) => {
  const f = service();
  f.rows.set(url, value);
  await expect(resolveScope(f.transport, config)).rejects.toThrow();
});
test.each(["id", "number", "url", "repository_url", "pull_request"])(
  "single-Issue %s mismatch is refused",
  async (field) => {
    const issue = {
      ...nativeIssue(),
      [field]:
        field === "pull_request"
          ? {}
          : field.endsWith("url")
            ? `${API}/repos/foreign/repo/issues/1`
            : 999,
    };
    expect(() => validateIssue(issue, ref)).toThrow();
    const f = service();
    f.rows.set(`${path}/issues/1`, issue);
    await expect(
      resolveScope(f.transport, { ...config, selection: { kind: "issue", id: 101, number: 1 } }),
    ).rejects.toThrow();
  },
);
test.each(["node_id", "state_reason", "url", "repository_url"])(
  "native %s ceiling refuses excess without truncation",
  (field) => {
    const max = field.endsWith("url") ? 2048 : 256;
    const value = field.endsWith("url")
      ? `https://example.com/${"x".repeat(max - 20)}`
      : "x".repeat(max);
    expect(issueSchema.safeParse({ ...nativeIssue(), [field]: value }).success).toBe(true);
    expect(issueSchema.safeParse({ ...nativeIssue(), [field]: `${value}x` }).success).toBe(false);
  },
);
test("parent preserves REST IDs beyond GraphQL Int range and every relation paginates", async () => {
  const f = service(),
    other = nativeIssue(4_000_000_000, 2);
  f.rows.set("/graphql", {
    data: {
      node: {
        id: "I_101",
        parent: { id: other.node_id, number: 2, repository: { nameWithOwner: config.repository } },
      },
    },
  });
  f.rows.set(`${path}/issues/2`, other);
  for (const suffix of ["sub_issues", "dependencies/blocking", "dependencies/blocked_by"]) {
    const collection = `${path}/issues/1/${suffix}?per_page=100&page=`;
    f.replies.set(`${collection}1`, {
      status: 200,
      data: [other],
      link: `<${API}${collection.replace(path, "/repositories/11")}2>; rel="next", <${API}${collection.replace(path, "/repositories/11")}2>; rel="last"`,
    });
    f.rows.set(
      `${collection.replace(path, "/repositories/11")}2`,
      Array.from({ length: 100 }, (_, i) => nativeIssue(103 + i, 3 + i)),
    );
  }
  const result = await relations(f.transport, nativeIssue(), ref);
  expect(result.parent).toEqual({ ...ref, id: 4_000_000_000, number: 2 });
  for (const entries of [result.children, result.blocks, result.blockedBy])
    expect(entries.map((entry) => entry.id).sort((a, b) => a - b)).toEqual([
      ...Array.from({ length: 100 }, (_, i) => 103 + i),
      4_000_000_000,
    ]);
});
test.each([
  "missing-parent",
  "foreign-parent",
  "long-parent",
  "denied",
  "foreign-row",
  "truncated",
])("incomplete relation %s refuses", async (fault) => {
  const f = service();
  if (fault === "missing-parent") f.rows.set("/graphql", { data: { node: { id: "I_101" } } });
  if (fault === "foreign-parent" || fault === "long-parent") {
    f.rows.set("/graphql", {
      data: {
        node: {
          id: "I_101",
          parent: {
            id: fault === "long-parent" ? "x".repeat(257) : "I_999",
            number: 1,
            repository: { nameWithOwner: config.repository },
          },
        },
      },
    });
  }
  const url = `${path}/issues/1/sub_issues?per_page=100&page=1`;
  if (fault === "denied") f.replies.set(url, { status: 403, data: [], link: null });
  if (fault === "foreign-row")
    f.rows.set(url, [{ ...nativeIssue(), url: `${API}/repos/foreign/repo/issues/1` }]);
  if (fault === "truncated")
    f.replies.set(url, {
      status: 200,
      data: [nativeIssue()],
      link: `<${API}${path}/issues/1/sub_issues?per_page=100&page=2>; rel="next"`,
    });
  await expect(relations(f.transport, nativeIssue(), ref)).rejects.toThrow();
});

// The service retains native state across transports, just as a resumed driver does.
import { nativeFixture } from "./quality-github-fixture";
import {
  prepareGitHubLifecycle,
  advanceGitHubLifecycle,
  readScopeReadiness,
} from "./quality-github-scope";
function lifecycleFixture() {
  const f = nativeFixture();
  const label = (name: string) => f.labels.find((row) => row.name === name)!;
  f.issues.push({
    ...nativeIssue(),
    status: status.todo,
    labels: [label("quality-bug")],
    assignees: [{ id: 9 }],
  });
  return {
    ...f,
    label,
    names: () => f.issues[0]!.labels.map((row) => row.name),
    prepare: (change: Parameters<typeof prepareGitHubLifecycle>[2]) =>
      prepareGitHubLifecycle(f.transport(), ref, change),
  };
}
test("owned transitions change one field at a time, preserving unrelated native fields", async () => {
  const f = lifecycleFixture();
  f.issues.push(nativeIssue(102, 2));
  f.parents.set(101, 102);
  const before = structuredClone(f.issues[0]);
  for (const [change, state] of [
    [{ status: "In progress" }, "in-progress"],
    [{ add: ["verification-pending"] }, "verification-pending"],
  ] as const) {
    const intent = await f.prepare(structuredClone(change) as Parameters<typeof f.prepare>[0]);
    expect(await advanceGitHubLifecycle(f.transport(), intent)).toEqual({ complete: true });
    expect(await advanceGitHubLifecycle(f.transport(), intent)).toEqual({ complete: true });
    expect((await readScopeReadiness(f.transport(), intent.scope)).candidates[0]).toMatchObject({
      state,
      eligible: false,
    });
  }
  expect({ ...f.issues[0], labels: before!.labels, status: before!.status }).toEqual(before);
  expect(f.parents.get(101)).toBe(102);
  expect(f.names()).toEqual(["quality-bug", "verification-pending"]);
  expect(f.calls.filter((call) => /^(POST \/repos|PATCH|DELETE)/.test(call))).toHaveLength(2);
});
test("a hold and its release never make the issue selectable on the way", async () => {
  const f = lifecycleFixture();
  const run = async (change: Parameters<typeof f.prepare>[0]) => {
    const intent = await f.prepare(change);
    for (let isDone = false; !isDone; ) {
      isDone = (await advanceGitHubLifecycle(f.transport(), intent)).complete;
      const [row] = (await readScopeReadiness(f.transport(), intent.scope)).candidates;
      expect(row?.eligible).toBe(false);
    }
  };
  await run({ status: "In progress" });
  await run({ status: "Todo", add: ["held"] });
  expect(f.names()).toEqual(["quality-bug", "held"]);
  expect(f.issues[0]!.status).toEqual(status.todo);
  await run({ status: "In progress", remove: ["held"] });
  expect(f.names()).toEqual(["quality-bug"]);
  expect(f.issues[0]!.status).toEqual(status.started);
});
const resume = { status: "In progress" as const, remove: ["held" as const] };
test.each(["status", "label-remove"])(
  "lost %s reply reconciles without duplicate patch",
  async (lost) => {
    const f = lifecycleFixture();
    f.issues[0]!.labels.push(f.label("held"));
    const intent = await f.prepare(resume);
    if (lost === "label-remove") await advanceGitHubLifecycle(f.transport(), intent);
    f.lose.add(lost);
    await expect(advanceGitHubLifecycle(f.transport(), intent)).rejects.toThrow(
      "lost native reply",
    );
    expect(intent.steps.some((step) => step.status === "unknown")).toBe(true);
    const retained = structuredClone(intent);
    while (!(await advanceGitHubLifecycle(f.transport(), retained)).complete) {
      /* resume */
    }
    expect(f.names()).toEqual(["quality-bug"]);
    expect(f.issues[0]!.status).toEqual(status.started);
    expect(f.calls.filter((call) => call.startsWith("PATCH"))).toHaveLength(1);
    expect(f.calls.filter((call) => call.startsWith("DELETE"))).toHaveLength(1);
  },
);
test("a status that GitHub ignored stays pending; a foreign matching label cannot authorize its removal", async () => {
  const f = lifecycleFixture(),
    intent = await f.prepare({ status: "In progress" });
  // GitHub answers 200 and leaves the status alone when the account may not set it.
  f.override((method) =>
    method === "PATCH" ? { status: 200, data: f.issues[0], link: null } : undefined,
  );
  for (let i = 0; i < 2; i++)
    await expect(advanceGitHubLifecycle(f.transport(), intent)).rejects.toThrow(
      "lifecycle-response-pending",
    );
  f.override(undefined);
  expect(f.issues[0]!.status).toEqual(status.todo);
  const other = await f.prepare({ add: ["held"] });
  f.issues[0]!.labels.push(f.label("held"));
  await expect(advanceGitHubLifecycle(f.transport(), other)).rejects.toThrow(
    "lifecycle-foreign-change",
  );
  expect(other.steps[0]?.status).toBe("unexecuted");
});
test.each(["foreign-label", "foreign-status", "label-id", "closed", "identity", "unreadable"])(
  "interrupted transition keeps %s pending without normalizing it",
  async (fault) => {
    const f = lifecycleFixture();
    f.issues[0]!.labels.push(f.label("held"));
    const intent = await f.prepare(resume);
    await advanceGitHubLifecycle(f.transport(), intent);
    if (fault === "foreign-label") f.issues[0]!.labels.push(f.label("needs-human"));
    if (fault === "foreign-status") f.issues[0]!.status = status.todo;
    if (fault === "label-id") f.label("held").id = 999;
    if (fault === "closed") f.issues[0]!.state = "closed";
    if (fault === "identity") f.issues[0]!.id = 999;
    if (fault === "unreadable") f.override(() => ({ status: 404, data: null, link: null }));
    const before = structuredClone(f.issues);
    await expect(advanceGitHubLifecycle(f.transport(), intent)).rejects.toThrow();
    expect(f.issues).toEqual(before);
    expect(f.calls.some((call) => call.startsWith("DELETE"))).toBe(false);
  },
);
test("a merge or an unverified close never clears a native dependency", async () => {
  const f = lifecycleFixture();
  const dependent = { ...nativeIssue(102, 2), status: status.todo };
  f.issues.push(dependent);
  f.blocks.set(101, [102]);
  const scope = { ...config, selection: { kind: "issue" as const, id: 102, number: 2 } };
  const { releaseId: _, ...readScope } = scope;
  f.issues[0]!.labels = [f.label("verification-pending")];
  f.issues[0]!.status = status.started;
  f.issues[0]!.state = "closed";
  f.issues[0]!.state_reason = "completed";
  expect(
    (await readScopeReadiness(f.transport(), readScope)).candidates[0]?.dependenciesComplete,
  ).toBe(false);
  f.issues[0]!.labels = [];
  f.issues[0]!.state = "open";
  expect(
    (await readScopeReadiness(f.transport(), readScope)).candidates[0]?.dependenciesComplete,
  ).toBe(false);
  f.issues[0]!.state = "closed";
  expect(
    (await readScopeReadiness(f.transport(), readScope)).candidates[0]?.dependenciesComplete,
  ).toBe(true);
});
test("foreign labels added during a transition survive each subsequent patch", async () => {
  const f = lifecycleFixture(),
    intent = await f.prepare({ status: "In progress", add: ["needs-human"] });
  await advanceGitHubLifecycle(f.transport(), intent);
  f.labels.push({ id: 99, name: "foreign" });
  f.issues[0]!.labels.push({ id: 99, name: "foreign" });
  await advanceGitHubLifecycle(f.transport(), intent);
  expect(f.names()).toEqual(["quality-bug", "needs-human", "foreign"]);
  expect(f.issues[0]!.status).toEqual(status.started);
});
