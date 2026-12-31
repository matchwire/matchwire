#!/usr/bin/env node
// Dependency-update liveness (ADR-0193) — the Dependency Dashboard's freshness,
// because it is the only signal here that separates "the job ran" from "a pull
// request came out of it". With Renovate alive and a windowed `schedule`, 0
// open pull requests and 0 `renovate/*` branches are the normal reading
// outside a window (measured in ADR-0193).
//
// "Freshness" is the age of the LAST BODY EDIT MADE BY RENOVATE, read from the
// issue's edit history (`userContentEdits`, editor attached). The issue's
// `updatedAt` is not an input: it advances on a comment, a label, a close, and
// on a human ticking a dashboard checkbox — which once let a job outage read
// green for five days (ADR-0193). Renovate rewrites the
// body on every run and a human's edit stands as its own history row under the
// human's login, so the newest edit whose editor matches the Renovate anchor
// is the one GitHub-side fact that says the job ran. `userContentEdits(first:
// 100)` answered `hasNextPage: false` with 100 rows — the creation row plus
// the newest 99 (measured in ADR-0193; the retention rule beyond that is not) —
// so it is the whole answer rather than a page, and a healthy Renovate refills
// the newest 99 in about a day (99 edits in 20 hours over a weekend).
//
// A fresh edit says the job ran, not that it could read what it went to read.
// So the body Renovate wrote is read as well, for one thing only: the sentence
// Renovate prints for a package it could not look up, when that package sits
// in the scope of the repository's own owner. A repository reads its owner's
// packages from a registry that needs a credential, and Renovate holds its
// copy of that credential on ITS side — in the Mend Developer Platform, under
// the repository's or the organization's Credentials — where a token replaced
// on the GitHub side never arrives. A Renovate whose copy does not read that
// registry rewrites the dashboard on every run and updates none of those
// packages. On three repositories that consume this package, each dashboard
// was fresh and each named packages in its owner's scope that it could not
// look up (2, 8 and 1, ADR-0193). Lookup failures
// outside the owner's scope are not judged: a public registry answering
// nothing for a moment comes and goes several times a day.
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { repoRoot } from "./repo-root.mjs";

const SELF = fileURLToPath(import.meta.url);

/**
 * The one query the workflow sends, kept beside the judgement that reads it.
 * It selects no pull request, no branch and no `updatedAt`, and the judgement
 * reads only the fields named here, so none of those can reach the verdict.
 * The probe's test bans a list of their spellings from this query and from
 * everything the workflow executes; a spelling outside that list passes it,
 * and review reads every change to the query. `repository(owner, name)`
 * follows a rename redirect (ADR-0193 measured it against this repository's pre-transfer
 * spelling: `nameWithOwner` answered the canonical name and the issue list was
 * the same one issue); the `search` connection is the GraphQL face of the
 * search API ADR-0193 clause 3 bans, and is not used. The 100 oldest open
 * issues are read because the dashboard is one of this repository's oldest:
 * it falls off the end only when 100 older open issues exist, and that is a
 * count of 0, which is red. `body` is selected for every one of those issues
 * because the query cannot know which is the dashboard before it answers; a
 * body is at most 65,536 characters, and only the dashboard's is read.
 */
export const DASHBOARD_QUERY = `query ($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    issues(first: 100, states: OPEN, orderBy: { field: CREATED_AT, direction: ASC }) {
      totalCount
      pageInfo {
        hasNextPage
      }
      nodes {
        number
        title
        body
        author {
          __typename
          login
        }
        userContentEdits(first: 100) {
          totalCount
          pageInfo {
            hasNextPage
          }
          nodes {
            editedAt
            editor {
              __typename
              login
            }
          }
        }
      }
    }
  }
}`;

/**
 * One union anchor for Renovate's login, because the three GitHub instruments
 * disagree on it: GraphQL's `login` is the bare `renovate`, REST's is
 * `renovate[bot]`, `gh issue list` prints `app/renovate`. It selects the
 * dashboard by AUTHOR and the edits by EDITOR, one spelling for both. The
 * source string stays exported because matchwire-infra's automerge-gate test
 * imports it by this name from the published package and compares its own copy.
 */
export const AUTHOR_ANCHOR_SOURCE = "^(app/)?renovate(\\[bot\\])?$";

/** Built from the string, so the regex and the exported spelling are one. */
export const AUTHOR_ANCHOR = new RegExp(AUTHOR_ANCHOR_SOURCE);

/** The title Renovate gives the dashboard issue. */
export const DASHBOARD_TITLE = "Dependency Dashboard";

/**
 * The cadence the limit below was calibrated against, compared by IDENTITY. A
 * loosened `schedule` would otherwise leave the limit judging a monthly
 * rhythm — red every month, then ignored. Drift is red offline instead.
 */
export const CALIBRATED_SCHEDULE = Object.freeze(["* 1-8 * * *"]);

/**
 * The timezone the schedule is READ IN. Calibrated beside it because the two
 * only mean anything together: `before 9am on monday` names a different absolute
 * window under a different zone, and the probe's cron is a UTC hour chosen to
 * miss that window. Moving `timezone` alone would have left the cron inside it
 * with nothing red.
 */
export const CALIBRATED_TIMEZONE = "Asia/Tokyo";

/** Daily cadence (ADR-0193 recalibrates it with each schedule change):
 * Renovate touches the dashboard at least every day, so the longest quiet gap
 * a healthy job produces is one morning window to the next — 1 day. */
export const CADENCE_DAYS = 1;

/** Slack for a run that slips, a queue that backs up, or a body that repeats. */
export const MARGIN_DAYS = 3;

/** The staleness limit, in days. At the limit exactly, the verdict is green. */
export const STALE_LIMIT_DAYS = CADENCE_DAYS + MARGIN_DAYS;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Exit codes. 2 is "the instrument refuses to judge", 1 is "the judgement is red". */
export const EXIT = Object.freeze({ alive: 0, red: 1, refused: 2 });

/** Tag a refusal so `main`'s catch stays narrow (neighbor-scan.mjs's stance). */
function refuse(message) {
  const error = new Error(message);
  error.renovateLivenessInput = true;
  return error;
}

/**
 * The sentence Renovate prints for one package it could not look up:
 * `Failed to look up <datasource> package <name>: <reason>`. It is matched as
 * a sentence wherever it stands in the body, never by the Markdown around it —
 * the question is whether Renovate said it, not which section it said it in.
 * As ADR-0193 measured, the sentences stand in one `> [!WARNING]` block ahead
 * of `## Detected Dependencies`, each in a code span, comma-separated on one
 * line; a body cut at the platform limit loses its END, which is the
 * dependency list. A code span, a comma, a line end or the next sentence's
 * opening words close the sentence — a reason never runs into the sentence
 * after it and hides that one's package; a sentence with no reason still
 * names its package.
 */
const LOOKUP_FAILURE =
  /Failed to look up (\S+) package ([^\s`,]+)(?:[ \t]+((?:(?!Failed to look up )[^`,\n])+))?/g;

/**
 * The line Renovate puts under `## Repository Problems` when at least one
 * lookup failed. It names no package.
 */
export const LOOKUP_PROBLEM_LINE = "Package lookup failures";

/**
 * Every body shape this instrument REFUSES rather than judges, as a closed
 * ledger with one test per entry (ADR-0190's second set: a document whose
 * shape the instrument cannot map). An entry is a shape, a reason and the
 * predicate that recognises it; a body matching none of them is judged.
 */
export const UNREADABLE_BODY_SHAPES = Object.freeze([
  Object.freeze({
    id: "problem-line-without-a-sentence",
    reason: `the body carries the "${LOOKUP_PROBLEM_LINE}" line and no "Failed to look up … package …" sentence, so it says a lookup failed and not which package. This shape was never measured; a body cut before its warning block would read like this. Neither green nor red can be said of it`,
    matches: (body, failures) => failures.length === 0 && body.includes(LOOKUP_PROBLEM_LINE),
  }),
]);

/** Every lookup-failure sentence in `body`, in the order it stands. */
export function lookupFailures(body) {
  const found = [];
  for (const [, datasource, rawName, rawReason] of body.matchAll(LOOKUP_FAILURE)) {
    // Emphasis, quotes, a link's bracket or an escape IN FRONT of the name are
    // the body's markup, not the package's, and would hide the scope the name
    // opens with. Markup behind the name is left as written: it changes how a
    // report line reads, never the verdict.
    const name = rawName.replace(/^[^@A-Za-z0-9]+/, "").replace(/:$/, "");
    const reason = rawReason?.trim();
    found.push({ datasource, name, reason: reason === undefined || reason === "" ? null : reason });
  }
  return found;
}

/**
 * The npm scope of a repository's owner, lower-cased with its closing slash:
 * `Owner/name` → `@owner/`. GitHub Packages requires an npm package's scope
 * to be the owner's name, so the scope is derived from the `repo` the caller
 * measured and is right in whichever repository runs this — no scope is
 * spelled here, for the reason no repository is (`mendPortalUrl`).
 */
export function ownerScope(repo) {
  return `@${repo.slice(0, repo.indexOf("/")).toLowerCase()}/`;
}

/**
 * The Mend Developer Platform path for a repository, derived from the
 * `owner/name` the caller measured. No repository literal is spelled anywhere
 * in this instrument: the workflow passes `${{ github.repository }}`, which is
 * whatever repository the workflow is running in. See `countFailure` for why
 * a hardcoded one would be worse than merely redundant here.
 */
export function mendPortalUrl(repo) {
  return `https://developer.mend.io/github/${repo}`;
}

/**
 * renovate.json's `schedule`, read from the repository `repoRoot()` names (the
 * cwd, or MW_REPO_ROOT) — never from this file's parent, which in the
 * published harness package is no repository.
 */
function readSchedule(root = repoRoot()) {
  const path = join(root, "renovate.json");
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw refuse(`renovate-liveness: cannot read ${path} — ${error.message}`);
  }
  return { schedule: parsed.schedule, timezone: parsed.timezone };
}

/**
 * Offline half of the gate: the limit above is only meaningful while
 * renovate.json still runs on the cadence it was calibrated against.
 */
export function assertCalibration(root = repoRoot()) {
  const { schedule, timezone } = readSchedule(root);
  if (timezone !== CALIBRATED_TIMEZONE) {
    throw refuse(
      [
        `renovate-liveness: renovate.json "timezone" is ${JSON.stringify(timezone)}, calibrated against ${JSON.stringify(CALIBRATED_TIMEZONE)}.`,
        "  The schedule below names a window only in a timezone, and the liveness workflow's cron hour is chosen in UTC to miss it. Recalibrate both together.",
      ].join("\n"),
    );
  }
  const found = JSON.stringify(schedule);
  const want = JSON.stringify(CALIBRATED_SCHEDULE);
  if (found !== want) {
    throw refuse(
      [
        `renovate-liveness: renovate.json "schedule" is ${found}, calibrated against ${want}.`,
        `  STALE_LIMIT_DAYS (${STALE_LIMIT_DAYS} = ${CADENCE_DAYS}-day cadence + ${MARGIN_DAYS} days of slack) is derived from that cadence and does not survive a change to it.`,
        "  Recalibrate CADENCE_DAYS and CALIBRATED_SCHEDULE together in the harness package's renovate-liveness.mjs, or this instrument silently judges the wrong rhythm.",
      ].join("\n"),
    );
  }
  return schedule;
}

function countFailure(repo, found) {
  const failureCauses =
    found === 0
      ? [
          `  The sweep ran against "${repo}" and matched nothing. A count of 0 is NOT evidence that Renovate stopped — check these first, in order:`,
          "  (a) the dashboard issue was CLOSED (this reads open issues only); (b) `dependencyDashboard` was turned off in renovate.json; (c) the issue's title is no longer exactly the one above; (d) the repository carries more than 100 open issues OLDER than the dashboard — the query reads the 100 oldest open issues (`first: 100`, created-ascending), so an old dashboard falls off the end only behind that many older ones.",
          "  (e) the sweep ran against the wrong repository. GitHub redirects a renamed one, but not through every path: some `gh` filters route to the SEARCH API, which does NOT follow the redirect and answers `[]` at exit status 0 rather than erroring. WHICH filters do is not uniform across subcommands and cannot be reasoned out — measured 2026-08-25 against this repository's pre-transfer spelling, `gh pr list --author` and `gh pr list --label` each returned 0, while `gh issue list --author renovate[bot]` followed the redirect and `gh issue list --search` did not (on `gh issue list` the login form is the decisive axis instead: `--author app/renovate` answers 0 under both repository spellings while `renovate[bot]` answers 1 under both, whereas on `gh pr list` both forms answer alike and only the repository name moves the result — the two subcommands are sensitive to orthogonal axes). The GraphQL call this probe makes sits on the redirect-following side: `repository(owner, name)` answered the canonical name and the same one open issue under the pre-transfer spelling (measured 2026-09-06), and the `search` connection — the GraphQL face of the search API — is not used. So: measure a filter's backend before trusting it, and keep this 0 red, which is the part that does not depend on getting that right (ADR-0193).",
        ].join("\n")
      : "  More than one match means the anchor or the title filter has stopped selecting one issue. Judging the freshest of several would hide a dead one behind a live one.";
  return [
    `renovate-liveness: expected exactly 1 open "${DASHBOARD_TITLE}" issue authored by ${AUTHOR_ANCHOR}, found ${found}.`,
    failureCauses,
  ].join("\n");
}

/** `login (Typename)` for a report line; `null` is a deleted account. */
function describeActor(actor) {
  if (actor === null) return "a deleted account";
  if (typeof actor !== "object") return "an editor the response does not name";
  return actor.__typename === undefined ? actor.login : `${actor.login} (${actor.__typename})`;
}

/**
 * The operator-facing tail every red for a job that STOPPED ends with (the
 * red for a lookup in the owner's scope has its own ending): where to look,
 * and the two recoveries this instrument has seen — one per outage — with the
 * operation that only LOOKED like one (reinstalling the App) named so it is
 * not repeated.
 */
function operatorTail(repo) {
  return [
    `  Start at the Mend Developer Platform: ${mendPortalUrl(repo)}`,
    "  The one operation that ended the last outage was onboarding the org and moving it out of Silent mode. The GitHub App was installed org-wide throughout — an install is necessary and NOT sufficient, so confirm Silent mode before touching anything on the GitHub side. Do not reinstall the App: it changes nothing (ADR-0193). A job that died on the Mend side (on the runner's memory limit, for one; ADR-0221) drops the repository into a weekly tier that no push wakes; once the cause is fixed, one job requested from the portal (or the dashboard's manual-job checkbox) and seen to finish is the recovery, because the tier is decided by the latest job's outcome.",
  ];
}

function noRenovateEditFailure(repo, dashboard, edits, latestOther) {
  const connection = dashboard.userContentEdits;
  return [
    `renovate-liveness: ${DASHBOARD_TITLE} #${dashboard.number} has no edit by Renovate among the ${edits.length} retained body edits (totalCount ${connection?.totalCount}, hasNextPage ${connection?.pageInfo?.hasNextPage}).`,
    latestOther === undefined
      ? "  The edit history is empty: the issue was never rewritten at all."
      : `  The newest edit in the window is by ${describeActor(latestOther.editor)} at ${latestOther.editedAt}. Edits by anyone else do not count as liveness, and the issue's updatedAt is not read at all: it moves on a comment, a label or a human's checkbox, and reading it once let a five-day job outage pass green (ADR-0193).`,
    "  Renovate rewrites this issue's body on every run, so a window with no Renovate edit in it is a job that has not run for as long as the window reaches back. Do not go looking for missing pull requests: with a morning-window schedule there are none to find outside those windows.",
    ...operatorTail(repo),
  ].join("\n");
}

function staleFailure(repo, dashboard, latest, ageDays, latestOther) {
  const humanLine =
    latestOther !== undefined && Date.parse(latestOther.editedAt) > Date.parse(latest.editedAt)
      ? `  The issue itself moved later — ${describeActor(latestOther.editor)} edited it at ${latestOther.editedAt} — but an edit by anyone other than Renovate is not liveness, and the issue's updatedAt is not read at all: it moves on a comment, a label or a human's checkbox, and reading it once let a five-day job outage pass green (ADR-0193).`
      : undefined;
  return [
    `renovate-liveness: Renovate last rewrote ${DASHBOARD_TITLE} #${dashboard.number} at ${latest.editedAt} — ${ageDays.toFixed(1)} days ago, past the ${STALE_LIMIT_DAYS}-day limit.`,
    humanLine,
    "  Renovate rewrites this issue's body on every run, so a body Renovate has not rewritten is a job that has not run. Do not go looking for missing pull requests: with a morning-window schedule there are none to find outside those windows, and that reading once let an outage run for eight weeks (ADR-0193).",
    ...operatorTail(repo),
  ]
    .filter((line) => line !== undefined)
    .join("\n");
}

/**
 * The red for a Renovate that runs and cannot read its owner's packages. It
 * does not end with `operatorTail`: that tail is the recovery for a job that
 * stopped, and this job did not stop.
 */
function ownScopeLookupFailure(repo, dashboard, latest, scope, own) {
  const byName = new Map();
  for (const { datasource, name, reason } of own) {
    const key = name.toLowerCase();
    const entry = byName.get(key) ?? { name, datasources: new Set(), reasons: new Set() };
    entry.datasources.add(datasource);
    entry.reasons.add(reason ?? "no reason given");
    byName.set(key, entry);
  }
  const lines = [...byName.keys()].sort().map((key) => {
    const { name, datasources, reasons } = byName.get(key);
    return `    ${name} (${[...datasources].sort().join(", ")}): ${[...reasons].sort().join("; ")}`;
  });
  return [
    `renovate-liveness: Renovate is running — it last rewrote ${DASHBOARD_TITLE} #${dashboard.number} at ${latest.editedAt} — and that body says it could not look up ${lines.length} package(s) in ${scope}, the scope of this repository's owner:`,
    ...lines,
    "  Those packages get no update while this lasts, and nothing else on the GitHub side shows it: the job runs and the dashboard stays fresh.",
    "  The credential Renovate reads that registry with is registered on Renovate's side — in the Mend Developer Platform, under this repository's or the organization's Credentials — and a token replaced on the GitHub side does not reach it. Look there first, before anything on the GitHub side.",
    `  Start at the Mend Developer Platform: ${mendPortalUrl(repo)}`,
    "  The red clears by itself: once Renovate can look the packages up, its next run rewrites the body without those sentences.",
  ].join("\n");
}

/** `true` when `actor` is Renovate under `AUTHOR_ANCHOR`. */
function isRenovate(actor) {
  // `__typename !== "User"` rather than `=== "Bot"`: the field is a conjunct
  // only where it exists, so a response that stops carrying it narrows nothing
  // instead of dropping every candidate and reading as "no dashboard" / "no
  // Renovate edit". Both halves have a witness in the test file — a human
  // account spelled `renovate` is rejected, and an actor with no `__typename`
  // key at all is still accepted. An actor whose `login` is not a string is not
  // Renovate.
  return (
    typeof actor?.login === "string" &&
    AUTHOR_ANCHOR.test(actor.login) &&
    actor.__typename !== "User"
  );
}

/**
 * The open issues. Each refusal below and in `editRows` is a reading that
 * would otherwise end in a count of 0 that hides its cause, or in a green.
 * Any other broken shape is read as if the field were absent. A broken issue
 * node is not the dashboard, a broken author or editor is not Renovate, and a
 * missing `userContentEdits` is an empty edit window. None of them adds a
 * Renovate edit, so none can make a stale or absent dashboard read fresh. A
 * key the query does not select is never read.
 */
function issueNodes(response) {
  const isObject = response !== null && typeof response === "object";
  if (isObject && "errors" in response) {
    throw refuse(
      `renovate-liveness: the GraphQL response carries errors — ${JSON.stringify(response.errors)}`,
    );
  }
  const repository = isObject ? response.data?.repository : undefined;
  if (repository === undefined || repository === null) {
    throw refuse(
      "renovate-liveness: response.data.repository is missing or null — the repository does not exist or the token cannot read it; refusing rather than reading an empty issue list as a count",
    );
  }
  const nodes = repository.issues?.nodes;
  if (!Array.isArray(nodes)) {
    throw refuse("renovate-liveness: response.data.repository.issues.nodes is not an array");
  }
  return nodes;
}

/**
 * The dashboard's edit rows. Every row must carry a readable `editedAt`: an
 * unreadable one ages to `NaN`, every comparison against the limit is false,
 * and the verdict would fall through to green.
 */
function editRows(dashboard) {
  const rows = dashboard.userContentEdits?.nodes;
  if (!Array.isArray(rows)) return [];
  for (const [index, row] of rows.entries()) {
    const editedAt = row?.editedAt;
    if (typeof editedAt !== "string" || Number.isNaN(Date.parse(editedAt))) {
      throw refuse(
        `renovate-liveness: ${DASHBOARD_TITLE} #${dashboard.number} edit ${index} has a missing or unparseable editedAt (${JSON.stringify(editedAt)})`,
      );
    }
  }
  return rows;
}

/** The newest edit in `edits` (by `editedAt`), or `undefined` for none. */
function newest(edits) {
  let best;
  for (const edit of edits) {
    if (best === undefined || Date.parse(edit.editedAt) > Date.parse(best.editedAt)) best = edit;
  }
  return best;
}

/**
 * The verdict. Pure: `now` is injected so the boundary is testable on both
 * sides, and `main` is the only caller that reads a clock.
 */
export function judge(input, { now, root = repoRoot() } = {}) {
  assertCalibration(root);
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw refuse("renovate-liveness: judge() needs a valid `now` Date");
  }

  const { repo, response } = input;
  if (typeof repo !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(repo)) {
    throw refuse(`renovate-liveness: "repo" must be "owner/name", got ${JSON.stringify(repo)}`);
  }
  const nodes = issueNodes(response);

  // The dashboard is selected by title AND author — a human account spelled
  // `renovate` is not it (`isRenovate`), and a title match alone would count
  // anyone's issue of that name.
  const matches = nodes.filter(
    (node) => node?.title === DASHBOARD_TITLE && isRenovate(node.author),
  );

  if (matches.length !== 1) {
    return { code: EXIT.red, report: countFailure(repo, matches.length) };
  }

  const [dashboard] = matches;
  const edits = editRows(dashboard);
  const latest = newest(edits.filter((edit) => isRenovate(edit.editor)));
  const latestOther = newest(edits.filter((edit) => !isRenovate(edit.editor)));
  if (latest === undefined) {
    return { code: EXIT.red, report: noRenovateEditFailure(repo, dashboard, edits, latestOther) };
  }

  const ageDays = (now.getTime() - Date.parse(latest.editedAt)) / DAY_MS;
  // An edit in the FUTURE is an impossible reading, and reporting it as
  // maximally fresh would be the one fail-OPEN path in this file: clock skew
  // or a wrong `now` would then buy an unconditional green.
  if (ageDays < 0) {
    throw refuse(
      `renovate-liveness: ${DASHBOARD_TITLE} #${dashboard.number} reports a Renovate edit at ${latest.editedAt}, which is after now (${now.toISOString()}) — refusing rather than reading a future timestamp as fresh`,
    );
  }
  if (ageDays > STALE_LIMIT_DAYS) {
    return { code: EXIT.red, report: staleFailure(repo, dashboard, latest, ageDays, latestOther) };
  }

  // The body is read only here, under a fresh Renovate edit: what a stale body
  // says is old news, and the stale red above is the one that is true of it.
  //
  // And only while it is still RENOVATE'S body. The query returns the issue's
  // current body, whoever wrote it last; the edit history says who that was.
  // An edit by anyone else at or after Renovate's newest one means the text is
  // no longer what Renovate wrote — a sentence could have been added to it or
  // taken out of it — and the history carries no diff to tell which. That body
  // is not read at all: no green on it, no package named from it. The age
  // above stays what it was, since the edit rows are Renovate's own; what is
  // refused is the reading of the body, and Renovate's next rewrite (it
  // rewrites the whole body) ends the refusal. The same second counts as
  // "after": the rows carry no order finer than that.
  if (
    latestOther !== undefined &&
    Date.parse(latestOther.editedAt) >= Date.parse(latest.editedAt)
  ) {
    throw refuse(
      [
        `renovate-liveness: ${DASHBOARD_TITLE} #${dashboard.number} cannot be judged — ${describeActor(latestOther.editor)} edited its body at ${latestOther.editedAt}, at or after Renovate's last rewrite at ${latest.editedAt}.`,
        `  Renovate's rewrite is inside the ${STALE_LIMIT_DAYS}-day limit, so the job ran. But the body is no longer the one Renovate wrote, and the edit history does not say what the later edit changed, so what the body says about package lookups is not read — neither as clean nor as failing.`,
        "  Renovate rewrites the whole body whenever a run produces a body different from the one standing, and this refusal ends with that rewrite. A refusal that is still here on later daily runs means Renovate has not rewritten the dashboard since that edit — for example because the edit was undone and Renovate's body matches what stands — and Renovate's next change of state ends it.",
      ].join("\n"),
    );
  }
  if (typeof dashboard.body !== "string") {
    throw refuse(
      `renovate-liveness: ${DASHBOARD_TITLE} #${dashboard.number} has no body to read (${JSON.stringify(dashboard.body)}) — refusing rather than reading a missing body as one that names no lookup failure`,
    );
  }
  const failures = lookupFailures(dashboard.body);
  const unreadable = UNREADABLE_BODY_SHAPES.find((shape) =>
    shape.matches(dashboard.body, failures),
  );
  if (unreadable !== undefined) {
    throw refuse(
      `renovate-liveness: ${DASHBOARD_TITLE} #${dashboard.number} cannot be judged — ${unreadable.reason} (${unreadable.id}).`,
    );
  }
  const scope = ownerScope(repo);
  const own = failures.filter(({ name }) => name.toLowerCase().startsWith(scope));
  if (own.length > 0) {
    return {
      code: EXIT.red,
      report: ownScopeLookupFailure(repo, dashboard, latest, scope, own),
    };
  }

  const alive = `renovate-liveness: Renovate last rewrote ${DASHBOARD_TITLE} #${dashboard.number} at ${latest.editedAt} (${ageDays.toFixed(1)} days ago, limit ${STALE_LIMIT_DAYS}) — Renovate is running.`;
  return {
    code: EXIT.alive,
    report:
      failures.length === 0
        ? alive
        : `${alive} The body names ${failures.length} lookup failure(s), none in ${scope}; failures outside the owner's scope are not judged.`,
  };
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

const USAGE = [
  "usage: mw-renovate-liveness --query   # prints the GraphQL query the workflow sends",
  '       printf \'{"repo":"%s","response":%s}\' "$REPO" "$(gh api graphql -f owner=… -f name=… -f query="$query")" | mw-renovate-liveness',
  '  stdin: {"repo":"<owner>/<name>","response":<the `gh api graphql` output, verbatim>}',
  "  the clock is read here, never accepted from the input",
].join("\n");

async function main(argv = process.argv, stdin = readStdin) {
  // `--query` hands the shell the query and reads nothing: the selection set
  // lives beside the judgement that reads it, and the workflow cannot drift
  // from it because it never spells one of its own.
  if (argv.slice(2).includes("--query")) {
    process.stdout.write(`${DASHBOARD_QUERY}\n`);
    return EXIT.alive;
  }
  const raw = await stdin();
  if (raw.trim() === "") {
    process.stderr.write(`renovate-liveness: stdin is empty\n${USAGE}\n`);
    return EXIT.refused;
  }
  let input;
  try {
    input = JSON.parse(raw);
  } catch (error) {
    process.stderr.write(`renovate-liveness: stdin is not JSON — ${error.message}\n${USAGE}\n`);
    return EXIT.refused;
  }
  const isNotJsonObject = input === null || typeof input !== "object" || Array.isArray(input);
  if (isNotJsonObject) {
    process.stderr.write(`renovate-liveness: stdin is not a JSON object\n${USAGE}\n`);
    return EXIT.refused;
  }
  try {
    const { code, report } = judge(input, { now: new Date() });
    process.stdout.write(`${report}\n`);
    return code;
  } catch (error) {
    if (!error?.renovateLivenessInput) throw error;
    process.stderr.write(`${error.message}\n`);
    return EXIT.refused;
  }
}

// realpath both sides (the test-lanes.mjs idiom): through the bin shim argv[1]
// is the symlinked path while SELF is resolved, and a bare equality would skip
// main() and exit 0 — a silent green from a probe.
if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(SELF)) {
  process.exitCode = await main();
}
