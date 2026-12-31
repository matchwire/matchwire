// Acceptance tests for the dependency-update liveness probe (ADR-0193).
//
// The tests fall in three groups. The body read: under a fresh Renovate edit,
// a body saying Renovate could not look up a package in the scope of the
// repository's owner is red. The editor-aware signal: freshness is the newest
// body edit whose EDITOR is Renovate, and the issue's `updatedAt` has no way
// in. The rest: the zero-is-red count, the staleness boundary, the author
// anchor, the calibration against renovate.json, the refusals of a response
// that cannot be read, fail-closed stdin, and the workflow's NEGATIVE pins.
//
// Two checks here are cross-file IDENTITIES and fail when EITHER side moves:
// the staleness calibration against renovate.json, and the query the shell
// sends against the script's own `--query`. They are the shared anchors
// ADR-0220 lists as its exceptions: a spelling the wire format compels on both
// sides. The workflow reads that remain are NEGATIVE pins over the probe's
// executable content — a repository literal, a pull-request filter, a write
// permission, the retired `updatedAt` signal — each guarding a property that
// fails silently green when it breaks; the identity pins (action SHAs, runner
// label, step shape) retired to zizmor, actionlint and review.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { isMap, isScalar, isSeq, parseDocument } from "yaml";
import {
  AUTHOR_ANCHOR,
  CALIBRATED_SCHEDULE,
  CALIBRATED_TIMEZONE,
  DASHBOARD_QUERY,
  DASHBOARD_TITLE,
  EXIT,
  LOOKUP_PROBLEM_LINE,
  STALE_LIMIT_DAYS,
  UNREADABLE_BODY_SHAPES,
  assertCalibration,
  judge,
  lookupFailures,
  mendPortalUrl,
  ownerScope,
} from "./renovate-liveness.mjs";
import { repoRoot } from "./repo-root.mjs";

// Every temp directory this file makes, removed once its tests are done.
const TEMP_DIRS = [];
function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}
after(() => {
  for (const dir of TEMP_DIRS) rmSync(dir, { recursive: true, force: true });
});

const SELF = fileURLToPath(import.meta.url);
const SCRIPTS = dirname(SELF);
// The lanes run from the repository root.
const REPO_ROOT = repoRoot();

const SCRIPT = join(SCRIPTS, "renovate-liveness.mjs");
const PROBE_WORKFLOW = join(REPO_ROOT, ".github/workflows/renovate-liveness.yml");
/** This package's manifest: its `repository.url` names the live owner in every clone. */
const MANIFEST = join(SCRIPTS, "..", "package.json");
/** The owner before the transfer in #109. */
const PRE_TRANSFER_OWNER = "yujiosaka";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-08-25T12:00:00Z");

const read = (path) => readFileSync(path, "utf8");

/** Markdown emphasis and hard line wraps flattened, so a pin reads sentences. */
const flattened = (text) => text.replace(/[*_`]/g, "").replace(/\s+/g, " ");

/** An ISO instant `ageDays` before NOW. */
const ago = (ageDays) => new Date(NOW.getTime() - ageDays * DAY_MS).toISOString();

/** Renovate as GraphQL spells it: bare `renovate`, a `Bot`. */
const RENOVATE = () => ({ __typename: "Bot", login: "renovate" });

/** The maintainer's account: the shape of a measured checkbox edit (ADR-0193). */
const HUMAN = () => ({ __typename: "User", login: "yujiosaka" });

/** One edit row, `ageDays` old, by `editor`. */
const edit = (ageDays, editor = RENOVATE()) => ({ editedAt: ago(ageDays), editor });

/** A `userContentEdits` connection over `nodes`. */
function edits(nodes, { hasNextPage = false, totalCount = nodes.length } = {}) {
  return { nodes, pageInfo: { hasNextPage }, totalCount };
}

/** A dashboard body that reports no lookup failure. */
const QUIET_BODY =
  "This issue lists Renovate updates and detected dependencies.\n\n## Open\n\n## Detected Dependencies\n";

/** A dashboard node whose newest Renovate edit is `ageDays` old, with every field the query selects. */
function row(ageDays, overrides = {}) {
  return {
    author: RENOVATE(),
    body: QUIET_BODY,
    number: 3,
    title: DASHBOARD_TITLE,
    userContentEdits: edits([edit(ageDays)]),
    ...overrides,
  };
}

/** The `gh api graphql` output for `nodes`, verbatim shape. */
function response(nodes, { hasNextPage = false } = {}) {
  return { data: { repository: { issues: edits(nodes, { hasNextPage }) } } };
}

const input = (nodes) => ({ repo: "owner/name", response: response(nodes) });

/** Run the real entry point over stdin and report its exit code and stderr. */
function runScript(stdin, args = []) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    input: stdin,
    encoding: "utf8",
    timeout: 150_000,
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** A checkout root carrying a renovate.json mutated from the real one. */
function rootWithConfig(mutate) {
  const real = JSON.parse(read(join(REPO_ROOT, "renovate.json")));
  const root = makeTempDir("mw-renovate-liveness-");
  writeFileSync(join(root, "renovate.json"), JSON.stringify(mutate(real), null, 2));
  return root;
}

// ---------------------------------------------------------------------------
// A window of human edits only is red
// ---------------------------------------------------------------------------

test("edits by humans only, however fresh, are red — not liveness", () => {
  // The issue's own acceptance criterion 4: the shape that would have been
  // green under `updatedAt` (the newest edit is 0 days old) and is red here.
  const humansOnly = row(0, {
    userContentEdits: edits([edit(0, HUMAN()), edit(1, HUMAN()), edit(2, HUMAN())]),
  });
  const { code, report } = judge(input([humansOnly]), { now: NOW });
  assert.equal(code, EXIT.red);
  assert.match(report, /no edit by Renovate among the 3 retained/);
  assert.match(report, /newest edit in the window is by yujiosaka \(User\) at /);
});

// ---------------------------------------------------------------------------
// Freshness is Renovate's NEWEST edit: not the newest overall,
// not the oldest
// ---------------------------------------------------------------------------

test("a stale Renovate edit under a fresh human edit is red — the shape of the five-day outage", () => {
  const outage = row(0, { userContentEdits: edits([edit(0, HUMAN()), edit(7)]) });
  const { code, report } = judge(input([outage]), { now: NOW });
  assert.equal(code, EXIT.red);
  assert.match(report, /Renovate last rewrote Dependency Dashboard #3 at /);
  assert.match(report, new RegExp(`past the ${STALE_LIMIT_DAYS}-day limit`));
  // The human edit is NAMED — login and instant — so the operator sees why
  // the issue "moved" and the probe still went red.
  assert.match(
    report,
    new RegExp(`yujiosaka \\(User\\) edited it at ${ago(0).replace(/[.+]/g, "\\$&")}`),
  );
});

test("a fresh Renovate edit is aged by itself — an older human edit beside it changes nothing", () => {
  const ticked = row(0, { userContentEdits: edits([edit(3, HUMAN()), edit(2)]) });
  const { code, report } = judge(input([ticked]), { now: NOW });
  assert.equal(code, EXIT.alive);
  assert.match(report, /Renovate last rewrote Dependency Dashboard #3 at /);
  assert.match(report, /2\.0 days ago/);
});

test("a fresh Renovate edit over an old human edit is green — the oldest row is not the reading", () => {
  const { code, report } = judge(
    input([row(0, { userContentEdits: edits([edit(7, HUMAN()), edit(0)]) })]),
    { now: NOW },
  );
  assert.equal(code, EXIT.alive);
  assert.match(report, /0\.0 days ago/);
});

test("the newest RENOVATE edit is read whatever order the rows arrive in", () => {
  // GitHub answered newest-first when measured; nothing here depends on it.
  const shuffled = [edit(5), edit(1), edit(3), edit(4, HUMAN()), edit(2)];
  const { report } = judge(input([row(0, { userContentEdits: edits(shuffled) })]), { now: NOW });
  assert.match(report, /1\.0 days ago/);
});

// ---------------------------------------------------------------------------
// An empty or exhausted window is RED, not a refusal
// ---------------------------------------------------------------------------

test("an empty edit history is red, not refused", () => {
  const never = row(0, { userContentEdits: edits([]) });
  const { code, report } = judge(input([never]), { now: NOW });
  assert.equal(code, EXIT.red);
  assert.match(report, /no edit by Renovate among the 0 retained/);
  assert.match(report, /edit history is empty/);
});

test("a full window with no Renovate edit is red and names the window", () => {
  const nodes = Array.from({ length: 100 }, (_, i) => edit(i / 100, HUMAN()));
  const flooded = row(0, {
    userContentEdits: edits(nodes, { hasNextPage: true, totalCount: 100 }),
  });
  const { code, report } = judge(input([flooded]), { now: NOW });
  assert.equal(code, EXIT.red);
  assert.match(report, /among the 100 retained body edits \(totalCount 100, hasNextPage true\)/);
});

// ---------------------------------------------------------------------------
// A deleted editor counts as not-Renovate
// ---------------------------------------------------------------------------

test("a null editor (deleted account) is not Renovate, and is accepted as input", () => {
  const ghost = row(0, { userContentEdits: edits([edit(0, null), edit(7)]) });
  const { code, report } = judge(input([ghost]), { now: NOW });
  assert.equal(code, EXIT.red, "a deleted editor's edit was read as Renovate's");
  assert.match(report, /a deleted account edited it at /);
  // …and alone it is the no-Renovate-edit red, not a refusal.
  const only = row(0, { userContentEdits: edits([edit(0, null)]) });
  assert.equal(judge(input([only]), { now: NOW }).code, EXIT.red);
  assert.match(
    judge(input([only]), { now: NOW }).report,
    /newest edit in the window is by a deleted account/,
  );
});

// ---------------------------------------------------------------------------
// An unreadable response is refused, and a broken author or editor is never Renovate
// ---------------------------------------------------------------------------

test("an unreadable response is refused, and a broken author or editor is never Renovate", () => {
  // Through the real entry point, which judges on the real clock: the body is
  // read only under a fresh Renovate edit, so these rows are fresh by it.
  const now = () => new Date().toISOString();
  const fresh = (overrides = {}) =>
    row(0, { userContentEdits: edits([{ editedAt: now(), editor: RENOVATE() }]), ...overrides });
  const { body: _dropped, ...noBody } = fresh();
  const refused = {
    "response with errors": {
      repo: "owner/name",
      response: { ...response([fresh()]), errors: [{ message: "Something went wrong" }] },
    },
    // The shape `gh api graphql` was measured to answer, at exit 0, for a
    // repository that does not resolve (ADR-0193 clause 3).
    "repository null (NOT_FOUND arrives at exit 0 with partial data)": {
      repo: "owner/name",
      response: {
        data: { repository: null },
        errors: [{ type: "NOT_FOUND", message: "Could not resolve to a Repository" }],
      },
    },
    "repository null without errors": {
      repo: "owner/name",
      response: { data: { repository: null } },
    },
    "response without data": { repo: "owner/name", response: {} },
    "issue nodes that are not an array": {
      repo: "owner/name",
      response: { data: { repository: { issues: { nodes: null } } } },
    },
    "unparseable editedAt": input([
      fresh({ userContentEdits: edits([{ editedAt: "yesterday", editor: RENOVATE() }]) }),
    ]),
    "another editor's row without editedAt": input([
      fresh({
        userContentEdits: edits([{ editor: HUMAN() }, { editedAt: now(), editor: RENOVATE() }]),
      }),
    ]),
    "no body": input([noBody]),
    "null body": input([fresh({ body: null })]),
    "numeric body": input([fresh({ body: 3 })]),
  };
  for (const [name, shape] of Object.entries(refused)) {
    const { code, stdout } = runScript(JSON.stringify(shape));
    assert.equal(code, EXIT.refused, `${name} was not refused`);
    assert.equal(stdout, "", `${name} printed a verdict`);
  }
  // `gh api graphql` exits 0 on partial data, so the errors array is the only
  // place the cause is said, and the refusal carries it.
  assert.match(
    runScript(JSON.stringify(refused["response with errors"])).stderr,
    /carries errors — .*Something went wrong/,
  );
  // Any other broken shape is read as a missing field, and none adds a Renovate
  // edit: alone, each ends in a red that already exists (no dashboard, or no
  // Renovate edit). A login that is not a string is never Renovate, even one
  // that would stringify to it.
  const { userContentEdits: _history, ...noHistory } = row(0);
  const red = {
    "author without login": [row(0, { author: { __typename: "Bot" } })],
    "author whose login is not a string": [
      row(0, { author: { __typename: "Bot", login: ["renovate"] } }),
    ],
    "a null node": [null],
    "dashboard without userContentEdits": [noHistory],
    "edit rows that are not an array": [row(0, { userContentEdits: { nodes: null } })],
    "editor without login": [
      row(0, { userContentEdits: edits([{ editedAt: ago(0), editor: { __typename: "Bot" } }]) }),
    ],
    "edit row without editor": [row(0, { userContentEdits: edits([{ editedAt: ago(0) }]) })],
    "editor whose login is not a string": [
      row(0, {
        userContentEdits: edits([
          { editedAt: ago(0), editor: { __typename: "Bot", login: ["renovate"] } },
        ]),
      }),
    ],
  };
  for (const [name, nodes] of Object.entries(red)) {
    assert.equal(judge(input(nodes), { now: NOW }).code, EXIT.red, `${name} was not red`);
  }
  // The shape every line above breaks is green, so each line is about its
  // break and not the fixture. A broken node that is not the dashboard is not
  // read as one: a null node beside the dashboard changes nothing.
  assert.equal(judge(input([row(0)]), { now: NOW }).code, EXIT.alive);
  assert.equal(judge(input([null, row(0)]), { now: NOW }).code, EXIT.alive);
});

// ---------------------------------------------------------------------------
// `__typename` decides in both directions, on author and editor
// ---------------------------------------------------------------------------

test("a human account spelled renovate is neither the dashboard's author nor a Renovate editor", () => {
  const impostor = { __typename: "User", login: "renovate" };
  // Direction 1, author: not the dashboard → count 0 → red.
  const byHuman = judge(input([row(0, { author: impostor })]), { now: NOW });
  assert.equal(byHuman.code, EXIT.red);
  assert.match(byHuman.report, /found 0/);
  // Direction 1, editor: the edit is not liveness.
  const editedByHuman = row(0, { userContentEdits: edits([edit(0, impostor), edit(7)]) });
  assert.equal(judge(input([editedByHuman]), { now: NOW }).code, EXIT.red);
});

test("an actor with no __typename key still counts — a response that stops emitting it narrows nothing", () => {
  const bare = { login: "renovate" };
  assert.equal(judge(input([row(0, { author: bare })]), { now: NOW }).code, EXIT.alive);
  const editedBare = row(0, { userContentEdits: edits([edit(0, bare)]) });
  assert.equal(judge(input([editedBare]), { now: NOW }).code, EXIT.alive);
  // Other actor kinds are not narrowed either — only `User` is rejected.
  for (const typename of ["Bot", "Mannequin", "Organization", "EnterpriseUserAccount"]) {
    const actor = { __typename: typename, login: "renovate" };
    assert.equal(
      judge(input([row(0, { author: actor, userContentEdits: edits([edit(0, actor)]) })]), {
        now: NOW,
      }).code,
      EXIT.alive,
      `${typename} was rejected`,
    );
  }
});

// ---------------------------------------------------------------------------
// The staleness boundary, on Renovate's newest edit
// ---------------------------------------------------------------------------

test("exactly at the limit is green, one millisecond past it is red, the future is refused", () => {
  const at = new Date(NOW.getTime() - STALE_LIMIT_DAYS * DAY_MS).toISOString();
  const justPast = new Date(NOW.getTime() - STALE_LIMIT_DAYS * DAY_MS - 1).toISOString();
  const atRow = row(0, { userContentEdits: edits([{ editedAt: at, editor: RENOVATE() }]) });
  const pastRow = row(0, { userContentEdits: edits([{ editedAt: justPast, editor: RENOVATE() }]) });
  assert.equal(judge(input([atRow]), { now: NOW }).code, EXIT.alive);
  assert.equal(judge(input([pastRow]), { now: NOW }).code, EXIT.red);
  const future = new Date(NOW.getTime() + 60_000).toISOString();
  const futureRow = row(0, { userContentEdits: edits([{ editedAt: future, editor: RENOVATE() }]) });
  assert.throws(
    () => judge(input([futureRow]), { now: NOW }),
    /which is after now .* refusing rather than reading a future timestamp as fresh/,
  );
  // A future HUMAN edit is not the reading and is not what is aged: the
  // refusal it gets is the later-editor one, not the future-timestamp one.
  const futureHuman = row(0, {
    userContentEdits: edits([{ editedAt: future, editor: HUMAN() }, edit(1)]),
  });
  assert.throws(
    () => judge(input([futureHuman]), { now: NOW }),
    (error) =>
      /at or after Renovate's last rewrite/.test(error.message) && !/after now/.test(error.message),
  );
});

// ---------------------------------------------------------------------------
// A fresh body that cannot look up the owner's own packages is red
// ---------------------------------------------------------------------------

/** The sentence as Renovate prints it, in its code span. */
const failed = (name, { datasource = "npm", reason = "no-result" } = {}) =>
  `\`Failed to look up ${datasource} package ${name}: ${reason}\``;

/**
 * A dashboard body in the shape ADR-0193 measured: the problem line under
 * `## Repository Problems` near the top, and — after the update lists, ahead
 * of `## Open` and `## Detected Dependencies` — one `> [!WARNING]` block whose
 * second line carries every sentence, comma-separated, then `Files affected:`.
 */
function bodyWithFailures(names, options) {
  return [
    "This issue lists Renovate updates and detected dependencies. Read the [Dependency Dashboard](https://docs.renovatebot.com/key-concepts/dashboard/) docs to learn more.",
    "",
    "## Repository Problems",
    "",
    "Renovate tried to run on this repository, but found these problems.",
    "",
    ` - ⚠️ WARN: ${LOOKUP_PROBLEM_LINE}`,
    "",
    "## Awaiting Schedule",
    "",
    "The following updates are awaiting their schedule. To get an update now, click on a checkbox below.",
    "",
    " - [ ] <!-- unschedule-branch=renovate/some-1.x -->chore(deps): update some to v1.2.3",
    "",
    "> [!WARNING]",
    `> Renovate failed to look up the following dependencies: ${names.map((name) => failed(name, options)).join(", ")}.`,
    "> ",
    "> Files affected: `package.json`, `pnpm-workspace.yaml`",
    "",
    "## Open",
    "",
    "The following updates have all been created. To force a retry/rebase of any, click on a checkbox below.",
    "",
    "## Detected Dependencies",
    "",
    "<details><summary>npm</summary>",
    "</details>",
    "",
  ].join("\n");
}

const judged = (body, { repo = "owner/name", ageDays = 0 } = {}) =>
  judge({ repo, response: response([row(ageDays, { body })]) }, { now: NOW });

test("a fresh body naming an own-scope lookup failure is red, with the package, the scope and the portal", () => {
  const { code, report } = judged(bodyWithFailures(["@owner/harness"]));
  assert.equal(code, EXIT.red);
  assert.match(report, /^ {4}@owner\/harness \(npm\): no-result$/m);
  assert.match(
    report,
    /could not look up 1 package\(s\) in @owner\/, the scope of this repository's owner/,
  );
  assert.ok(report.includes(mendPortalUrl("owner/name")), "the red does not carry the portal URL");
});

test("the same input without the warning block and the problem line is green again", () => {
  const red = bodyWithFailures(["@owner/harness"]);
  const withoutBlock = red
    .split("\n")
    .filter((line) => !line.startsWith(">") && !line.includes(LOOKUP_PROBLEM_LINE))
    .join("\n");
  // Only those lines left: the rest of the body is the red one's, byte for byte.
  assert.equal(red.split("\n").length - withoutBlock.split("\n").length, 5);
  assert.equal(judged(red).code, EXIT.red);
  const green = judged(withoutBlock);
  assert.equal(green.code, EXIT.alive);
  // …and it is the report a body with nothing to say gets, word for word.
  assert.equal(green.report, judged(QUIET_BODY).report);
  assert.match(green.report, /— Renovate is running\.$/);
});

test("lookup failures outside the owner's scope are green, and the report counts what it did not judge", () => {
  const outside = [
    failed("checkov", { datasource: "pypi" }),
    failed("left-pad"),
    failed("@other/x"),
    // A prefix that is not the scope: the closing slash is part of it.
    failed("@ownerx/pkg"),
    failed("owner/pkg", { datasource: "github-tags" }),
    // The scope opens the name; standing inside it is not the scope.
    failed("pkg@owner/x"),
    // The count is of sentences: a repeated one is counted twice.
    failed("left-pad"),
  ];
  const body = bodyWithFailures([]).replace(
    "Renovate failed to look up the following dependencies: .",
    `Renovate failed to look up the following dependencies: ${outside.join(", ")}.`,
  );
  assert.equal(
    lookupFailures(body).length,
    outside.length,
    "the fixture's sentences were not read",
  );
  const { code, report } = judged(body);
  assert.equal(code, EXIT.alive);
  assert.match(
    report,
    /— Renovate is running\. The body names 7 lookup failure\(s\), none in @owner\//,
  );
  assert.match(report, /failures outside the owner's scope are not judged/);
});

test("a mixed body is red and names only the own-scope packages, once each, in name order, whatever the reason", () => {
  const body = [
    bodyWithFailures(["@owner/zeta", "left-pad", "@owner/alpha", "@other/x", "@owner/zeta"]),
    `> ${failed("@owner/mid", { reason: "Response code 401 (Unauthorized)" })}`,
    `> ${failed("checkov", { datasource: "pypi" })}`,
  ].join("\n");
  const { code, report } = judged(body);
  assert.equal(code, EXIT.red);
  assert.match(report, /could not look up 3 package\(s\) in @owner\//);
  const listed = report.split("\n").filter((line) => line.startsWith("    "));
  assert.deepEqual(listed, [
    "    @owner/alpha (npm): no-result",
    "    @owner/mid (npm): Response code 401 (Unauthorized)",
    "    @owner/zeta (npm): no-result",
  ]);
  for (const foreign of ["left-pad", "@other/x", "checkov"]) {
    assert.ok(!report.includes(foreign), `the red names ${foreign}, which is outside the scope`);
  }
  // A reason other than `no-result`, alone, is red too.
  assert.equal(
    judged(`> ${failed("@owner/mid", { reason: "Response code 401 (Unauthorized)" })}`).code,
    EXIT.red,
  );
  // A sentence that gives no reason still names its package.
  const bare = judged("> `Failed to look up npm package @owner/bare`");
  assert.equal(bare.code, EXIT.red);
  assert.match(bare.report, /^ {4}@owner\/bare \(npm\): no reason given$/m);
  // One package under two spellings, two reasons and two datasources is one
  // line, its reasons and datasources in order.
  const twice = judged(
    [
      failed("@owner/pkg", { reason: "zzz" }),
      failed("@Owner/PKG", { datasource: "github-packages", reason: "aaa" }),
    ].join(", "),
  );
  assert.deepEqual(
    twice.report.split("\n").filter((line) => line.startsWith("    ")),
    ["    @owner/pkg (github-packages, npm): aaa; zzz"],
  );
});

test("an own-scope sentence is read whatever stands around it — no shape hides it behind a foreign one", () => {
  // Outside code spans a reason has no closing mark of its own. The next
  // sentence's opening words close it, so the foreign sentence in front never
  // swallows the own-scope one behind it.
  const bare = (name) => `Failed to look up npm package ${name}: no-result`;
  for (const [shape, body] of Object.entries({
    "a space between": `${bare("left-pad")} ${bare("@owner/b")}`,
    "a period between": `${bare("left-pad")}. ${bare("@owner/b")}.`,
    "a semicolon between": `${bare("left-pad")}; ${bare("@owner/b")}`,
    "and between": `${bare("left-pad")} and ${bare("@owner/b")}`,
    "a comma between": `${bare("left-pad")}, ${bare("@owner/b")}`,
    "one per line, CRLF": `${bare("left-pad")}\r\n${bare("@owner/b")}\r\n`,
    "a reason holding a comma": `\`${bare("left-pad")}, try again\`, \`${bare("@owner/b")}\``,
    "the name in bold": bare("**@owner/b**"),
    "the name in quotes": bare('"@owner/b"'),
    "the name as a link": bare("[@owner/b](https://example.test/b)"),
    "the name escaped": bare("\\@owner/b"),
  })) {
    const { code, report } = judged(body);
    assert.equal(code, EXIT.red, `${shape}: the own-scope sentence was not read`);
    assert.match(report, /^ {4}@owner\/b/m, `${shape}: the red does not name the package`);
    assert.ok(!report.includes("left-pad"), `${shape}: the red names the foreign package`);
  }
});

test("the scope is the repository's owner, lower-cased — and moves with the owner", () => {
  assert.equal(ownerScope("owner/name"), "@owner/");
  assert.equal(ownerScope("Owner/name"), "@owner/");
  assert.equal(ownerScope("Acme-Corp/widgets"), "@acme-corp/");
  const body = bodyWithFailures(["@owner/pkg"]);
  assert.equal(judged(body, { repo: "Owner/name" }).code, EXIT.red);
  // The package's own spelling is compared lower-cased as well.
  assert.equal(judged(bodyWithFailures(["@OWNER/pkg"])).code, EXIT.red);
  // Another owner: the same body is someone else's scope, and green there…
  const elsewhere = judged(body, { repo: "acme/widgets" });
  assert.equal(elsewhere.code, EXIT.alive);
  assert.match(elsewhere.report, /none in @acme\//);
  // …and that owner's own package is red there and green here.
  const theirs = bodyWithFailures(["@acme/pkg"]);
  assert.equal(judged(theirs, { repo: "acme/widgets" }).code, EXIT.red);
  assert.ok(
    judged(theirs, { repo: "acme/widgets" }).report.includes(mendPortalUrl("acme/widgets")),
  );
  assert.equal(judged(theirs).code, EXIT.alive);
});

test("the measured shape — eight sentences in code spans on one line of a warning block — yields all eight", () => {
  const names = ["agent", "db", "edition", "harness", "jobs", "mcp", "schema", "web"].map(
    (name) => `@owner/${name}`,
  );
  const body = bodyWithFailures(names);
  const line = body.split("\n").find((l) => l.includes("Renovate failed to look up"));
  assert.equal((line.match(/`Failed to look up npm package /g) ?? []).length, 8);
  assert.match(body, /^> \[!WARNING\]$/m);
  assert.match(body, /^> Files affected: /m);
  assert.ok(
    body.indexOf("> [!WARNING]") < body.indexOf("## Detected Dependencies"),
    "the block is not ahead of the dependency list",
  );
  assert.deepEqual(
    lookupFailures(body),
    names.map((name) => ({ datasource: "npm", name, reason: "no-result" })),
  );
  const { code, report } = judged(body);
  assert.equal(code, EXIT.red);
  assert.match(report, /could not look up 8 package\(s\)/);
  for (const name of names) assert.ok(report.includes(`    ${name} (npm): no-result`));
  // A body cut at the platform limit loses its end: the block survives the cut.
  const cut = `This PR body was truncated due to platform limits.\n\n${body.slice(0, body.indexOf("## Detected Dependencies"))}`;
  assert.equal(judged(cut).code, EXIT.red);
});

test("the unreadable-shape ledger is one entry, and each entry is refused with its reason", () => {
  assert.deepEqual(
    UNREADABLE_BODY_SHAPES.map((shape) => shape.id),
    ["problem-line-without-a-sentence"],
  );
  // problem-line-without-a-sentence: the line says a lookup failed, no
  // sentence says which package — a body cut ahead of its warning block.
  const full = bodyWithFailures(["@owner/harness"]);
  const lineOnly = full.slice(0, full.indexOf("> [!WARNING]"));
  assert.ok(lineOnly.includes(LOOKUP_PROBLEM_LINE), "the fixture lost the problem line");
  assert.deepEqual(lookupFailures(lineOnly), []);
  assert.throws(
    () => judged(lineOnly),
    /cannot be judged — .*says a lookup failed and not which package/,
  );
  const viaEntry = runScript(
    JSON.stringify({
      repo: "owner/name",
      response: response([
        row(0, {
          body: lineOnly,
          userContentEdits: edits([{ editedAt: new Date().toISOString(), editor: RENOVATE() }]),
        }),
      ]),
    }),
  );
  assert.equal(viaEntry.code, EXIT.refused);
  assert.equal(viaEntry.stdout, "");
  assert.match(viaEntry.stderr, /problem-line-without-a-sentence/);
  // The line WITH a sentence is judged (red inside the scope, green outside),
  // and a body with neither is green — the refusal is the one shape only.
  assert.equal(judged(full).code, EXIT.red);
  assert.equal(judged(bodyWithFailures(["left-pad"])).code, EXIT.alive);
  assert.equal(judged(QUIET_BODY).code, EXIT.alive);
  assert.equal(judged("").code, EXIT.alive);
});

test("a stale, missing or never-rewritten dashboard keeps its own red — the body is not read", () => {
  const body = bodyWithFailures(["@owner/harness"]);
  const stale = judged(body, { ageDays: STALE_LIMIT_DAYS + 1 });
  assert.equal(stale.code, EXIT.red);
  assert.match(stale.report, new RegExp(`past the ${STALE_LIMIT_DAYS}-day limit`));
  assert.doesNotMatch(stale.report, /look up|@owner\//);
  // The unreadable shape is not refused there either: the stale red is what is true.
  const lineOnly = body.slice(0, body.indexOf("> [!WARNING]"));
  assert.equal(judged(lineOnly, { ageDays: STALE_LIMIT_DAYS + 1 }).code, EXIT.red);
  // No Renovate edit at all.
  const humansOnly = row(0, { body, userContentEdits: edits([edit(0, HUMAN())]) });
  const never = judge(input([humansOnly]), { now: NOW });
  assert.equal(never.code, EXIT.red);
  assert.match(never.report, /no edit by Renovate among the 1 retained/);
  assert.doesNotMatch(never.report, /look up|@owner\//);
  // No dashboard: the body sits on an issue that is not one.
  const notDashboard = judge(input([row(0, { body, title: "Something else" })]), { now: NOW });
  assert.equal(notDashboard.code, EXIT.red);
  assert.match(notDashboard.report, /found 0/);
  assert.doesNotMatch(notDashboard.report, /@owner\//);
  // …and a failure written on ANOTHER fresh issue does not turn the dashboard red.
  const beside = judge(input([row(0), row(0, { body, number: 9, title: "Something else" })]), {
    now: NOW,
  });
  assert.equal(beside.code, EXIT.alive);
});

test("a body someone else edited after Renovate's last rewrite is not Renovate's — refused in both directions, never green, no package named", () => {
  const laterHuman = (body) =>
    judge(input([row(0, { body, userContentEdits: edits([edit(0, HUMAN()), edit(1)]) })]), {
      now: NOW,
    });
  const attributed =
    /cannot be judged — yujiosaka \(User\) edited its body at .*, at or after Renovate's last rewrite at /;
  // Fabricated: the later editor wrote an own-scope sentence into the body.
  const fabricated = bodyWithFailures(["@owner/harness"]);
  assert.throws(() => laterHuman(fabricated), attributed);
  assert.throws(
    () => laterHuman(fabricated),
    (error) => !error.message.includes("@owner/") && !/look up \d+ package/.test(error.message),
    "the refusal names a package from a body Renovate did not write",
  );
  // Masked: the later editor replaced a body that named a failure with a quiet one.
  assert.throws(() => laterHuman(QUIET_BODY), attributed);
  assert.throws(() => laterHuman(""), attributed);
  // Through the real entry point it is exit 2 with nothing on stdout.
  const now = Date.now();
  const at = (msAgo) => new Date(now - msAgo).toISOString();
  const viaEntry = (body, nodes) =>
    runScript(
      JSON.stringify({
        repo: "owner/name",
        response: response([row(0, { body, userContentEdits: edits(nodes) })]),
      }),
    );
  for (const body of [fabricated, QUIET_BODY]) {
    const { code, stdout, stderr } = viaEntry(body, [
      { editedAt: at(60_000), editor: HUMAN() },
      { editedAt: at(3_600_000), editor: RENOVATE() },
    ]);
    assert.equal(code, EXIT.refused);
    assert.equal(stdout, "");
    const flat = flattened(stderr);
    assert.match(flat, /so the job ran\. But the body is no longer the one Renovate wrote/);
    assert.match(flat, /is not read — neither as clean nor as failing/);
    assert.match(flat, /this refusal ends with that rewrite/);
    assert.doesNotMatch(flat, /@owner\//);
  }
  // The same second is "after": the rows carry no finer order.
  const tie = row(0, { body: fabricated, userContentEdits: edits([edit(1, HUMAN()), edit(1)]) });
  assert.throws(() => judge(input([tie]), { now: NOW }), attributed);
  // A deleted account is someone else too.
  const ghost = row(0, { userContentEdits: edits([edit(0, null), edit(1)]) });
  assert.throws(() => judge(input([ghost]), { now: NOW }), /a deleted account edited its body/);
  // Renovate rewrote AFTER the other edit: the body is Renovate's again, and
  // is judged as before — red with the sentence, green without.
  const rewritten = (body) =>
    judge(
      input([row(0, { body, userContentEdits: edits([edit(0), edit(1, HUMAN()), edit(2)]) })]),
      {
        now: NOW,
      },
    );
  assert.equal(rewritten(fabricated).code, EXIT.red);
  assert.match(rewritten(fabricated).report, /^ {4}@owner\/harness \(npm\): no-result$/m);
  assert.equal(rewritten(QUIET_BODY).code, EXIT.alive);
  // Only the DASHBOARD's history counts: a human's later edit on another issue is nothing.
  const other = row(0, {
    number: 9,
    title: "Something else",
    userContentEdits: edits([edit(0, HUMAN())]),
  });
  assert.equal(judge(input([row(1), other]), { now: NOW }).code, EXIT.alive);
  // The age is judged first: a stale Renovate edit under a later human edit
  // keeps the stale red, which names that edit (the freshness tests above).
  const stale = row(0, { body: fabricated, userContentEdits: edits([edit(0, HUMAN()), edit(7)]) });
  assert.equal(judge(input([stale]), { now: NOW }).code, EXIT.red);
});

// ---------------------------------------------------------------------------
// The dashboard count is an identity, and zero is red
// ---------------------------------------------------------------------------

test("zero dashboards is red, never a vacuous green", () => {
  const { code, report } = judge(input([]), { now: NOW });
  assert.equal(code, EXIT.red);
  assert.match(report, /found 0/);
});

test("two dashboards is red — the freshest never hides a dead one", () => {
  const { code, report } = judge(input([row(0), row(0, { number: 4 })]), { now: NOW });
  assert.equal(code, EXIT.red);
  assert.match(report, /found 2/);
});

test("a fresh dashboard among non-matching issues is green (the filter is not vacuous)", () => {
  const noise = [
    row(0, { author: HUMAN(), number: 9, title: DASHBOARD_TITLE }),
    row(0, { number: 10, title: "Something else entirely" }),
    row(0, { author: { __typename: "Bot", login: "dependabot[bot]" }, number: 11 }),
    row(0, { author: null, number: 12 }),
  ];
  const { code } = judge(input([...noise, row(1)]), { now: NOW });
  assert.equal(code, EXIT.alive);
  // and the noise alone selects nothing, so the rows above really are being
  // excluded rather than silently counted.
  assert.equal(judge(input(noise), { now: NOW }).code, EXIT.red);
});

// ---------------------------------------------------------------------------
// One author anchor
// ---------------------------------------------------------------------------

test("the anchor accepts all three GitHub spellings and nothing adjacent", () => {
  for (const login of ["app/renovate", "renovate", "renovate[bot]"]) {
    assert.ok(AUTHOR_ANCHOR.test(login), `anchor rejects ${login}`);
  }
  for (const login of ["renovate-bot", "app/renovatebot", "notrenovate", "renovate[bot]x", ""]) {
    assert.ok(!AUTHOR_ANCHOR.test(login), `anchor accepts ${login}`);
  }
});

// ---------------------------------------------------------------------------
// The calibration against renovate.json, offline
// ---------------------------------------------------------------------------

test("the live renovate.json still matches the calibrated cadence", () => {
  assert.deepEqual(assertCalibration(REPO_ROOT), [...CALIBRATED_SCHEDULE]);
});

test("one changed character in `schedule` is red offline", () => {
  const oneChar = rootWithConfig((cfg) => ({
    ...cfg,
    schedule: ["* 1-9 * * *"],
  }));
  assert.throws(() => assertCalibration(oneChar), /"schedule" is .*calibrated against/s);
  const monthly = rootWithConfig((cfg) => ({
    ...cfg,
    schedule: ["* 0-8 1 * *"],
  }));
  assert.throws(() => assertCalibration(monthly), /Recalibrate CADENCE_DAYS/);
  const removed = rootWithConfig(({ schedule, ...rest }) => {
    assert.ok(schedule, "renovate.json has no schedule to remove — the fixture is vacuous");
    return rest;
  });
  assert.throws(() => assertCalibration(removed), /"schedule" is undefined/);
});

test("a changed timezone is red offline too, and says so in its own words", () => {
  const utc = rootWithConfig((cfg) => ({ ...cfg, timezone: "UTC" }));
  assert.throws(() => assertCalibration(utc), /"timezone" is "UTC"/);
  assert.throws(
    () => assertCalibration(utc),
    new RegExp(`calibrated against "${CALIBRATED_TIMEZONE}"`),
  );
  // The failure has to say WHY both halves move together, or the next reader
  // recalibrates one of them.
  assert.throws(() => assertCalibration(utc), /Recalibrate both together/);
  const dropped = rootWithConfig(({ timezone, ...rest }) => {
    assert.ok(timezone, "renovate.json has no timezone to drop — this fixture is vacuous");
    return rest;
  });
  assert.throws(() => assertCalibration(dropped), /"timezone" is undefined/);
  // …and the live tree still matches, so the constant is not drifting quietly.
  assert.equal(JSON.parse(read(join(REPO_ROOT, "renovate.json"))).timezone, CALIBRATED_TIMEZONE);
});

test("the calibration runs before any input is looked at", () => {
  const monthly = rootWithConfig((cfg) => ({ ...cfg, schedule: ["* * 1 * *"] }));
  // A perfectly healthy input still refuses while the cadence is uncalibrated.
  assert.throws(() => judge(input([row(0)]), { now: NOW, root: monthly }), /Recalibrate/);
});

// ---------------------------------------------------------------------------
// Fail-closed, through the real entry point
// ---------------------------------------------------------------------------

test("empty stdin is refused", () => {
  const { code, stderr } = runScript("");
  assert.equal(code, EXIT.refused);
  assert.match(stderr, /stdin is empty/);
});

test("unparseable stdin is refused", () => {
  const { code, stderr } = runScript('{"repo":"owner/name","response":}');
  assert.equal(code, EXIT.refused);
  assert.match(stderr, /stdin is not JSON/);
});

test("the happy path through the real entry point is green", () => {
  // The real entry point judges on the REAL clock, so this row's timestamp is
  // derived from it — a fixture date here expires the day the limit tightens
  // past its age (a 7-day-old NOW fixture once went red with nothing wrong
  // when the limit was cut).
  const fresh = row(0, {
    userContentEdits: edits([{ editedAt: new Date().toISOString(), editor: RENOVATE() }]),
  });
  const { code, stdout } = runScript(JSON.stringify(input([fresh])));
  assert.equal(code, EXIT.alive);
  assert.match(stdout, /Renovate last rewrote Dependency Dashboard #3 at .* — Renovate is running/);
});

test("a malformed repo is refused", () => {
  for (const repo of ["", "matchwire", "a/b/c", 3, null]) {
    const { code } = runScript(JSON.stringify({ repo, response: response([]) }));
    assert.equal(code, EXIT.refused, `repo ${JSON.stringify(repo)} was not refused`);
  }
});

// ---------------------------------------------------------------------------
// Pull requests and branches have nowhere to enter
// ---------------------------------------------------------------------------

/**
 * Everything the job can EXECUTE: every `run:` block, every `uses:` action
 * and every `with:` input, plus every `env:` value at any depth under the job.
 * The env half is not decoration — a judge moved a filter out of the shell
 * literal into the step's own `env:` and interpolated it, and a ban that read
 * `run:` alone stayed green. The `uses:`/`with:` half exists because a step
 * type that runs JavaScript (`actions/github-script`) or a REST route
 * (`octokit/request-action`) carries its own input past every shell ban; the
 * step-shape identity pin that used to close that door retired (ADR-0220), so
 * the sweep reads the inputs and the ban list names the pull-request routes.
 * Residue, stated: the ban is a WORD LIST over what the job can execute, so a
 * spelling outside it passes. The token test below narrows the credential side
 * — a token spelled anywhere but the shell step's own `env:` is red — but an
 * action whose action.yml DEFAULTS its token input to `github.token`
 * (`actions/github-script` and its forks) leaves no spelling in the workflow
 * at all, so no pin that reads the workflow sees it; that door is held by
 * the job's permissions (read-only, no `pull-requests` scope, tested below) and by
 * review.
 */
function executableStrings(doc, from = doc.contents) {
  const found = [];
  const walk = (node, under) => {
    if (isScalar(node)) {
      if (under) found.push({ kind: under, value: String(node.value) });
      return;
    }
    if (isSeq(node)) {
      for (const item of node.items) walk(item, under);
      return;
    }
    if (!isMap(node)) return;
    for (const pair of node.items) {
      const key = String(pair.key);
      if ((key === "run" || key === "uses") && isScalar(pair.value))
        found.push({ kind: key, value: String(pair.value.value) });
      else walk(pair.value, under ?? (key === "env" || key === "with" ? key : undefined));
    }
  };
  walk(from, undefined);
  return found;
}

const probeDoc = () => parseDocument(read(PROBE_WORKFLOW));

/**
 * The dashboard judgement's shell step. The job has three shell steps and no
 * fourth: this one, then the step that judges the harness pin's age, whose
 * body is the registry line and the member's source path (ADR-0250; which
 * step's `env` holds the registry token is not read here), and last the
 * scheduled runs' judgement (ADR-0271). The two after it are pinned here by
 * identity so that a shell this suite does not read cannot ride in beside it:
 * neither installs anything or runs an installed bin (ADR-0209). The first
 * shell is read by the tests below for its binding and its uses alone.
 *
 * All three run code from `packages/harness`, which a called run has only
 * through the link that the step `source` makes. So the conditions of every
 * step after that one are pinned too: the first judgement carries none, which
 * is GitHub's `success()`, and the two that run after a red judgement name
 * the link step's outcome. A step that could run that path where the link
 * was refused would run a caller's own directory there, one of them beside
 * the registry token (ADR-0209). The pin-age member's own suite reads its
 * step.
 */
function probeRun() {
  const steps = probeDoc().getIn(["jobs", "probe", "steps"]).items;
  const link = steps.findIndex((s) => s.get("uses") === "$/.github/actions/harness-source");
  assert.ok(link >= 0, "no step links the harness's sources — the condition check is vacuous");
  assert.equal(steps[link].get("id"), "source", "the link step is not the one the conditions name");
  assert.deepEqual(
    steps.slice(link + 1).map((s) => s.get("if") ?? null),
    [
      null,
      "${{ !cancelled() && inputs.caller-tree && steps.source.outcome == 'success' }}",
      "${{ !cancelled() && (!inputs.caller-tree || steps.source.outcome == 'success') }}",
    ],
    "a step after the link can run where the link was not made",
  );
  const runs = steps.map((s) => s.get("run")).filter((r) => typeof r === "string");
  assert.equal(runs.length, 3, "expected exactly three run steps");
  assert.equal(
    runs[1],
    [
      'if [ -n "$NODE_AUTH_TOKEN" ]; then',
      "  # The variable's NAME: pnpm expands it when it reads the file; the shell must not.",
      "  # shellcheck disable=SC2016",
      "  printf '%s\\n' '//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}' >> \"$HOME/.npmrc\"",
      "fi",
      "node packages/harness/src/harness-pin-age.ts",
      "",
    ].join("\n"),
    "the second shell is not the registry line and the pin's age alone",
  );
  assert.equal(
    runs[2].trim(),
    "node packages/harness/src/scheduled-runs.mjs judge",
    "the third shell is not the scheduled runs' judgement",
  );
  return runs[0];
}

test("the shell reads the repository it was handed, not one of its own", () => {
  // `-R "acme/widgets"` was fail-OPEN: the probe measured a foreign dashboard
  // and reported the verdict under this repository's name, permanently green.
  // The env check never looked at the run body, and the literal
  // sweep only banned two known spellings. The GraphQL call takes owner and
  // name separately, both derived from `$REPO` in the shell.
  const run = probeRun();
  assert.match(run, /-f owner="\$\{REPO%%\/\*\}"/, "owner is not derived from $REPO");
  assert.match(run, /-f name="\$\{REPO#\*\/\}"/, "name is not derived from $REPO");
  assert.doesNotMatch(
    run,
    /-[fF] (?:owner|name)=["']?[A-Za-z0-9_.-]+["']?(?:\s|$)/,
    "a literal owner or name is passed",
  );
  assert.doesNotMatch(run, /-R\b/, "a repository is named with -R");
});

test("the query the shell sends is the script's own, so the two cannot drift", () => {
  // The probe is bound ONCE, as the array `probe`, and both the query and the
  // judgement go through that one binding, so the two calls cannot name
  // different programs. The binding is the source path, in this repository's
  // own run and in a called one — a second spelling of the probe anywhere in
  // the shell is drift, and an installed bin is one.
  const run = probeRun();
  assert.match(
    run,
    /^\s*probe=\(node packages\/harness\/src\/renovate-liveness\.mjs\)$/m,
    "the probe is not bound to the script's source path",
  );
  assert.equal((run.match(/^\s*probe=\(/gm) ?? []).length, 1, "the probe is bound a second time");
  // The WORD, not only the binding line: `probe+=(…)`, `probe[1]=…`,
  // `declare -a probe=(…)` and `read -ra probe` each re-aim the array without
  // a second `probe=(` line — one binding plus two uses is
  // three spellings, and a fourth is one of those.
  assert.equal(
    (run.match(/\bprobe\b/g) ?? []).length,
    3,
    "probe is spelled outside its one binding and two uses",
  );
  assert.equal(
    (run.match(/renovate-liveness/g) ?? []).length,
    1,
    "the probe is spelled outside its one binding",
  );
  assert.match(
    run,
    /query=\$\("\$\{probe\[@\]\}" --query\)/,
    "the shell does not take the query from --query through the one binding",
  );
  assert.match(run, /-f query="\$query"/, "the shell sends something other than $query");
  assert.match(
    run,
    /\| "\$\{probe\[@\]\}"\s*$/,
    "the response is not judged by the script through the one binding",
  );
});

test("--query prints DASHBOARD_QUERY verbatim, reads no stdin and exits 0", () => {
  const { code, stdout, stderr } = runScript("", ["--query"]);
  assert.equal(code, EXIT.alive);
  assert.equal(stdout, `${DASHBOARD_QUERY}\n`);
  assert.equal(stderr, "");
});

test("the query selects what the judgement reads, from the open issues oldest first", () => {
  // The judgement reads a field the query stops selecting as absent. Most such
  // losses end red or refused, but not `__typename`: an actor without it is
  // still accepted, so a human account spelled `renovate` would count. It is
  // read on BOTH actors, so it is pinned on both.
  assert.match(
    DASHBOARD_QUERY,
    /author \{[^}]*\b__typename\b/,
    "author does not select __typename",
  );
  assert.match(
    DASHBOARD_QUERY,
    /editor \{[^}]*\b__typename\b/,
    "editor does not select __typename",
  );
  assert.match(DASHBOARD_QUERY, /nodes \{\s+number\s+title\s+body\s+author \{/);
  for (const shape of [
    /hasNextPage/,
    /states: OPEN/,
    /orderBy/,
    /CREATED_AT/,
    /\bASC\b/,
    /issues\(first: 100/,
    /userContentEdits\(first: 100\)/,
  ]) {
    assert.match(DASHBOARD_QUERY, shape, `the query lost ${shape}`);
  }
});

test("nothing the probe executes reaches for pull requests, refs, a filter or the retired signal", () => {
  // Over the EXECUTABLE content only: the prose above it explains the filter
  // trap on purpose, and a whole-file ban would make that unwritable. The
  // query the script hands the shell is executable content too — it is what
  // reaches the API — so it joins the sweep.
  const doc = probeDoc();
  assert.match(
    probeRun(),
    /gh api graphql/,
    "the probe stopped querying GraphQL — this is vacuous",
  );

  const executable = [...executableStrings(doc), { kind: "query", value: DASHBOARD_QUERY }];
  assert.ok(
    executable.some((e) => e.kind === "run" && e.value.includes("gh api graphql")),
    "the sweep did not reach the shell — it is vacuous",
  );
  assert.ok(
    executable.some((e) => e.kind === "env" && e.value.includes("github.repository")),
    "the sweep did not reach any env value — it is vacuous",
  );
  assert.ok(
    executable.some((e) => e.kind === "uses" && e.value.startsWith("actions/checkout@")),
    "the sweep did not reach any `uses:` — it is vacuous",
  );
  assert.ok(
    executable.some((e) => e.kind === "with"),
    "the sweep did not reach any `with:` input — it is vacuous",
  );
  for (const banned of [
    /gh pr /,
    /\bgh api\b(?! graphql\b)/,
    /\bgh search\b/,
    /\bgh issue list\b/,
    /git ls-remote/,
    /refs\/heads\/renovate/,
    /\/pulls\b/,
    /pulls\.(?:list|get)/,
    /\bpullRequests?\b/,
    /\bsearch\(/,
    /\bfilterBy\b/,
    /--author/,
    /--label/,
    /--search/,
    /--json/,
    /actions\/github-script/,
    /\bupdatedAt\b/,
    /\blastEditedAt\b/,
  ]) {
    for (const { kind, value } of executable) {
      assert.doesNotMatch(value, banned, `the probe can execute ${banned} via ${kind}`);
    }
  }
});

/**
 * Every scalar in the document that spells a credential (`secrets.` or
 * `github.token`), with the path it sits at, so a pin can say WHERE a token
 * may appear rather than only whether one does.
 */
function credentialSpellings(doc) {
  const found = [];
  const walk = (node, path) => {
    if (isScalar(node)) {
      const value = String(node.value);
      if (/secrets\.|github\.token/.test(value)) found.push({ path, value });
      return;
    }
    if (isSeq(node)) for (const [i, item] of node.items.entries()) walk(item, [...path, String(i)]);
    if (isMap(node)) for (const pair of node.items) walk(pair.value, [...path, String(pair.key)]);
  };
  walk(doc.contents, []);
  return found;
}

test("no step but the shell holds a token", () => {
  // The word list above bans the pull-request spellings it knows; this pin
  // narrows the CREDENTIAL side instead. A token may be spelled in exactly one
  // place: the `env:` of a step that has `run:`. Anywhere else — a `with:` key
  // naming a token, a non-shell step's `env:`, or a job- or workflow-level
  // `env:` (inherited by every action step, so `GH_TOKEN` moved up one level
  // lets an `octokit/request-action` route walk in under it) — is
  // red. What this does NOT see, stated so nobody reads it as closed: an
  // action whose action.yml defaults its token input to `github.token` needs
  // no spelling here at all; the job's permissions (tested below) bound it.
  const doc = probeDoc();
  const steps = doc.getIn(["jobs", "probe", "steps"]).items;
  const actions = steps.filter((s) => typeof s.get("uses") === "string");
  assert.ok(actions.length > 0, "the job has no `uses:` step — this check is vacuous");
  for (const step of actions) {
    const withMap = step.get("with");
    if (!isMap(withMap)) continue;
    for (const pair of withMap.items) {
      // Also the one place a checkout would be handed a token now that its
      // `persist-credentials` pin retired to zizmor.
      assert.doesNotMatch(
        String(pair.key),
        /token/i,
        `${step.get("uses")} is handed a token via with:`,
      );
    }
  }
  const spelled = credentialSpellings(doc);
  assert.ok(spelled.length > 0, "no credential is spelled anywhere — this check is vacuous");
  for (const { path, value } of spelled) {
    // ["jobs", <id>, "steps", <i>, "env", <name>] — and that step must be a shell.
    const [jobs, id, stepsKey, index, envKey] = path;
    const step =
      jobs === "jobs" && stepsKey === "steps" && envKey === "env"
        ? doc.getIn(["jobs", id, "steps", Number(index)])
        : undefined;
    assert.ok(
      step && typeof step.get("run") === "string",
      `a credential is spelled outside a shell step's env: ${path.join(".")} = ${value}`,
    );
  }
});

// ---------------------------------------------------------------------------
// The workflow, read through YAML's own parser
// ---------------------------------------------------------------------------

test("the probe runs on a daily cron plus manual dispatch", () => {
  const doc = probeDoc();
  const crons = doc.getIn(["on", "schedule"]);
  assert.equal(crons.items.length, 1, "expected exactly one cron");
  const cron = String(crons.items[0].get("cron"));
  const fields = cron.trim().split(/\s+/);
  assert.equal(fields.length, 5, `not a 5-field cron: ${cron}`);
  const [minute, hour, dom, month, dow] = fields;
  assert.match(minute, /^\d+$/, "a daily cron pins the minute");
  assert.match(hour, /^\d+$/, "a daily cron pins the hour");
  assert.deepEqual([dom, month, dow], ["*", "*", "*"], `cron ${cron} is not daily`);
  assert.ok(doc.hasIn(["on", "workflow_dispatch"]), "no workflow_dispatch");

  // Derive the start from the daily schedule. Inclusive hours A through B
  // in Tokyo (UTC+9) span [A+15, B+16) on the previous UTC day for this
  // window. The probe must run before the start.
  const [schedule] = CALIBRATED_SCHEDULE;
  const window = /^\* (\d{1,2})-(\d{1,2}) \* \* \*$/.exec(schedule);
  assert.ok(window, `cannot derive the window from ${JSON.stringify(schedule)}`);
  // The offset comes from the CALIBRATED timezone, not a literal 9: moving
  // `timezone` alone used to leave the cron inside the window with nothing
  // red, which `assertCalibration` now also refuses.
  const zoneName = new Intl.DateTimeFormat("en-US", {
    timeZone: CALIBRATED_TIMEZONE,
    timeZoneName: "longOffset",
  })
    .formatToParts(new Date("2026-08-25T00:00:00Z"))
    .find((part) => part.type === "timeZoneName").value;
  const offset = /^GMT([+-])(\d{2}):(\d{2})$/.exec(zoneName);
  assert.ok(offset, `cannot read a UTC offset from ${zoneName}`);
  assert.equal(offset[3], "00", "a sub-hour offset breaks this whole-hour derivation");
  const offsetHours = Number(offset[2]) * (offset[1] === "+" ? 1 : -1);
  assert.equal(offsetHours, 9, `${CALIBRATED_TIMEZONE} reads as ${zoneName}, not UTC+9`);
  const windowStartUtc = Number(window[1]) - offsetHours + 24;
  const windowEndUtc = Number(window[2]) + 1 - offsetHours + 24;
  // `<= 24` rather than `=== 24`: tightening the schedule to `before 6am` is a
  // legitimate, strictly safer recalibration that the equality rejected with a
  // message blaming the derivation. What the test needs is only that
  // the window does not wrap past midnight UTC.
  assert.ok(
    windowEndUtc <= 24,
    `the window wraps past 24:00Z (${windowEndUtc}) — this test cannot judge it`,
  );
  assert.ok(
    Number(hour) < windowStartUtc,
    `cron hour ${hour}Z fires inside Renovate's ${windowStartUtc}Z-${windowEndUtc}Z window`,
  );
});

test("permissions are empty at the top and read-only on the job", () => {
  const doc = probeDoc();
  assert.deepEqual(doc.getIn(["permissions"])?.toJSON?.() ?? doc.getIn(["permissions"]), {});
  const jobs = doc.getIn(["jobs"]).toJSON();
  const ids = Object.keys(jobs);
  assert.ok(ids.includes("probe"), "the probe job is gone — this check is vacuous");
  // Required-context names (ADR-0078) — a job named one of these would claim
  // a required context it does not emit.
  for (const reserved of ["check", "cla", "db-int", "pg18-migrate-smoke"]) {
    assert.ok(!ids.includes(reserved), `job id ${reserved} is reserved`);
  }
  assert.deepEqual(jobs.probe.permissions, { contents: "read", issues: "read" });
  // EVERY job, not just the probe: the job-id identity pin retired (ADR-0220),
  // so a second job with a write grant has to be red by its permissions, not
  // by its name.
  for (const [id, job] of Object.entries(jobs)) {
    const granted = job?.permissions;
    assert.ok(
      granted && typeof granted === "object" && Object.keys(granted).length > 0,
      `job ${id} declares no permissions of its own (it would inherit the default token)`,
    );
    for (const [scope, level] of Object.entries(granted)) {
      assert.equal(level, "read", `job ${id} holds ${scope}: ${level}`);
    }
    // The repository is private, so without this scope the job's token cannot
    // list pull requests at all — the bound that holds when an action reaches
    // the API through a defaulted `github.token` no workflow pin can see
    // (the executable-content tests above). Residue: `/issues` answers with pull requests too, under the
    // `issues: read` the probe needs.
    assert.ok(!("pull-requests" in granted), `job ${id} grants pull-requests`);
    // A reusable-workflow job carries `secrets: inherit` with no spelling for
    // the credential sweep above to see, and permissions bound no PAT it
    // forwards. Nothing here reads a callee, so no job may be one.
    assert.ok(
      !("uses" in job) && !("secrets" in job),
      `job ${id} calls a reusable workflow or forwards secrets — nothing here reads the callee`,
    );
  }
});

test("the repository is derived from github.repository, never spelled", () => {
  // EVERY env value in the job. Reading only the first `env:` map let a second
  // one hardcode the repository with the lane green — the same "reads only
  // the first" defect the `-R` read above had.
  const envValues = executableStrings(probeDoc())
    .filter((e) => e.kind === "env")
    .map((e) => e.value.trim());
  assert.ok(envValues.length > 0, "the job declares no env at all — this is vacuous");
  const repoValues = envValues.filter((v) => v.includes("github.repository"));
  assert.equal(repoValues.length, 1, "expected exactly one github.repository binding");
  assert.equal(repoValues[0], "${{ github.repository }}");
  // A bare `owner/name` as a WHOLE env value is a hardcoded repository. Shell
  // bodies are excluded because every script path in them has that shape.
  for (const value of envValues) {
    assert.doesNotMatch(
      value,
      /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/,
      `an owner/name literal is bound into the environment: ${value}`,
    );
  }
});

// ---------------------------------------------------------------------------
// The repository name itself — derived, never spelled, and never the old one
// ---------------------------------------------------------------------------

test("no instrument file carries a repository literal or the pre-transfer owner", () => {
  const files = { script: read(SCRIPT), workflow: read(PROBE_WORKFLOW), test: read(SELF) };
  for (const [name, text] of Object.entries(files)) {
    assert.ok(text.length > 500, `${name} read as ${text.length} bytes — this sweep is vacuous`);
  }
  // The live owner is the one this package's manifest names, so every clone
  // bans the same spelling. The clone's `origin` is not read: in a fork's
  // clone it names the contributor. The pre-#109 spelling is what a
  // search-backed `gh` filter answers 0 for, silently (ADR-0193 clause 3).
  const manifest = JSON.parse(read(MANIFEST));
  const canonical = /[:/]([^/:]+\/[^/]+?)(?:\.git)?\s*$/.exec(manifest.repository?.url ?? "")?.[1];
  assert.ok(canonical, `${MANIFEST} names no owner/name in repository.url`);
  const [owner] = canonical.split("/");
  for (const [name, text] of Object.entries(files)) {
    if (name === "test") continue; // this file names both spellings on purpose
    assert.doesNotMatch(
      text,
      new RegExp(`\\b${owner}/`),
      `${name} spells the repository instead of deriving it`,
    );
    assert.doesNotMatch(
      text,
      new RegExp(`\\b${PRE_TRANSFER_OWNER}\\b`),
      `${name} carries the pre-transfer owner spelling`,
    );
  }
  // The sweep can only fire while the strings it bans are the live ones: a
  // manifest still under the pre-transfer owner would ban one dead spelling twice.
  assert.notEqual(owner, PRE_TRANSFER_OWNER);
});
