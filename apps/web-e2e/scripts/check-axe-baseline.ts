import { readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  addedBaselineFindings,
  duplicateInventoryTargets,
  missingInventoryTargets,
  narrowedInventoryDrift,
  parseAxeBaseline,
  renderAxeBaseline,
  unpinnedInventoryTargets,
} from "../helpers/axe-baseline.ts";
import { stableScanTargets } from "../helpers/vrt-inventory-ids.ts";

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = resolve(APP_ROOT, "../..");
const BASELINE_PATH = resolve(APP_ROOT, "tests/axe/baseline.jsonl");
const BASELINE_REPO_PATH = relative(REPO_ROOT, BASELINE_PATH);
const INVENTORY_PATH = resolve(APP_ROOT, "helpers/vrt-inventory.ts");
// Identity pin is deliberately separate from the findings ledger: an empty
// baseline must not make inventory drift invisible. Adding, deleting, or
// renaming a target all require an explicit edit to this reviewed identity pin.
const REQUIRED_STABLE_SCAN_TARGETS = [
  "staff-company",
  "staff-inbox",
  "staff-evaluate",
  "staff-org-ready",
  "staff-job-public-preview",
  "candidate-decisions",
  "candidate-conditions",
  "candidate-profile",
  "onboarding-material-profile",
  "onboarding-material-conditions",
  "candidate-oauth-consent",
  "anonymous-public-job",
  "anonymous-public-jobs-index",
  "anonymous-public-job-closed",
  "anonymous-public-job-paused",
  "candidate-search-job-closed",
  "anonymous-signin-job-context",
  "candidate-legal-notice-first",
  "onboarding-material-legal-notice-revision",
  "staff-org-home",
  "staff-jobs-open",
  "staff-jobs-draft",
  "staff-jobs-closed",
  "staff-jobs-new",
  "staff-job-room",
  "staff-job-pipeline",
  "staff-job-brief",
  "staff-job-settings-seat",
  "staff-job-settings-doc-eval",
  "staff-job-settings-interview-eval",
  "staff-decisions",
  "staff-decisions-reply-tab",
  "staff-decisions-advance",
  "staff-decisions-reply",
  "staff-calendar",
  "staff-report",
  "staff-inbox-thread",
  "staff-evaluate-detail",
  "staff-settings-account",
  "staff-settings-security",
  "staff-settings-data",
  "staff-settings-notifications",
  "staff-settings-connections",
  "staff-settings-ai",
  "admin-org-auth",
  "admin-org-profile",
  "admin-org-members",
  "admin-org-members-invites",
  "admin-settings-security",
  "admin-settings-ai",
  "admin-settings-connections",
  "admin-settings-notifications",
  "admin-jobs-new-sources",
  "find-candidacy-room",
  "find-candidate-room",
  "find-pool-detail",
  "candidate-home",
  "candidate-decide",
  "candidate-engagement",
  "candidate-reports",
  "candidate-privacy",
  "candidate-privacy-history",
  "candidate-settings-account",
  "candidate-settings-notifications",
  "candidate-settings-connections",
  "candidate-settings-ai",
  "candidate-settings-coordinator",
  "candidate-settings-security",
  "candidate-settings-data",
  "equipped-settings-security",
  "equipped-settings-ai",
  "equipped-settings-connections",
  "equipped-settings-notifications",
  "search-browse",
  "search-interests",
  "search-job",
  "search-conversation",
  "search-conversation-agreement",
  "search-decisions-fact",
  "onboarding-ready",
  "onboarding-profile",
  "onboarding-conditions",
  "evaluator-forbidden",
  "staff-decisions-panel",
  "staff-evaluate-panel",
  "find-job-room-panel",
  "staff-org-oauth-consent",
  "evaluator-org-oauth-consent",
] as const;
// A face that narrows its scan to some viewports shrinks what the pin above
// says is running, so the narrowing is pinned too: the PR that fixes the
// face's finding at the other viewport removes both the list and this row.
const NARROWED_STABLE_SCAN_TARGETS: Readonly<Record<string, readonly string[]>> = {};
// Keep this guard runnable with Node's strip-types loader: vrt-inventory pulls
// the full DB seed graph, whose historical extensionless imports are resolved
// by Playwright but not by raw Node ESM, so the inventory is READ, not
// imported. The read is its TypeScript syntax tree, never a regular expression
// over its lines: an id is taken from each target's object literal whatever
// the key order, comments or line breaks around it, and an element without
// exactly one string-literal `id` refuses instead of slipping past the pin. IDs are string
// literals by contract, and the reader checks it.
const inventoryTargets = stableScanTargets(readFileSync(INVENTORY_PATH, "utf8"));
const inventoryTargetIds = inventoryTargets.map((target) => target.id);
if (inventoryTargetIds.length === 0) {
  throw new Error("axe baseline guard could not read any stable scan target from VRT inventory");
}
// Before the ids fold into a set: the scan walks the inventory as a LIST, so a
// repeated id is two tests under one name, and a set-based pin cannot see it.
const duplicateTargets = duplicateInventoryTargets(inventoryTargetIds);
if (duplicateTargets.length > 0) {
  throw new Error(
    `axe inventory declares duplicate stable scan target id(s): ${duplicateTargets.join(", ")}`,
  );
}
const validScans = new Set(inventoryTargetIds);
const missingTargets = missingInventoryTargets(validScans, REQUIRED_STABLE_SCAN_TARGETS);
if (missingTargets.length > 0) {
  throw new Error(
    `axe inventory lost required stable scan target(s): ${missingTargets.join(", ")}`,
  );
}
const unpinnedTargets = unpinnedInventoryTargets(validScans, REQUIRED_STABLE_SCAN_TARGETS);
if (unpinnedTargets.length > 0) {
  throw new Error(
    `axe inventory has unpinned stable scan target(s): ${unpinnedTargets.join(", ")}`,
  );
}
const narrowedDrift = narrowedInventoryDrift(inventoryTargets, NARROWED_STABLE_SCAN_TARGETS);
if (narrowedDrift.length > 0) {
  throw new Error(`axe inventory narrows its scan off the pin: ${narrowedDrift.join("; ")}`);
}

// The most one `git show` of the ledger may hand back. Node's default is 1 MiB
// and the child is KILLED past it, so a read that is not given this number
// reports a ledger git wrote in full as one it could not open at all.
//
// The number belongs to the KIND of input rather than to a house style: this
// tree spends 64 MiB where it reads unbounded tool output, and this line reads
// one reviewed, tracked file's blob, under a shrink-only gate. A ledger line
// runs about 118 bytes, so this is on the order of seventy thousand
// acknowledged findings.
const BASELINE_MAX_BYTES = 8 * 1024 * 1024;
// DERIVED, so the refusal cannot name a limit this guard is not spending. Typed
// out beside the number instead, the two drift apart silently in the one
// direction nothing catches — lowering the bytes leaves the words untouched, and
// a ledger is then refused for crossing a line eight times further out than the
// one it actually crossed. What the refusal may name is the limit this guard
// DECLARED; a size it never measured is a different rule, two doors down.
const BASELINE_MAX_LABEL = `${BASELINE_MAX_BYTES / 1024 / 1024} MiB`;

/**
 * The ledger's text at `ref`, and whether the read hit the limit above.
 *
 * The two are carried apart because they need different refusals. `text: null`
 * is a base this checkout cannot open, and the standing advice for it is to
 * deepen. Overflow is a base git handed over IN FULL that this guard declined
 * to hold, where deepening buys nothing — folded into the same `null` it
 * refuses with advice that is false at this seat, which is the one thing this
 * file forbids itself two doors up.
 *
 * `ENOBUFS` is OBSERVED and not inferred: an ordinary `git show` failure comes
 * back `status: 128` with no `error` at all, while the kill comes back
 * `status: null`, `signal: SIGTERM`, `error.code: "ENOBUFS"`. Every other
 * `error` — git absent from PATH, a spawn the platform refused — stays on the
 * unreadable side, because nothing has been observed about those.
 */
function baselineAt(ref: string): { text: string | null; overflowed: boolean } {
  const result = spawnSync("git", ["show", `${ref}:${BASELINE_REPO_PATH}`], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: BASELINE_MAX_BYTES,
  });
  const error = result.error;
  if (error !== undefined && "code" in error && error.code === "ENOBUFS") {
    return { text: null, overflowed: true };
  }
  return { text: result.status === 0 ? result.stdout : null, overflowed: false };
}

/** Trimmed stdout of a git command that succeeded, or null. Reads only, never fetches (ADR-0112). */
function gitText(...args: string[]): string | null {
  const run = spawnSync("git", args, {
    cwd: REPO_ROOT,
    stdio: ["ignore", "pipe", "ignore"],
    encoding: "utf8",
  });
  return run.error === undefined && run.status === 0 ? run.stdout.trim() : null;
}

/**
 * The base a LOCAL run is reviewed against, resolved and NAMED.
 *
 * HEAD is that base only while the addition is uncommitted. Commit it and HEAD
 * moves with it, so the guard asks the ledger whether it differs from itself
 * and gets `no` from then on. The branch point with `origin/main` is what a
 * reviewer reads the branch against, and it holds still as the branch grows.
 *
 * Where the point DEGENERATES the base stays HEAD — no `origin/main`, nothing
 * git can resolve here, no common ancestor, or the point IS HEAD, which is
 * every worktree `git worktree add <path> -b <branch> origin/main` has just
 * cut. Not HEAD^1. What this gate wants is the review base, not the branch
 * delta, so a checkout that has added nothing is reviewed against itself;
 * HEAD^1 would hand main's own last acknowledgement to whoever checked it out,
 * as a finding they proposed.
 *
 * `hint` is the extra refusal line this base needs, because the standing one is
 * about an absent object and says to deepen. Only what has been OBSERVED goes
 * in it — `merge-base` answered, so the commit is here, and `git show` did not,
 * so this checkout cannot read the ledger in it. Why it cannot is not observed
 * and is not claimed: a tree without the path, a rename, and a blob this
 * partial clone never materialized all arrive as the same failure.
 */
function localBase(): { ref: string; label: string; hint: string | null } {
  const head = gitText("rev-parse", "HEAD");
  const point = head === null ? null : gitText("merge-base", "HEAD", "origin/main");
  if (point === null || point === head) return { ref: "HEAD", label: "HEAD", hint: null };
  return {
    ref: point,
    label: `the branch point with origin/main (${point.slice(0, 9)})`,
    hint:
      "That ref resolved, so this is not the absent object above: this checkout cannot read the " +
      "ledger in it, and AXE_BASELINE_BASE is the way to name a ref it can.",
  };
}

const current = parseAxeBaseline(readFileSync(BASELINE_PATH, "utf8"), validScans);
// The env measures nothing: it names which ref the workflow prepared. Both
// GitHub seats put the reviewed state at HEAD^1 — a pull request checks out a
// merge commit whose first parent is the target branch, and a push to main
// checks out a commit whose first parent is the previous main — and that parent
// only reaches the clone because the job running this guard buys the depth for
// it. Locally the review base is resolved rather than named, and the resolution
// sits in the ternary's FALSE branch and nowhere else: on either GitHub seat
// the base is the same literal it has always been and `localBase` is not
// called at all. The override keeps non-GitHub CI on the same comparison
// without another event model, and outranks the local resolution too.
const named = (ref: string | undefined) =>
  ref === undefined ? undefined : { ref, label: ref, hint: null };
const base =
  named(process.env.AXE_BASELINE_BASE) ??
  (process.env.GITHUB_ACTIONS ? { ref: "HEAD^1", label: "HEAD^1", hint: null } : localBase());
const { text: baseSource, overflowed } = baselineAt(base.ref);

if (overflowed) {
  // Read BEFORE the unreadable branch, because this base is not unreadable: git
  // wrote every byte of it and this guard is what stopped. So the standing
  // advice is withheld here rather than reworded — depth is already whatever it
  // needs to be — and the two ways out are the two ends of the number above.
  process.stderr.write(
    [
      `axe baseline ${BASELINE_REPO_PATH} at ${base.label} is larger than the ` +
        `${BASELINE_MAX_LABEL} this guard reads in one go, so shrink-only has no base.`,
      "git handed the whole file over and this guard stopped reading it: shrink the ledger, or " +
        "raise the limit this guard declares.",
      "",
    ].join("\n"),
  );
  process.exitCode = 1;
} else if (baseSource === null) {
  // A base this checkout cannot read is not a base with no findings: read that
  // way, every acknowledged finding reads as one this branch proposed.
  process.stderr.write(
    [
      `axe baseline cannot read ${BASELINE_REPO_PATH} at ${base.label}, so shrink-only has no base.`,
      "On a shallow checkout that ref is absent: deepen it, or name one holding the file in AXE_BASELINE_BASE.",
      ...(base.hint === null ? [] : [base.hint]),
      "",
    ].join("\n"),
  );
  process.exitCode = 1;
} else {
  const additions = addedBaselineFindings(current, parseAxeBaseline(baseSource, validScans));
  if (additions.length > 0) {
    process.stderr.write(
      [
        `axe baseline is shrink-only: ${additions.length} added finding(s) against ${base.label}`,
        renderAxeBaseline(additions),
        "Fix the accessibility defect and remove the proposed baseline addition.",
      ].join("\n"),
    );
    process.exitCode = 1;
  } else {
    process.stdout.write(
      `axe baseline ok (${current.length} acknowledged finding(s), shrink-only)\n`,
    );
  }
}
