import { expect, test } from "vitest";
import { githubLifecycleLabels } from "./quality-github-scope";
import { config, nativeIssue, status } from "./quality-github-scope-fixture";
import { API, type GitHubReply, type GitHubTransport } from "./quality-github-transport";
import { qualitySweepStartComment, readQualitySweepAllowance } from "./quality-sweep-admission";
import type { QualitySweepStart } from "./quality-sweep-budget";

const path = `/repos/${config.repository}`,
  url = `https://github.com/${config.repository}`,
  scopes: [string, ...string[]] = [`${url}/labels/quality-bug`, `${url}/labels/quality-harness`];
const labels = [
  "quality-bug",
  "quality-harness",
  ...Object.values(githubLifecycleLabels).flat(),
].map((name, index) => ({ id: index + 1, name }));
const key = (number: number) => `github:11:${number + 100}:${number}`;
const now = Date.parse("2026-03-08T16:00:00Z"),
  writerId = 7;

type State = {
  labels: string[];
  status?: { category: string };
  state?: "open" | "closed";
  reason?: string | null;
  closedBy?: { id: number; login: string } | null;
};
const maintainer = { id: 9, login: "maintainer" };
const issue = (
  number: number,
  {
    labels: names,
    status: native = status.todo,
    state = "open",
    reason = null,
    closedBy = null,
  }: State,
) => ({
  ...nativeIssue(number + 100, number),
  closed_by: closedBy,
  labels: names.map((name) => labels.find((label) => label.name === name)!),
  status: native,
  state,
  state_reason: reason,
});
const verified: State = {
  labels: ["quality-bug"],
  state: "closed",
  reason: "completed",
};
const declined: State = {
  labels: ["quality-bug"],
  state: "closed",
  reason: "not_planned",
  closedBy: maintainer,
};
const pull = (ref: string, repositoryId: number | null = 11) => ({
  id: 1,
  state: "open",
  head: { ref, repo: repositoryId && { id: repositoryId } },
});
const start = (number: number, startedAt = "2026-03-08T15:10:00Z"): QualitySweepStart => ({
  startId: `start:${number}`,
  unit: key(number),
  kind: "bug",
  scopes: [scopes[0]],
  startedAt,
  localDate: "2026-03-09",
  timeZone: "Asia/Tokyo",
});
const comment = (value: QualitySweepStart, number: number, user = writerId, id = number) => ({
  id,
  body: qualitySweepStartComment(value),
  issue_url: `${API}${path}/issues/${number}`,
  user: { id: user },
});

/** GitHub as a read-only service. `fail` makes every matching read answer 502. */
function github(
  issues: ReturnType<typeof issue>[],
  comments: ReturnType<typeof comment>[] = [],
  fail?: RegExp,
  { permission = "write", userId = maintainer.id, pulls = [] as ReturnType<typeof pull>[] } = {},
) {
  const calls: string[] = [];
  const transport: GitHubTransport = {
    async json(method, value, body): Promise<GitHubReply> {
      calls.push(`${method} ${value}`);
      if (fail?.test(value)) return { status: 502, data: null, link: null };
      const parsed = new URL(value, API),
        route = parsed.pathname;
      let data: unknown;
      if (route === path)
        data = { id: 11, full_name: config.repository, archived: false, has_issues: true };
      else if (route === `${path}/labels`) data = labels;
      else if (route.startsWith(`${path}/labels/`))
        data = labels.find((row) => row.name === decodeURIComponent(route.split("/").at(-1)!));
      else if (route === `${path}/issues/comments`) data = comments;
      else if (route === `${path}/pulls`) data = pulls;
      else if (route === `${path}/collaborators/maintainer/permission`)
        data = { permission, user: { id: userId } };
      else if (route === `${path}/issues`)
        data = issues.filter((row) =>
          row.labels.some((label) => label.name === parsed.searchParams.get("labels")),
        );
      else if (route === "/graphql")
        data = {
          data: {
            node: { id: (body as { variables: { id: string } }).variables.id, parent: null },
          },
        };
      else if (/\/issues\/\d+$/.test(route))
        data = issues.find((row) => row.number === Number(route.split("/").at(-1)));
      else if (/\/(sub_issues|blocking|blocked_by)$/.test(route)) data = [];
      return { status: data === undefined ? 404 : 200, data, link: null };
    },
    async upload() {
      throw Error("unexpected upload");
    },
    async download() {
      throw Error("unexpected download");
    },
  };
  const read = (patch: Partial<Parameters<typeof readQualitySweepAllowance>[1]> = {}) =>
    readQualitySweepAllowance(transport, {
      unit: key(2),
      scopes,
      starts: [],
      writerId,
      now,
      timeZone: "Asia/Tokyo",
      remaining: 1,
      ...patch,
    });
  return { read, calls };
}
const todo = issue(2, { labels: ["quality-harness"] });
const ready = { status: "ready", remaining: 1, localDate: "2026-03-09", timeZone: "Asia/Tokyo" };
const pending = (reason: string) => ({ status: "pending", reason });

test("admits a start when every earlier unit is verified, and writes nothing", async () => {
  const f = github([issue(1, verified), todo], [comment(start(1), 1)]);
  expect(await f.read({ starts: [start(1)] })).toEqual(ready);
  expect(f.calls.every((call) => call.startsWith("GET ") || call === "POST /graphql")).toBe(true);
});

test.each<[string, State]>([
  ["in progress", { labels: ["quality-bug"], status: status.started }],
  [
    "awaiting verification",
    { labels: ["quality-bug", "verification-pending"], status: status.started },
  ],
  ["held in progress", { labels: ["quality-bug", "held"], status: status.started }],
])("holds while another unit is %s, even when no local start names it", async (_, state) => {
  expect(await github([issue(1, state), todo]).read()).toEqual(pending("owned work unresolved"));
});

test.each<[string, State]>([
  ["back in todo", { labels: ["quality-bug"] }],
  ["closed without verification", { ...verified, labels: ["quality-bug", "verification-pending"] }],
  ["closed without a reason", { ...declined, reason: null }],
  ["reopened after a decline", { ...declined, state: "open", reason: "reopened" }],
  ["moved out of the scopes", { labels: [], status: status.started }],
])("holds while a started unit is %s", async (_, state) => {
  const f = github([issue(1, state), todo], [comment(start(1), 1)]);
  expect(await f.read({ starts: [start(1)] })).toEqual(pending("owned work unresolved"));
});

test.each(["not_planned", "duplicate"])(
  "a unit closed as %s by a writer frees the start",
  async (reason) => {
    const closed = issue(1, { ...declined, reason });
    // Another unit's branch, a longer number and a fork's branch are not this unit's work.
    const pulls = [
      pull("feature/gh-11-2"),
      pull("feature/gh-11-10"),
      pull("feature/gh-11-1", 12),
      pull("feature/gh-11-1", null),
    ].map((row, index) => ({ ...row, id: index + 1 }));
    for (const permission of ["write", "admin"]) {
      const f = github([closed, todo], [comment(start(1), 1)], undefined, { permission, pulls });
      expect(await f.read({ starts: [start(1)] })).toEqual(ready);
    }
  },
);

test("a declined unit holds while its closer is not confirmed as a writer", async () => {
  const comments = [comment(start(1), 1)],
    closed = [issue(1, declined), todo];
  for (const answer of [{ permission: "read" }, { permission: "none" }, { userId: 8 }])
    expect(await github(closed, comments, undefined, answer).read({ starts: [start(1)] })).toEqual(
      pending("owned work unresolved"),
    );
  const unknown = [issue(1, { ...declined, closedBy: null }), todo];
  expect(await github(unknown, comments).read({ starts: [start(1)] })).toEqual(
    pending("GitHub state unreadable"),
  );
});

test.each(["feature/gh-11-1", "feature/gh-11-1-retry", "Feature/GH-11-1"])(
  "a declined unit holds while its pull request from %s is open",
  async (ref) => {
    const f = github([issue(1, declined), todo], [comment(start(1), 1)], undefined, {
      pulls: [pull(ref)],
    });
    expect(await f.read({ starts: [start(1)] })).toEqual(pending("owned work unresolved"));
  },
);

test.each([
  ["closer's permission", /\/permission$/],
  ["open pull requests", /\/pulls\?/],
])("holds when the %s cannot be read", async (_, fail) => {
  const f = github([issue(1, declined), todo], [comment(start(1), 1)], fail);
  expect(await f.read({ starts: [start(1)] })).toEqual(pending("GitHub state unreadable"));
});

test("a new local day does not release an unfinished unit", async () => {
  const old = start(1, "2026-03-01T15:10:00Z");
  const f = github([issue(1, { labels: ["quality-bug"] }), todo]);
  expect(await f.read({ starts: [{ ...old, localDate: "2026-03-02" }] })).toEqual(
    pending("owned work unresolved"),
  );
});

test("the unit itself may already be in progress, and its own start still counts", async () => {
  const own = issue(2, { labels: ["quality-harness"], status: status.started });
  const mine = { ...start(2), kind: "harness" as const };
  const f = github([issue(1, verified), own], [comment(start(1), 1), comment(mine, 2)]);
  expect(await f.read({ starts: [mine] })).toEqual(pending("start history disagrees"));
  expect(await f.read({ starts: [start(1), mine] })).toEqual({ ...ready, remaining: 0 });
});

test.each([
  ["repository", /\/repos\/test\/repo$/],
  ["label definitions", /\/labels\?/],
  ["issue list", /\/issues\?/],
  ["dependencies", /\/blocked_by/],
  ["started unit", /\/issues\/1$/],
  ["start comments", /\/issues\/comments/],
])("holds when the %s cannot be read", async (_, fail) => {
  const f = github([issue(1, verified), todo], [comment(start(1), 1)], fail);
  expect(await f.read({ starts: [start(1)] })).toEqual(pending("GitHub state unreadable"));
});

test("holds when an open issue has no readable state", async () => {
  const f = github([issue(1, { labels: ["quality-bug"], status: { category: "other" } }), todo]);
  expect(await f.read()).toEqual(pending("issue state unreadable"));
});

test("holds when the local history and the start comments disagree", async () => {
  const issues = [issue(1, verified), todo];
  const disagrees = pending("start history disagrees");
  // Lost locally, never posted, altered, posted on another issue.
  expect(await github(issues, [comment(start(1), 1)]).read()).toEqual(disagrees);
  expect(await github(issues).read({ starts: [start(1)] })).toEqual(disagrees);
  const altered = { ...start(1), kind: "harness" as const };
  expect(await github(issues, [comment(altered, 1)]).read({ starts: [start(1)] })).toEqual(
    disagrees,
  );
  expect(await github(issues, [comment(start(1), 2)]).read({ starts: [start(1)] })).toEqual(
    disagrees,
  );
  const broken = { ...comment(start(1), 1), body: "Quality sweep start\n\nsoon" };
  expect(await github(issues, [broken]).read({ starts: [start(1)] })).toEqual(
    pending("GitHub state unreadable"),
  );
});

test("ignores a start comment by another account", async () => {
  expect(await github([issue(1, verified), todo], [comment(start(1), 1, 8)]).read()).toEqual(ready);
});

test("holds for a unit outside the scopes, another repository and an empty scope list", async () => {
  const f = github([todo]);
  expect(await f.read({ unit: key(3) })).toEqual(pending("unit outside the scopes"));
  expect(await f.read({ unit: "github:12:102:2" })).toEqual(pending("one repository required"));
  expect(await f.read({ scopes: [] as unknown as typeof scopes })).toEqual(
    pending("GitHub state unreadable"),
  );
});
