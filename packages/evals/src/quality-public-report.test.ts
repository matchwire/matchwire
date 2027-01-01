import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { hash } from "./quality-artifacts";
import { config, finding, nativeFixture, nativeIssue, status } from "./quality-github-fixture";
import { GitHubPublicIntake, publicReportSchema } from "./quality-github-writer";
import type { GitHubTransport } from "./quality-github-transport";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function setup() {
  const f = nativeFixture(),
    dir = mkdtempSync(join(tmpdir(), "public-report-"));
  dirs.push(dir);
  const native = f.transport();
  const transport: GitHubTransport = {
    ...native,
    async json(method, path, data) {
      const reply = await native.json(method, path, data);
      const url = new URL(path, "https://api.github.com");
      if (url.pathname.endsWith("/issues") && method === "GET") {
        const label = url.searchParams.get("labels");
        const type = url.searchParams.get("type");
        reply.data = f.issues.filter((i) =>
          label ? i.labels.some((l) => l.name === label) : i.type?.name === type,
        );
      }
      // Only the service account writes generated reports and comments.
      for (const row of Array.isArray(reply.data) ? reply.data : [reply.data])
        if (row?.body !== undefined) Object.assign(row, { user: { id: row.id === 100 ? 9 : 8 } });
      return reply;
    },
  };
  const { releaseId: _, ...scope } = config;
  const matches = new Set<number>();
  const binding = {
    scope,
    writerId: 8,
    classify: async ({ id }: { id: number }) =>
      matches.has(id) ? ("same" as const) : ("distinct" as const),
  };
  const make = () => new GitHubPublicIntake(transport, binding, dir);
  const input = finding();
  const report = publicReportSchema.parse({
    occurrence: input.occurrence,
    cause: { identity: input.cause.identity, contract: "persist", path: input.cause.path },
    source: "daily-ui",
    queue: "quality-bug",
    repository: scope.repository,
    runId: 3,
    attempt: 2,
    trial: 4,
    sha: input.sourceSha,
    fixture: "sample",
    operation: "save",
    expected: "saved",
    actual: "changed",
    reached: ["open"],
    unchecked: ["refresh"],
    usage: "unknown",
  });
  const community = () => {
    const row = {
      ...nativeIssue(100, 42),
      type: { name: "Bug" },
      labels: [] as { id: number; name: string }[],
      body: "My report",
      assignees: [{ id: 77 }],
    };
    f.issues.push(row);
    matches.add(100);
    return row;
  };
  const submit = () => make().submit(report, hash(Buffer.from(JSON.stringify(report))));
  return { ...f, report, submit, community, make, matches, binding };
}
test.each(["daily-mcp", "daily-ui", "daily-api"] as const)(
  "only the reviewed synthetic projection crosses the %s boundary",
  async (source) => {
    const f = setup();
    f.report.source = source;
    if (source === "daily-api") f.report.usage = 0;
    const bytes = Buffer.from(JSON.stringify(f.report)),
      digest = hash(bytes);
    for (const value of [
      { actual: "Cookie session" },
      { source: "pull_request" },
      { fixture: "someone@example.org" },
      { operation: "postgres://example" },
      { note: "log" },
    ]) {
      const candidate = { ...f.report, ...value };
      expect(
        await f.make().submit(candidate, hash(Buffer.from(JSON.stringify(candidate)))),
      ).toEqual({
        state: "private",
      });
    }
    expect(await f.make().submit({ ...f.report, actual: "different" }, digest)).toEqual({
      state: "private",
    });
    expect(await f.make().submit(f.report, digest, Buffer.from("raw"))).toEqual({
      state: "private",
    });
    expect(f.calls).toEqual([]);
    expect(await f.make().submit(f.report, digest, bytes)).toMatchObject({ state: "complete" });
    expect(f.issues[0]?.body).toContain(JSON.stringify(f.report, null, 2));
    expect(f.issues[0]?.labels.map((l) => l.name)).toEqual(["quality-bug"]);
    expect(f.issues[0]?.type).toEqual({ name: "Bug" });
    expect(f.issues[0]?.status).toEqual(status.todo);
    expect(f.assets).toEqual([]);
  },
);
test.each(["status", "label-add", "comment"])(
  "the contributor's issue survives a lost %s response and repeated delivery",
  async (loss) => {
    const f = setup(),
      row = f.community();
    row.labels.push({ id: 39, name: "needs-human" });
    f.lose.add(loss);
    expect(await f.submit()).toMatchObject({ state: "pending" });
    for (let i = 0; i < 2; i++)
      expect(await f.submit()).toEqual({ state: "complete", owner: "github:11:100:42" });
    expect(f.issues).toHaveLength(1);
    expect(row).toMatchObject({ body: "My report", assignees: [{ id: 77 }] });
    expect(row.labels.map((l) => l.name)).toEqual(["needs-human", "quality-bug"]);
    expect(row.status).toEqual(status.todo);
    expect(f.calls.filter((c) => c.startsWith("PATCH"))).toHaveLength(1);
    expect(f.comments).toHaveLength(1);
  },
);
test("a later community report links to the original issue once and preserves verification", async () => {
  const f = setup();
  f.lose.add("create");
  expect(await f.submit()).toMatchObject({ state: "pending" });
  expect(await f.submit()).toMatchObject({ state: "complete" });
  const owner = f.issues[0];
  if (!owner) throw Error("missing owner");
  owner.status = status.started;
  owner.labels.push({ id: 36, name: "verification-pending" });
  const row = f.community();
  for (let i = 0; i < 2; i++)
    expect(await f.submit()).toMatchObject({ state: "complete", owner: "github:11:101:1" });
  expect(row.labels).toEqual([]);
  expect(owner.labels[1]?.name).toBe("verification-pending");
  expect(f.comments.map((c) => c.body)).toEqual(["Tracking the confirmed cause in #1."]);
});
test("copying a report with the same title cannot claim another cause", async () => {
  const f = setup(),
    row = f.community();
  f.matches.clear();
  row.title = "Quality: persist";
  row.body = `Public quality reproduction\n\n\`\`\`json\n${JSON.stringify(f.report, null, 2)}\n\`\`\``;
  expect(await f.submit()).toMatchObject({ state: "complete", owner: "github:11:102:2" });
  expect(f.issues).toHaveLength(2);
});
test.each(["missing", "conflict", "disabled", "incomplete", "unknown"])(
  "unresolved %s scope cannot write",
  async (fault) => {
    const f = setup();
    if (fault === "missing")
      f.labels.splice(
        f.labels.findIndex((l) => l.name === "verification-pending"),
        1,
      );
    if (fault === "disabled") f.report.queue = "quality-harness";
    if (fault === "conflict")
      f.issues.push({
        ...nativeIssue(),
        status: status.todo,
        labels: [
          { id: 33, name: "quality-bug" },
          { id: 36, name: "verification-pending" },
        ],
      });
    if (fault === "incomplete")
      f.override((_, path) =>
        path.includes("type=Bug") ? { status: 503, data: null, link: null } : undefined,
      );
    if (fault === "unknown") {
      f.community();
      f.binding.classify = async () => {
        throw Error("incomplete");
      };
    }
    expect(await f.submit()).toMatchObject({ state: "pending" });
    expect(f.calls.filter((c) => c.startsWith("POST") || c.startsWith("PATCH"))).toEqual([]);
  },
);
test("triage preserves a contributor issue that is already in progress", async () => {
  const f = setup(),
    row = f.community();
  row.status = status.started;
  expect(await f.submit()).toMatchObject({ state: "complete" });
  expect(row.labels.map((l) => l.name)).toEqual(["quality-bug"]);
  expect(row.status).toEqual(status.started);
});
test.each([true, false])(
  "a missing owner after submission never authorizes another creation (lost %s)",
  async (lost) => {
    const f = setup();
    if (lost) f.lose.add("create");
    expect((await f.submit()).state).toBe(lost ? "pending" : "complete");
    f.issues.splice(0);
    expect(await f.submit()).toMatchObject({ state: "pending" });
    expect(f.issues).toEqual([]);
  },
);
