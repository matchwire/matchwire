// The scope resolver against a stub `gh`: which set of issues each address of
// GitHub stands for, and where a new issue would join it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { issueScope, readScopeUrl, readSearch, resolveScope } from "./issue-scope.mjs";

const APP = "https://github.com/acme/app";
const open = (number, more = {}) => ({
  number,
  title: `Issue ${number}`,
  url: `${APP}/issues/${number}`,
  ...more,
});

/** GitHub with two repositories. `answers` adds or replaces a path's answer, and `calls` logs. */
function github(answers = {}) {
  const calls = [];
  const known = {
    "repos/acme/app": { id: 1, full_name: "acme/app" },
    "repos/acme/other": { id: 2, full_name: "acme/other" },
    "repos/acme/app/labels/bug": { name: "bug", description: "Something is broken" },
    "repos/acme/app/labels/needs-human": { name: "needs-human", description: "Waits" },
    "repos/acme/other/labels/bug": { name: "bug", description: "" },
    "repos/acme/app/milestones/3": { title: "Plan, part 1", description: "Why", state: "open" },
    "repos/acme/app/milestones/4": { title: "Old", description: null, state: "closed" },
    "repos/acme/app/issues/7": { number: 7, state: "open" },
    "repos/acme/app/issues/8": { number: 8, state: "open", pull_request: {} },
    "repos/acme/app/milestones?state=all&per_page=100": [
      { title: "Plan, part 1", description: "Why", state: "open" },
      { title: "Old", description: null, state: "closed" },
    ],
    "repos/acme/app/issues?state=open&per_page=100": [open(5), open(6), open(7)],
    "repos/acme/app/issues?state=open&per_page=100&labels=bug": [open(5)],
    "repos/acme/app/issues?state=open&per_page=100&milestone=3": [open(6)],
    "repos/acme/app/issues?state=open&per_page=100&milestone=4": [open(7)],
    "repos/acme/other/issues?state=open&per_page=100": [open(1), open(2)],
    "repos/acme/other/issues?state=open&per_page=100&labels=bug": [open(1)],
    ...answers,
  };
  const read = (command, args) => {
    if (command === "git") return { ok: true, stdout: "git@github.com:acme/app.git\n", stderr: "" };
    const fields = Object.fromEntries(
      args.flatMap((arg, i) => (/^-[fF]$/.test(arg) ? [args[i + 1].split(/=(.*)/s)] : [])),
    );
    const path = args.find((arg) => /^(?:repos|search|graphql)/.test(arg));
    calls.push({ path, ...fields });
    const found = typeof known[path] === "function" ? known[path](fields) : known[path];
    if (found === undefined) return { ok: false, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
    if (found instanceof Error) return { ok: false, stdout: "", stderr: found.message };
    const rows = args.includes("--jq") && Array.isArray(found) ? found : [found];
    return { ok: true, stdout: rows.map((row) => JSON.stringify(row)).join("\n"), stderr: "" };
  };
  return { read, calls };
}
const numbers = ({ issues }) => issues.map((issue) => issue.number);
const searches = (answer) => ({ "search/issues": answer });
const found = (...hits) => ({ total: hits.length, incomplete: false, numbers: hits });

test("every address of a set of issues is read as what it names", () => {
  const search = (query, repository) => ({ kind: "search", query, repository });
  const project = (more) => ({ kind: "project", owner: "acme", number: 2, ...more });
  const repository = "acme/app";
  for (const [address, expected] of [
    [`${APP}/issues/7#issuecomment-1`, { kind: "issue", repository, number: 7 }],
    [`${APP}/labels/kind%3A%20bug`, { kind: "label", repository, name: "kind: bug" }],
    [`${APP}/milestone/3?closed=1`, { kind: "milestone", repository, number: 3 }],
    [APP, { kind: "repository", repository }],
    ["github.com/acme/app.git", { kind: "repository", repository }],
    ["http://www.github.com/acme/app/issues/", { kind: "repository", repository }],
    [`${APP}/issues?q=`, { kind: "repository", repository }],
    [`${APP}/issues?q=is%3Aopen%20label%3Abug`, search("is:open label:bug", repository)],
    [`${APP}/issues/?q=is%3Aopen+label%3Abug`, search("is:open label:bug", repository)],
    [
      `${APP}/issues?labels=bug,ui&creator=ann`,
      search('author:"ann" label:"bug" label:"ui"', repository),
    ],
    [`${APP}/issues/created_by/ann`, search('author:"ann"', repository)],
    [`${APP}/search?q=crash&type=issues`, search("crash", repository)],
    ["https://github.com/search?q=org%3Aacme+crash&type=Issues", search("org:acme crash")],
    ["https://github.com/issues?q=is%3Aopen", search("is:open")],
    ["https://github.com/issues/created", search("author:@me")],
    ["https://github.com/orgs/acme/issues?q=crash", search("org:acme crash")],
    ["https://github.com/orgs/acme/projects/2", project()],
    ["https://github.com/users/acme/projects/2/views/5", project({ view: 5 })],
    [
      "https://github.com/orgs/acme/projects/2/views/5?filterQuery=label%3Abug",
      project({ view: 5, filter: "label:bug" }),
    ],
  ]) {
    const { ignored: _, ...scope } = readScopeUrl(address);
    assert.deepEqual(
      JSON.parse(JSON.stringify(scope)),
      JSON.parse(JSON.stringify(expected)),
      address,
    );
  }
  assert.deepEqual(readScopeUrl(`${APP}/issues?page=2&q=crash`).ignored, ["page"]);
});

test("an address that stands for no issues is refused with one sentence and nothing is read", () => {
  for (const [address, reason] of [
    ["nonsense", /is not a URL/],
    ["https://example.com/acme/app/issues", /is not on GitHub/],
    [`${APP}/pull/8`, /names no issue/],
    [`${APP}/labels`, /names no issue/],
    ["https://github.com/acme", /names no issue/],
    ["https://github.com/search?q=x&type=code", /not one for issues/],
    [`${APP}/labels/%`, /cannot be decoded/],
    ["https://github.com/issues/participating", /filter is not in the address/],
  ]) {
    const { read, calls } = github();
    const { code, error, output } = issueScope([address], read);
    assert.deepEqual([code, output, calls.length], [1, undefined, 0], address);
    assert.match(error, reason);
    assert.equal(error.trim().split("\n").length, 1);
  }
  assert.equal(issueScope([]).code, 2);
  assert.equal(issueScope([APP, APP]).code, 2);
});

test("a search loses its sort order and joins several repositories with OR", () => {
  assert.equal(readSearch("is:open sort:updated-desc label:bug").query, "is:open label:bug");
  assert.equal(readSearch("repo:a/b repo:a/c bug").query, "( repo:a/b OR repo:a/c ) bug");
  assert.equal(readSearch('(label:a OR label:"b c") x').query, '( label:a OR label:"b c" ) x');
});

test("a search names a place only when it asks for exactly one", () => {
  for (const [query, place] of [
    ["is:open label:bug", { label: "bug" }],
    ['is:open milestone:"Plan, part 1"', { milestone: "Plan, part 1" }],
    ["project:acme/2 assignee:ann", { project: "acme/2" }],
    ["label:bug label:ui", null],
    ["label:bug,ui", null],
    ["label:bug milestone:x", null],
    ["-label:bug", null],
    ["label:bug OR is:open", null],
    ['"label:bug"', null],
    ["crash", null],
  ])
    assert.deepEqual(readSearch(query).place, place, query);
});

test("labels, milestones, issues and the repository list their open issues", () => {
  const { read } = github();
  const resolve = (path) => resolveScope(`${APP}${path}`, { read });
  const label = resolve("/labels/bug");
  assert.deepEqual(numbers(label), [5]);
  assert.deepEqual(label.scope.filing, { label: "bug" });
  assert.equal(label.scope.purpose, "Something is broken");
  const milestone = resolve("/milestone/3");
  assert.deepEqual(numbers(milestone), [6]);
  assert.deepEqual(milestone.scope.filing, { milestone: "Plan, part 1" });
  assert.deepEqual(numbers(resolve("/issues/7")), [7]);
  assert.deepEqual(numbers(resolve("/issues")), [5, 6, 7]);
  assert.equal(resolve("/issues").scope.filing, null);
  assert.throws(() => resolve("/issues/8"), /pull request/);
  assert.throws(() => resolve("/labels/gone"), /does not exist or is hidden/);
});

test("a closed milestone still gives its open issues and takes no new one", () => {
  const { scope, issues } = resolveScope(`${APP}/milestone/4`, github());
  assert.deepEqual([scope.closed, scope.filing, numbers({ issues })], [true, null, [7]]);
});

test("a label that marks one issue is never a place for new issues", () => {
  const { scope } = resolveScope(`${APP}/labels/needs-human`, { ...github(), scopeOnly: true });
  assert.equal(scope.filing, null);
});

test("a search goes to GitHub decoded and bound to open issues, and the list supplies the facts", () => {
  const { read, calls } = github(searches(found(6, 99)));
  const address = `${APP}/issues?q=is%3Aopen%20milestone%3A%22Plan%2C%20part%201%22`;
  const { scope, issues } = resolveScope(address, { read });
  // 99 is in the lagging index only, so it is closed or gone.
  assert.deepEqual(issues, [open(6)]);
  assert.deepEqual(scope.filing, { milestone: "Plan, part 1" });
  assert.equal(scope.purpose, "Why");
  const { q, advanced_search } = calls.findLast(({ path }) => path === "search/issues");
  assert.equal(q, '(is:open milestone:"Plan, part 1") repo:acme/app is:issue is:open');
  assert.equal(advanced_search, "true");
});

test("a search past GitHub's limit or cut off by it says so", () => {
  for (const answer of [
    { total: 1001, incomplete: false, numbers: [5] },
    { total: 1, incomplete: true, numbers: [5] },
  ])
    assert.equal(resolveScope(`${APP}/issues?q=x`, github(searches(answer))).scope.truncated, true);
  assert.equal(
    resolveScope(`${APP}/issues?q=x`, github(searches(found(5)))).scope.truncated,
    false,
  );
});

test("issues of other repositories are counted and never offered", () => {
  const label = resolveScope("https://github.com/acme/other/labels/bug", github());
  assert.deepEqual([label.issues, label.scope.elsewhere], [[], { "acme/other": 1 }]);
  assert.equal(label.scope.filing, null);
  // The label that a search of the other repository names is that repository's own.
  const bound = resolveScope(
    "https://github.com/acme/other/issues?q=label%3Abug",
    github(searches(found(1))),
  );
  assert.deepEqual([bound.scope.purpose, bound.scope.filing], [null, null]);
  const wide = searches(({ q }) => (q.includes("repo:acme/app") ? found(5) : found(5, 1, 2)));
  const search = resolveScope("https://github.com/search?q=crash&type=issues", github(wide));
  assert.deepEqual(numbers(search), [5]);
  assert.deepEqual(search.scope.elsewhere, { "other repositories": 2 });
});

test("an issue of the production error queue is counted and its text never read", () => {
  const listed = "repos/acme/app/issues?state=open&per_page=100";
  const { read } = github({ [listed]: [open(5), { number: 6, withheld: true }] });
  let filter = "";
  const { scope, issues } = resolveScope(APP, {
    read: (command, args) => {
      if (args.includes(listed)) filter = args[args.indexOf("--jq") + 1];
      return read(command, args);
    },
  });
  assert.deepEqual([numbers({ issues }), scope.withheld], [[5], 1]);
  assert.match(filter, /"sentry-sweep"\) then \{number, withheld: true\}/);
});

const item = (number, nameWithOwner) => ({
  content: { __typename: "Issue", number, repository: { nameWithOwner } },
});
const page = (nodes, more = {}) => ({
  data: {
    repositoryOwner: {
      projectV2: {
        closed: false,
        viewerCanUpdate: true,
        shortDescription: "Short",
        readme: "Long",
        items: { nodes },
        ...more,
      },
    },
  },
});

test("a Project gives this repository's issues from every page and counts the others", () => {
  const graphql = [
    page([item(5, "acme/app"), item(1, "acme/other")]),
    page([item(7, "acme/app"), { content: null }]),
  ];
  const { read, calls } = github({ graphql });
  const { scope, issues } = resolveScope("https://github.com/orgs/acme/projects/2", {
    read: (command, args) => {
      const answer = read(command, args);
      return args.includes("--slurp") ? { ...answer, stdout: JSON.stringify(graphql) } : answer;
    },
  });
  assert.deepEqual(numbers({ issues }), [5, 7]);
  assert.deepEqual(scope.elsewhere, { "acme/other": 1, "hidden from this account": 1 });
  assert.deepEqual(scope.filing, { project: 2, owner: "acme" });
  assert.equal(scope.purpose, "Short\n\nLong");
  assert.equal(calls.find(({ path }) => path === "graphql").filter, "is:issue is:open");
});

test("a Project's view filters by what it saved, unless the address carries a filter", () => {
  const filters = (address) => {
    const seen = [];
    const { read } = github();
    resolveScope(address, {
      read: (command, args) => {
        if (!args.includes("graphql")) return read(command, args);
        seen.push(args.find((arg) => arg.startsWith("filter=")).slice("filter=".length));
        const body = [page([], { view: { filter: "label:bug" } })];
        return { ok: true, stdout: JSON.stringify(body), stderr: "" };
      },
    });
    return seen.at(-1);
  };
  const view = "https://github.com/orgs/acme/projects/2/views/5";
  assert.equal(filters(view), "label:bug is:issue is:open");
  assert.equal(filters(`${view}?filterQuery=no%3Alabel`), "no:label is:issue is:open");
  assert.equal(filters(`${view}?filterQuery=`), "is:issue is:open");
});

test("a closed Project or one that this account cannot change takes no new issue", () => {
  for (const more of [{ closed: true }, { viewerCanUpdate: false }]) {
    const { scope } = resolveScope("https://github.com/orgs/acme/projects/2", {
      ...github(),
      read: (command, args) =>
        args.includes("graphql")
          ? { ok: true, stdout: JSON.stringify([page([], more)]), stderr: "" }
          : github().read(command, args),
    });
    assert.equal(scope.filing, null);
  }
});

test("a token without access to Projects ends the read and names the reason", () => {
  const refusal = new Error("gh: Your token has not been granted the required scopes");
  const { code, error, output } = issueScope(
    ["https://github.com/orgs/acme/projects/2"],
    github({ graphql: refusal }).read,
  );
  assert.deepEqual([code, output], [1, undefined]);
  assert.match(error, /no access to Projects/);
});

test("--scope-only describes the scope without listing an issue", () => {
  const { read, calls } = github();
  for (const address of [`${APP}/labels/bug`, `${APP}/issues?q=label%3Abug`]) {
    const { output } = issueScope(["--scope-only", address], read);
    assert.equal(output.trim().split("\n").length, 1);
  }
  assert.ok(calls.every(({ path }) => !/\/issues(?:\?|$)/.test(path)));
});
