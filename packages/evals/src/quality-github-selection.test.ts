import { expect, test } from "vitest";
import {
  githubLifecycleLabels,
  githubPriorities,
  readScopeCandidates,
  resolveReadScope,
  resolveScope,
  scopeFromUrl,
  type NativeIssue,
} from "./quality-github-scope";
import { config, nativeIssue, status } from "./quality-github-scope-fixture";
import { API, type GitHubReply, type GitHubTransport } from "./quality-github-transport";

const path = `/repos/${config.repository}`,
  url = `https://github.com/${config.repository}`;
const labelUrl = `${url}/labels/general`,
  key = "github:11:101:1";
const labels = ["general", ...Object.values(githubLifecycleLabels).flat()].map((name, i) => ({
  id: i + 1,
  name,
}));
const label = (name: string) => labels.find((row) => row.name === name)!;
function issue(number = 1, names: string[] = [], native: Partial<NativeIssue> = {}): NativeIssue {
  return {
    ...nativeIssue(number + 100, number),
    status: status.todo,
    labels: ["general", ...names].map(label),
    ...native,
  };
}
const prioritized = (name: string): Partial<NativeIssue> => ({
  issue_field_values: [
    { issue_field_name: "Effort", single_select_option: { name: "Low" } },
    { issue_field_name: "Priority", single_select_option: { name } },
  ],
});
function service() {
  const issues = [issue()],
    calls: string[] = [],
    overrides = new Map<string, GitHubReply>();
  let definitions = labels;
  const transport: GitHubTransport = {
    async json(method, value, body) {
      calls.push(`${method} ${value}`);
      if (overrides.has(value)) return overrides.get(value)!;
      const parsed = new URL(value, API),
        route = parsed.pathname;
      let data: unknown;
      if (route === path)
        data = { id: 11, full_name: config.repository, archived: false, has_issues: true };
      else if (route === `${path}/labels`)
        data = definitions.map((row) => ({ ...row, color: "ffffff" }));
      else if (route.startsWith(`${path}/labels/`))
        data = {
          ...label(decodeURIComponent(route.slice(`${path}/labels/`.length))),
          color: "ffffff",
        };
      else if (route === `${path}/issues`)
        data = issues.filter((row) => row.labels.some((entry) => entry.name === "general"));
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
  return {
    issues,
    calls,
    overrides,
    transport,
    definitions: (value: typeof labels) => {
      definitions = value;
    },
    read: (activity = "absent", held = new Set<string>()) =>
      readScopeCandidates(transport, labelUrl, async () => activity, held),
  };
}
const reply = (data: unknown): GitHubReply => ({ status: 200, data, link: null });
test("general label and Issue scopes need no release and preserve qualified identity", async () => {
  const f = service(),
    result = await f.read();
  expect(result.selected).toMatchObject({
    key,
    issueUrl: `${url}/issues/1`,
    eligible: true,
    priority: 4,
  });
  expect(result.selected?.dependenciesComplete).toBe(true);
  expect(
    (await readScopeCandidates(f.transport, `${url}/issues/1`, async () => "absent")).selected?.key,
  ).toBe(key);
  expect(f.calls.every((call) => call.startsWith("GET ") || call === "POST /graphql")).toBe(true);
  expect(f.calls.some((call) => call.includes("releases"))).toBe(false);
  await expect(
    resolveScope(f.transport, { ...config, selection: { kind: "label", ...label("general") } }),
  ).rejects.toThrow("scope-not-bug-only");
  await expect(
    resolveScope(f.transport, { ...config, selection: { kind: "issue", id: 101, number: 1 } }),
  ).rejects.toThrow();
});
test.each([
  `${url}/pull/1`,
  `${url}/issues/01`,
  `${url}/issues/0`,
  `${url}/issues/9007199254740992`,
  `${url}/issues/1?q=1`,
  `${url}/issues/1\n`,
  `${url}/labels/%`,
  `${url}/milestone/1`,
  "https://github.com/test/repo",
])("invalid scope %s never selects", async (value) => {
  await expect(scopeFromUrl(service().transport, value)).rejects.toThrow();
});
test("empty scope and unknown label never widen the population", async () => {
  const f = service();
  f.issues.splice(0);
  expect((await f.read()).selected).toBeNull();
  await expect(scopeFromUrl(f.transport, `${url}/labels/unknown`)).rejects.toThrow();
});
test.each(["repository", "label", "issue", "pr"])("native %s mismatch refuses", async (fault) => {
  const f = service();
  if (fault === "repository") f.overrides.set(path, reply({ id: 11, full_name: "other/repo" }));
  if (fault === "label") f.overrides.set(`${path}/labels/general`, reply({ id: 1, name: "other" }));
  if (fault === "issue")
    f.overrides.set(
      `${path}/issues/1`,
      reply({ ...issue(), repository_url: `${API}/repos/other/repo` }),
    );
  if (fault === "pr") f.overrides.set(`${path}/issues/1`, reply({ ...issue(), pull_request: {} }));
  await expect(
    scopeFromUrl(f.transport, fault === "label" ? labelUrl : `${url}/issues/1`),
  ).rejects.toThrow();
});
test("bound read scope rejects wrong native repository and Issue IDs", async () => {
  const f = service();
  for (const [repositoryId, id] of [
    [12, 101],
    [11, 102],
  ])
    await expect(
      resolveReadScope(f.transport, {
        repository: config.repository,
        repositoryId: repositoryId!,
        selection: { kind: "issue", id: id!, number: 1 },
      }),
    ).rejects.toThrow();
});
test.each<[string, string[], Partial<NativeIssue>]>([
  ["Backlog", [], { status: status.backlog }],
  ["older than statuses", [], { status: null }],
  ["without a readable status", [], { status: undefined }],
  ["with an unknown status", [], { status: { category: "other" } }],
  ["in two build orders", ["foundation", "stage1"], {}],
  ["Todo and awaiting verification", ["verification-pending"], {}],
  ["awaiting verification", ["verification-pending"], { status: status.started }],
  ["in progress", [], { status: status.started }],
  ["waiting for its Start date", [], { issue_field_values: [{ issue_field_name: "Start date" }] }],
  ["labelled twice", ["needs-human", "needs-human"], {}],
])("an issue %s is withheld with zero mutations", async (_, names, native) => {
  const f = service();
  f.issues[0] = issue(1, names, native);
  expect((await f.read()).selected).toBeNull();
  expect(f.calls.every((call) => call.startsWith("GET ") || call === "POST /graphql")).toBe(true);
});
test("missing definitions, conflicting IDs, invocation hold and closed Todo withhold", async () => {
  const f = service();
  f.definitions(labels.filter((row) => row.name !== "verification-pending"));
  await expect(f.read()).rejects.toThrow();
  f.definitions(labels);
  f.issues[0]!.labels.push({ id: 999, name: "mcp" });
  expect((await f.read()).selected).toBeNull();
  f.issues[0] = issue();
  expect((await f.read("absent", new Set([key]))).selected).toBeNull();
  f.issues[0]!.state = "closed";
  f.issues[0]!.state_reason = "not_planned";
  expect((await f.read()).selected).toBeNull();
});
test.each(["active", "unknown", "unclaimed", "", "other"])(
  "activity %s withholds",
  async (activity) => {
    expect((await service().read(activity)).selected).toBeNull();
  },
);
test("stale activity is selectable without taking over", async () => {
  expect((await service().read("stale")).selected?.key).toBe(key);
});
test.each(["open", "not_planned", "pending", "complete", "unreadable"])(
  "outside-scope dependency %s is read natively",
  async (state) => {
    const f = service(),
      dependency = issue(2, state === "pending" ? ["verification-pending"] : []);
    dependency.state = state === "open" ? "open" : "closed";
    dependency.state_reason = state === "not_planned" ? "not_planned" : "completed";
    f.issues.push(dependency);
    f.overrides.set(
      `${path}/issues/1/dependencies/blocked_by?per_page=100&page=1`,
      reply([dependency]),
    );
    if (state === "unreadable")
      f.overrides.set(`${path}/issues/2`, { status: 404, data: null, link: null });
    if (state === "unreadable") await expect(f.read()).rejects.toThrow();
    else expect((await f.read()).selected?.key ?? null).toBe(state === "complete" ? key : null);
  },
);
test.each(["issues", "labels", "issues/1/dependencies/blocked_by"])(
  "later %s page failure never becomes empty",
  async (collection) => {
    const f = service(),
      filter = collection === "issues" ? "state=all&labels=general&" : "";
    const first = `${path}/${collection}?${filter}per_page=100&page=1`;
    f.overrides.set(first, {
      ...reply(collection === "labels" ? labels : [issue(2)]),
      link: `<${API}${path}/${collection}?${filter}per_page=100&page=2>; rel="next"`,
    });
    f.overrides.set(`${path}/${collection}?${filter}per_page=100&page=2`, {
      status: 404,
      data: [],
      link: null,
    });
    await expect(f.read()).rejects.toThrow();
  },
);
test("wrong repository dependency identity fails closed", async () => {
  const f = service();
  f.overrides.set(
    `${path}/issues/1/dependencies/blocked_by?per_page=100&page=1`,
    reply([{ ...issue(2), url: `${API}/repos/other/repo/issues/2` }]),
  );
  await expect(f.read()).rejects.toThrow();
});
test("ranking is human tier, build order, priority, canonical key independent of input order", async () => {
  const f = service();
  f.issues.splice(
    0,
    1,
    ...[
      issue(1, ["needs-human", "foundation"], prioritized("Urgent")),
      ...githubLifecycleLabels.order.map((order, i) => issue(i + 2, [order])),
      ...githubPriorities.map((priority, i) => issue(i + 7, [], prioritized(priority))),
      issue(11),
      issue(12),
    ],
  );
  const numbers = async () => (await f.read()).candidates.map((row) => row.ref.number);
  expect(await numbers()).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 1]);
  f.issues.reverse();
  expect(await numbers()).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 1]);
});

test("same Issue number in another native repository keeps a different canonical key", async () => {
  const f = service();
  const transport: GitHubTransport = {
    ...f.transport,
    async json(method, path, body) {
      const reply = await f.transport.json(
        method,
        path.replaceAll("other/repo", "test/repo"),
        body,
      );
      const data = JSON.parse(JSON.stringify(reply.data).replaceAll("test/repo", "other/repo"));
      if (path === "/repos/other/repo") data.id = 12;
      return { ...reply, data };
    },
  };
  expect(
    (
      await readScopeCandidates(
        transport,
        "https://github.com/other/repo/issues/1",
        async () => "absent",
      )
    ).selected?.key,
  ).toBe("github:12:101:1");
  expect((await f.read()).selected?.key).toBe(key);
});
test("conflicting native open/completed state is unknown rather than ready", async () => {
  const f = service();
  f.issues[0]!.state_reason = "completed";
  expect((await f.read()).selected).toBeNull();
});

test("owned readiness observes bound scope without pretending absent activity", async () => {
  const f = service();
  const scope = await scopeFromUrl(f.transport, labelUrl);
  f.issues[0]!.status = status.started;
  const { readScopeReadiness } = await import("./quality-github-scope");
  expect((await readScopeReadiness(f.transport, scope)).candidates[0]).toMatchObject({
    key,
    nativeState: "open",
    state: "in-progress",
    dependenciesComplete: true,
    waiting: false,
    invocationHeld: false,
    eligible: false,
  });
  f.issues[0]!.issue_field_values = [{ issue_field_name: "Start date" }];
  expect((await readScopeReadiness(f.transport, scope)).candidates[0]?.waiting).toBe(true);
  f.issues[0]!.labels = [];
  expect((await readScopeReadiness(f.transport, scope)).candidates).toEqual([]);
  const single = await scopeFromUrl(f.transport, `${url}/issues/1`);
  expect(
    (await readScopeReadiness(f.transport, single, new Set([key]))).candidates[0]?.invocationHeld,
  ).toBe(true);
  f.issues[0]!.id = 999;
  await expect(readScopeReadiness(f.transport, single)).rejects.toThrow();
});
