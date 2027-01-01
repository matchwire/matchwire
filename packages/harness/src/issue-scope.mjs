#!/usr/bin/env node
// Resolves the URL of a set of issues for a skill that plans or selects work
// (docs/decisions/0239).
//
// A maintainer pastes the address of the page they are looking at. This command
// turns every GitHub page that stands for a set of issues into the open issues
// that the checkout's repository has in it, so no procedure has to tell one
// form of address from another. It writes nothing.
//
// Membership comes from the page: a search, a Project, a milestone or a label.
// The facts about each issue always come from the repository's own list. The
// search index lags, and a Project's columns are not the state of an issue.
//
// Usage:
//   pnpm exec mw-issue-scope <url> [--scope-only]
// Prints one JSON value per line. The first describes the scope:
//   kind        issue, label, milestone, project, search or repository
//   repository  this checkout's repository, the only one the run carries
//   purpose     the description of the label, milestone or Project, or null
//   closed      true when the milestone, Project or single issue is closed
//   filing      where a new issue joins the scope: {label}, {milestone} or
//               {project, owner}. Null means the repository alone.
//   elsewhere   open issues of the scope in other repositories, as counts
//   truncated   true when GitHub did not return every match of a search
//   withheld    how many issues of the production error queue were left out.
//               Their text comes from outsiders, and only the isolated reader
//               may see it (docs/decisions/0209).
//   ignored     parts of the URL's query that had no effect
// Each further line is one open issue. --scope-only leaves those and the
// counts out.
// Exit 0 on success, 1 when the URL stands for no readable set of issues, 2 on
// bad usage.
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { QUEUE_LABEL } from "./error-apply.mjs";

const USAGE = "usage: mw-issue-scope <url> [--scope-only]\n";
const NUMBER = /^[1-9]\d{0,9}$/;
const OWNER = /^[\w-]+$/;
const NAME = /^[\w.-]+$/;

/** What GitHub's search cannot return past, whatever the page size. */
const SEARCH_CAP = 1000;
/** Labels that mark one issue. A new issue filed under them would wait for nobody or for a tool. */
const MARKS = ["needs-human", "verification-pending", "quality-bug", "quality-harness"];

const quoted = (name, value) => `${name}:"${value.replaceAll('"', "")}"`;
/** Filters that GitHub spells as a path or a parameter instead of `q`. */
const PEOPLE = { created_by: "author", assigned: "assignee", mentioned: "mentions" };
const PARAMETERS = { creator: "author", assignee: "assignee", mentioned: "mentions" };

/** What the address names, from its text alone. Throws a reason when it names no issues. */
export function readScopeUrl(value) {
  let url;
  try {
    url = new URL(/^(?:www\.)?github\.com\//i.test(value) ? `https://${value}` : value);
  } catch {
    throw new Error("is not a URL");
  }
  if (!["github.com", "www.github.com"].includes(url.hostname)) throw new Error("is not on GitHub");
  let parts;
  try {
    parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  } catch {
    throw new Error("has a path that cannot be decoded");
  }
  const parameters = url.searchParams;
  const q = parameters.get("q")?.trim() ?? "";
  const withIgnored = (scope, ...used) => ({
    ...scope,
    ignored: [...new Set(parameters.keys())].filter((name) => !used.includes(name)),
  });
  const search = (scope, ...used) => withIgnored({ kind: "search", ...scope }, "q", ...used);

  const [first, second, third, fourth, fifth, sixth] = parts;
  if (first === "search" || (third === "search" && parts.length === 3)) {
    if (parameters.get("type")?.toLowerCase() !== "issues" || !q)
      throw new Error("is a search, but not one for issues");
    const repository = first === "search" ? undefined : repositoryOf(first, second);
    return search({ query: q, repository }, "type");
  }
  if (first === "issues") {
    const mine = { created: "author", mentioned: "mentions", assigned: "assignee" };
    const person = mine[second ?? "assigned"];
    if (q || person) return search({ query: q || `${person}:@me` });
    throw new Error("is a view of issues whose filter is not in the address: add it as q=");
  }
  if (["orgs", "organizations", "users"].includes(first) && OWNER.test(second ?? "")) {
    if (third === "projects" && NUMBER.test(fourth ?? "")) {
      const view = fifth === "views" && NUMBER.test(sixth ?? "") ? Number(sixth) : undefined;
      const filter = parameters.get("filterQuery") ?? undefined;
      const project = { kind: "project", owner: second, number: Number(fourth), view, filter };
      return withIgnored(project, "filterQuery");
    }
    if (third === "issues" && (q || parts.length === 3) && first !== "users")
      return search({ query: `org:${second} ${q}`.trim() });
  } else if (parts.length >= 2) {
    const repository = repositoryOf(first, second);
    if (parts.length === 2) return withIgnored({ kind: "repository", repository });
    if (third === "labels" && parts.length === 4)
      return withIgnored({ kind: "label", repository, name: fourth });
    if (third === "milestone" && parts.length === 4 && NUMBER.test(fourth))
      return withIgnored({ kind: "milestone", repository, number: Number(fourth) });
    if (third === "issues") {
      if (NUMBER.test(fourth ?? ""))
        return withIgnored({ kind: "issue", repository, number: Number(fourth) });
      const filters = Object.entries(PARAMETERS)
        .filter(([name]) => parameters.get(name))
        .map(([name, qualifier]) => quoted(qualifier, parameters.get(name)));
      for (const label of (parameters.get("labels") ?? "").split(",").filter(Boolean))
        filters.push(quoted("label", label));
      if (PEOPLE[fourth] && fifth) filters.push(quoted(PEOPLE[fourth], fifth));
      const query = [...filters, q].join(" ").trim();
      if (query) return search({ query, repository }, "labels", ...Object.keys(PARAMETERS));
      if (!fourth) return withIgnored({ kind: "repository", repository }, "q");
    }
  }
  throw new Error("names no issue, label, milestone, Project, issue search or repository");
}

function repositoryOf(owner, name) {
  const repository = name.replace(/\.git$/, "");
  if (!OWNER.test(owner) || !NAME.test(repository)) throw new Error("names no repository");
  return `${owner}/${repository}`;
}

/**
 * The query without its sort order, and the one place that it names. GitHub
 * reads several `repo:`, `org:` or `user:` filters side by side as "all of
 * them", which matches nothing, so they are joined with OR here.
 */
export function readSearch(query) {
  const tokens = (query.match(/(?:"[^"]*"|[^\s()"])+|[()"]/g) ?? []).filter(
    (token) => !/^sort:/i.test(token),
  );
  if (tokens.some((token) => /^(?:AND|OR|NOT|[()])$/.test(token)))
    return { query: tokens.join(" "), place: null };
  const owners = tokens.filter((token) => /^(?:repo|org|user):/i.test(token));
  const rest = tokens.filter((token) => !owners.includes(token));
  const places = rest.flatMap((token) => {
    const [, name, value] = /^(label|milestone|project):(.+)$/i.exec(token) ?? [];
    return name ? [{ [name.toLowerCase()]: value }] : [];
  });
  // `label:a,b` asks for either label, so it names no single place.
  const value = Object.values(places[0] ?? {})[0] ?? "";
  const single = places.length === 1 && /^(?:"[^"]*"|[^",]+)$/.test(value);
  const [name] = Object.keys(places[0] ?? {});
  return {
    query: [...(owners.length > 1 ? ["(", owners.join(" OR "), ")"] : owners), ...rest].join(" "),
    place: single ? { [name]: value.replaceAll('"', "") } : null,
  };
}

/** Runs a command without a shell. A list of issues is larger than the default buffer. */
const io = (command, args) => {
  const result = spawnSync(command, args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  return { ok: result.status === 0, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
};

const ROW = `.[] | select(.pull_request | not)
  | if any(.labels[]; .name == "${QUEUE_LABEL}") then {number, withheld: true} else {number, title, url: .html_url, created: .created_at,
  author: .user.login, type: .type.name, status: .status.name, labels: [.labels[].name]}
  + ([.issue_field_values[]? | {(.issue_field_name): (.single_select_option.name // .value)}]
     | add // {} | {priority: .Priority, startDate: ."Start date"}) end`;

const PROJECT = `query($owner: String!, $number: Int!, $view: Int!, $saved: Boolean!,
  $filter: String!, $endCursor: String) {
  repositoryOwner(login: $owner) { ... on ProjectV2Owner { projectV2(number: $number) {
    closed viewerCanUpdate shortDescription readme view(number: $view) @include(if: $saved) { filter }
    items(first: 100, after: $endCursor, query: $filter) {
      pageInfo { hasNextPage endCursor }
      nodes { content { __typename ... on Issue { number repository { nameWithOwner } } } }
    } } } } }`;

const lines = (text) =>
  text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

/** Reads from GitHub through `gh`, with one sentence for what GitHub refused. */
function reader(read) {
  const gh = (what, args) => {
    const { ok, stdout, stderr } = read("gh", ["api", ...args]);
    if (ok) return stdout;
    const reason = stderr.trim().split("\n")[0] || "no answer";
    const error = new Error(`could not be read: GitHub refused ${what} (${reason})`);
    error.missing = /HTTP 404|Could not resolve/.test(stderr);
    if (error.missing)
      error.message = `names ${what}, which does not exist or is hidden from this account`;
    if (/required scopes/.test(stderr))
      error.message = `names ${what}, and the token of \`gh\` has no access to Projects`;
    throw error;
  };
  const one = (what, path) => JSON.parse(gh(what, [path]));
  const openIssues = (repository, filter = "") =>
    lines(
      gh(`the issues of ${repository}`, [
        `repos/${repository}/issues?state=open&per_page=100${filter}`,
        "--paginate",
        "--jq",
        `${ROW} | tojson`,
      ]),
    );
  const milestones = (repository) =>
    lines(
      gh(`the milestones of ${repository}`, [
        `repos/${repository}/milestones?state=all&per_page=100`,
        "--paginate",
        "--jq",
        ".[] | {title, description, state} | tojson",
      ]),
    );
  const search = (query, perPage) => {
    const fields = { q: query, advanced_search: "true", sort: "created", order: "asc" };
    const options = Object.entries({ ...fields, per_page: perPage }).flatMap(([name, value]) => [
      "-f",
      `${name}=${value}`,
    ]);
    const jq =
      "{total: .total_count, incomplete: .incomplete_results, numbers: [.items[].number]} | tojson";
    const all = perPage === 1 ? [] : ["--paginate"];
    const pages = lines(
      gh("this search", ["-X", "GET", "search/issues", ...options, ...all, "--jq", jq]),
    );
    return {
      total: pages[0].total,
      numbers: pages.flatMap((page) => page.numbers),
      truncated: pages[0].total > SEARCH_CAP || pages.some((page) => page.incomplete),
    };
  };
  const project = (owner, number, view, filter) => {
    const options = [
      "-F",
      `number=${number}`,
      "-F",
      `view=${view ?? 0}`,
      "-F",
      `saved=${view !== undefined}`,
    ];
    const strings = ["-f", `owner=${owner}`, "-f", `filter=${filter}`, "-f", `query=${PROJECT}`];
    const what = `Project ${number} of ${owner}${view ? ` or its view ${view}` : ""}`;
    const pages = JSON.parse(
      gh(what, ["graphql", "--paginate", "--slurp", ...options, ...strings]),
    ).map((page) => page.data.repositoryOwner?.projectV2);
    if (!pages[0])
      throw new Error(`names ${what}, which does not exist or is hidden from this account`);
    const purpose = [pages[0].shortDescription, pages[0].readme].filter(Boolean).join("\n\n");
    return {
      ...pages[0],
      purpose: purpose || null,
      items: pages.flatMap((page) => page.items.nodes.map((node) => node.content)),
    };
  };
  return { one, openIssues, milestones, search, project };
}

function originRepository(read) {
  const { ok, stdout } = read("git", ["remote", "get-url", "origin"]);
  const match =
    /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(
      stdout.trim(),
    );
  if (!ok || !match) throw new Error("cannot be compared with this checkout: origin is unreadable");
  return match[1];
}

/** The place that a search names, as the scope of its own that a new issue can join. */
function readPlace(place, repository, github) {
  const nowhere = { filing: null, purpose: null, closed: false };
  try {
    if (place?.label) return labelScope(repository, place.label, github);
    if (place?.milestone) {
      const wanted = place.milestone.toLowerCase();
      const found = github
        .milestones(repository)
        .find(({ title }) => title.toLowerCase() === wanted);
      if (found) return milestoneScope(found);
    }
    const [, owner, number] = /^([\w-]+)\/([1-9]\d*)$/.exec(place?.project ?? "") ?? [];
    if (owner)
      return projectScope(owner, number, github.project(owner, number, undefined, "is:open"));
  } catch (error) {
    if (!error.missing) throw error;
  }
  return nowhere;
}

const labelScope = (repository, name, github) => {
  const path = `repos/${repository}/labels/${encodeURIComponent(name)}`;
  const label = github.one(`the label ${name} of ${repository}`, path);
  const filing = MARKS.includes(label.name) ? null : { label: label.name };
  return { purpose: label.description || null, closed: false, filing };
};
// `gh issue create` files only into an open milestone. A closed Project is finished work too.
const milestoneScope = ({ title, description, state }) => ({
  purpose: description || null,
  closed: state === "closed",
  filing: state === "closed" ? null : { milestone: title },
});
const projectScope = (owner, number, { purpose, closed, viewerCanUpdate }) => ({
  purpose,
  closed,
  filing: closed || !viewerCanUpdate ? null : { project: Number(number), owner },
});

/** The scope that `value` stands for and the open issues of this repository in it. */
export function resolveScope(value, { scopeOnly = false, read = io } = {}) {
  const asked = readScopeUrl(value);
  const github = reader(read);
  const origin = originRepository(read);
  const own = github.one(`the repository ${origin}`, `repos/${origin}`);
  const target =
    asked.repository && asked.repository.toLowerCase() !== own.full_name.toLowerCase()
      ? github.one(`the repository ${asked.repository}`, `repos/${asked.repository}`)
      : own;
  const isOwn = target.id === own.id;
  const repository = target.full_name;
  const scope = {
    kind: asked.kind,
    url: value,
    repository: own.full_name,
    purpose: null,
    closed: false,
    filing: null,
    elsewhere: {},
    truncated: false,
    withheld: 0,
    ignored: asked.ignored,
  };
  let issues = [];
  // Another repository's issues belong to a run in its own checkout.
  const take = (found) => {
    if (isOwn) issues = found;
    else if (found.length) scope.elsewhere[repository] = found.length;
  };
  const among = (numbers) => {
    const wanted = new Set(numbers);
    return wanted.size ? github.openIssues(own.full_name).filter((i) => wanted.has(i.number)) : [];
  };

  if (asked.kind === "issue") {
    const what = `issue ${asked.number} of ${repository}`;
    const issue = github.one(what, `repos/${repository}/issues/${asked.number}`);
    if (issue.pull_request) throw new Error("names a pull request, not an issue");
    scope.closed = issue.state === "closed";
    if (!scopeOnly && !scope.closed)
      take(github.openIssues(repository).filter((row) => row.number === asked.number));
  } else if (asked.kind === "label") {
    Object.assign(scope, labelScope(repository, asked.name, github));
    if (!scopeOnly)
      take(github.openIssues(repository, `&labels=${encodeURIComponent(asked.name)}`));
  } else if (asked.kind === "milestone") {
    const what = `milestone ${asked.number} of ${repository}`;
    const path = `repos/${repository}/milestones/${asked.number}`;
    Object.assign(scope, milestoneScope(github.one(what, path)));
    if (!scopeOnly) take(github.openIssues(repository, `&milestone=${asked.number}`));
  } else if (asked.kind === "repository") {
    if (!scopeOnly) take(github.openIssues(repository));
  } else if (asked.kind === "project") {
    const { owner, number, view } = asked;
    const open = (filter) => `${filter} is:issue is:open`.trim();
    let project = github.project(owner, number, view, open(asked.filter ?? ""));
    // A saved view shows its own filter unless the address carries another one.
    if (asked.filter === undefined && view && project.view.filter)
      project = github.project(owner, number, view, open(project.view.filter));
    Object.assign(scope, projectScope(owner, number, project));
    if (!scopeOnly) {
      const mine = [];
      for (const item of project.items) {
        const name = item?.repository?.nameWithOwner ?? "hidden from this account";
        if (name === own.full_name) mine.push(item.number);
        else scope.elsewhere[name] = (scope.elsewhere[name] ?? 0) + 1;
      }
      issues = among(mine);
    }
  } else {
    const { query, place } = readSearch(asked.query);
    const open = (...filters) =>
      [query && `(${query})`, ...filters, "is:issue", "is:open"].filter(Boolean).join(" ");
    Object.assign(scope, readPlace(place, repository, github));
    if (!scopeOnly) {
      const bound = asked.repository ? [`repo:${repository}`] : [];
      const everywhere = github.search(open(...bound), 1).total;
      const mine = isOwn ? github.search(open(`repo:${own.full_name}`), 100) : null;
      issues = among(mine?.numbers ?? []);
      scope.truncated = mine?.truncated ?? false;
      const others = everywhere - (mine?.total ?? 0);
      if (others > 0)
        scope.elsewhere[asked.repository ? repository : "other repositories"] = others;
    }
  }
  // A label or a milestone of another repository takes no issue of this one.
  if (!isOwn && !scope.filing?.project) scope.filing = null;
  const shown = issues.filter((issue) => !issue.withheld);
  scope.withheld = issues.length - shown.length;
  return { scope, issues: shown };
}

export function issueScope(args, read = io) {
  const scopeOnly = args.includes("--scope-only");
  const [value, ...extra] = args.filter((arg) => arg !== "--scope-only");
  if (!value || value.startsWith("-") || extra.length) return { code: 2, error: USAGE };
  try {
    const { scope, issues } = resolveScope(value, { scopeOnly, read });
    return {
      code: 0,
      output: [scope, ...issues].map((line) => `${JSON.stringify(line)}\n`).join(""),
    };
  } catch (error) {
    return { code: 1, error: `issue-scope: ${value} ${error.message}.\n` };
  }
}

// Realpath both sides: through the pnpm shim an unrealpathed compare exited 0, doing nothing.
if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  const resolved = issueScope(process.argv.slice(2));
  if (resolved.error) process.stderr.write(resolved.error);
  if (resolved.output) process.stdout.write(resolved.output);
  process.exitCode = resolved.code;
}
