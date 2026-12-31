// The judgement rules of unit-activity.mjs, argued against fixtures rather
// than a repository, plus the CLI's acceptance tests against throwaway repos
// with local bare origins — one per git STATE a test can need, shared by the
// CLI tests and re-read for damage once the file is done.
//
// The module's header states its rules. Among those checked here: the prefix is
// a prefix and nothing wider, liveness comes from branches and never from the PR
// count, and a lookup that could not be completed is reported as such instead
// of as an answer.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

test("reservation-only activity retains the existing freshness, awake and claim precedence", () => {
  const now = Date.now(),
    staleMs = 120 * 60_000;
  const branch = { ownCommits: true, claimed: false, at: now - 2 * staleMs };
  const options = {
    now,
    staleMs,
    awakeSince: now - 3 * staleMs,
    reservation: { reservation: { owner: "held" } },
  };
  const check = (changes = {}, delta = {}) =>
    verdictFor([{ ...branch, ...changes }], { ...options, ...delta });
  assert.equal(check().reason, "reservation-only");
  assert.equal(check({ at: now }).verdict, "active");
  assert.equal(check({ claimed: true }).verdict, "stale");
  assert.equal(check({ claimed: null }).reason, "claim-unreadable");
  assert.equal(check({}, { fresh: false }).reason, "refs-not-fresh");
  assert.equal(check({}, { awakeSince: now }).reason, "host-slept");
  assert.equal(check({}, { awakeSince: null }).reason, "host-uptime-unreadable");
  assert.equal(
    check({ at: now }, { reservation: { unreadable: true } }).reason,
    "reservation-unreadable",
  );
});
import {
  REASON_VERDICTS,
  VERDICTS,
  claimPattern,
  claimedFrom,
  collectBranches,
  parseSysctlSeconds,
  formatPrCount,
  unitBranchPattern,
  verdictFor,
  verdictLine,
} from "./unit-activity.mjs";
import { git } from "./worktree-fixture.mjs";

const MINUTE = 60_000;

/**
 * A host that has been up far longer than any window in this file.
 *
 * Passed EXPLICITLY at every site that expects `stale`, and that is the point
 * of the parameter's `null` default rather than an annoyance around it:
 * the default is the WITHHOLDING side, so a `stale` expectation
 * that silently inherited it would be asserting the caller's forgetfulness
 * instead of the rule. Every `awakeSince:` below is therefore a claim about
 * the host, made on purpose.
 */
const awakeForever = (now) => now - 10_000 * MINUTE;

/** The unit every pure test judges, and the branch `just worktree` cuts for it. */
const KEY = "github:10:100:9";

test("the prefix is closed on the right so a shorter unit cannot absorb a longer one", () => {
  const long = unitBranchPattern("github:10:100:1249");
  const short = unitBranchPattern("github:10:101:124");
  assert.match("feature/gh-10-1249", long);
  // A layer branch, which an exact-name lookup misses.
  assert.match("feature/gh-10-1249-l1-typeset-tool", long);
  // A bare `startsWith` would report issue 1249's builder as issue 124's progress.
  assert.doesNotMatch("feature/gh-10-1249", short);
  assert.doesNotMatch("feature/gh-10-1249-l1", short);
  assert.doesNotMatch("feature/gh-10-124", long);
  // Only a hyphen continues the name, and another repository's issue 1249 is
  // another unit.
  assert.doesNotMatch("feature/gh-10-1249x", long);
  assert.doesNotMatch("feature/gh-11-1249", long);
  // Case is not a reason to disown a branch: the miss would read as `absent`.
  assert.match("feature/GH-10-1249-l1", long);
  // Exported, so the key is a caller's input and goes into a RegExp.
  for (const bad of ["github:10:100:1249|.*", "1249", ""])
    assert.throws(() => unitBranchPattern(bad), /invalid GitHub unit identity/, bad);
});

test("a branch held by several refs is one branch, timed by its newest tip", () => {
  const branches = collectBranches(
    [
      "refs/heads/feature/gh-10-9-l1\taaaaaaa\t2026-08-16T10:00:00+00:00",
      "refs/remotes/origin/feature/gh-10-9-l1\tbbbbbbb\t2026-08-16T09:00:00+00:00",
      "refs/remotes/origin/feature/gh-10-9-l2\tccccccc\t2026-08-16T11:00:00+00:00",
      // Another remote is another repository, whatever it calls its branches.
      "refs/remotes/mirror/feature/gh-10-9-l3\tfffffff\t2026-08-16T11:00:00+00:00",
      "refs/heads/feature/gh-10-99\tddddddd\t2026-08-16T12:00:00+00:00",
      "refs/tags/v1\teeeeeee\t2026-08-16T12:00:00+00:00",
    ],
    KEY,
  );
  assert.deepEqual(
    branches.map((branch) => [branch.name, branch.sources.join(","), branch.sha]),
    [
      ["feature/gh-10-9-l1", "local,origin", "aaaaaaa"],
      ["feature/gh-10-9-l2", "origin", "ccccccc"],
    ],
  );
});

test("the verdict comes from branches, and `absent` is claimed only when git answered", () => {
  const staleMs = 120 * MINUTE;
  const now = Date.UTC(2026, 7, 16, 12, 0, 0);
  const at = (minutesAgo) => [
    {
      name: "feature/gh-10-9",
      sources: ["local"],
      sha: "a",
      at: now - minutesAgo * MINUTE,
      ownCommits: true,
      // R6's last precondition, stated rather than inherited: this fixture is
      // about the AGE, so the claim is present and the age is the only thing
      // left to decide the verdict.
      claimed: true,
    },
  ];
  const awake = awakeForever(now);
  assert.equal(verdictFor(at(5), { now, staleMs }).verdict, "active");
  assert.equal(verdictFor(at(200), { now, staleMs, awakeSince: awake }).verdict, "stale");
  // The boundary itself: the window includes its last minute.
  assert.equal(verdictFor(at(120), { now, staleMs }).verdict, "active");
  assert.equal(verdictFor(at(121), { now, staleMs, awakeSince: awake }).verdict, "stale");
  assert.equal(verdictFor([], { now, staleMs }).verdict, "absent");
  // "Could not look" is not `absent` and not `stale`: both are findings, and a
  // live child must not be reported as gone by a reading that never happened.
  assert.equal(verdictFor([], { now, staleMs, readable: false }).verdict, "unknown");
  assert.equal(
    verdictLine(KEY, [], 0, verdictFor([], { now, staleMs })),
    "unit-activity github:10:100:9: branches=0 prs=0 newest=none age=- verdict=absent",
  );
});

test("stale refs disqualify only the NEGATIVE readings, never a fresh commit", () => {
  const staleMs = 120 * MINUTE;
  const now = Date.UTC(2026, 7, 16, 12, 0, 0);
  const at = (minutesAgo) => [
    {
      name: "feature/gh-10-9",
      sources: ["local"],
      sha: "a",
      at: now - minutesAgo * MINUTE,
      ownCommits: true,
      // Claimed, so every withholding below is attributable to the REFS.
      claimed: true,
    },
  ];
  // A commit is proof of life whatever the fetch did — it cannot have been
  // invented by a checkout that failed to update.
  assert.equal(verdictFor(at(5), { now, staleMs, fresh: false }).verdict, "active");
  // These two are what an unfetched checkout reports about a builder who just
  // pushed `-l1`, which is the accident with the refs as its cause.
  assert.equal(verdictFor(at(200), { now, staleMs, fresh: false }).verdict, "unknown");
  assert.equal(verdictFor([], { now, staleMs, fresh: false }).verdict, "unknown");
  // The age is still real and still printed; only the conclusion is withheld.
  assert.equal(verdictFor(at(200), { now, staleMs, fresh: false }).ageMs, 200 * MINUTE);
  // Which of the `unknown`s this is, for a reader holding only the line.
  assert.equal(verdictFor(at(200), { now, staleMs, fresh: false }).reason, "refs-not-fresh");
  assert.equal(verdictFor([], { now, staleMs, readable: false }).reason, "not-readable");
});

// --- a branch dates this unit only once it carries a commit of it -----------
//
// Each test below pairs the withholding with its OPPOSITE, in one test: a
// change that simply stopped emitting `stale` would pass the first assertion
// of every one of them and turn the paired one red. Withholding is the easy
// half; keeping `stale` alive where it is due is the point.

const branch = (name, minutesAgo, ownCommits, now) => ({
  name,
  sources: ["local"],
  sha: name.slice(-1),
  at: now - minutesAgo * MINUTE,
  ownCommits,
  // The claim search RAN and found nothing — R6's `unclaimed` road, and the
  // default here for the same reason `awakeSince`'s default is the withholding
  // one: a `stale` expectation that inherited a claim would be
  // asserting the fixture's convenience instead of the rule. Every `stale`
  // below therefore says `claimOn` out loud.
  claimed: false,
});

/** The same entry with a `chore: claim <key> build` commit somewhere on it. */
const claimOn = (entry) => ({ ...entry, claimed: true });

function assertCommittedBranchStale(now, staleMs) {
  const abandoned = verdictFor([claimOn(branch("feature/gh-10-9", 190, true, now))], {
    now,
    staleMs,
    awakeSince: awakeForever(now),
  });
  assert.equal(abandoned.verdict, "stale");
  assert.equal(abandoned.reason, null);
  assert.equal(abandoned.ageMs, 190 * MINUTE);
}

test("a branch still sitting on the baseline dates main, not this unit", () => {
  const staleMs = 120 * MINUTE;
  const now = Date.UTC(2026, 7, 16, 12, 0, 0);

  // `just worktree` cuts from `origin/main` and commits nothing, so the tip is
  // main's, and main is often quiet for longer than the window.
  // The child holding this branch is a draft subagent, alive and typing.
  const fresh = verdictFor([branch("feature/gh-10-9", 190, false, now)], { now, staleMs });
  assert.equal(fresh.verdict, "unknown");
  assert.equal(fresh.reason, "no-unit-commits");
  // No age at all, rather than main's age wearing this unit's name.
  assert.equal(fresh.newest, null);
  assert.equal(fresh.ageMs, null);

  // The COUNTER-EXAMPLE: the identical age, on a branch that has committed.
  // Nothing here weakens `stale` — only its attribution moved.
  assertCommittedBranchStale(now, staleMs);
});

test("a freshly cut branch cannot re-date an abandoned sibling into `active`", () => {
  const staleMs = 120 * MINUTE;
  const now = Date.UTC(2026, 7, 16, 12, 0, 0);

  // The other sign of the same error, and the one that HIDES a stopped unit: the
  // unit really did stop three hours ago, and a branch cut minutes ago with
  // nothing on it carries main's tip into a `max` that says otherwise.
  const mixed = [
    claimOn(branch("feature/gh-10-9", 190, true, now)),
    branch("feature/gh-10-9-l1", 1, false, now),
  ];
  const judgement = verdictFor(mixed, { now, staleMs, awakeSince: awakeForever(now) });
  assert.equal(judgement.verdict, "stale");
  assert.equal(judgement.ageMs, 190 * MINUTE, "the age comes from the branch that committed");

  // The COUNTER-EXAMPLE: the same pair with real work inside the window. The
  // `max` still runs, and a live unit is still `active` — this fix suppresses
  // nothing that was ever evidence.
  const live = [
    branch("feature/gh-10-9", 190, true, now),
    branch("feature/gh-10-9-l1", 1, true, now),
  ];
  assert.equal(verdictFor(live, { now, staleMs }).verdict, "active");
});

test("an ancestry question that could not be put withholds rather than guesses", () => {
  const staleMs = 120 * MINUTE;
  const now = Date.UTC(2026, 7, 16, 12, 0, 0);

  const unknown = verdictFor([branch("feature/gh-10-9", 5, null, now)], { now, staleMs });
  assert.equal(unknown.verdict, "unknown");
  assert.equal(unknown.reason, "baseline-unreadable");
  // An entry nobody classified at all reads the same way — the fail-open
  // direction, since `unknown` is the verdict that concludes nothing.
  const unclassified = { name: "feature/gh-10-9", sources: ["local"], sha: "a", at: now };
  assert.equal(verdictFor([unclassified], { now, staleMs }).reason, "baseline-unreadable");

  // One unreadable branch beside a classified one still reports the BREAKAGE,
  // and the distinction matters to a reader: `no-unit-commits` is not an
  // instrument fault, so mislabelling
  // a broken probe as `no-unit-commits` tells the maintainer to stop looking.
  const mixedCauses = [
    branch("feature/gh-10-9", 5, false, now),
    branch("feature/gh-10-9-l1", 5, null, now),
  ];
  assert.equal(verdictFor(mixedCauses, { now, staleMs }).reason, "baseline-unreadable");
  // Only when EVERY branch answered may the withholding be called the quiet one.
  const bothAnswered = [
    branch("feature/gh-10-9", 5, false, now),
    branch("feature/gh-10-9-l1", 5, false, now),
  ];
  assert.equal(verdictFor(bothAnswered, { now, staleMs }).reason, "no-unit-commits");

  // The COUNTER-EXAMPLE: answerable, and then the age decides as it always did.
  assert.equal(
    verdictFor([branch("feature/gh-10-9", 5, true, now)], { now, staleMs }).verdict,
    "active",
  );
  const awake = awakeForever(now);
  assert.equal(
    verdictFor([claimOn(branch("feature/gh-10-9", 200, true, now))], {
      now,
      staleMs,
      awakeSince: awake,
    }).verdict,
    "stale",
  );
  // One unreadable branch does not cancel a sibling that answered `true`.
  const partial = [
    claimOn(branch("feature/gh-10-9", 200, true, now)),
    branch("feature/gh-10-9-l1", 1, null, now),
  ];
  assert.equal(verdictFor(partial, { now, staleMs, awakeSince: awake }).verdict, "stale");
});

test("`reason=` goes in front of the verdict, and only on an `unknown`", () => {
  const staleMs = 120 * MINUTE;
  const now = Date.UTC(2026, 7, 16, 12, 0, 0);
  const line = (branches, options) =>
    verdictLine(KEY, branches, 0, verdictFor(branches, { now, staleMs, ...options }));

  assert.equal(
    line([branch("feature/gh-10-9", 190, false, now)]),
    "unit-activity github:10:100:9: branches=1 prs=0 newest=none age=- " +
      "reason=no-unit-commits verdict=unknown",
  );
  // The two host reasons print their REAL age, unlike the one above that has no
  // age to print. So the field order is pinned literally on both, not merely
  // matched at the end of the line.
  assert.equal(
    line([branch("feature/gh-10-9", 190, true, now)]),
    "unit-activity github:10:100:9: branches=1 prs=0 newest=2026-08-16T08:50:00Z age=190m " +
      "reason=host-uptime-unreadable verdict=unknown",
  );
  assert.equal(
    line([branch("feature/gh-10-9", 190, true, now)], { awakeSince: now - 3 * MINUTE }),
    "unit-activity github:10:100:9: branches=1 prs=0 newest=2026-08-16T08:50:00Z age=190m " +
      "reason=host-slept verdict=unknown",
  );
  // `unclaimed` prints its real age and carries no `reason=` — the
  // instrument COULD look and did, so there is no way of not knowing to name.
  assert.equal(
    line([branch("feature/gh-10-9", 190, true, now)], { awakeSince: awakeForever(now) }),
    "unit-activity github:10:100:9: branches=1 prs=0 newest=2026-08-16T08:50:00Z age=190m verdict=unclaimed",
  );
  // And the search that could not be run does carry one, in the same slot.
  assert.equal(
    line([{ ...branch("feature/gh-10-9", 190, true, now), claimed: null }], {
      awakeSince: awakeForever(now),
    }),
    "unit-activity github:10:100:9: branches=1 prs=0 newest=2026-08-16T08:50:00Z age=190m " +
      "reason=claim-unreadable verdict=unknown",
  );
  // `verdict=<word>` is the TRAILING field, for a reader that matches on it, so a
  // new field may not be the last one: rows with a `reason=`, then the verdicts
  // that carry none.
  for (const [branches, options] of [
    [[branch("feature/gh-10-9", 190, false, now)], {}],
    [[branch("feature/gh-10-9", 5, null, now)], {}],
    [[branch("feature/gh-10-9", 190, true, now)], { fresh: false }],
    [[], { readable: false }],
    [[branch("feature/gh-10-9", 190, true, now)], {}],
    [[branch("feature/gh-10-9", 190, true, now)], { awakeSince: now - 3 * MINUTE }],
    [
      [{ ...branch("feature/gh-10-9", 190, true, now), claimed: null }],
      { awakeSince: awakeForever(now) },
    ],
    [[branch("feature/gh-10-9", 5, true, now)], {}],
    [[claimOn(branch("feature/gh-10-9", 190, true, now))], { awakeSince: awakeForever(now) }],
    [[branch("feature/gh-10-9", 190, true, now)], { awakeSince: awakeForever(now) }],
    [[], {}],
  ]) {
    assert.match(line(branches, options), /verdict=(?:active|stale|unclaimed|absent|unknown)$/);
  }
  // A verdict that concluded something carries no reason to explain away.
  for (const [branches, options] of [
    [[branch("feature/gh-10-9", 5, true, now)], {}],
    [[claimOn(branch("feature/gh-10-9", 190, true, now))], { awakeSince: awakeForever(now) }],
    [[branch("feature/gh-10-9", 190, true, now)], { awakeSince: awakeForever(now) }],
    [[], {}],
  ]) {
    assert.doesNotMatch(line(branches, options), /reason=/);
  }
});

// --- the window is measured in WAKING time, not in wall clock ---------------
//
// Same discipline as the block above: every withholding is paired IN THE SAME
// TEST with the `stale` it must not have cost. A change that merely stopped
// emitting `stale` passes the first half of each of these and fails the second.

function assertShortWindowHostSlept(abandoned, now, staleMs) {
  const short = verdictFor(abandoned, { now, staleMs, awakeSince: now - 119 * MINUTE });
  assert.equal(short.verdict, "unknown");
  assert.equal(short.reason, "host-slept");
}

test("the negative control: a unit abandoned on a waking host is still stale", () => {
  const staleMs = 120 * MINUTE;
  const now = Date.UTC(2026, 7, 16, 12, 0, 0);
  const abandoned = [claimOn(branch("feature/gh-10-9", 190, true, now))];

  // A real branch read `age=190m verdict=stale`; pinned here as the rule that
  // reading follows from.
  const served = verdictFor(abandoned, { now, staleMs, awakeSince: now - 200 * MINUTE });
  assert.equal(served.verdict, "stale");
  assert.equal(served.reason, null);

  // The COUNTER-EXAMPLE: one minute short of the window, same branch, same age.
  assertShortWindowHostSlept(abandoned, now, staleMs);
  // The boundary belongs to `stale`, like `--stale-min`'s own does.
  assert.equal(
    verdictFor(abandoned, { now, staleMs, awakeSince: now - 120 * MINUTE }).verdict,
    "stale",
  );
});

test("the gate can only fire when the window CONTAINS a wake — never otherwise", () => {
  const staleMs = 120 * MINUTE;
  const now = Date.UTC(2026, 7, 16, 12, 0, 0);
  // `newest >= awakeSince` ⟹ `now - awakeSince >= ageMs > staleMs`, so the gate
  // is unreachable on any unit whose last commit was made after the host woke.
  // Proved by construction above; run here across the shapes that matter, since
  // a rule read only in a comment is a rule nobody ran.
  for (const [ageMin, awakeMin] of [
    [121, 121], // the wake and the commit at the same instant
    [190, 190],
    [190, 300], // the host up long before the commit
    [1000, 100_000],
    [121, 122],
  ]) {
    const judgement = verdictFor([claimOn(branch("feature/gh-10-9", ageMin, true, now))], {
      now,
      staleMs,
      awakeSince: now - awakeMin * MINUTE,
    });
    assert.equal(judgement.verdict, "stale", `age=${ageMin}m awake=${awakeMin}m`);
    assert.equal(judgement.reason, null, `age=${ageMin}m awake=${awakeMin}m`);
  }
  // And the one step over the line, so the loop above is not vacuously true of
  // a rule that never fires at all: the wake AFTER the commit, inside the window.
  const inside = verdictFor([branch("feature/gh-10-9", 190, true, now)], {
    now,
    staleMs,
    awakeSince: now - 119 * MINUTE,
  });
  assert.equal(inside.reason, "host-slept");
});

test("the order of the withholdings, from the oldest doubt to the newest", () => {
  const staleMs = 120 * MINUTE;
  const now = Date.UTC(2026, 7, 16, 12, 0, 0);
  const abandoned = [claimOn(branch("feature/gh-10-9", 190, true, now))];
  const reason = (options) => verdictFor(abandoned, { now, staleMs, ...options }).reason;

  // Refs nobody refreshed beat both host readings: an unfetched checkout cannot
  // see the layer branch the builder just pushed, so the age itself is suspect
  // before the host's own clock ever comes into it.
  assert.equal(reason({ fresh: false, awakeSince: null }), "refs-not-fresh");
  assert.equal(reason({ fresh: false, awakeSince: now - MINUTE }), "refs-not-fresh");
  // Then the instrument fault, then the reading that is not one.
  assert.equal(reason({ fresh: true, awakeSince: null }), "host-uptime-unreadable");
  assert.equal(reason({ fresh: true, awakeSince: now - MINUTE }), "host-slept");
  assert.equal(reason({ fresh: true, awakeSince: awakeForever(now) }), null);
  // And `not-readable` still outranks everything, including a slept host.
  assert.equal(
    verdictFor(abandoned, { now, staleMs, readable: false, awakeSince: now - MINUTE }).reason,
    "not-readable",
  );
});

function assertOutsideWindowWithheld(now, staleMs) {
  const stale = [branch("feature/gh-10-9", 190, true, now)];
  assert.equal(verdictFor(stale, { now, staleMs, awakeSince: null }).verdict, "unknown");
  assert.equal(verdictFor(stale, { now, staleMs, awakeSince: now - MINUTE }).reason, "host-slept");
}

test("`active` is untouched: a commit inside the window needs no host at all", () => {
  const staleMs = 120 * MINUTE;
  const now = Date.UTC(2026, 7, 16, 12, 0, 0);
  const live = [branch("feature/gh-10-9", 5, true, now)];

  for (const awakeSince of [null, now - MINUTE, now, awakeForever(now)]) {
    const judgement = verdictFor(live, { now, staleMs, awakeSince });
    assert.equal(judgement.verdict, "active", `awakeSince=${awakeSince}`);
    assert.equal(judgement.reason, null, `awakeSince=${awakeSince}`);
  }
  // The COUNTER-EXAMPLE: the same host readings with the commit outside the
  // window fall to the withholdings, so the loop above is about `active` and
  // not about a rule that never applies.
  assertOutsideWindowWithheld(now, staleMs);
});

// --- `stale` speaks of a claimed build, so it needs a CLAIM ------------------
//
// The first precondition under R6 that is read from the commit MESSAGES rather
// than from dates. Same discipline as the two blocks
// above: every withholding is paired IN THE SAME TEST with the `stale` it must
// not have cost, so a change that merely stopped emitting `stale` fails here.

test("work with no claim is `unclaimed`, and one claim brings `stale` back", () => {
  const staleMs = 120 * MINUTE;
  const now = Date.UTC(2026, 7, 16, 12, 0, 0);
  const abandoned = [branch("feature/gh-10-9", 190, true, now)];
  const awake = awakeForever(now);

  // Work commits under the prefix, none of them a claim, and every earlier
  // precondition met. Without the claim rule this reads `stale`.
  const withheld = verdictFor(abandoned, { now, staleMs, awakeSince: awake });
  assert.equal(withheld.verdict, "unclaimed");
  assert.notEqual(withheld.verdict, "stale");
  // Not an `unknown` either — the search ran, so there is no way of not knowing
  // to name, and the age was never in doubt.
  assert.equal(withheld.reason, null);
  const abandonedAgeMs = 190 * MINUTE;
  assert.equal(withheld.ageMs, abandonedAgeMs);
  assert.equal(withheld.newest, now - abandonedAgeMs);

  // The COUNTER-EXAMPLE, in the same fixture and at the identical age: one
  // claim commit and `stale` is back, unchanged.
  const claimed = verdictFor([claimOn(abandoned[0])], { now, staleMs, awakeSince: awake });
  assert.equal(claimed.verdict, "stale");
  assert.equal(claimed.reason, null);
  assert.equal(claimed.ageMs, withheld.ageMs, "the counter-example changed the age, not the claim");
});

test("the claim counts from ANY of the unit's branches, layers included", () => {
  const staleMs = 120 * MINUTE;
  const now = Date.UTC(2026, 7, 16, 12, 0, 0);
  const awake = awakeForever(now);

  // The split the "ANY of the unit's branches" rule is written for: the claim
  // stays behind on `feature/gh-<repo>-<n>` and the work goes to `-l1`, so a rule that
  // asked the branch carrying the newest commit would answer `unclaimed` on a
  // unit that was claimed properly.
  const split = [
    claimOn(branch("feature/gh-10-9", 200, true, now)),
    branch("feature/gh-10-9-l1", 190, true, now),
  ];
  const judgement = verdictFor(split, { now, staleMs, awakeSince: awake });
  assert.equal(judgement.verdict, "stale");
  assert.equal(judgement.ageMs, 190 * MINUTE, "the age still comes from the newest own commit");

  // The COUNTER-EXAMPLE: the same two branches with the claim commit gone.
  const unclaimed = verdictFor(
    [branch("feature/gh-10-9", 200, true, now), branch("feature/gh-10-9-l1", 190, true, now)],
    { now, staleMs, awakeSince: awake },
  );
  assert.equal(unclaimed.verdict, "unclaimed");
  // And a branch still sitting on the baseline can hold no claim, so it says
  // `false` and does not make the unit unreadable.
  const withBase = verdictFor([claimOn(split[0]), branch("feature/gh-10-9-l2", 1, false, now)], {
    now,
    staleMs,
    awakeSince: awake,
  });
  assert.equal(withBase.verdict, "stale");
});

/**
 * Every near spelling that must NOT count as a claim,
 * paired with the one-character-different spelling that MUST.
 *
 * The pairing is the whole point. A ban list nobody planted a hit into forbids
 * whatever it happens to spell rather than what it means to forbid, and a
 * `doesNotMatch` over a pattern that never matches anything is the same green.
 * `hit` is that plant, run for every row.
 */
const CLAIM_SPELLINGS = [
  {
    label: "a trailing zero makes a five-digit claim distinct from the four-digit target",
    key: "github:10:100:1496",
    miss: "chore: claim github:10:100:14960 build [b02ffb8d]",
    hit: "chore: claim github:10:100:1496 build [b02ffb8d]",
    relaxed: /^chore: claim github:10:100:1496\d* build\b/,
  },
  {
    label: "a fourth digit makes a claim distinct from the three-digit target",
    key: "github:10:100:149",
    miss: "chore: claim github:10:100:1496 build [b02ffb8d]",
    hit: "chore: claim github:10:100:149 build [b02ffb8d]",
    relaxed: /^chore: claim github:10:100:149\d* build\b/,
  },
  {
    label: "another unit's claim entirely",
    key: "github:10:100:1496",
    miss: "chore: claim github:10:101:1497 build [d633c898]",
    hit: "chore: claim github:10:100:1496 build [d633c898]",
    relaxed: /^chore: claim github:10:\d+:\d+ build\b/,
  },
  {
    label: "the same issue number in another repository",
    key: "github:10:100:1496",
    miss: "chore: claim github:11:100:1496 build [d633c898]",
    hit: "chore: claim github:10:100:1496 build [d633c898]",
    relaxed: /^chore: claim github:\d+:100:1496 build\b/,
  },
  {
    label: "a type prefix that is not `chore`",
    key: "github:10:100:1496",
    miss: "docs: claim github:10:100:1496 build [b02ffb8d]",
    hit: "chore: claim github:10:100:1496 build [b02ffb8d]",
    relaxed: /^\w+: claim github:10:100:1496 build\b/,
  },
  {
    // This unit's OWN first commit, and the reason the stage is in the anchor:
    // a draft child writes one markdown commit and leaves, so reading its claim
    // as a builder's would give `stale` straight back to a branch whose
    // builder never claimed.
    label: "the DRAFT claim, which is not a build claim",
    key: "github:10:100:1496",
    miss: "chore: claim github:10:100:1496 draft [b02ffb8d]",
    hit: "chore: claim github:10:100:1496 build [b02ffb8d]",
    relaxed: /^chore: claim github:10:100:1496 \w+\b/,
  },
  {
    label: "a word that merely starts with `build`",
    key: "github:10:100:1496",
    miss: "chore: claim github:10:100:1496 buildable [x]",
    hit: "chore: claim github:10:100:1496 build [x]",
    relaxed: /^chore: claim github:10:100:1496 build/,
  },
  {
    label: "the subject start anchor — prose ABOUT a claim is not one",
    key: "github:10:100:1496",
    miss: "fix(scripts): read the chore: claim github:10:100:1496 build commit",
    hit: "chore: claim github:10:100:1496 build commit",
    relaxed: /chore: claim github:10:100:1496 build\b/,
  },
  {
    label: "case, which is not a reason to invent a claim",
    key: "github:10:100:1496",
    miss: "CHORE: CLAIM GITHUB:10:100:1496 BUILD [X]",
    hit: "chore: claim github:10:100:1496 build [X]",
    relaxed: /^chore: claim github:10:100:1496 build\b/i,
  },
];

test("the claim anchor is strict, and every near miss is measured against a hit", () => {
  // Before the loop: a judge emptied this table, deleted the draft-claim row,
  // and blunted two `miss` strings to `"zzz not a claim at all"`, and a loop
  // asserting `false` per row stayed GREEN over all of it.
  // The row-count floor answers the first two; each row's `relaxed` answers
  // the third.
  assert.ok(CLAIM_SPELLINGS.length >= 9, `${CLAIM_SPELLINGS.length} rows`);
  for (const { label, key, miss, hit, relaxed } of CLAIM_SPELLINGS) {
    assert.equal(claimedFrom([miss], key), false, label);
    // The plant: the same row's spelling that DOES match, so the `false` above
    // is about the anchor rather than about a pattern that matches nothing.
    assert.equal(claimedFrom([hit], key), true, `${label} — the hit did not fire`);
    // …and the half a label identity cannot reach. `relaxed` is `claimPattern`
    // with EXACTLY this row's guard removed, so the row testifies to the guard
    // it is named for: a `miss` that no longer exercises it goes red here even
    // though the label list is untouched. A pin of the labels alone cannot see
    // a `miss` swapped for a neighbour's kind, or a `\b` dropped from the module.
    assert.match(miss, relaxed, `${label} — the miss does not exercise this row's guard`);
    assert.doesNotMatch(miss, claimPattern(key), label);
  }
  // Non-vacuity of `relaxed`: each one has to be genuinely LOOSER than the
  // shipped anchor and nothing else, or the assertion above is satisfied by a
  // copy of it. Every row's own `hit` still matches, and a string that is not a
  // claim at all matches none of them.
  for (const { label, relaxed } of CLAIM_SPELLINGS) {
    assert.doesNotMatch("zzz not a claim at all", relaxed, label);
  }
  // A session id with a suffix shares the prefix, so these claims need
  // no case of their own — run rather than reasoned.
  for (const marker of ["-r2", "-r3"]) {
    assert.equal(
      claimedFrom(
        [`chore: claim github:10:100:1496 build [b02ffb8d${marker}]`],
        "github:10:100:1496",
      ),
      true,
    );
  }
  // A claim anywhere in the span counts, not only the first subject.
  assert.equal(
    claimedFrom(
      [
        "fix(web): the last commit",
        "chore: claim github:10:100:1496 build [x]",
        "docs(specs): the spec",
      ],
      "github:10:100:1496",
    ),
    true,
  );
  assert.equal(claimedFrom([], "github:10:100:1496"), false);
  // Exported, so the key is a caller's input and goes into a RegExp.
  for (const bad of ["github:10:100:1496|.*", "1496"])
    assert.throws(() => claimPattern(bad), /invalid GitHub unit identity/, bad);
});

test("a claim search that could not be run is never read as `no claim`", () => {
  const staleMs = 120 * MINUTE;
  const now = Date.UTC(2026, 7, 16, 12, 0, 0);
  const awake = awakeForever(now);
  const aged = branch("feature/gh-10-9", 190, true, now);
  const unreadable = { ...aged, claimed: null };

  const withheld = verdictFor([unreadable], { now, staleMs, awakeSince: awake });
  assert.equal(withheld.verdict, "unknown");
  assert.equal(withheld.reason, "claim-unreadable");
  assert.notEqual(withheld.verdict, "stale");
  // The age is real and still printed; only the conclusion is withheld.
  assert.equal(withheld.ageMs, 190 * MINUTE);

  // An entry nobody classified at all reads the same way — the fail-open
  // direction, and the reason the field's absence is not a silent `false`.
  const { claimed: _dropped, ...unclassified } = aged;
  assert.equal(
    verdictFor([unclassified], { now, staleMs, awakeSince: awake }).reason,
    "claim-unreadable",
  );

  // One unreadable branch beside one that answered `false` is still the
  // BREAKAGE: `unclaimed` is a positive reading about every branch, and a
  // branch nobody searched is not one of them.
  const unsearched = { ...branch("feature/gh-10-9-l1", 200, true, now), claimed: null };
  assert.equal(
    verdictFor([aged, unsearched], { now, staleMs, awakeSince: awake }).reason,
    "claim-unreadable",
  );

  // The COUNTER-EXAMPLE: a `true` outranks an unreadable sibling, exactly as
  // `ownCommits` does — the claim was FOUND, so nothing is in doubt.
  assert.equal(
    verdictFor([claimOn(aged), unsearched], { now, staleMs, awakeSince: awake }).verdict,
    "stale",
  );
});

test("every earlier doubt outranks the claim, because none leaves it worth reading", () => {
  const staleMs = 120 * MINUTE;
  const now = Date.UTC(2026, 7, 16, 12, 0, 0);
  const abandoned = [branch("feature/gh-10-9", 190, true, now)];
  const read = (options) => verdictFor(abandoned, { now, staleMs, ...options });

  // Refs nobody refreshed: the layer branch the builder just pushed is exactly
  // what this checkout cannot see, and the claim might be the commit on it.
  assert.equal(read({ fresh: false, awakeSince: awakeForever(now) }).reason, "refs-not-fresh");
  // A host that slept has not been awake for the window, so there is no aged unit here
  // to ask the claim question about yet.
  assert.equal(read({ awakeSince: now - 3 * MINUTE }).reason, "host-slept");
  assert.equal(read({ awakeSince: null }).reason, "host-uptime-unreadable");
  assert.equal(read({ readable: false, awakeSince: awakeForever(now) }).reason, "not-readable");
  // And the two that never reach the age at all.
  assert.equal(
    verdictFor([branch("feature/gh-10-9", 190, false, now)], { now, staleMs }).reason,
    "no-unit-commits",
  );
  assert.equal(
    verdictFor([{ ...abandoned[0], ownCommits: null }], { now, staleMs }).reason,
    "baseline-unreadable",
  );
  // None of the six is `unclaimed`, which is the ordering claim itself.
  for (const options of [
    { fresh: false, awakeSince: awakeForever(now) },
    { awakeSince: now - 3 * MINUTE },
    { awakeSince: null },
    { readable: false, awakeSince: awakeForever(now) },
  ]) {
    assert.notEqual(read(options).verdict, "unclaimed", JSON.stringify(options));
  }
  // The COUNTER-EXAMPLE: with every earlier doubt cleared, the claim question
  // is the one left, and it answers.
  assert.equal(read({ awakeSince: awakeForever(now) }).verdict, "unclaimed");
  // A commit INSIDE the window is untouched by all of this: `active` needs no
  // claim, because a claimless `active` errs in the safe direction (nobody is
  // reported gone) and putting the claim on that branch would make every draft-stage
  // unit `unclaimed`.
  for (const claimed of [true, false, null]) {
    assert.equal(
      verdictFor([{ ...branch("feature/gh-10-9", 5, true, now), claimed }], { now, staleMs })
        .verdict,
      "active",
      `claimed=${claimed}`,
    );
  }
});

/**
 * Every road this rule can take, as one table: the label is what the row is
 * here to reach, and the sweep below reads its verdicts and its reasons.
 *
 * A table rather than a loop over inputs, because the SCAN SET is the thing
 * being pinned — an identity over the labels is what stops a row quietly
 * ceasing to reach the road it is named for (`expect(hits).toEqual([])`
 * passes just as happily over nothing at all).
 */
const everyJudgement = (now, staleMs) => {
  const live = branch("feature/gh-10-9", 5, true, now);
  const aged = branch("feature/gh-10-9", 190, true, now);
  const awake = awakeForever(now);
  return [
    ["absent", verdictFor([], { now, staleMs })],
    ["active", verdictFor([live], { now, staleMs })],
    ["stale", verdictFor([claimOn(aged)], { now, staleMs, awakeSince: awake })],
    ["unclaimed", verdictFor([aged], { now, staleMs, awakeSince: awake })],
    ["not-readable", verdictFor([], { now, staleMs, readable: false })],
    ["reservation-unreadable", verdictFor([], { now, staleMs, reservation: { unreadable: true } })],
    ["refs-not-fresh", verdictFor([claimOn(aged)], { now, staleMs, fresh: false })],
    ["no-unit-commits", verdictFor([branch("feature/gh-10-9", 190, false, now)], { now, staleMs })],
    ["baseline-unreadable", verdictFor([{ ...aged, ownCommits: null }], { now, staleMs })],
    ["host-uptime-unreadable", verdictFor([claimOn(aged)], { now, staleMs })],
    ["host-slept", verdictFor([claimOn(aged)], { now, staleMs, awakeSince: now - 3 * MINUTE })],
    [
      "reservation-only",
      verdictFor([aged], {
        now,
        staleMs,
        awakeSince: awake,
        reservation: { reservation: { owner: "held" } },
      }),
    ],
    [
      "claim-unreadable",
      verdictFor([{ ...aged, claimed: null }], { now, staleMs, awakeSince: awake }),
    ],
  ];
};

test("R6's two sets, by IDENTITY, against what the rule actually emits", () => {
  const staleMs = 120 * MINUTE;
  const now = Date.UTC(2026, 7, 16, 12, 0, 0);
  const judgementRows = everyJudgement(now, staleMs);

  // The SCAN SET first and by identity, because every set below is derived from
  // it: a table that quietly lost a row would agree with both of them.
  assert.deepEqual(
    judgementRows.map(([label]) => label),
    [
      "absent",
      "active",
      "stale",
      "unclaimed",
      "not-readable",
      "reservation-unreadable",
      "refs-not-fresh",
      "no-unit-commits",
      "baseline-unreadable",
      "host-uptime-unreadable",
      "host-slept",
      "reservation-only",
      "claim-unreadable",
    ],
  );
  // …and every row really reached the road it is named for, so no label is
  // riding on a fixture that stopped getting there.
  for (const [label, judgement] of judgementRows) {
    assert.equal(judgement.reason ?? judgement.verdict, label, label);
  }
  const emitted = [...new Set(judgementRows.map(([, judgement]) => judgement.verdict))].sort();
  const carryingReason = [
    ...new Set(judgementRows.filter(([, j]) => j.reason !== null).map(([, j]) => j.verdict)),
  ].sort();

  // (a) the WORDS. The export pinned against its literal, and then against what
  // the rule EMITS — an export compared only with itself is a constant
  // restating itself, and would stay green over a word nothing can produce.
  assert.deepEqual([...VERDICTS], ["absent", "active", "stale", "unclaimed", "unknown"]);
  assert.deepEqual(emitted, [...VERDICTS].sort());

  // (b) the words that may carry a `reason=`. The reasons themselves are the
  // scan set's rows past `unclaimed`, each held to its road by the loop above.
  assert.deepEqual([...REASON_VERDICTS], ["unknown"]);
  assert.deepEqual(carryingReason, [...REASON_VERDICTS].sort());
});

test("the host clock is parsed from the line start, because `usec` ends in `sec`", () => {
  // Measured on this host: `sysctl -n kern.waketime` prints
  // `{ sec = 1787046101, usec = 91805 } Tue Aug 18 18:41:41 2026`, and the
  // obvious `.*sec = ([0-9]+)` returns 91805 — the MICROSECONDS. That dates the
  // last wake to 1970-01-02, which makes `now - awakeSince` enormous and hands
  // back a permanent `stale`, silently.
  assert.equal(
    parseSysctlSeconds("{ sec = 1787046101, usec = 91805 } Tue Aug 18 18:41:41 2026"),
    1787046101000,
  );
  assert.equal(
    parseSysctlSeconds("{ sec = 1784531783, usec = 387780 } Mon Jul 20 16:16:23 2026"),
    1784531783000,
  );
  // The greedy reading, shown failing rather than described: 91805 seconds is
  // 1970, and 1970 is a host that has been awake for 56 years.
  const greedy = /.*sec\s*=\s*(\d+)/.exec("{ sec = 1787046101, usec = 91805 } x")?.[1];
  assert.equal(greedy, "91805");
  assert.notEqual(
    parseSysctlSeconds("{ sec = 1787046101, usec = 91805 } x"),
    Number(greedy) * 1000,
  );
  // Anything that is not that shape is `null`, never a number — a `NaN` or a 0
  // would reach `max` and decide the verdict.
  for (const bad of [
    "",
    "  ",
    "sysctl: unknown oid 'kern.waketime'",
    "{ usec = 91805 }",
    "{ sec = x }",
    "1787046101",
  ]) {
    assert.equal(parseSysctlSeconds(bad), null, JSON.stringify(bad));
  }
});

test("the PR count is never a number an incomplete reading could not have seen", () => {
  const row = (number) => ({ url: `https://github.com/fixture/repo/pull/${number}` });
  assert.equal(formatPrCount({ ok: true, prs: [] }), "0");
  assert.equal(formatPrCount({ ok: true, prs: [row(4), row(5)] }), "2");
  // A PR that moved onto the next page while the pages were read is still one PR.
  assert.equal(formatPrCount({ ok: true, prs: [row(4), row(5), row(5)] }), "2");
  assert.equal(formatPrCount({ ok: false }), "unknown");
});

// --- the CLI, against a real repository ---------------------------------------
//
// Each CLI test runs under a REPLACED `PATH` holding only that fixture's `git`
// and a stub `gh`. Replaced, not prefixed: prefixing leaves the real `gh`
// reachable, and a stub that went missing would be answered from GitHub over
// the network.
//
// The `git` is the real one behind a wrapper that answers `remote get-url` with
// a github.com URL, so the binding sees a GitHub checkout while every fetch and
// `ls-remote` stays on the fixture's local bare origin. The `gh` stub answers
// the repository and any issue number of it, prints $UA_PULLS (one page per
// line, default one empty page) for the PR read, fails that read when
// $UA_FAIL_PULLS is set, and refuses anything else. It appends its argv to
// $UA_ARGV_LOG so the tests can pin the arguments actually passed rather than
// the labels printed.

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "unit-activity.mjs");
const GIT = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();

const REPOSITORY = "fixture/repo";
const REPOSITORY_ID = 10;
/** The issue id is `1` followed by the number, here and in the `gh` stub. */
const keyOf = (number) => `github:${REPOSITORY_ID}:1${number}:${number}`;
const urlOf = (number) => `https://github.com/${REPOSITORY}/issues/${number}`;
/** The command line for one unit, with whatever flags the test adds. */
const unit = (number, ...flags) => [keyOf(number), "--issue-url", urlOf(number), ...flags];

const GH_STUB = [
  "#!/bin/sh",
  'if [ -n "$UA_ARGV_LOG" ]; then printf "%s\\n" "$*" >> "$UA_ARGV_LOG"; fi',
  'case "$2" in',
  `  repos/${REPOSITORY})`,
  `    printf '{"id":${REPOSITORY_ID},"full_name":"${REPOSITORY}"}' ;;`,
  `  repos/${REPOSITORY}/issues/*)`,
  '    n="${2##*/}"',
  `    api="https://api.github.com/repos/${REPOSITORY}"`,
  `    printf '{"id":1%s,"number":%s,"repository_url":"%s","url":"%s/issues/%s","html_url":"https://github.com/${REPOSITORY}/issues/%s"}' "$n" "$n" "$api" "$api" "$n" "$n" ;;`,
  `  repos/${REPOSITORY}/pulls\\?*)`,
  '    [ -n "$UA_FAIL_PULLS" ] && { echo "gh: HTTP 401" >&2; exit 1; }',
  '    printf "%s\\n" "${UA_PULLS:-[]}" ;;',
  '  *) echo "gh stub: unexpected $*" >&2; exit 1 ;;',
  "esac",
  "",
].join("\n");

/** The wrapper around the real `git`; `faults` are shell lines run before it. */
const gitScript = (...faults) =>
  [
    "#!/bin/sh",
    ...faults,
    `case "$*" in "remote get-url "*) echo "https://github.com/${REPOSITORY}.git"; exit 0 ;; esac`,
    `exec ${GIT} "$@"`,
    "",
  ].join("\n");

/**
 * A `git` that answers everything except the one question a test is about.
 * `merge-base --is-ancestor` reports "not an ancestor" with exit 1 and every
 * real error with something else, so reading an error as the 1 is a silent
 * upgrade of a broken probe to "this branch has its own commits" — the false
 * `stale` restored, with `origin/main` perfectly readable so no other line
 * here would mention it.
 */
const GIT_NO_MERGE_BASE = gitScript(
  'if [ "$1" = "merge-base" ]; then echo "fatal: bad revision" >&2; exit 128; fi',
);

/** A `git` whose branch refresh fails while the origin still answers other reads. */
const GIT_NO_FETCH = gitScript(
  'if [ "$*" = "fetch origin --quiet" ]; then echo "fatal: cannot lock ref" >&2; exit 128; fi',
);

/** A `git` that cannot list its refs. */
const GIT_NO_REFS = gitScript(
  'if [ "$1" = "for-each-ref" ]; then echo "fatal: bad ref" >&2; exit 128; fi',
);

/**
 * The host clock, stubbed — which is also what makes this lane HERMETIC. Every
 * CLI test here replaces `PATH`, so without a stub the real `sysctl` is simply
 * absent and every one of them would read `host-uptime-unreadable`; with it,
 * the same fixtures answer identically on a Linux runner and on the Darwin
 * laptop this rule was measured on.
 *
 * `$UA_BOOTTIME` / `$UA_WAKETIME` are epoch SECONDS, empty meaning "this host
 * has no such key" — the Linux case. The output shape is this host's own,
 * `usec` included, because `usec` is the trap the parser exists to survive.
 */
const SYSCTL_STUB = [
  "#!/bin/sh",
  'if [ -n "$UA_SYSCTL_LOG" ]; then printf "%s\\n" "$*" >> "$UA_SYSCTL_LOG"; fi',
  'case "$2" in',
  '  kern.boottime) value="$UA_BOOTTIME" ;;',
  '  kern.waketime) value="$UA_WAKETIME" ;;',
  '  *)             value="" ;;',
  "esac",
  'if [ -z "$value" ]; then echo "sysctl: unknown oid \'$2\'" >&2; exit 1; fi',
  'printf "{ sec = %s, usec = 91805 } stubbed\\n" "$value"',
  "",
].join("\n");

/** A PATH directory holding a `git` script, plus `gh`/`sysctl` unless `null`. */
function makeBin(root, name, { git = gitScript(), gh = GH_STUB, sysctl = SYSCTL_STUB } = {}) {
  const bin = join(root, name);
  mkdirSync(bin);
  for (const [command, script] of Object.entries({ git, gh, sysctl })) {
    if (script === null) continue;
    writeFileSync(join(bin, command), script);
    chmodSync(join(bin, command), 0o755);
  }
  return bin;
}

/** Epoch SECONDS, `minutes` before now — the currency `sysctl` prints in. */
const epochSecondsAgo = (minutes) => `${Math.floor((Date.now() - minutes * MINUTE) / 1000)}`;

/**
 * What `host awake since` must print for a stub fed `seconds`. Derived from the
 * value handed to the stub rather than matched as a shape: `\d{4}-…Z` is green
 * over `isoSecond(now)`, and printing NOW as the wake time is exactly the
 * arithmetic error the line exists to let a reader catch.
 */
const isoSecondOf = (seconds) => `${new Date(Number(seconds) * 1000).toISOString().slice(0, 19)}Z`;

/**
 * The default host every CLI fixture runs on: awake for thirty days, which is
 * wider than every `--stale-min` in this file. Explicit rather than implied —
 * the rule's own default is `null`, so a fixture that wants `stale` has to say
 * what it believes about the host, here exactly as in the pure layer above.
 */
const AWAKE_THIRTY_DAYS_MIN = 30 * 24 * 60;

/**
 * The git state a CLI test runs against comes in THREE kinds and no more, so
 * three repos are built once, here, and shared by every CLI test:
 *
 * - `now`  — `origin/main`'s tip is seconds old.
 * - `old`  — `origin/main`'s tip is 190 minutes old. `mainMinutesAgo` is not
 *            decoration: a branch cut from main and not yet committed to
 *            REPORTS main's tip as its date, so main's age is what a
 *            reading of the tip alone would attribute to the unit.
 * - `gone` — `now` with origin's URL pointing at nothing, so every read of the
 *            remote fails while `refs/remotes/origin/main` is still there.
 *
 * What is per-test lives in a SEAT (`seat()` below): the argv logs and the
 * room for a test's own `makeBin`. The PATH directories themselves are
 * stateless (three scripts), so one set serves every test.
 *
 * Sharing is honest only while nothing leaks between tests, so the `after`
 * hook re-reads each repo against what was built here. A test that has to
 * mutate a shared repo — 9010 pushes a branch to origin, 9016 deletes
 * `origin/main` — restores it in its own `t.after`, so no test depends on the
 * order the others ran in (`--test-name-pattern` on any one of them is green).
 */
const REPO_STATES = {
  now: { mainMinutesAgo: 0 },
  old: { mainMinutesAgo: 190 },
  gone: { mainMinutesAgo: 0, gone: true },
};

function makeRepo({ mainMinutesAgo = 0, gone = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "unitact-"));

  const origin = join(root, "origin.git");
  execFileSync("git", ["init", "--bare", "--initial-branch=main", origin]);

  const repo = join(root, "repo");
  execFileSync("git", ["init", "--initial-branch=main", repo]);
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "test");
  git(repo, "config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "README.md"), "fixture\n");
  git(repo, "add", ".");
  const when = new Date(Date.now() - mainMinutesAgo * MINUTE).toISOString();
  execFileSync("git", ["commit", "-m", "init"], {
    cwd: repo,
    env: { ...process.env, GIT_COMMITTER_DATE: when, GIT_AUTHOR_DATE: when },
  });
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-u", "origin", "main");
  // `gone` breaks the URL AFTER the push, so the tracking ref exists and every
  // read of the remote fails — the shape of a checkout whose remote went away.
  const originUrl = gone ? join(root, "gone.git") : origin;
  if (gone) git(repo, "remote", "set-url", "origin", originUrl);

  return {
    root,
    repo,
    originUrl,
    reachable: !gone,
    main: git(repo, "rev-parse", "refs/remotes/origin/main"),
  };
}

/** The shared repos by state, and the shared PATH directories — built in `before`. */
const repos = {};
let bins = null;

before(() => {
  for (const [state, shape] of Object.entries(REPO_STATES)) repos[state] = makeRepo(shape);
  const root = mkdtempSync(join(tmpdir(), "unitact-bin-"));
  bins = {
    root,
    bin: makeBin(root, "bin"),
    // A PATH with git and demonstrably no `gh` at all.
    ghless: makeBin(root, "ghless", { gh: null }),
    // …and one with demonstrably no `sysctl`, which is every non-Darwin host.
    hostless: makeBin(root, "hostless", { sysctl: null }),
  };
});

// The watch over the sharing: every repo reads exactly as it was built. A test
// that mutated one and did not put it back fails HERE, by name, rather than
// as a puzzling red in whichever test happened to run after it.
after(() => {
  try {
    for (const [state, shared] of Object.entries(repos)) {
      assert.equal(
        git(shared.repo, "status", "--porcelain"),
        "",
        `${state}: a test left the shared checkout dirty`,
      );
      assert.equal(
        git(shared.repo, "remote", "get-url", "origin"),
        shared.originUrl,
        `${state}: a test re-pointed the shared origin`,
      );
      // `for-each-ref`, not `rev-parse`: a DROPPED ref must reach the assertion
      // as `""` and fail by name, where `rev-parse` would throw first.
      assert.equal(
        git(shared.repo, "for-each-ref", "--format=%(objectname)", "refs/remotes/origin/main"),
        shared.main,
        `${state}: a test moved or dropped the shared origin/main`,
      );
      assert.equal(
        git(shared.repo, "rev-parse", "refs/heads/main"),
        shared.main,
        `${state}: a test committed to the shared main`,
      );
      if (shared.reachable) {
        assert.deepEqual(
          git(shared.repo, "ls-remote", "--heads", "origin")
            .split("\n")
            .map((line) => line.split("\t")[1]),
          ["refs/heads/main"],
          `${state}: a test left a branch on the shared origin`,
        );
      }
    }
  } finally {
    for (const shared of Object.values(repos))
      rmSync(shared.root, { recursive: true, force: true });
    if (bins) rmSync(bins.root, { recursive: true, force: true });
  }
});

/**
 * A test's SEAT beside the shared repo for `state`: its own argv logs (the
 * stubs append, so a shared log would be a shared assertion) and its own
 * directory for a private `makeBin`. `state: null` is a seat with no repo at
 * all — for the tests whose `git` must never reach one — and then `root` and
 * `repo` are the seat itself.
 */
function seat(t, state) {
  const dir = mkdtempSync(join(tmpdir(), "unitact-seat-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hasNoRepo = state === null;
  const shared = hasNoRepo ? null : repos[state];
  assert.ok(hasNoRepo || shared, `no shared repo for state ${JSON.stringify(state)}`);
  return {
    seat: dir,
    root: shared ? shared.root : dir,
    repo: shared ? shared.repo : dir,
    bin: bins.bin,
    ghless: bins.ghless,
    hostless: bins.hostless,
    argvLog: join(dir, "gh-argv.log"),
    sysctlLog: join(dir, "sysctl-argv.log"),
  };
}

/** Branch `name` off main and commit once, at `minutesAgo` committer time. */
function branchWithCommit(fixture, name, minutesAgo = 0) {
  const worktree = branchOnly(fixture, name);
  commitOn(worktree, name, minutesAgo);
  return worktree;
}

/**
 * `just worktree`'s own recipe, verbatim from `worktree-create.mjs`:
 * branch from a fetched `origin/main` and commit NOTHING. This is the state
 * every unit spends its first minutes in.
 */
function branchOnly(fixture, name) {
  const worktree = join(fixture.root, `wt-${name.replace(/\//g, "-")}`);
  git(fixture.repo, "worktree", "add", worktree, "-b", name, "origin/main");
  return worktree;
}

/**
 * The `chore: claim <key> build` commit `/unit` step 6 makes a builder place
 * before any other write (docs/decisions/0075) — EMPTY, exactly as the runbook
 * spells it, so nothing here depends on a claim carrying a tree change.
 *
 * Named at every CLI site that expects `stale`, for the reason the pure layer's
 * `claimOn` gives: the fixture has to say what it believes about the claim.
 */
function claimCommitOn(worktree, number, minutesAgo = 0) {
  const when = new Date(Date.now() - minutesAgo * MINUTE).toISOString();
  execFileSync(
    "git",
    ["commit", "--allow-empty", "-m", `chore: claim ${keyOf(number)} build [fixture]`],
    { cwd: worktree, env: { ...process.env, GIT_COMMITTER_DATE: when, GIT_AUTHOR_DATE: when } },
  );
}

/** One commit on an existing worktree, at `minutesAgo` committer time. */
function commitOn(worktree, name, minutesAgo = 0) {
  const when = new Date(Date.now() - minutesAgo * MINUTE).toISOString();
  writeFileSync(join(worktree, `${name.replace(/\//g, "-")}-${minutesAgo}.txt`), "work\n");
  execFileSync("git", ["add", "."], { cwd: worktree });
  execFileSync("git", ["commit", "-m", `chore: work on ${name}`], {
    cwd: worktree,
    env: { ...process.env, GIT_COMMITTER_DATE: when, GIT_AUTHOR_DATE: when },
  });
}

function runActivity(fixture, args, env = {}, { path = fixture.bin, cwd = fixture.repo } = {}) {
  const clean = { ...process.env };
  for (const key of Object.keys(clean)) {
    if (key === "REPO" || key.startsWith("GH_") || key.startsWith("GITHUB_")) delete clean[key];
  }
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...clean,
      PATH: path,
      UA_ARGV_LOG: fixture.argvLog,
      UA_SYSCTL_LOG: fixture.sysctlLog,
      UA_BOOTTIME: epochSecondsAgo(AWAKE_THIRTY_DAYS_MIN),
      UA_WAKETIME: epochSecondsAgo(AWAKE_THIRTY_DAYS_MIN),
      ...env,
    },
  });
}

const verdictOf = (stdout) => stdout.trim().split("\n").at(-1);
const argvLog = (fixture) => readFileSync(fixture.argvLog, "utf8");
const sysctlLog = (fixture) => readFileSync(fixture.sysctlLog, "utf8");
/** One native PR row of the bound repository. */
const pr = (number, ref, state = "open") => ({
  number,
  title: `feat: ${ref}`,
  state,
  html_url: `https://github.com/${REPOSITORY}/pull/${number}`,
  base: { repo: { id: REPOSITORY_ID, full_name: REPOSITORY } },
  head: { ref, repo: { id: REPOSITORY_ID, full_name: REPOSITORY } },
});
/** $UA_PULLS: one JSON array per page, one page per line. */
const pullPages = (...pages) => pages.map((page) => JSON.stringify(page)).join("\n");

test("a layered unit: every layer's branch and PR is found, from every page", (t) => {
  const fixture = seat(t, "now");
  branchWithCommit(fixture, "feature/gh-10-9001"); // the claim-only branch
  branchWithCommit(fixture, "feature/gh-10-9001-l1");
  branchWithCommit(fixture, "feature/gh-10-9001-l2");

  const result = runActivity(fixture, unit(9001), {
    UA_PULLS: pullPages(
      [pr(103, "feature/gh-10-90010"), pr(102, "feature/gh-10-9001-l2")],
      [pr(101, "feature/gh-10-9001-l1", "closed")],
    ),
  });

  assert.equal(result.status, 0, result.stderr);
  for (const branchName of [
    "feature/gh-10-9001",
    "feature/gh-10-9001-l1",
    "feature/gh-10-9001-l2",
  ]) {
    assert.match(result.stdout, new RegExp(`\\s${branchName}\\s`), branchName);
  }
  // The ARGUMENTS, not the labels: a label would survive a lookup that queried
  // something else entirely.
  assert.ok(
    argvLog(fixture)
      .split("\n")
      .includes(`api repos/${REPOSITORY}/pulls?state=all&per_page=100 --paginate --jq tojson`),
    argvLog(fixture),
  );
  assert.ok(
    result.stdout.includes(`native Issue: ${urlOf(9001)} repositoryId=10 issueId=19001\n`),
    result.stdout,
  );
  assert.match(result.stdout, /native qualified head family: 2\n/);
  assert.match(result.stdout, /\/fixture\/repo\/pull\/101 CLOSED feature\/gh-10-9001-l1 — /);
  assert.match(result.stdout, /\/fixture\/repo\/pull\/102 OPEN feature\/gh-10-9001-l2 — /);
  assert.doesNotMatch(result.stdout, /pull\/103/);
  assert.match(verdictOf(result.stdout), /branches=3 prs=2 .* verdict=active$/);
});

test("no PRs at all is not a conclusion — a fresh commit still reads active", (t) => {
  const fixture = seat(t, "now");
  branchWithCommit(fixture, "feature/gh-10-9002-l1", 3);

  const result = runActivity(fixture, unit(9002));
  assert.equal(result.status, 0, result.stderr);
  assert.match(verdictOf(result.stdout), /branches=1 prs=0 .* verdict=active$/);
  assert.doesNotMatch(verdictOf(result.stdout), /absent/);
});

test("no branch carries the prefix — absent, with no newest and no age", (t) => {
  const fixture = seat(t, "now");
  branchWithCommit(fixture, "feature/gh-10-90030-l1"); // digit boundary: not 9003

  const result = runActivity(fixture, unit(9003));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    verdictOf(result.stdout),
    "unit-activity github:10:19003:9003: branches=0 prs=0 newest=none age=- verdict=absent",
  );
  assert.match(result.stdout, /none matching feature\/gh-10-9003\*/);
});

test("a tip older than the window is stale, and --stale-min moves the window", (t) => {
  const fixture = seat(t, "now");
  claimCommitOn(branchWithCommit(fixture, "feature/gh-10-9004", 190), 9004, 190);

  const stale = runActivity(fixture, unit(9004));
  assert.equal(stale.status, 0, stale.stderr);
  assert.match(verdictOf(stale.stdout), /age=19\dm verdict=stale$/);

  for (const form of [["--stale-min", "240"], ["--stale-min=240"]]) {
    const widened = runActivity(fixture, unit(9004, ...form));
    assert.match(verdictOf(widened.stdout), /verdict=active$/, form.join(" "));
    assert.match(widened.stdout, /stale after 240m/);
  }
});

test("without gh the unit cannot be bound, so no branch is attributed to it", (t) => {
  const fixture = seat(t, "now");
  branchWithCommit(fixture, "feature/gh-10-9005-l1", 1);

  const result = runActivity(fixture, unit(9005), {}, { path: fixture.ghless });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^GITHUB-BINDING-UNAVAILABLE: .*gh/);
  assert.equal(
    verdictOf(result.stdout),
    "unit-activity github:10:19005:9005: branches=unknown prs=unknown " +
      "reason=github-binding-unavailable verdict=unknown",
  );
});

test("a PR read that fails, and one that answers with garbage, both withhold", (t) => {
  const fixture = seat(t, "now");
  branchWithCommit(fixture, "feature/gh-10-9006-l1", 1);

  for (const [env, cause] of [
    [{ UA_FAIL_PULLS: "1" }, /PR-LOOKUP-UNAVAILABLE: native qualified head family: .*gh: HTTP 401/],
    [{ UA_PULLS: "not json" }, /PR-LOOKUP-UNAVAILABLE: native qualified head family: SyntaxError/],
  ]) {
    const result = runActivity(fixture, unit(9006), env);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, cause);
    // `prs=0` here would be a broken instrument reporting an answer. The branch
    // is still listed; only the conclusion is withheld.
    assert.match(
      verdictOf(result.stdout),
      /branches=1 prs=unknown .* reason=github-prs-unavailable verdict=unknown$/,
    );
  }
  // The COUNTER-EXAMPLE: the same branch with the PR read answering.
  assert.match(verdictOf(runActivity(fixture, unit(9006)).stdout), /prs=0 .* verdict=active$/);
});

test("git failing to answer is `unknown`, never `absent`", (t) => {
  const fixture = seat(t, "now");
  const refless = makeBin(fixture.seat, "no-refs", { git: GIT_NO_REFS });

  const result = runActivity(fixture, unit(9008), {}, { path: refless });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /BRANCH-LOOKUP-UNAVAILABLE: fatal: bad ref/);
  assert.match(verdictOf(result.stdout), /branches=0 .* reason=not-readable verdict=unknown$/);

  // Outside a repository there is no origin to bind. The unwrapped `git`, since
  // the wrapper would name an origin that is not there.
  const outside = join(fixture.seat, "not-a-repo");
  mkdirSync(outside);
  const plain = makeBin(fixture.seat, "plain", { git: `#!/bin/sh\nexec ${GIT} "$@"\n` });
  const unbound = runActivity(fixture, unit(9008), {}, { path: plain, cwd: outside });
  assert.equal(unbound.status, 0, unbound.stderr);
  assert.match(unbound.stdout, /^GITHUB-BINDING-UNAVAILABLE: fatal: not a git repository/);
  assert.match(verdictOf(unbound.stdout), /reason=github-binding-unavailable verdict=unknown$/);
});

function assertEmptyReadsUnknown(fixture, path) {
  const empty = runActivity(fixture, unit(9009), {}, { path });
  assert.equal(empty.status, 0, empty.stderr);
  assert.match(empty.stdout, /FETCH-UNAVAILABLE: fatal: cannot lock ref/);
  assert.match(verdictOf(empty.stdout), /branches=0 .* reason=refs-not-fresh verdict=unknown$/);
}

test("stale refs cost every negative conclusion, and nothing else", (t) => {
  const fixture = seat(t, "now");
  const path = makeBin(fixture.seat, "no-fetch", { git: GIT_NO_FETCH });

  // Nothing found, and no way to know whether the builder pushed `-l1` since.
  assertEmptyReadsUnknown(fixture, path);

  // Found, but three hours old — the same doubt, so the same answer. The age
  // is still printed, because the age is real; only the conclusion is not.
  branchWithCommit(fixture, "feature/gh-10-9009", 190);
  const old = runActivity(fixture, unit(9009), {}, { path });
  assert.match(verdictOf(old.stdout), /age=19\dm reason=refs-not-fresh verdict=unknown$/);

  // A fresh commit cannot have been invented by a checkout that failed to
  // fetch, so it still reads active.
  branchWithCommit(fixture, "feature/gh-10-9009-l1", 1);
  const found = runActivity(fixture, unit(9009), {}, { path });
  assert.match(found.stdout, /FETCH-UNAVAILABLE:/);
  assert.match(verdictOf(found.stdout), /branches=2 .* verdict=active$/);
});

test("an origin that cannot be read at all leaves the reservation unknown", (t) => {
  // Whose draft this is lives on the canonical ref, so even a fresh local
  // commit concludes nothing while that ref cannot be asked for.
  const fixture = seat(t, "gone");
  branchWithCommit(fixture, "feature/gh-10-9007", 1);

  const result = runActivity(fixture, unit(9007));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /FETCH-UNAVAILABLE:/);
  assert.match(result.stdout, /RESERVATION-UNREADABLE:/);
  assert.match(
    verdictOf(result.stdout),
    /branches=1 .* reason=reservation-unreadable verdict=unknown$/,
  );
});

test("--no-fetch leaves the refs alone by giving up the negative conclusions too", (t) => {
  const fixture = seat(t, "now");

  // Not a FAILURE — skipping the fetch was asked for — but still a degraded
  // reading, and every degraded reading here names itself on its own line.
  const absent = runActivity(fixture, unit(9012, "--no-fetch"));
  assert.equal(absent.status, 0, absent.stderr);
  assert.doesNotMatch(absent.stdout, /FETCH-UNAVAILABLE/);
  assert.match(absent.stdout, /REFS-NOT-REFRESHED: --no-fetch/);
  assert.match(verdictOf(absent.stdout), /branches=0 .* verdict=unknown$/);

  branchWithCommit(fixture, "feature/gh-10-9012", 190);
  assert.match(
    verdictOf(runActivity(fixture, unit(9012, "--no-fetch")).stdout),
    /verdict=unknown$/,
  );

  branchWithCommit(fixture, "feature/gh-10-9012-l1", 2);
  assert.match(verdictOf(runActivity(fixture, unit(9012, "--no-fetch")).stdout), /verdict=active$/);
});

test("a branch that exists only on the remote is still this unit's activity", (t) => {
  const fixture = seat(t, "now");
  const worktree = branchWithCommit(fixture, "feature/gh-10-9010-l1", 2);
  git(worktree, "push", "-u", "origin", "feature/gh-10-9010-l1");
  t.after(() => git(fixture.repo, "push", "origin", "--delete", "feature/gh-10-9010-l1"));
  git(fixture.repo, "worktree", "remove", worktree);
  git(fixture.repo, "branch", "-D", "feature/gh-10-9010-l1");

  const result = runActivity(fixture, unit(9010));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /feature\/gh-10-9010-l1\s+\[origin\]/);
  assert.match(verdictOf(result.stdout), /branches=1 .* verdict=active$/);
});

test("a branch cut by `just worktree` and not yet committed to is not stale", (t) => {
  // Both halves of the accident, at default flags: main's tip is three hours
  // old, and the unit was cut from it minutes ago. Read from the tip alone,
  // this is `verdict=stale`.
  const fixture = seat(t, "old");
  const worktree = branchOnly(fixture, "feature/gh-10-9013");

  const withheld = runActivity(fixture, unit(9013));
  assert.equal(withheld.status, 0, withheld.stderr);
  assert.match(withheld.stdout, /NO-UNIT-COMMITS: every feature\/gh-10-9013\* branch is still at/);
  assert.match(withheld.stdout, /base only — this tip IS origin\/main/);
  assert.equal(
    verdictOf(withheld.stdout),
    "unit-activity github:10:19013:9013: branches=1 prs=0 newest=none age=- " +
      "reason=no-unit-commits verdict=unknown",
  );
  // The branch is still listed with its real date — the age was never a lie,
  // only whose age it was.
  assert.match(withheld.stdout, /feature\/gh-10-9013\s+\[local\]\s+\S+\s+\S+\s+\(19\dm ago\)/);

  // The COUNTER-EXAMPLE, in the same fixture: one commit of this unit's own,
  // as old as the window is wide, and `stale` comes straight back. A change
  // that merely stopped printing `stale` fails here.
  commitOn(worktree, "feature/gh-10-9013", 190);
  claimCommitOn(worktree, 9013, 190);
  const stale = runActivity(fixture, unit(9013));
  assert.equal(stale.status, 0, stale.stderr);
  assert.doesNotMatch(stale.stdout, /NO-UNIT-COMMITS:/);
  assert.match(verdictOf(stale.stdout), /age=19\dm verdict=stale$/);
});

test("a branch cut from a BUSY main is not active either — the heartbeat is main's", (t) => {
  // The same defect with its sign flipped, and the one that hides a stopped unit.
  // Main's tip is seconds old, so the freshly cut branch reported `active`
  // while nobody had committed anything to the unit at all.
  const fixture = seat(t, "now");
  const worktree = branchOnly(fixture, "feature/gh-10-9014");

  const withheld = runActivity(fixture, unit(9014));
  assert.equal(withheld.status, 0, withheld.stderr);
  assert.match(verdictOf(withheld.stdout), /reason=no-unit-commits verdict=unknown$/);
  assert.doesNotMatch(verdictOf(withheld.stdout), /verdict=active$/);

  // The COUNTER-EXAMPLE: a real commit two minutes old still reads `active`,
  // with no PRs anywhere — a builder commits long before it opens one.
  commitOn(worktree, "feature/gh-10-9014", 2);
  const live = runActivity(fixture, unit(9014));
  assert.match(verdictOf(live.stdout), /branches=1 prs=0 .* verdict=active$/);

  // A fresh branch can hide an abandoned one if the calculation uses only the newest tip.
  const abandoned = seat(t, "now");
  claimCommitOn(branchOnly(abandoned, "feature/gh-10-9015"), 9015, 200);
  branchWithCommit(abandoned, "feature/gh-10-9015-l1", 190);
  branchOnly(abandoned, "feature/gh-10-9015-l2");
  const mixed = runActivity(abandoned, unit(9015));
  assert.equal(mixed.status, 0, mixed.stderr);
  // Three now: the claim branch, the abandoned layer, and the one cut just now.
  assert.match(verdictOf(mixed.stdout), /branches=3 .* age=19\dm verdict=stale$/);
  assert.doesNotMatch(mixed.stdout, /NO-UNIT-COMMITS:/);
  // The age still comes from `-l1`, not from the older claim commit beside it.
  assert.match(mixed.stdout, /feature\/gh-10-9015\s+\[local\][^\n]*\(claimed\)/);
});

test("an unreadable baseline withholds instead of guessing, and says which", (t) => {
  const fixture = seat(t, "now");
  branchWithCommit(fixture, "feature/gh-10-9016", 1);
  // The ancestry question cannot be put without the ref every unit is cut
  // from. Guessing `true` here would restore the false `stale`; guessing
  // `false` would silence a unit that has real work on it. `--no-fetch`,
  // because a fetch would bring the ref straight back. The repo is shared, so the ref goes back when this test ends and the `after` watch
  // checks that it did.
  const baseline = git(fixture.repo, "rev-parse", "refs/remotes/origin/main");
  t.after(() => git(fixture.repo, "update-ref", "refs/remotes/origin/main", baseline));
  git(fixture.repo, "update-ref", "-d", "refs/remotes/origin/main");

  const result = runActivity(fixture, unit(9016, "--no-fetch"));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /BASELINE-UNAVAILABLE: origin\/main/);
  assert.match(result.stdout, /\(ancestry unreadable — not counted\)/);
  assert.match(verdictOf(result.stdout), /reason=baseline-unreadable verdict=unknown$/);
});

test("a merge-base that ERRORS is not the merge-base that says `no`", (t) => {
  // The baseline is perfectly readable here, so the guard above never fires
  // and this is the only thing standing between a broken probe and the false
  // `stale` the whole change exists to remove. Two exit codes, opposite
  // meanings: 1 is an answer, anything else is a failure to answer.
  const fixture = seat(t, "old");
  branchOnly(fixture, "feature/gh-10-9017");
  const broken = makeBin(fixture.seat, "no-merge-base", { git: GIT_NO_MERGE_BASE });

  const result = runActivity(fixture, unit(9017), {}, { path: broken });
  assert.equal(result.status, 0, result.stderr);
  assert.match(verdictOf(result.stdout), /reason=baseline-unreadable verdict=unknown$/);
  // Not `stale`, and not `no-unit-commits`, which is NOT an instrument
  // fault — mislabelling it there tells the maintainer to stop looking.
  assert.doesNotMatch(verdictOf(result.stdout), /verdict=stale/);
  assert.doesNotMatch(result.stdout, /NO-UNIT-COMMITS:/);
  // And it says so in git's own words, like every other degradation here.
  assert.match(result.stdout, /ANCESTRY-UNAVAILABLE: feature\/gh-10-9017 — fatal: bad revision/);

  // The COUNTER-EXAMPLE: the same fixture with a working `git` answers, and
  // this branch really has no commits of its own.
  const working = runActivity(fixture, unit(9017));
  assert.match(verdictOf(working.stdout), /reason=no-unit-commits verdict=unknown$/);
  assert.doesNotMatch(working.stdout, /ANCESTRY-UNAVAILABLE:/);
});

function assertServedWindowStale(fixture) {
  const servedAt = epochSecondsAgo(400);
  const served = runActivity(fixture, unit(9018), { UA_WAKETIME: servedAt });
  assert.equal(served.status, 0, served.stderr);
  assert.doesNotMatch(served.stdout, /HOST-SLEPT:/);
  assert.ok(
    served.stdout.includes(
      `host awake since ${isoSecondOf(servedAt)}  (400m ago)  [kern.waketime]`,
    ),
    served.stdout,
  );
  assert.match(verdictOf(served.stdout), /age=19\dm verdict=stale$/);
}

test("a host that woke inside the window withholds, and says so by name", (t) => {
  const fixture = seat(t, "now");
  claimCommitOn(branchWithCommit(fixture, "feature/gh-10-9018", 190), 9018, 190);

  // The accident's own shape at the CLI: the unit really has not committed for
  // 190 minutes, and this host woke three minutes ago.
  const wokeAt = epochSecondsAgo(3);
  const slept = runActivity(fixture, unit(9018), { UA_WAKETIME: wokeAt });
  assert.equal(slept.status, 0, slept.stderr);
  // The DATE and the MINUTES, both derived from what the stub was handed. A
  // shape-only `\d{4}-…Z` here is green over a line printing `now` as the wake
  // time, and over the minutes forced to 0 or the partial-failure note deleted.
  assert.match(slept.stdout, /HOST-SLEPT: this host has been awake 3m of the 120m window/);
  assert.ok(
    slept.stdout.includes(`(since ${isoSecondOf(wokeAt)})`),
    `HOST-SLEPT line does not carry the stub's own wake time:\n${slept.stdout}`,
  );
  assert.ok(
    slept.stdout.includes(`host awake since ${isoSecondOf(wokeAt)}  (3m ago)  [kern.waketime]`),
    `awake line does not carry the stub's own wake time:\n${slept.stdout}`,
  );
  assert.match(verdictOf(slept.stdout), /age=19\dm reason=host-slept verdict=unknown$/);

  // The COUNTER-EXAMPLE, same fixture: move the wake back before the window and
  // `stale` returns, with the degradation line gone.
  assertServedWindowStale(fixture);
});

test("both host keys are asked, one call each — the batched call loses one", (t) => {
  const fixture = seat(t, "now");
  branchWithCommit(fixture, "feature/gh-10-9019", 1);

  const result = runActivity(fixture, unit(9019));
  assert.equal(result.status, 0, result.stderr);
  // The ARGV, not the label: `sysctl -n a b` prints the good value and exits 1
  // anyway (measured), and `tryExec` throws a non-zero exit away whole — so one
  // batched call would silently lose `kern.boottime` on every host without
  // `kern.waketime`. Two independent lines is the rule; a log with one line
  // carrying both keys is the bug.
  const log = sysctlLog(fixture).trim().split("\n");
  assert.deepEqual(log, ["-n kern.boottime", "-n kern.waketime"]);
  for (const line of log) assert.equal(line.split(/\s+/).length, 2, `batched: ${line}`);
});

test("no host clock at all is an instrument fault, and one key is enough", (t) => {
  const fixture = seat(t, "now");
  claimCommitOn(branchWithCommit(fixture, "feature/gh-10-9020", 190), 9020, 190);

  // Every non-Darwin host: `sysctl` absent from PATH entirely.
  const blind = runActivity(fixture, unit(9020), {}, { path: fixture.hostless });
  assert.equal(blind.status, 0, blind.stderr);
  assert.match(blind.stdout, /HOST-UPTIME-UNAVAILABLE: kern\.boottime: .*kern\.waketime: /s);
  assert.match(blind.stdout, /host awake since unknown/);
  assert.match(verdictOf(blind.stdout), /age=19\dm reason=host-uptime-unreadable verdict=unknown$/);
  // Not `stale`: how long the host was awake is unknown.
  assert.doesNotMatch(verdictOf(blind.stdout), /verdict=stale/);

  // A host that answers `kern.boottime` and not `kern.waketime`: the floor is
  // still a reading, and R6 says use it — and the half that went missing is
  // still named, on the same line, rather than silently dropped.
  const bootedAt = epochSecondsAgo(400);
  const bootOnly = runActivity(fixture, unit(9020), { UA_WAKETIME: "", UA_BOOTTIME: bootedAt });
  assert.ok(
    bootOnly.stdout.includes(
      `host awake since ${isoSecondOf(bootedAt)}  (400m ago)  [kern.boottime]`,
    ),
    bootOnly.stdout,
  );
  assert.match(bootOnly.stdout, /\(unreadable: kern\.waketime: sysctl: unknown oid/);
  assert.doesNotMatch(bootOnly.stdout, /HOST-UPTIME-UNAVAILABLE:/);
  assert.match(verdictOf(bootOnly.stdout), /age=19\dm verdict=stale$/);

  // And the same host one minute after a boot — the floor withholds too.
  const justBooted = runActivity(fixture, unit(9020), {
    UA_WAKETIME: "",
    UA_BOOTTIME: epochSecondsAgo(1),
  });
  assert.match(verdictOf(justBooted.stdout), /reason=host-slept verdict=unknown$/);

  // The line is keyed on the READING being lost, not on it deciding the verdict:
  // a host whose clock cannot be read is a host whose next `stale` will not be
  // trustworthy either, and the reader has to learn that on the run where the
  // age happened to be short. Without this case, keying the line on
  // `judgement.reason === "host-uptime-unreadable"` instead passes every other
  // test in this file.
  branchWithCommit(fixture, "feature/gh-10-9020-l1", 1);
  const live = runActivity(fixture, unit(9020), {}, { path: fixture.hostless });
  assert.equal(live.status, 0, live.stderr);
  assert.match(verdictOf(live.stdout), /branches=2 .* verdict=active$/);
  assert.match(live.stdout, /HOST-UPTIME-UNAVAILABLE: kern\.boottime: /);
  assert.match(live.stdout, /host awake since unknown/);

  // The COUNTER-EXAMPLE: the default stub, and `stale` is back — read on the
  // branch that is old, with the fresh layer branch removed again.
  git(fixture.repo, "worktree", "remove", join(fixture.root, "wt-feature-gh-10-9020-l1"));
  git(fixture.repo, "branch", "-D", "feature/gh-10-9020-l1");
  assert.match(verdictOf(runActivity(fixture, unit(9020)).stdout), /age=19\dm verdict=stale$/);
});

// --- the CLI, on a branch whose builder never claimed ------------------------

/**
 * A `git` that answers everything except the claim search. `merge-base` still
 * works, so the branches are still this unit's own commits and the ONLY thing
 * in doubt is whether anyone claimed it — which is what makes the reading below
 * `claim-unreadable` rather than one of the two withholdings that outrank it.
 */
const GIT_NO_LOG = gitScript(
  'if [ "$1" = "log" ]; then echo "fatal: bad revision" >&2; exit 128; fi',
);

test("work commits under the prefix and no claim never reads `stale`", (t) => {
  // Four commits of real work, none of them a claim, the host awake for thirty
  // days and the refs fresh. Without the claim rule this reads `verdict=stale`,
  // the word for a claimed build that went quiet.
  const fixture = seat(t, "now");
  const worktree = branchWithCommit(fixture, "feature/gh-10-9021", 200);
  for (const age of [197, 195, 190]) commitOn(worktree, "feature/gh-10-9021", age);

  const withheld = runActivity(fixture, unit(9021));
  assert.equal(withheld.status, 0, withheld.stderr);
  assert.match(
    withheld.stdout,
    /UNCLAIMED: no `chore: claim github:10:19021:9021 build` commit on any/,
  );
  assert.match(
    withheld.stdout,
    /NOT free to take over, and no verdict of this command makes it so/,
  );
  assert.match(verdictOf(withheld.stdout), /age=19\dm verdict=unclaimed$/);
  assert.doesNotMatch(verdictOf(withheld.stdout), /verdict=stale/);
  // Not an `unknown` either: the search ran, so there is no `reason=` to print.
  assert.doesNotMatch(verdictOf(withheld.stdout), /reason=/);

  // The COUNTER-EXAMPLE, in the same fixture at the same age: the commit
  // `/unit` step 6 makes a builder place, and `stale` is back.
  claimCommitOn(worktree, 9021, 190);
  const stale = runActivity(fixture, unit(9021));
  assert.equal(stale.status, 0, stale.stderr);
  assert.doesNotMatch(stale.stdout, /UNCLAIMED:/);
  assert.match(stale.stdout, /feature\/gh-10-9021\s+\[local\][^\n]*\(claimed\)/);
  assert.match(verdictOf(stale.stdout), /age=19\dm verdict=stale$/);
});

function assertClaimSearchDegradation(result) {
  assert.match(
    result.stdout,
    /CLAIM-SEARCH-UNAVAILABLE: feature\/gh-10-9023 — fatal: bad revision/,
  );
  assert.match(result.stdout, /CLAIM-UNREADABLE: the claim search could not be run/);
  assert.match(result.stdout, /\(claim search unreadable\)/);
}

test("a claim search that ERRORS is not the search that says `no claim`", (t) => {
  // The baseline and the ancestry probe are both perfectly readable here, so
  // nothing else in this run explains the withholding. Reading the error as a
  // `false` would print `unclaimed`, which is at least safe; reading it as a
  // `true` would print `stale`, which is the accident restored.
  const fixture = seat(t, "now");
  branchWithCommit(fixture, "feature/gh-10-9023", 190);
  const broken = makeBin(fixture.seat, "no-log", { git: GIT_NO_LOG });

  const result = runActivity(fixture, unit(9023), {}, { path: broken });
  assert.equal(result.status, 0, result.stderr);
  assert.match(verdictOf(result.stdout), /age=19\dm reason=claim-unreadable verdict=unknown$/);
  assert.doesNotMatch(verdictOf(result.stdout), /verdict=stale/);
  assert.doesNotMatch(verdictOf(result.stdout), /verdict=unclaimed/);
  // In git's own words, per branch, like every other degradation here.
  assertClaimSearchDegradation(result);

  // The COUNTER-EXAMPLE: the same fixture with a working `git` answers, and
  // this unit really does carry no claim.
  const working = runActivity(fixture, unit(9023));
  assert.match(verdictOf(working.stdout), /verdict=unclaimed$/);
  assert.doesNotMatch(working.stdout, /CLAIM-SEARCH-UNAVAILABLE:/);
});

function assertFlagNeedsValue(fixture) {
  const bare = runActivity(fixture, unit(9011, "--stale-min"));
  assert.equal(bare.status, 2);
  assert.match(bare.stderr, /--stale-min needs a value/);
}

test("bad usage exits 2 with a usage line, and never prints a verdict", (t) => {
  const fixture = seat(t, null);
  for (const args of [
    [],
    ["not-a-unit"],
    // A bare number names no repository.
    ["9011", "--issue-url", urlOf(9011)],
    // The key alone, the flag without its value, and another issue's URL.
    [keyOf(9011)],
    [keyOf(9011), "--issue-url"],
    [keyOf(9011), "--issue-url", urlOf(9012)],
    unit(9011, "--stale-min", "0"),
    unit(9011, "--bogus"),
    unit(9011, keyOf(9012)),
  ]) {
    const result = runActivity(fixture, args);
    assert.equal(result.status, 2, JSON.stringify(args));
    assert.match(result.stderr, /usage: mw-unit-activity /);
    assert.doesNotMatch(result.stdout, /verdict=/);
  }
  // A known flag missing its value says so, rather than claiming it is unknown
  // — the reader would otherwise go looking for a typo that is not there.
  assertFlagNeedsValue(fixture);
});
