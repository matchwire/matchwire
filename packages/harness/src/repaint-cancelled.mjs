// The merge-path repaint rule (docs/decisions/0007), as pure functions the
// stack merger drives — the counterpart to `supersede-cancelled.mjs`,
// which this module CALLS and never re-implements.
//
// Why a second module exists at all. The gate forgives a `cancelled` check-run
// when a green sibling run of the same workflow ran on the same head SHA: the
// fossil carries no failure evidence, so judging it as red would block on
// nothing. GitHub's own required-check evaluation makes the
// opposite reduction — one LATEST row per context name and emitting workflow,
// cancelled included — and it is not ours to change. Both are right about
// their own question, and aligning them by name-deduping the gate would destroy
// the invariant the gate exists for ("a green row never shadows a red
// same-named row") while ending up looser than GitHub, which keeps a row per
// workflow. So the forgiveness stays a relaxation of JUDGEMENT, and the merge
// path repairs the WORLD instead: re-run the forgiven fossil so the row GitHub
// reads latest is the green attempt.
//
// Everything here is a fence. The repaint set is the smallest one that can
// unblock the observed rejection:
//
//   required-context only  a cancelled row whose name is not a required context
//                          can never be the rejection's cause, so re-running it
//                          buys nothing and spends CI.
//   gate-forgiven only     the same green-sibling test the gate applies, via the
//                          same module — a cancelled row with no green sibling
//                          is a row whose content nobody has seen pass, and it
//                          must stay blocking.
//   attempt 1 only         the loop fence. A repainted run becomes attempt 2 and
//                          is never repainted again, so a cron cannot re-fire
//                          forever on one head SHA.
//   not approval-mutating  `claude-review.yml` can remove `claude-approved`
//                          before its model runs, so re-running it can destroy
//                          the approval the merge rests on. The set is DERIVED by
//                          scanning `.github/workflows/` for the label rather
//                          than spelled by name, so a future workflow that
//                          touches the label is excluded the day it merges.
//   newest suite only      GitHub's "latest row" of a required name is, for
//                          each workflow that emits the name, the row of that
//                          workflow's NEWEST CHECK SUITE — not the highest run
//                          id, check-run id or completion time (measured, see
//                          ADR-0007: only the suite order reproduces `2 of 9
//                          required status checks are cancelled` on the
//                          rejected layer). A cancelled row with a newer suite
//                          of the same name AND workflow on the same head is a
//                          row GitHub never reads, so re-running it spends a CI
//                          round on nothing. Another workflow's newer row of
//                          the name shadows nothing: on the rule
//                          docs/decisions/0078 records — one refused merge
//                          observed, the rest inferred — GitHub reads one row
//                          per workflow and wants every one green. A row whose
//                          workflow cannot be read counts against every
//                          workflow of its name. Against the name-only
//                          ranking this admits more rows and excludes none;
//                          the TARGETS can still shrink, because a head where
//                          a row now passes no longer trips the insurance.
//
// The newest-suite fence carries an insurance: measured on one stack only, so
// when it narrows the set to NOTHING while some run on the head already sits at
// attempt 2 — this mechanism fired once and the merge is still refused — the
// attempt-1 rows it excluded are repainted after all. A wrong rule then costs
// one extra round instead of a permanent wedge, and the attempt fence still
// bounds the whole thing at two rounds per head.
//
// The required-context and approval-mutating fences are independent: `review` is
// not a required context, so either one alone already excludes it. Every
// unreadable input fails CLOSED — zero repaints, recipe only — because a
// repaint we cannot justify is a CI spend and, in the approval case, a
// self-inflicted merge block.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { APPROVED_LABEL } from "./approval-convention.mjs";
import { supersedeCancelled } from "./supersede-cancelled.mjs";

/** The repo-relative directory GitHub reads workflows from — also the prefix of
 * `workflow_run.path`, which is what the exclusion set is compared against. */
export const WORKFLOWS_DIR = ".github/workflows";

/** Above this many candidates the repaint declines entirely: a head that
 * cancelled dozens of required runs is a state this rule did not model, and
 * firing 50+ re-runs on a guess is the expensive way to find that out. */
export const MAX_REPAINT_TARGETS = 50;

// Both wordings were measured on three consecutive real rejections
// (ADR-0007). The clause — not the word "cancelled" — is what is matched: a
// message that merely mentions a cancellation is not a statement that a
// REQUIRED STATUS CHECK is cancelled, and repainting on it would fire re-runs
// for rejections this rule cannot fix.
const REJECTION_PATTERNS = [
  /\b\d+\s+of\s+\d+\s+required\s+status\s+checks?\s+are\s+cancelled\b/i,
  /\brequired\s+status\s+check\s+"[^"]*"\s+is\s+cancelled\b/i,
];

/**
 * Does this merge rejection say a REQUIRED status check is cancelled?
 *
 * @param {unknown} message The `details.message` of a failed merge poll.
 * @returns {boolean} True only for the rejection class a repaint can repair.
 */
export function matchesCancelledRequiredCheckRejection(message) {
  if (typeof message !== "string" || message === "") return false;
  return REJECTION_PATTERNS.some((pattern) => pattern.test(message));
}

/**
 * The required check contexts of a branch, from `repos/{repo}/rules/branches/
 * {branch}` — the rules that actually apply, not one named ruleset.
 *
 * Fail-closed: anything that is not the documented shape answers `null`, which
 * the selector turns into zero repaints. A rule present but malformed is the
 * dangerous case (it would silently narrow the required set to nothing and let
 * every cancelled row through the first fence), so it answers `null` too, while
 * a branch with no required-checks rule at all legitimately answers an empty
 * set — and an empty set selects nothing anyway.
 *
 * @param {unknown} rules The endpoint's payload, already parsed.
 * @returns {Set<string> | null} The context names, or null when unreadable.
 */
export function parseRequiredContexts(rules) {
  if (!Array.isArray(rules)) return null;
  const contexts = new Set();
  for (const rule of rules) {
    if (rule?.type !== "required_status_checks") continue;
    const declared = rule?.parameters?.required_status_checks;
    if (!Array.isArray(declared)) return null;
    for (const entry of declared) {
      if (typeof entry?.context !== "string" || entry.context === "") return null;
      contexts.add(entry.context);
    }
  }
  return contexts;
}

/**
 * The workflow paths that must never be repainted: every workflow whose source
 * spells the approval label, because re-running one can remove the approval the
 * merge condition reads.
 *
 * Derived, not listed. The caller passes the directory to READ; the returned
 * paths carry GitHub's own `.github/workflows/` prefix, because they are
 * compared against `workflow_run.path`, which always does — a test may therefore
 * point this at a fixture directory and still get comparable paths.
 *
 * Throws on an unreadable directory or file: the caller fails closed rather than
 * repainting with an exclusion set it could not build.
 *
 * @param {string} dir Directory holding the workflow files.
 * @returns {Set<string>} Paths, `.github/workflows/<file>`.
 */
export function approvalMutatingWorkflowPaths(dir) {
  const paths = new Set();
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !/\.ya?ml$/.test(entry.name)) continue;
    if (readFileSync(join(dir, entry.name), "utf8").includes(APPROVED_LABEL)) {
      paths.add(`${WORKFLOWS_DIR}/${entry.name}`);
    }
  }
  return paths;
}

const numericId = (value) => (typeof value === "number" ? value : null);

/** The reason code of the newest-suite fence, spelled once for the log line. */
export const NOT_NEWEST_SUITE = "not-newest-suite";

function isSafeCandidate(run, approvalMutatingPaths) {
  return (
    numericId(run?.id) !== null &&
    typeof run?.path === "string" &&
    !approvalMutatingPaths.has(run.path)
  );
}

/**
 * Which cancelled rows to repaint, and why every other one was left alone.
 *
 * Rows are judged individually (so every rejection has a logged reason) but
 * targets are folded by RUN id: one cancelled `ci.yml` run produces `check`
 * and its two lane rows, `db-int`, `vrt` and the rest, and re-running it
 * once per row would be that many redundant CI rounds racing
 * each other's concurrency group.
 *
 * Forgiveness is decided ONE HEAD SHA AT A TIME, which is why the input is a
 * list of heads rather than two flat lists. `supersedeCancelled` is documented
 * over the runs of a single SHA and the gate applies it that way; pooling a
 * stack's heads would let a green run on layer B's commit forgive a cancelled
 * run on layer A's — a second, looser copy of the rule ADR-0007 requires to have
 * exactly one. Folding and the cap stay global: the cap bounds one rejection.
 *
 * `rows` is EVERY check-run row on the head, not only the cancelled ones: the
 * newest-suite fence has to see the green row that shadows a fossil, and a row
 * whose `conclusion` is not `cancelled` is judged by nothing else here.
 *
 * @param {{
 *   heads: {sha: unknown,
 *           rows: {name: unknown, suite: unknown, conclusion: unknown}[],
 *           runs: {id: unknown, workflow: unknown, suite: unknown, path: unknown,
 *                  attempt: unknown, conclusion: unknown}[]}[],
 *   requiredContexts: Set<string> | null,
 *   approvalMutatingPaths: Set<string> | null,
 *   maxTargets?: number,
 * }} input One entry per stack layer: every check-run row and every workflow
 *   run on that head. The two Sets are `null` when the caller could not read
 *   them.
 * @returns {{targets: number[], decisions: {sha: unknown, name: unknown,
 *   suite: unknown, run: number|null, reason: string|null}[],
 *   blocked: string|null, widened: string|null,
 *   candidates: {id: number, path: string}[] | null}}
 *   `blocked` names the reason no repaint may fire at all; `widened` names the
 *   insurance when it fired (the newest-suite fence was set aside); `candidates`
 *   are the non-approval-mutating cancelled runs a human may re-run by hand, or
 *   `null` when the exclusion set was unreadable and no run can be named as safe.
 */
export function selectRepaintTargets({
  heads,
  requiredContexts,
  approvalMutatingPaths,
  maxTargets = MAX_REPAINT_TARGETS,
}) {
  // Per head: the suite → run index, the newest suite per context name and
  // workflow over EVERY row, and the cancelled rows the fences are asked about.
  const perHead = heads.map(({ sha, rows: allRows, runs }) => {
    const runBySuite = new Map();
    for (const run of runs) {
      if (numericId(run?.suite) !== null) runBySuite.set(run.suite, run);
    }
    // `null` keys the rows whose workflow cannot be read (no run for the
    // suite, or a run without a workflow id).
    const workflowOf = (row) => numericId(runBySuite.get(row?.suite)?.workflow);
    const newestSuite = new Map();
    for (const row of Array.isArray(allRows) ? allRows : []) {
      const suite = numericId(row?.suite);
      if (typeof row?.name !== "string" || suite === null) continue;
      if (!newestSuite.has(row.name)) newestSuite.set(row.name, new Map());
      const byWorkflow = newestSuite.get(row.name);
      const workflow = workflowOf(row);
      if (!byWorkflow.has(workflow) || suite > byWorkflow.get(workflow)) {
        byWorkflow.set(workflow, suite);
      }
    }
    const isNewestSuite = (row) => {
      const suite = numericId(row?.suite);
      const byWorkflow = newestSuite.get(row?.name);
      if (suite === null || byWorkflow === undefined) return false;
      const workflow = workflowOf(row);
      // An unreadable workflow, on either side, falls back to the name alone.
      const rivals =
        workflow === null
          ? [...byWorkflow.values()]
          : [byWorkflow.get(workflow), byWorkflow.get(null)];
      return rivals.every((rival) => rival === undefined || rival <= suite);
    };
    const rows = (Array.isArray(allRows) ? allRows : []).filter(
      (row) => row?.conclusion === "cancelled",
    );
    return {
      sha,
      rows,
      runs,
      originOf: (row) => runBySuite.get(row?.suite) ?? null,
      isNewestSuite,
      // The insurance's trigger: this mechanism (or a hand) already re-ran
      // something on this head, so a second rejection means the fence missed.
      repaintedOnce: runs.some((run) => typeof run?.attempt === "number" && run.attempt >= 2),
    };
  });

  // Every cancelled run a human could safely be pointed at, independent of the
  // narrowing fences — the recipe must survive a fence that could not run.
  const isExclusionSetUnreadable = approvalMutatingPaths === null;
  const candidates = isExclusionSetUnreadable
    ? null
    : [
        ...new Map(
          perHead
            .flatMap(({ rows, originOf }) => rows.map(originOf))
            .filter((run) => isSafeCandidate(run, approvalMutatingPaths))
            .map((run) => [run.id, { id: run.id, path: run.path }]),
        ).values(),
      ];

  if (requiredContexts === null) {
    return {
      targets: [],
      decisions: [],
      blocked: "required contexts unreadable",
      widened: null,
      candidates,
    };
  }
  if (isExclusionSetUnreadable) {
    return {
      targets: [],
      decisions: [],
      blocked: "approval-mutating workflow set unreadable",
      widened: null,
      candidates,
    };
  }

  const decisions = perHead.flatMap(({ sha, rows, runs, originOf, isNewestSuite }) => {
    // The forgiveness test itself, from the shared module — same rule, same
    // reason codes, same head SHA, so a row the gate refused to forgive here is
    // never repainted here.
    const { decisions: supersession } = supersedeCancelled(
      rows.map((row) => {
        const origin = originOf(row);
        return { row, workflow: numericId(origin?.workflow), run: numericId(origin?.id) };
      }),
      runs.map((run) => ({
        workflow: numericId(run?.workflow),
        run: numericId(run?.id),
        conclusion: run?.conclusion,
      })),
    );
    return rows.map((row, index) => {
      const origin = originOf(row);
      const run = numericId(origin?.id);
      const decisionOf = (reason) => ({ sha, name: row?.name, suite: row?.suite, run, reason });
      // Cheapest and most decisive fence first: a row GitHub does not require
      // cannot be the cause of a required-check rejection.
      if (typeof row?.name !== "string" || !requiredContexts.has(row.name)) {
        return decisionOf("not-required-context");
      }
      const forgiven = supersession[index];
      if (!forgiven?.superseded) return decisionOf(forgiven?.reason ?? "unresolvable-lineage");
      // A run whose workflow FILE cannot be read is a run neither remaining
      // fence can be evaluated on — its origin is unresolved in the sense that
      // matters here.
      if (typeof origin?.path !== "string") return decisionOf("unresolvable-lineage");
      if (approvalMutatingPaths.has(origin.path)) return decisionOf("approval-mutating-workflow");
      if (origin?.attempt !== 1) return decisionOf("already-repainted");
      // Last, because it is the one fence measured on a single stack: a row
      // it excludes has cleared everything else, which is what lets the
      // insurance below take it back without re-judging.
      if (!isNewestSuite(row)) return decisionOf(NOT_NEWEST_SUITE);
      return decisionOf(null);
    });
  });

  const runsOf = (reason) => [
    ...new Set(decisions.filter((d) => d.reason === reason).map((d) => d.run)),
  ];
  let targets = runsOf(null);
  let widened = null;
  // The insurance (see the header). Per head SHA like the forgiveness: a head
  // where nothing was ever re-run has not had its first round yet, so its
  // excluded rows stay excluded; only a head this mechanism already fired on
  // gives up the fence. A head is never widened past its own attempt-1 rows,
  // so the two rounds the attempt fence allows are the whole budget.
  if (targets.length === 0) {
    const insured = decisions.filter(
      (d) =>
        d.reason === NOT_NEWEST_SUITE &&
        perHead.find((head) => head.sha === d.sha)?.repaintedOnce === true,
    );
    if (insured.length > 0) {
      for (const decision of insured) decision.reason = null;
      targets = runsOf(null);
      widened =
        "newest-suite fence selected nothing on a head already re-run once — " +
        "repainting its remaining attempt-1 rows instead";
    }
  }
  if (targets.length > maxTargets) {
    return {
      targets: [],
      decisions,
      blocked: `${targets.length} candidate run(s) exceed the ${maxTargets} cap`,
      widened,
      candidates,
    };
  }
  return { targets, decisions, blocked: null, widened, candidates };
}

/**
 * The manual recipe, printed before any re-run fires so it survives every way
 * the automatic repaint can decline — an unreadable fence input, the cap, or a
 * token without the permission to re-run anything.
 *
 * @param {{repo: string, targets: number[], blocked: string|null,
 *   candidates: {id: number, path: string}[] | null}} input
 * @returns {string[]} Lines, caller-prefixed.
 */
export function formatRepaintRecipe({ repo, targets, blocked, candidates }) {
  const rerun = (id) => `  gh run rerun ${id} -R ${repo}`;
  if (targets.length > 0) {
    return [
      "manual recipe — the same re-runs this script is about to fire:",
      ...targets.map(rerun),
    ];
  }
  const lines = [
    `manual recipe — nothing was repainted automatically (${blocked ?? "no target"}):`,
  ];
  if (candidates === null) {
    lines.push(
      `  gh run rerun <run-id> -R ${repo}   # a cancelled run of a required check on a stack head`,
      "  WARNING: no run could be named safe here — never re-run a workflow that writes " +
        `"${APPROVED_LABEL}" (${WORKFLOWS_DIR}).`,
    );
    return lines;
  }
  if (candidates.length === 0) {
    lines.push(`  gh run rerun <run-id> -R ${repo}   # no cancelled run was seen on the heads`);
    return lines;
  }
  lines.push(...candidates.map(({ id, path }) => `${rerun(id)}   # ${path}`));
  return lines;
}
