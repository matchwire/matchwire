#!/usr/bin/env node
// The loop's unit-liveness instrument: given a unit's GitHub issue, which
// branches belong to it, what has been opened for it, and is its child still
// working?
// Sibling of watch-pr.mjs and neighbor-scan.mjs — the loop's observations are
// scripts, not remembered `gh` flags. The judgement rules below the imports are
// pure, so they can be argued with a fixture instead of a repository.
//
// The failure they exist to close is not a crashed instrument but a
// SUCCESSFUL one with a wrong answer. A builder that splits a unit into layers
// pushes `feature/gh-<repo>-<n>-l1` and `-l2`, so
// `gh pr list --head feature/gh-<repo>-<n>` returns an empty array and exit 0,
// and "no PRs" reads as "no progress" (docs/decisions/0075). So every native PR
// page is read, and heads are matched by the same prefix as the branches.
//
// No verdict transfers ownership of a unit (docs/decisions/0075).
// `github-unit.ts` requires `stale` as one of several conditions before it
// writes a new reservation for a unit, so a fabricated `stale` still
// does harm.
//
// Six rules follow, and they are the whole design:
//   - branches are matched by PREFIX, closed by the end of the name or a
//     hyphen, so issue 124 never absorbs `feature/gh-<repo>-1249`;
//   - liveness is derived from BRANCHES, never from the PR count. A unit with
//     zero PRs and a commit two minutes old is active, because a builder
//     commits long before it opens anything;
//   - a branch dates this unit only once it carries a commit OF this unit.
//     `just worktree` cuts `feature/gh-<repo>-<n>` from `origin/main` and commits
//     nothing, so the tip it reports is main's tip and the age printed is
//     main's, not the unit's. The error goes both ways. Such a branch gives a
//     false `stale` whenever main has been quiet for the window, which reports
//     a child that is alive and typing as quiet. It equally gives a
//     false `active`: `newest` is a `max`, so one freshly cut branch next to a
//     genuinely abandoned one re-dates the whole unit and hides that it
//     stopped. So the age is taken from the unit's own commits alone, and a
//     branch that has none is not evidence in either direction;
//   - "could not look" is never reported as "nothing is there". An unreadable
//     branch list is `unknown`, a PR count nobody could complete is `unknown`
//     rather than `0`, and — the asymmetry that matters — a NEGATIVE reading
//     needs fresh refs while a positive one does not. A commit two minutes old
//     is proof of life whatever the fetch did; "nothing here for two hours" is
//     only true if the refs are current, because the layer branch a builder
//     just pushed is exactly what an unfetched checkout cannot see. A
//     fabricated `absent` or `stale` would report a live child as gone. Every
//     `unknown` names its cause as `reason=` so the ways of not knowing are
//     told apart by a reader who only has the last line;
//   - the window is measured in WAKING time, not in wall clock. `age` is
//     `now - newest`, so a host that slept through the window prints an age in
//     which nobody could have typed, and every in-flight unit crosses the ~2h
//     line together because they share one machine. So a `stale` also
//     requires that this host has been continuously awake for the whole
//     window, read from `kern.waketime`; when that cannot be read the reading
//     is withheld rather than guessed;
//   - and the sixth (R6 below) is a rule ABOUT the five above, because they arrived one
//     accident at a time and the next one will too. `stale` says that a claimed
//     build has been quiet for the window, and it is printed ONLY where every
//     part of that sentence was measured. A part that could not be established
//     never softens `stale`; it becomes its own word or names itself in
//     `reason=`. So a new precondition is a new word, never a new caveat on
//     this one. The build claim is the first precondition read from the commit MESSAGES
//     rather than from dates: without it, a branch carrying work commits and
//     no `chore: claim <key> build` (docs/decisions/0075) ages into `stale`
//     and reads as a build that somebody claimed. The word for that road is
//     `unclaimed`, and where the claim search could not be RUN it is
//     `reason=claim-unreadable`.
//     Which set each word belongs to is exported rather than described —
//     `VERDICTS`, `REASON_VERDICTS`, pinned by IDENTITY
//     in the test file — so a new precondition has one place to be added
//     and `stale` has no place to be weakened.
//
// The trade this makes, stated rather than hidden: a child that dies before its
// first commit, or with nothing but its draft reservation, reads `unknown`
// forever instead of ageing into `stale`, so this instrument never says that it
// stopped. That window is the draft stage alone and nothing wider, because
// /unit step 6 makes the builder place a `chore: claim <key> build` commit
// before any other write, and a draft stage is short. Read that child's
// liveness from the process table and its transcripts, which is the instrument
// for that question anyway.
//
// Fail-open throughout, like neighbor-scan.mjs: a degraded
// reading is named on its own line and the run still exits 0.
//
// Usage:
//   pnpm exec mw-unit-activity <key> --issue-url <url> [--stale-min N=120] [--no-fetch]
//   <key> is github:<repositoryId>:<issueId>:<number>; <url> is that issue's
//   https://github.com/<owner>/<repo>/issues/<number>. Both are checked against
//   GitHub and this checkout's origin before any branch is read. REPO, when set,
//   must equal the bound repository.
import {
  githubUnit,
  githubIssueUrl,
  bindGitHubUnit,
  githubPullRequests,
  observeGitHubReservation,
  githubClaimPattern,
} from "./github-unit.ts";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";

const DEFAULT_STALE_MIN = 120;

const MINUTE_MS = 60_000;
const SECOND_MS = 1000;

/**
 * R6, as two sets rather than as a sentence: every word the last line may end
 * in, and the ones that may carry a `reason=`.
 *
 * Exported because the rule they state is about the SET and not about any one
 * member: a fifth precondition on `stale` adds a word HERE, and the test file
 * pins both by IDENTITY — `deepEqual`, never a floor — so a word cannot be
 * added without its road. A floor would be satisfied by exactly the edit this
 * exists to catch.
 */
export const VERDICTS = Object.freeze(["absent", "active", "stale", "unclaimed", "unknown"]);

/** The one word that names WHICH way of not knowing it is. */
export const REASON_VERDICTS = Object.freeze(["unknown"]);

/**
 * Accept branch suffixes such as `-l2` in either case. A missed branch can make a live
 * builder look idle. Require the end or a hyphen after the number so issue 124 cannot
 * claim `feature/gh-<repo>-1249`. `githubUnit` validates the key before it reaches the
 * pattern.
 */
export function unitBranchPattern(unitKey) {
  return new RegExp(`^feature/${githubUnit(unitKey).stem}(?:$|-)`, "i");
}

/**
 * An existing branch needs an exact claim before it can count as stale (ADR-0075).
 * Match `chore: claim <key> build` but ignore `docs: re-read chore: claim <key> build` and
 * quoted claims in squash bodies. Match the case, unit and stage exactly so another unit,
 * a draft or `buildable` cannot qualify. Session IDs and retry suffixes vary.
 */
export function claimPattern(unitKey) {
  return githubClaimPattern(unitKey);
}

/** Whether any of these commit subjects is unit `unitKey`'s build claim. */
export function claimedFrom(subjects, unitKey) {
  const pattern = claimPattern(unitKey);
  return subjects.some((subject) => pattern.test(subject));
}

function compareByName(a, b) {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/**
 * `git for-each-ref` rows (`refname\tsha\tISO`) → one entry per branch NAME,
 * carrying every ref that holds it and the NEWEST tip among them. Local and
 * remote are folded together because they are one branch: an unpushed local
 * commit is activity, and a remote-only layer branch is activity this checkout
 * never made. Remotes other than `origin` are ignored: only `origin` is bound to
 * the unit's repository.
 */
export function collectBranches(rows, unitKey) {
  const pattern = unitBranchPattern(unitKey);
  const byName = new Map();
  for (const row of rows) {
    const [refname, sha, iso] = row.split("\t");
    if (!refname || !sha || !iso) continue;
    let name;
    let source;
    if (refname.startsWith("refs/heads/")) {
      name = refname.slice("refs/heads/".length);
      source = "local";
    } else if (refname.startsWith("refs/remotes/origin/")) {
      name = refname.slice("refs/remotes/origin/".length);
      source = "origin";
    } else continue;
    if (!pattern.test(name)) continue;
    const at = new Date(iso).getTime();
    if (Number.isNaN(at)) continue;
    const entry = byName.get(name) ?? { name, sources: [], sha, at };
    if (!entry.sources.includes(source)) entry.sources.push(source);
    if (at >= entry.at) {
      entry.at = at;
      entry.sha = sha;
    }
    byName.set(name, entry);
  }
  return [...byName.values()]
    .map((entry) => ({ ...entry, sources: entry.sources.sort() }))
    .sort((a, b) => compareByName(a, b));
}

/** `unknown` with its cause, so a reader with only the last line can tell them apart. */
const withheld = (reason) => ({ verdict: "unknown", reason, newest: null, ageMs: null });

/**
 * The judgement, from branches alone.
 *
 * Nine ways of not knowing, kept apart from `absent` and `stale` because those
 * two are findings about the unit: no branch at all, or a claimed build that
 * went quiet. Each one names itself in `reason`:
 *
 * - `not-readable` (`readable: false`) — git could not be asked at all (not a
 *   repository, a cwd deleted under the process, `dubious ownership`).
 * - `reservation-unreadable` — the unit's reservation (its binding,
 *   canonical ref, marker history or date) could not be read, so whose draft
 *   this is stays unknown. That IS an instrument fault.
 * - `refs-not-fresh` (`fresh: false`) — git answered, but from refs nobody has
 *   updated. That is fatal only to a NEGATIVE reading: a recent commit proves
 *   life no matter how old the refs are, while "no branch" and "nothing for
 *   two hours" are exactly what a checkout that missed the builder's push
 *   would also report.
 * - `no-unit-commits` — branches exist and not one of them has moved past the
 *   baseline it was cut from, so the only date on offer is `origin/main`'s.
 * - `baseline-unreadable` — the ancestry question itself could not be put, so
 *   the same asymmetry applies: withhold rather than guess.
 * - `host-slept` — the age is real and nobody could have worked through it,
 *   because this machine was asleep inside the window. The instrument is not
 *   broken and the unit is not abandoned; the host has not yet been awake for
 *   the whole window.
 * - `host-uptime-unreadable` — the host's own wake time could not be read, so
 *   an age cannot be told apart from a sleep. That IS an instrument fault.
 * - `claim-unreadable` — the branches are here and the claim search could not
 *   be run on any of them, so whether the single-writer gate ever engaged is
 *   unknown. Same asymmetry as `baseline-unreadable`, one field along.
 * - `reservation-only` — an aged draft sits on its reservation with no build
 *   claim: a draft held at Gate 1 or awaiting its answer looks exactly like an
 *   abandoned one. It is `unclaimed` for a reserved unit, and no instrument
 *   fault.
 *
 * And one road that is not an `unknown` at all: `unclaimed`, R6's word for a
 * unit whose branches carry work and no `chore: claim <key> build` commit. It
 * replaces `stale` rather than sitting beside it, so every withholding
 * above but `reservation-only` (this same road on a reserved unit) is
 * evaluated FIRST and none of them changes — refs nobody refreshed
 * hide the layer branch the claim might be on, and a host that slept has not
 * been awake for the window at all, so neither leaves a claim search worth
 * believing.
 *
 * `ownCommits` and `claimed` are DATA on each entry (`true` / `false` / `null`), never
 * measured here, so the rule stays arguable against a fixture. Only `true`
 * counts, which makes an entry nobody classified behave like `null` — the
 * fail-open direction, since `unknown` is the reading that concludes nothing.
 *
 * `awakeSince` is data for the same reason, and its default is `null` — the
 * WITHHOLDING side — on purpose: a caller that forgets to pass it breaks
 * loudly as `host-uptime-unreadable` instead of quietly restoring the
 * wall-clock `stale` this gate exists to remove. `stale` now means "the
 * window's worth of waking time has passed", never "the window's worth of
 * clock"; what it does NOT mean is that the window held no sleep at all —
 * `kern.waketime` keeps only the LATEST wake, so an older sleep inside the
 * window is still counted as working time. That error only ever produces MORE
 * `stale`, never a longer withholding.
 */
export function verdictFor(
  branches,
  { now, staleMs, readable = true, fresh = true, awakeSince = null, reservation = null },
) {
  if (!readable) return withheld("not-readable");
  if (reservation?.unreadable) return withheld("reservation-unreadable");
  if (branches.length === 0) {
    return fresh
      ? { verdict: "absent", reason: null, newest: null, ageMs: null }
      : withheld("refs-not-fresh");
  }
  const own = branches.filter((branch) => branch.ownCommits === true);
  if (own.length === 0) {
    const classified = branches.every((branch) => branch.ownCommits === false);
    return withheld(classified ? "no-unit-commits" : "baseline-unreadable");
  }
  // `max` over the unit's OWN commits: a branch still sitting on the baseline
  // must not date the unit in either direction (see the header's third rule).
  const newest = Math.max(...own.map((branch) => branch.at));
  const ageMs = now - newest;
  // A commit INSIDE the window is proof of life whatever the host did — the
  // same asymmetry `fresh` already has, pointing the same way.
  if (ageMs <= staleMs) return { verdict: "active", reason: null, newest, ageMs };
  // The age is real and still printed; only the conclusion is withheld.
  const aged = (reason) => ({ verdict: "unknown", reason, newest, ageMs });
  if (!fresh) return aged("refs-not-fresh");
  if (awakeSince === null) return aged("host-uptime-unreadable");
  // The gate can only fire when the window CONTAINS a wake boundary:
  // `newest >= awakeSince` implies `now - awakeSince >= ageMs > staleMs`, so a
  // unit whose last commit was made after the host woke is judged exactly as
  // before. A broken or future `awakeSince` only shrinks this difference, which
  // is the withholding side, so it needs no special case.
  if (now - awakeSince < staleMs) return aged("host-slept");
  // R6's last precondition, over ANY of the unit's branches, because a builder
  // that split into layers leaves the claim behind on `feature/gh-<repo>-<n>`
  // and commits onward on `-l1`. Read over EVERY entry rather than over `own`, which
  // is the withholding direction in both cases: a branch still sitting on the
  // baseline can hold no claim and says `false`, and an entry nobody could
  // search says `null`. `true` wins first, exactly as `ownCommits` does.
  if (branches.some((branch) => branch.claimed === true)) {
    return { verdict: "stale", reason: null, newest, ageMs };
  }
  if (branches.every((branch) => branch.claimed === false)) {
    if (reservation?.reservation) return aged("reservation-only");
    // Not an `unknown`: the instrument could look, and did. The age is real and
    // still printed — only the word `stale` is withheld.
    return { verdict: "unclaimed", reason: null, newest, ageMs };
  }
  return aged("claim-unreadable");
}

/** UTC to second precision — the loop compares these by eye across children. */
const isoSecond = (ms) => `${new Date(ms).toISOString().slice(0, 19)}Z`;

const minutesSince = (at, now = Date.now()) => Math.floor((now - at) / MINUTE_MS);

/**
 * The one line a caller may parse. Everything printed above it is for a human.
 *
 * `reason=` goes BEFORE `verdict=` and only on an `unknown`: the verdict
 * stays the last field, so a reader that matches on the trailing
 * `verdict=<word>` and has never heard of `reason` still reads the verdict.
 */
export function verdictLine(unitKey, branches, prs, judgement) {
  const age = judgement.ageMs === null ? "-" : `${Math.floor(judgement.ageMs / MINUTE_MS)}m`;
  const newest = judgement.newest === null ? "none" : isoSecond(judgement.newest);
  const reason =
    judgement.verdict === "unknown" && judgement.reason ? `reason=${judgement.reason} ` : "";
  return (
    `unit-activity ${unitKey}: branches=${branches.length} prs=${prs} ` +
    `newest=${newest} age=${age} ${reason}verdict=${judgement.verdict}`
  );
}

/**
 * The PR count for the verdict line, or `unknown` when the pages could not all
 * be read: a `0` there would report an answer nobody got. Counted by URL,
 * because a PR opened while the pages are read can push another onto two pages.
 */
export function formatPrCount(lookup) {
  return lookup.ok ? `${new Set(lookup.prs.map((pr) => pr.url)).size}` : "unknown";
}

// --- the instrument: every failure named --------------------------------------

function tryExec(cmd, args) {
  try {
    return { ok: true, status: 0, stdout: execFileSync(cmd, args, { encoding: "utf8" }) };
  } catch (error) {
    const stderr = `${error?.stderr ?? ""}`.trim().split("\n")[0];
    // `status` is carried because callers below need to tell a NO from a
    // BREAKAGE: `merge-base --is-ancestor` answers "not an ancestor" with
    // exit 1 and reports every real error with something else.
    return {
      ok: false,
      status: typeof error?.status === "number" ? error.status : null,
      reason: stderr || `${error?.message ?? error}`.split("\n")[0],
    };
  }
}

/** The ref `just worktree` cuts a new unit branch from. */
const BASELINE = "origin/main";

/**
 * `ownCommits` for one branch tip: has this branch moved past the baseline?
 *
 * `git merge-base --is-ancestor` is the same predicate `worktree-safety.mjs`
 * opens `mergeSafety` with, and deliberately not that function: it also
 * answers true for the recorded head of a squash-merged PR, which would fold
 * "already merged" together with "has not started" — two states this
 * instrument must keep apart.
 *
 * Exit 0 means ancestor and 1 means non-ancestor. Report any other
 * status with Git's error. Treating it as 1 would invent commits and
 * could mark the branch stale.
 */
function ownCommitsFor(tip, read = tryExec) {
  const probe = read("git", ["merge-base", "--is-ancestor", tip, BASELINE]);
  if (probe.ok) return { ownCommits: false }; // already in origin/main: nothing of this unit's yet
  if (probe.status === 1) return { ownCommits: true };
  return { ownCommits: null, reason: probe.reason };
}

/**
 * `claimed` for one branch tip: does anything between the baseline and this tip
 * carry unit `unitKey`'s build claim?
 *
 * The subjects alone (`--format=%s`), for the reason `claimPattern` states: a
 * BODY is prose nobody anchors — a revert, a quoted runbook line, a squash
 * inventory — and the `^` this pattern rests on means nothing there. A `git log`
 * that fails is `null` and never `false` — reading a broken search as "no claim
 * here" would report a claimed unit as `unclaimed` without having looked,
 * which is the same asymmetry `ownCommitsFor` keeps between a NO and a
 * BREAKAGE, one field along.
 */
function claimedFor(tip, unitKey, reservation, read = tryExec) {
  if (reservation) {
    const ancestor = read("git", ["merge-base", "--is-ancestor", reservation.sha, tip]);
    if (!ancestor.ok)
      return { claimed: ancestor.status === 1 ? false : null, reason: ancestor.reason };
  }
  const probe = read("git", [
    "log",
    "--format=%s",
    ...(reservation ? ["--ancestry-path"] : []),
    `${reservation?.sha ?? BASELINE}..${tip}`,
  ]);
  if (!probe.ok) return { claimed: null, reason: probe.reason };
  return { claimed: claimedFrom(probe.stdout.split("\n").filter(Boolean), unitKey) };
}

/**
 * The two clocks `awakeSince` is taken from, in the order they are asked.
 *
 * Four other candidates were measured against a known sleep of this host, and
 * every one of them returned the wall clock unchanged:
 * `uptime(1)`, `sysctl kern.boottime` alone, `os.uptime()` (which IS
 * `kern.boottime` on Darwin) and `process.hrtime.bigint()` — whose monotonic
 * reputation is backwards here, because libuv's clock on Darwin keeps running
 * while the machine sleeps. `kern.waketime` is the only one that moves, so
 * `boottime` is carried purely as the floor for a host that has never slept.
 */
export const HOST_AWAKE_KEYS = ["kern.boottime", "kern.waketime"];

/**
 * `{ sec = 1787046101, usec = 91805 } Tue Aug 18 18:41:41 2026` → epoch ms.
 *
 * ANCHORED at the start, and that is the whole of it: `usec` ends in the very
 * substring being matched, so a greedy `.*sec\s*=\s*(\d+)` returns the
 * MICROSECONDS — 91805, measured on this host, which dates the last wake to
 * 1970-01-02 and makes `now - awakeSince` enormous. That failure is silent and
 * points the wrong way: it would restore the wall-clock `stale` for every unit
 * forever, which is exactly the accident this gate exists to remove.
 */
export function parseSysctlSeconds(stdout) {
  const seconds = /^\{\s*sec\s*=\s*(\d+)/.exec(`${stdout}`.trim())?.[1];
  if (seconds === undefined) return null;
  const at = Number(seconds) * SECOND_MS;
  return Number.isFinite(at) && at > 0 ? at : null;
}

/**
 * When this host last began running continuously, as `max` over the keys that
 * answered — or `null` when none did.
 *
 * ONE call per key, which is not a style choice: `sysctl -n kern.waketime
 * kern.nosuchkey` prints the good value on stdout and still exits 1 (measured),
 * and `tryExec` discards a non-zero exit whole. A single batched call would
 * therefore lose `kern.boottime` too on any host that carries it without
 * `kern.waketime` — the BSDs, since Linux has neither key and loses nothing it
 * had. The pair costs a few milliseconds, and this judgement runs once per wake.
 */
function hostAwakeSince(read = tryExec) {
  const readings = [];
  const failures = [];
  for (const key of HOST_AWAKE_KEYS) {
    const probe = read("sysctl", ["-n", key]);
    if (!probe.ok) {
      failures.push(`${key}: ${probe.reason}`);
      continue;
    }
    const at = parseSysctlSeconds(probe.stdout);
    if (at === null) failures.push(`${key}: unparsable — ${probe.stdout.trim().split("\n")[0]}`);
    else readings.push({ key, at });
  }
  if (readings.length === 0) return { awakeSince: null, sources: [], failures };
  const awakeSince = Math.max(...readings.map((reading) => reading.at));
  // Which key the number came FROM, not merely which ones answered: a reader
  // checking the arithmetic on the line below needs to know whether they are
  // looking at a wake or at a boot, and those mean different things about how
  // much of the window this instrument can see (a boot-only host has no
  // sleep history at all).
  const sources = readings.filter((reading) => reading.at === awakeSince).map((r) => r.key);
  return { awakeSince, sources, failures };
}

function parseArgs(argv) {
  let unitKey = null;
  let issueUrl;
  let staleMin = DEFAULT_STALE_MIN;
  let fetch = true;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    // `--stale-min N` and `--stale-min=N` both, because the retyping happens
    // two hours into a silence, which is the worst moment to be pedantic.
    const inline = /^--stale-min=(.*)$/.exec(arg)?.[1];
    const staleValue = arg === "--stale-min" ? (argv[++index] ?? "") : inline;
    if (arg === "--issue-url") {
      issueUrl = argv[++index];
      if (!issueUrl || issueUrl.startsWith("-")) return { error: "--issue-url needs a native URL" };
    } else if (arg === "--no-fetch") fetch = false;
    else if (staleValue !== undefined) {
      staleMin = Number(staleValue);
      if (staleValue === "") return { error: "--stale-min needs a value in minutes" };
      if (!Number.isFinite(staleMin) || staleMin <= 0) {
        return { error: `bad --stale-min ${staleValue}` };
      }
    } else if (arg.startsWith("-")) return { error: `unknown option ${arg}` };
    else if (unitKey === null) {
      try {
        unitKey = githubUnit(arg).key;
      } catch (error) {
        return { error: error.message };
      }
    } else return { error: `unexpected argument ${arg}` };
  }
  if (unitKey === null) return { error: "missing unit key" };
  try {
    githubIssueUrl(issueUrl ?? "", githubUnit(unitKey));
  } catch (error) {
    return { error: error.message };
  }
  return { unitKey, staleMin, fetch, issueUrl };
}

function refreshRefs(fetch, lines, read) {
  const fetched = fetch ? read("git", ["fetch", "origin", "--quiet"]) : { ok: false };
  if (fetch && !fetched.ok) lines.push(`FETCH-UNAVAILABLE: ${fetched.reason}`, "");
  return fetched;
}

function pushBranchLines(lines, branches, prefix) {
  lines.push(`branches (${branches.length}):`);
  if (branches.length === 0) lines.push(`  none matching ${prefix}*`);
  for (const branch of branches) {
    const where = branch.sources.join(",");
    const seen = `${isoSecond(branch.at)}  (${minutesSince(branch.at)}m ago)`;
    // Which branch dated the verdict, per branch: in a mixed unit the
    // NO-UNIT-COMMITS line above does not fire and this is the only place a
    // reader learns that one of these tips was not counted.
    const counted =
      branch.ownCommits === true
        ? ""
        : branch.ownCommits === false
          ? `  (base only — this tip IS ${BASELINE}, not a commit of this unit)`
          : "  (ancestry unreadable — not counted)";
    // WHICH branch carries the claim, per branch and for the same reason the
    // line above says which one dated the verdict: a unit split into layers
    // holds the claim on one ref and the work on another, and a reader looking
    // at `unclaimed` needs to see that no ref had it rather than infer it.
    const claim =
      branch.claimed === true
        ? "  (claimed)"
        : branch.claimed === false
          ? ""
          : "  (claim search unreadable)";
    lines.push(`  ${branch.name}  [${where}]  ${branch.sha}  ${seen}${counted}${claim}`);
  }
}

function pushPullRequestLines(lookup, lines) {
  if (!lookup.ok) {
    lines.push(`  PR-LOOKUP-UNAVAILABLE: ${lookup.label}: ${lookup.reason}`);
    return;
  }
  lines.push(`  ${lookup.label}: ${lookup.prs.length}`);
  for (const pr of [...lookup.prs].sort((a, b) => a.number - b.number)) {
    lines.push(`    ${pr.url} ${pr.state} ${pr.headRefName} — ${pr.title}`);
  }
}

export async function observeUnitActivity(argv, read = tryExec, pulls = githubPullRequests) {
  const args = parseArgs(argv);
  if (args.error) {
    return {
      code: 2,
      error: `unit-activity: ${args.error}\nusage: mw-unit-activity <github:repoId:issueId:number> --issue-url <url> [--stale-min N] [--no-fetch]\n`,
    };
  }
  const { unitKey, issueUrl, staleMin, fetch } = args;
  const prefix = `feature/${githubUnit(unitKey).stem}`;
  const lines = [`unit-activity ${unitKey} (${prefix}*, stale after ${staleMin}m)`, ""];

  let bound;
  try {
    bound = bindGitHubUnit(unitKey, issueUrl, read, process.env.REPO);
  } catch (error) {
    return {
      code: 0,
      output: `GITHUB-BINDING-UNAVAILABLE: ${error.message}\n${unitKey} ${issueUrl}\nunit-activity ${unitKey}: branches=unknown prs=unknown reason=github-binding-unavailable verdict=unknown\n`,
    };
  }
  lines.push(
    `native Issue: ${bound.issueUrl} repositoryId=${bound.repositoryId} issueId=${bound.id}`,
    "",
  );

  // Refs go stale silently: a layer branch pushed by the builder is invisible
  // here until someone fetches, and "invisible" reads as "absent" (ADR-0179).
  // `--no-fetch` is honest about the cost — it leaves this checkout's refs alone
  // by giving up every negative conclusion, exactly as a failed fetch does.
  const fetched = refreshRefs(fetch, lines, read);
  // Asked-for degradation still gets a line. Without one the reader sees a
  // branch dated `(190m ago)` next to a bare `verdict=unknown` and has to
  // reconstruct why — and every other degraded reading here says its own name.
  if (!fetch) lines.push("REFS-NOT-REFRESHED: --no-fetch — negative conclusions withheld", "");

  const refs = read("git", [
    "for-each-ref",
    "--format=%(refname)\t%(objectname)\t%(committerdate:iso-strict)",
    "refs/heads",
    "refs/remotes",
  ]);
  if (!refs.ok) lines.push(`BRANCH-LOOKUP-UNAVAILABLE: ${refs.reason}`, "");
  const found = collectBranches(refs.ok ? refs.stdout.split("\n").filter(Boolean) : [], unitKey);
  let reservation;
  try {
    reservation = observeGitHubReservation(unitKey, issueUrl, read);
    if (reservation.reservation) {
      lines.push(
        `reservation: ${reservation.reservation.sha} owner=${reservation.reservation.owner} phase=${reservation.phase} remote=${reservation.tip}`,
        "",
      );
    }
    if (reservation.tip) {
      const date = read("git", ["show", "-s", "--format=%cI", reservation.tip]);
      if (!date.ok || !Number.isFinite(Date.parse(date.stdout.trim())))
        throw new Error("unreadable reservation date");
      // The same tip is one observation; a divergent local tip still dates activity.
      const existing = found.find(
        (branch) => branch.name === prefix && branch.sha === reservation.tip,
      );
      if (existing) existing.sources.push("canonical");
      else
        found.push({
          name: prefix,
          sha: reservation.tip,
          at: Date.parse(date.stdout.trim()),
          sources: ["canonical"],
        });
    }
  } catch (error) {
    reservation = { unreadable: true };
    lines.push(`RESERVATION-UNREADABLE: ${error.message}`, "");
  }

  // Which of these branches carry a commit OF this unit. Probed once against
  // the baseline first, so a missing `origin/main` is reported as itself
  // instead of as N identical merge-base failures.
  const baseline = read("git", ["rev-parse", "--verify", "--quiet", `${BASELINE}^{commit}`]);
  if (found.length > 0 && !baseline.ok) {
    lines.push(`BASELINE-UNAVAILABLE: ${BASELINE} — ${baseline.reason || "no such ref"}`, "");
  }
  const ancestryFailures = [];
  const claimFailures = [];
  const branches = found.map((branch) => {
    const probed = baseline.ok ? ownCommitsFor(branch.sha, read) : { ownCommits: null };
    // Named per branch, like every other degradation here: the baseline was
    // readable, so nothing above this line explains why this one went silent.
    if (probed.reason)
      ancestryFailures.push(`ANCESTRY-UNAVAILABLE: ${branch.name} — ${probed.reason}`);
    // The claim search is asked of the same span and is a SEPARATE question, so
    // it is asked separately: an ancestry probe that broke says nothing about
    // whether `git log` can run, and vice versa.
    const claim = baseline.ok
      ? claimedFor(branch.sha, unitKey, reservation?.reservation, read)
      : { claimed: null };
    if (claim.reason)
      claimFailures.push(`CLAIM-SEARCH-UNAVAILABLE: ${branch.name} — ${claim.reason}`);
    return { ...branch, ownCommits: probed.ownCommits, claimed: claim.claimed };
  });
  if (ancestryFailures.length > 0) lines.push(...ancestryFailures, "");
  if (claimFailures.length > 0) lines.push(...claimFailures, "");
  // How long this host has been awake, measured here and read as data by the
  // rule above — the same split `ownCommits` uses, for the same reason.
  const host = hostAwakeSince(read);
  const now = Date.now();
  const judgement = verdictFor(branches, {
    now,
    staleMs: staleMin * MINUTE_MS,
    readable: refs.ok,
    fresh: fetched.ok,
    awakeSince: host.awakeSince,
    reservation,
  });
  const lookup = await pulls(bound);
  if (!lookup.ok) {
    judgement.verdict = "unknown";
    judgement.reason = "github-prs-unavailable";
  }
  // A degraded reading names itself, like every other one above: without this
  // the reader sees a branch dated `(190m ago)` next to a bare
  // `verdict=unknown` and has to reconstruct which cause it was.
  if (judgement.reason === "no-unit-commits") {
    lines.push(
      `NO-UNIT-COMMITS: every ${prefix}* branch is still at ${BASELINE} — the tips date ` +
        `main, not this unit, so negative conclusions are withheld (read the child's ` +
        `liveness from the process table and its transcripts instead)`,
      "",
    );
  }
  // R6's two roads, named the same way as every other one. `UNCLAIMED:` is not
  // an instrument fault and not a quiet unit either: the work is here and the
  // single-writer gate never engaged, so nobody may build over this unit on
  // this reading.
  if (judgement.verdict === "unclaimed") {
    lines.push(
      `UNCLAIMED: no \`chore: claim ${unitKey} build\` commit on any ${prefix}* branch — ` +
        `work is here and the single-writer gate (docs/decisions/0075) never engaged, so this ` +
        `unit is NOT free to take over, and no verdict of this command makes it so ` +
        `(carry a repeat into the next maintainer-visible ask, as with a repeating \`unknown\`)`,
      "",
    );
  }
  if (judgement.reason === "claim-unreadable") {
    lines.push(
      `CLAIM-UNREADABLE: the claim search could not be run on any ${prefix}* branch, so whether ` +
        `a builder ever claimed this unit is unknown — a search that did not run is never read ` +
        `as "no claim", and negative conclusions are withheld`,
      "",
    );
  }
  // The two host readings, named the same way. `HOST-SLEPT:` is the second
  // withholding that is NOT an instrument fault, and it clears itself once the
  // host has been up for the whole window; `HOST-UPTIME-UNAVAILABLE:` is a
  // fault like the rest, and it fires whenever the reading was lost — not only
  // when it decided the verdict — because a host whose clock cannot be read is
  // a host whose `stale` will never be trustworthy again.
  if (judgement.reason === "host-slept") {
    lines.push(
      `HOST-SLEPT: this host has been awake ${minutesSince(host.awakeSince, now)}m of the ` +
        `${staleMin}m window (since ${isoSecond(host.awakeSince)}) — the age below is real but ` +
        `counts hours in which nothing could have been typed, so negative conclusions are ` +
        `withheld until the host has been awake for the whole window`,
      "",
    );
  }
  if (host.awakeSince === null) {
    lines.push(
      `HOST-UPTIME-UNAVAILABLE: ${host.failures.join("; ") || "no host clock was asked"} — ` +
        `without this host's own wake time an idle window cannot be told from a sleep, so ` +
        `negative conclusions are withheld`,
      "",
    );
  }

  // The arithmetic behind `host-slept`, laid out so a reader can check it: this
  // date plus `--stale-min` is the moment the withholding clears itself.
  const partial =
    host.awakeSince !== null && host.failures.length > 0
      ? `  (unreadable: ${host.failures.join("; ")})`
      : "";
  lines.push(
    host.awakeSince === null
      ? "host awake since unknown"
      : `host awake since ${isoSecond(host.awakeSince)}  (${minutesSince(host.awakeSince, now)}m ago)` +
          `  [${host.sources.join(",")}]${partial}`,
    "",
  );
  pushBranchLines(lines, branches, prefix);

  lines.push("", "pull requests:");
  pushPullRequestLines(lookup, lines);

  lines.push("", verdictLine(unitKey, branches, formatPrCount(lookup), judgement));
  return {
    code: 0,
    output: `${lines.join("\n")}\n`,
    judgement,
    reservation,
    branches,
    host,
    now,
    lookups: [lookup],
  };
}

// `process.exitCode`, never `process.exit`: the latter truncates a piped
// stdout at the pipe buffer, and a backgrounded orchestrator reads this
// through a pipe.
// Realpath both sides: through the pnpm shim an unrealpathed compare exited 0, doing nothing.
if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  const observed = await observeUnitActivity(process.argv.slice(2));
  if (observed.error) process.stderr.write(observed.error);
  if (observed.output) process.stdout.write(observed.output);
  process.exitCode = observed.code;
}
