# 0264 — A guard — a test, a CI job, a check, a hook, a tool or a standing rule — is added only for a break that no existing guard fails on; a test is retired by reading and one CI run, any other guard by naming the guard that replaces it and breaking it

Status: Accepted (2026-11-26, revised 2026-12-12, 2026-12-13, 2026-12-25 and 2026-12-26)

## Context

This record was first written for tests alone. In December 2026 it was
widened to every guard: a CI job, a check, a hook, a tool and the text of a
standing rule now answer the same two questions that a test does — whether an
existing guard already fails on the break, and what retires the guard. The
widening rests on six audits of the CI and the harness
and on the plan that consolidated them, which the maintainer
approved. The evidence for tests comes first and is unchanged; the evidence
for mechanisms follows it.

On 2026-12-13 the procedure that retires a test was revised. The
first deletion under the earlier procedure examined 94 e2e tests as
candidates, deleted 51 and kept 43, each of the 43 because a part of its
claim, once broken, left the named guard green (read: the PR body of #7257).
Its issue records that checking took far longer than reading; that figure was
not recounted. The maintainer decided that a test is retired by reading,
just as whether to write a test is decided by reading, with every deletion
made at once and seen through the deletion PR's one CI run (the maintainer's
words of 2026-12-13). Reading alone would have deleted
some of those 43, and with them the only guard of part of a claim. The
decision accepts that cost, and the procedure answers it
inside reading: a claim is split into its parts, and a test stays where any
part has no named guard.

The canon said in several places when to add a test and nowhere when not to.
"Derive tests from the spec", property-based tests and mutation testing
(ADR-0045), the real-database lane (ADR-0056), the acceptance-criterion rule of
ADR-0009 and the builder ≠ judge loop all push tests in; the only text that
took tests out was ADR-0220, and it speaks of the harness scripts alone. The
review rubric flagged a missing test and a test that mirrors the
implementation, never a test that is superfluous.

**What was measured here** (commit `fa76d4428`, 2026-11-25; "measured" means a
break was planted in a worktree, the lane run, and the break reverted; "read"
means code or PR bodies were read and nothing was run):

- Test files held 714,937 lines against 445,275 lines of implementation, a
  ratio of 1.61. Per commit that touched implementation, the median of test
  lines added over implementation lines added was 1.60 in August, 1.66 in
  September, 1.86 in October and 2.57 in November 2026. By bytes, the same
  count gives 1.57 here against 0.41 for vite, 0.79 for drizzle-orm, 1.03 for
  zod and 2.36 for react-router (react-router's figure counts its top-level
  `integration/` tree as tests and is 0.79 without it; vite's leaves out its
  `playground/` tree and so reads low). The ratio is not a yardstick — Beck
  and Fowler say so in their recorded conversation — so these numbers do not
  show the suite is too large. They show that every rule pulled one way.
- The tests under `scripts/` and `packages/harness` held 70.6 thousand lines
  on 2026-09-01, 32.0 thousand on 2026-09-07 after ADR-0220's retirement, and
  74.7 thousand at the measured commit. Which of the returned lines are of the
  kind ADR-0220 retired was not classified file by file.
- Of 21 PR bodies read, 13 say they answered the judge's findings by adding
  tests; one of them records five rounds and 46 findings, answered with 892
  lines against a first implementation of 657 (read: the builder's own
  account).
- A criterion "the refusal reasons stay four" was answered with a type
  annotation and a `toHaveLength(4)` beside it. Adding a member to the union
  left all 59 runtime tests of that file green; only the typecheck turned red
  (measured).
- A test that loops over a deny list taken from the implementation stayed
  green when a word was deleted from the list; the one test that turned red was
  the identity pin on the list (measured). The pin was the guard and the loop
  was not.
- When a Zod `strictObject` was changed to `object`, exactly one test turned
  red, the one asserting that unknown keys are refused; the typecheck stayed silent
  (measured). A test of a declaration that makes the tool do its work is not a
  duplicate of the tool.
- When an identifier that a rename had taken out was planted, exactly one test
  turned red, the absence watch for that name; `pnpm absence-claims:check` and the typecheck
  stayed silent (measured). An absence watch can be the only guard.
- A caller's integration test reads its dependency from `dist`: after the
  dependency's source was broken, the caller stayed green until the dependency
  was rebuilt (measured).
- Run without building dependencies, `mutate` on one package loaded two of its
  four test files, reported the initial run as successful and scored 31.64;
  built, it scored 69.63. Stopping the twelve tests that were never the first
  to kill a mutant left the score at 69.63 — and those twelve include the
  deny-list pin above (measured). A mutation score that does not move is not
  proof that a test guards nothing.
- An earlier retirement of harness tests recorded that the lines went and the
  wall-clock time fell by about two seconds. Deleting tests is not a promise
  about CI duration (ADR-0257 holds that number).

**What the real-database audit found.** A test can catch a distinct failure
and still repeat work within it. In the quality exploration suite, five
scenarios built a database to check the wording of prompts that a unit test
could read directly. Of twenty setup cases, the audit kept two to cover
a tool refusal and an HTTP 403. Four scenarios needed different
checks on their records, but only one needed to carry the record through
replay, diagnosis and the writer. These cases explain why
`docs/rules/integration-tests.md` applies the cheapest-layer decision to
individual inputs and steps within a test.

**Outside sources.** The rules below cite these; the ones whose text was not
opened are marked, and no rule rests on an unread source alone.

- Recorded by the research behind this decision as opened and read: Vocke, "The Practical Test Pyramid"; Fowler, "TestPyramid",
  "TestCoverage", "Mocks Aren't Stubs" and "Eradicating Non-Determinism in
  Tests"; Dodds, "Static vs Unit vs Integration vs E2E Testing" and "Testing
  Implementation Details"; _Software Engineering at Google_, chapters 11–13;
  the Jest documentation on snapshots; the Playwright documentation; the
  Claude Code guidance on review findings; Konstantinou et al. 2024 and
  Alshahwan et al. 2024 on LLM-written tests; Yoo and Harman 2012 on test-suite
  minimisation; the contribution guides of vite, react-router, zod and
  drizzle-orm, and vite's pull requests 21883 and 24056, which delete tests
  for a removed behaviour and for a warning its upstream now tests.
- Not opened: Beck's answer on how much to test (quoted from memory); Coplien,
  "Why Most Unit Testing Is Waste" (read in translation); Khorikov, _Unit
  Testing_ (a third party's notes); Petrović et al. 2021, Spadini et al. 2018,
  Kim et al. 2021 and Charoosaei et al. 2026 (abstracts only).
- Not recorded either way: the Beck and Fowler conversation cited above for
  the ratio, and the published reply to Coplien cited below. Neither stands
  behind a rule.
- None of the contribution guides read says when a test need not be written
  or how one is deleted; they speak of adding only.

**Which source and which example stand behind each rule** (rule numbers as in
the Decision):

1. Vocke; Dodds; _Software Engineering at Google_ chapter 12. Example: one PR
   watched a single flow at five layers — component, interaction, integration,
   e2e and VRT (read).
2. Dodds; ADR-0220. Example: the `toHaveLength(4)` above.
3. ADR-0045; Konstantinou et al. 2024. Example: the deny-list loop above.
4. _Software Engineering at Google_ chapters 12 and 13; the Jest
   documentation; ADR-0220. Example: the deny-list pin above, the kept kind.
5. Beck (from memory); Fowler, "TestCoverage". Example: the "stay four"
   criterion above.
6. The Claude Code guidance. Example: the five-round PR above.
7. vite's pull request 21883. Example: eighteen test files named `retired-*`,
   and the backfill and migration tests.
8. Fowler, "TestPyramid"; Vocke.
9. _Software Engineering at Google_ chapter 13; Fowler, "Mocks Aren't Stubs";
   ADR-0056.
10. No outside source; the precedent is ADR-0220's own retirement of tests
    that pinned a pin. Example: 25 planted-violation cases had returned to one test
    file under `scripts/` by November 2026 (read).

**Where the sources disagree.** Whether the weight belongs on unit tests
(Fowler, Vocke, Google) or on integration tests (Dodds); whether a duplicate
is waste (Vocke) or accepted for a shared library (Google, chapter 12);
whether a test that has not failed in a year should go (Coplien) or whether
that cannot be measured because a local red leaves no record (the published
reply to him). The rules therefore name no centre of gravity — only "the
cheapest layer that catches it" — and state an end as a condition, never as
an age.

**What was measured for mechanisms.** "Mechanism" means a CI job, a check, a
hook, a tool or the text of a standing rule. "Measured" and "read" mean what
they mean above, and "counted" means that a throwaway script or a run history
was counted. The policy audit counted at `3a124752e` (2026-12-11); the audits
of the CI workflows, the local checks and hooks, the operating documents, the
unit tools and the unattended automation counted at `fd592bddb`, `41c34afe0`,
`17425a42a`, `3a5eb3ed0` and `77ccf0f85`.

- The specs of the 29 PRs that added the most lines give their causes: 8 came
  from a single incident or a single red, 5 from an earlier unit's deferral
  or from a break outside an existing check's reach, 3 mainly from fixing a
  judge's findings, 3 from retiring or tidying an existing mechanism, 2 from
  CI time and cost, 2 from turning a procedure's sentence into a machine, 5
  from one cause each and 1 is unconfirmed (read). Ten of the 29 carry commits
  that fix findings. None was filed by the CI-failure learning or by the
  quality exploration.
- Two retirements in September 2026 removed about 41,700 lines: 26,789 under
  ADR-0220 (commit `c854881d3`) and 14,897 under ADR-0212 (`c2b112204`). The
  tests under `scripts/` went from 70,805 lines on 2026-09-01 to 37,810 on
  2026-10-01. On 2026-11-01 and 2026-11-02, 95 files and 45,794 lines moved
  from `scripts/` into the new `packages/harness`, and on 2026-12-11 the tests
  under the two together held 76,409 lines (counted). Retirement alone
  did not hold: the same places grew back past where they began.
- A reader of the red jobs on `main` grew to 19,393 lines in four days, 16,610
  of them test JSON, after one job had been red for a month (counted).
- Of 23 ADRs on the CI, the harness and operations, 9 hold no word that names
  an end — retire, revisit, end condition and the like (read: a word search).
- `pnpm railway:check` came from one incident and is 105 lines. When a
  violation was planted — a Railway start command joined with `&&`, whose tail
  Railway drops without a word — it turned red and nothing else did (measured). A small
  check born of one incident was the only guard of its break.
- `pnpm design:check` and two of Biome's custom rules read as the same watch.
  On a planted break, only the former failed on an inline style and a raw
  colour in TSX, and only the latter on a raw colour in CSS (measured).
- The local-checks audit planted violations and found these to be the only
  guard of their break: `agents:check`, `specs:check`, `space-y:check`,
  `railway:check`, the banned-module rule of `payload:check`,
  `no-raw-color-css.grit`, rule 3 of `design:check`, the three `guard-*` hooks
  and the `stop-gate` Stop hook (measured). It also measured four pairs of a
  check stage and a test that turn red on the same break, and three watchers of one
  break inside `i18n:check`; the surplus side was the test each time.
- Biome's custom `no-inline-style` rule wrote its own end — raise it to an
  error once the baseline is zero. The policy audit found the baseline already
  at zero and the rule still at info: a planted inline style was answered
  "over the baseline (0)" (measured). The local-checks audit then found that
  the condition, as written, cannot be met at all.
- The ceiling in `payload:check` was raised eight times in ten days, each time
  by raising the number alone. The way around it was the number
  inside the script, not a ledger.
- The Renovate liveness watch went red, correctly, over a real stop of
  thirteen days, and nobody read the red.
- The automation audit showed by breaking that one line in the existing
  all-pass gate can replace the per-PR gate on eval differences.
- One PR's first implementation of 657 lines became 1,549 lines after five
  rounds and 40 findings (commit `2d4724c6d`). The local-checks audit left
  open the eight gaps that it planted, and the gaps in `biome.json`'s reach
  over `.mjs` files and in `strings:check`'s reading of an aliased `z` import
  are held the same way, because neither has an example in the tree.
- The operating-documents audit found 49 sentences in the operating documents
  that turn a deferral into a filing or a tracker write — 4 in `AGENTS.md`, 14
  in `LOOP.md`, 12 in `unit` and the rest elsewhere (read). None was filed one
  by one.
- The automation audit gave both numbers of mechanism rule 8 for all 18 of its
  findings. The quality exploration ran 70 times and fixed no defect, and 15
  of the 30 commits that followed it were repairs of the exploration itself
  (measured in the review of the daily run).
- "Work at the level of rules, not instances" is cited as a reason by 4 of
  2,771 specs, and none of them could be named as producing a mechanism. One
  spec says that a tool and ADR-0184 were filed because of the sentence that
  promotes a learning seen a second time (commit `f23dc8e6a`) (read).

Five mechanisms were followed from their first commit. "Repairs" counts the
later commits whose title begins with `fix`, and then also those whose content
mends a miss or a flake (read from the titles):

| Mechanism               | First lines | Days | Later commits | Repairs | Lines now, tests / the rest |
| ----------------------- | ----------- | ---- | ------------- | ------- | --------------------------- |
| The neighbour scan      | 826         | 117  | 28            | 3 / 6   | 3,613 / 1,824               |
| The merged-tree check   | 768         | 111  | 6             | 1 / 1   | 698 / 383                   |
| The PR watcher          | 447         | 161  | 64            | 23 / 28 | 7,137 / 2,469               |
| The CI-failure learning | 851         | 71   | 36            | 9 / 11  | 9,746 / 7,333               |
| `check-design-tokens`   | 766         | 159  | 53            | 2 / 2   | 917 / 1,132                 |

The repairs gather in the tools that talk to outside services. Of the check's
53 later commits, 25 were a few lines in product PRs.

**Outside sources for mechanisms.** As above, the sources whose text was not
opened are marked, and no rule rests on an unread source alone.

- Opened and read in the text: Anthropic, "Prompting best practices" (the
  relevant sections) and "Prompting Claude Opus 5" (whole); the Claude Code
  "Best practices" (the sections on keeping documents short and on hooks);
  Sadowski et al. 2018, "Lessons from Building Static Analysis Tools at
  Google" (all nine pages); Bainbridge 1983, "Ironies of Automation" (all five
  pages); Lim et al. 2025, "Decluttering Safety" (RMIT; pages 1–11 of 24).
- Read through the summary of a page-fetching tool, so that the figures quoted
  from them came through that summary: OpenAI, "GPT-5 prompting guide";
  Gloaguen et al. 2026, "Evaluating AGENTS.md"; GitClear, "AI Copilot Code
  Quality 2025" (the public page only); the Google SRE book's "Simplicity" and
  "Eliminating Toil"; Fowler, "Yagni"; _Software Engineering at Google_,
  chapters 15, 20 and 23. The figures of Sadowski et al. (a 10% ratio, and 16%
  of 3,954 warnings fixed) were checked on paper.
- Not opened: Rae et al. 2018, "Safety clutter" (the publisher's page did not
  open, and its definition is taken from Lim et al.); Dekker, "Safety
  Differently"; Chesterton's fence (from memory); the SRE book's "Postmortem
  Culture" and the Tricorder paper; GitClear's full report and the 2024 DORA
  report (registration or press coverage only).
- The trees, agent documents, hooks and pull requests of vscode, next.js,
  cal.com, langfuse and zod were read through the GitHub API. None of them
  runs twenty local stages as one chain, as `pnpm check` does here. Their scale
  differs, so they are no yardstick.

**Which source and which example stand behind each mechanism rule** (numbers
as in the Decision's mechanism part):

1. Anthropic's guidance, which says not to build for imagined future
   requirements; Fowler, "Yagni". Example: the five PRs born of a deferral.
2. Sadowski et al.; rule 2 of the test part. Example: `design:check` and the
   Biome rules, which did not overlap once broken.
3. The Claude Code guidance, which says to keep the enforced set small.
   Example: the per-PR eval gate that one line in an existing gate replaces.
4. Bainbridge. Example: `railway:check`, the kept kind; the Renovate watch
   that nobody read.
5. _Software Engineering at Google_, chapter 15; Lim et al. Example:
   `no-inline-style` and the ceiling in `payload:check`.
6. Anthropic's guidance. Example: the five-round PR and the ten PRs that carry
   commits that fix findings.
7. Fowler, "Yagni". Example: the 49 deferral sentences.
8. Sadowski et al. Example: the quality exploration.

**Where these sources disagree.** The same provider tells an agent both to
give it a way to check its work and not to stack instructions to verify. The
rules read the first as handing over one check to pass and the second as
layering verification in words. The safety research that says surplus
procedure should go also says that the effect of removing it is unproven and
that removing a guard has its own risk; for a mechanism, the procedure below
answers that with a break before it is removed.

## Decision

A guard is anything that fails on a break: a test, the typecheck, lint, an
existing check, a GitHub setting or an off-the-shelf tool. A test is one guard
among several, and it is written only where it is the cheapest one that
fails. A mechanism — a CI job, a check, a hook, a tool or the text of a
standing rule — is added only where no guard already fails on a break that
happened here.

The policy has two parts. The test part holds the rules for a test about to be
written, the kinds of existing test that may be retired and the procedure that
decides it, what each layer is for, and the line between that retirement and
the rules that forbid deleting a guard. The mechanism part holds the rules for
a mechanism about to be added, the kinds of mechanism that may be retired and
the procedure that decides it, and where the policy is carried. The two parts
are numbered apart: "rule 2" is a test rule, and the mechanism part is cited as
"mechanism rule 3", "mechanism kind 11" or "mechanism step 5".

### Rules for a test about to be written

1. **One test per behaviour that must not break, at the cheapest layer that
   catches it.** An e2e that seeds state with SQL, opens a page and reads
   copy, or that advances only through `page.request`, is doing a render
   test's or an integration test's work in a browser. A test that issues no
   SQL does not sit in the real-database lane.
2. **What the typecheck, lint or a `pnpm *:check` already fails on is not a
   test.** Where type annotations and `@ts-expect-error` lines live inside a
   test file, the runtime assertion is what goes and the type line stays. A
   test of a declaration that makes the tool work — a `strictObject` refusing
   an unknown key — is not this case. Nor is an e2e assertion on copy:
   `pnpm i18n:check` does not see that a given face renders a given sentence.
3. **Expected values come from the spec, never from the implementation's own
   constants or functions** (ADR-0045).
4. **An identity pin belongs only on vocabulary that leaves the system as a
   contract and on a safety list whose loss would stay silently green — one
   pin, in one place.** Internal wording and order, a set a type or a registry
   already closes, and the text of a workflow, a configuration file, an
   operating or product document or a prompt are not pinned, beyond the rows
   of the [ledger of protected text pins](../development/protected-text-pins.md) — a negative pin on a property whose loss stays
   silently green, an anchor two parties share, and a pin a retirement found
   to be the only guard (ADR-0220 drew this line for the harness scripts; it
   holds repository-wide).
   `PRIVATE_USE_HOSTNAMES`, a safety list, and `CANDIDATE_DECISION_KINDS`, a
   contract vocabulary, are the kept kind. A table whose
   lost row silently narrows what a check reads is kept like a safety list.
   The wording of an eval judge's rubric stays pinned: each clause there
   records one defect it fixed. A second assertion on a value already asserted
   — a `toHaveLength` after a `toEqual` — is not written.
5. **An acceptance criterion names what verifies it: a test, the typecheck, an
   existing check (lint, a `pnpm *:check`, a test that already exists) or
   `verify` — one verifier per behaviour.** The aim of the older one-test-per-criterion rule
   survives: no criterion ships unverified. Its
   weak point is a criterion that names a check which does not in fact see
   it; so **for a behaviour the PR adds or changes, review breaks the
   behaviour and watches the named existing check go red.** Where the
   permission check of the reviewer's runtime refuses that break, the author's
   own break stands in for it if a log shows the named check red and the
   reviewer has read the log. A behaviour with no such log keeps the PR's
   review hold.
6. **A review finding is answered first by naming the existing guard that
   turns red on the same break.** A test is added only when nothing turns red.
7. **A watch that something retired has not returned, and a test of a one-time
   migration, state their end condition when written.** An absence assertion
   on a test id that is spelled nowhere in product code — the Enterprise tree
   included — turns red under no break and is not written.
8. **A regression test for a fixed defect is one test at the lowest layer that
   reproduces the defect.** A test that a `fix` commit added is one of these.
   It goes only when the same defect is planted and a remaining test, at the
   same or a lower layer, is seen to fail. The same layer is enough because a
   pure function has no layer below it. Its table row names the commit, the
   planted defect and the test that failed. The commit is found by following
   the test's body back to the commit that wrote it, because later commits
   move, rename and reword tests. An issue key in the title was the sign until
   rewordings in December 2026 took the keys out of the titles.
9. **A double stands only at a boundary with the outside, and a test whose
   assertions reach only its doubles or its own constants is not written**
   (ADR-0056 keeps the database real).
10. **A test whose only job is to show that a check can go red is not
    permanent.** The PR that writes the check plants a violation once, watches
    the check turn red and records that in its body. A test that walks one branch of a
    check's input is a spec test and stays, as does a matcher extracted from a
    test into its own file and tested alone. For a gate that
    `docs/domain-conventions.md` names, the tests that stop it running empty
    stay: one planted-violation test and the identity pin of the list that
    scopes its walk.

### Existing tests that may be retired

Each kind is retired only under its condition, and never reaches what the
last clause names.

1. **Expected value built from the implementation's own constants or
   functions.** Condition: the expected value is read to be built from the
   implementation's own constant or function. Never: a test whose contract is
   the call count or order itself (a cache, a retry, an outbound send).
2. **The typecheck, lint or a `pnpm *:check` already fails on it.** Condition:
   the type, the lint rule or the check that covers the same property is
   named. Never: a test of a declaration; a type annotation line.
3. **A pin on internal wording, order or a set; a second assertion on the same
   value; a pin on workflow or document text.** Condition: the pin is not the
   only guard: the record names what else guards the wording. Never:
   contract vocabulary, a safety list, a table whose lost row silently narrows
   a check, a row of the [ledger of protected text pins](../development/protected-text-pins.md).
4. **The same break is already caught by another test at the same layer or a
   lower one.** Condition: the remaining test is read to assert the same
   claim; the one that goes is the higher-layer one. Never: a shared
   library's direct tests, the one thin e2e per flow, the wiring to a real
   dependency.
5. **Green whatever is broken.** Condition: no assertion reads anything the
   code under test produced. Nothing is exempt; where the test doubled as a
   guide to the reader, the guidance moves to a comment.
6. **A watch that an internal name has not returned.** Condition: its return
   would break no outside contract. Never: a watch on a name that left the
   system — a tool name, a scope, a notification kind, a stored string.
7. **A one-time migration test that does not run the shipped SQL, or that
   re-does a finished migration's arithmetic.** Condition: it does not
   execute the shipped SQL. Never: a test that runs the shipped SQL and reads
   the result — a self-hosted database upgrading from an old
   release still takes that path.
8. **Assertions that reach only doubles or the test's own constants.**
   Condition: no assertion reaches past the doubles or the test's own
   constants. Never: as kind 1.
9. **A test that only shows a check can go red.** Condition: it reads no
   product code and walks no branch of the check. Never: what rule 10 keeps.

### The procedure that decides a test's retirement

A test is retired by reading, just as whether to write a test is decided by
reading. Whoever builds the deletion runs steps 1–4 for each test and writes
step 5; review reads the table.

1. State the test's claim in one sentence, and split a claim of several parts
   into its parts. If the claim cannot be stated, suspect kind 5.
2. Cite where the claim comes from — a spec's acceptance criterion, an ADR, a
   fixed defect. For a criterion in `specs/archive/`, say who guards it today.
3. Check whether a guard rule (below) is touched. If so, send it to the
   maintainer and stop here.
4. Name, by reading, the guard of every part: the remaining test's file and
   title, the type, the lint rule, the check. Where a part has none, write why
   that break need not be caught; a reader who cannot do either keeps the
   test. For a regression test (rule 8), reading does not name the guard; a
   planted defect does.
5. Put the deletions in one deletion-only PR whose body carries steps 1–4 as a
   table, one row per test. The PR's CI run is the one run the deletion
   takes: it shows that the remaining tests are green, that no later test in a
   serial chain read what a deleted one left behind, and, through the required
   `mutation` check, that the StrykerJS threshold holds. When it is red, the
   deletion that caused the red goes back into the tree, and that test stays
   with the red named in its row.

### What each layer is for

| Layer                             | Sees                                                                                                                                                                                          | Does not see                                                              |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Types, lint, purpose-built checks | Shape, exhaustiveness of a set, format, workflows                                                                                                                                             | Behaviour                                                                 |
| Unit (no database)                | Pure computation and branching; invariants as properties; what StrykerJS measures                                                                                                             | SQL, wiring, the order of copy                                            |
| Real-database integration         | SQL, constraints, choke points, transactions (ADR-0056)                                                                                                                                       | Every branch a unit test can state; a lower package's rules checked again |
| Interaction (jsdom)               | A component's state and its response to input                                                                                                                                                 | Appearance, the round trip to the server                                  |
| e2e                               | One thin test per flow and the wiring to real dependencies (ADR-0057): real rendering and layout, focus movement, history, the production bundle, a real aborted fetch, cookies and redirects | Every branch, every sentence of copy, every input validation              |
| VRT and axe                       | Appearance, hit areas and overflow (ADR-0194, ADR-0097)                                                                                                                                       | Behaviour                                                                 |
| `verify`                          | What a person would check once before shipping                                                                                                                                                | Nothing permanently — it is not a standing guard                          |

### The line against the guard rules

Four rules forbid removing a guard. Retirement under this policy leaves each
one's aim intact under the condition stated, and the named reader holds it.

- **"Never delete tests to pass"** (`unit` step 7, `DELIVERY.md`) stops a red
  being turned green by deleting what turned red. That brake stays. A deletion
  is not that when all three hold: **the PR is deletion-only; every test it
  deletes was green on `main` before the PR; and its body names, per test, the
  guard of every part of its claim.** Review holds this by reading the table,
  and the PR's own CI run is green.
- **The VRT rule — a red is never answered by deleting a baseline or widening
  a mask** (ADR-0194) — stops a visual difference being hidden by shrinking what is
  compared. Baselines, scanned faces, exception tables and the clock
  registry are outside this policy. The maintainer holds this.
- **The coverage-registry and choke-point gates**
  (`docs/domain-conventions.md`) stop a new table or write path shipping
  outside the named lists. A gate's detection and the tests that stop
  it running empty are outside this policy. The maintainer holds this.
- **The StrykerJS threshold** (ADR-0045) stops a crowd of weakly asserting
  tests passing green. The required `mutation` check on the deletion PR is at
  or above the threshold, and the threshold is never lowered. That check
  holds this.

### How a deletion-only PR is cut

The ≲600-line layer budget exists so that new logic can be read through; the
cost of reading a deletion is the number of rows in its per-test table, not
the lines removed. So a deletion-only PR does not count its deleted lines
against that budget, while lines it adds or rewrites — a merged test, a
rewrite, a case moved down to a unit test — count as before. One PR carries
one parent issue or one stand-alone issue, and is split in two by file group
once its per-test table passes about 100 rows or its deleted lines pass about
2,500. Review reads every row.

### Rules for a mechanism about to be added

1. **A mechanism is added only for a break that happened here, or for one that
   was planted and shown.** The spec states the break in one sentence.
2. **Nothing is added where an existing guard — the types, lint, an existing
   check or test, a GitHub setting, an off-the-shelf tool — already fails on
   the same break.** That the guard fails is shown by breaking.
3. **A learning or a finding goes first into a rewording of an existing
   sentence, then into one line in an existing check, and only then into a new
   file.** The three are tried in that order.
4. **A standing machine is added only for a break that would pass silently.**
   Something that breaks loudly on its own gets no watch. A watch that is
   added names who reads its red.
5. **Whoever adds a mechanism writes its end condition, and who looks at that
   condition and when.** The end condition is written in a form that can be
   met, and a numeric ceiling is set down together with the rule for raising
   it.
6. **A finding from a judge or a review is answered first by naming the
   existing guard that turns red on the same break.** A gap that has no example in
   the tree is not closed; it is written down as what remains.
7. **A deferral — "not decided here" — names the event that would show that
   the deferred work is needed.** Nothing is filed until that event happens.
8. **A mechanism that finds and files on its own is measured by what got
   fixed and by the number of repairs that it needed itself, never by the
   number that it filed.**

### Mechanisms that may be retired

Each kind is a candidate only under its condition, and every candidate still
passes the procedure below.

1. **A standing mechanism larger than the break, added after a single
   incident.** Condition: it lacks one of three things — the break passes
   silently, no cheaper guard exists, the guard is smaller than the break. One
   that lacks none of them is the only guard and stays.
2. **An overlap that watches the same break as an existing guard.** Condition:
   shown by breaking. An overlap that is seen only by reading goes with "break
   it before deleting" as an acceptance criterion.
3. **Not run, not called or not read.** Condition: "has never gone red" is not
   this kind.
4. **A guard larger than what it guards.** Condition: the ratio of sizes only
   decides where to look; the judgement is what that guard fails on.
5. **A generalisation that does not fit the scale.** Condition: its users are
   counted. Where there are users, it is judged by the cost of carrying it.
6. **Automation that watches automation, whose own repairs outweigh what it
   found and got fixed.** Condition: the two numbers of mechanism rule 8, one
   mechanism at a time.
7. **Preparation for a failure that has no record of happening — a retry, a
   fallback, a recovery procedure.** Condition: a record that the failure
   happened here is looked for first, and if there is one, the preparation
   stays.
8. **A sentence in a document read every time that makes a unit do nothing,
   says again what is said elsewhere, or rules on what does not apply.**
   Condition: judged by what the sentence makes each unit do, not by its
   length.
9. **A home-made mechanism where an off-the-shelf tool suffices.** Condition:
   the off-the-shelf tool is first shown to turn red on the same break.
10. **Always red or never running, and so no signal; a job whose red is a cue
    rather than a failure.** The CI audit added the second half, for
    `claude-review.yml`.
11. **An end condition that was met while the mechanism was not removed, or
    an end condition that cannot be met.** The local-checks audit added the
    second half.
12. **A deferral that became the next mechanism as it stood.**
13. **A watch that sounds with nobody reading it.** Condition: it is not
    deleted; a reader is named, or what it sounds on is narrowed.

**What is never a candidate.** Three things look like waste and are guards: a
small check on a break that would pass silently; a legal or security entrance
whose job is never to go red, such as DCO or the secret scan; a scan that leaves no
record when it stops, such as the neighbour scan, where the missing record is
no evidence that it does nothing. These were shown by a planted violation to
be the only guard of their break, and are not candidates either:
`agents:check`, `specs:check`, `space-y:check`, `railway:check`, the
banned-module rule of `payload:check`, `no-raw-color-css.grit`, rule 3 of
`design:check`, the three `guard-*` hooks and the `stop-gate` Stop hook. The
list is a fact that this record holds; no test pins it.

### The procedure that decides a mechanism's retirement

1. Check that the mechanism runs at all, that it is called and that its output
   is read. If it does not run, write what it waits for.
2. State in one sentence the break that it claims to prevent. If that cannot
   be done, ask the maintainer.
3. Cite where it came from — an incident, an ADR, a finding — from its first
   commit and its spec.
4. Look for a record of it going red and stopping something. For a CI job,
   split the run history by conclusion and read each red either as stopping
   something or as its own trouble. **For a check that exists to find
   something, such as mutation testing, count the times that it actually
   measured, and treat a count near zero as not running.** For a guard of a
   retired name or behaviour, count the lines that `docs/rules/ship-issue.md`
   has builders write in the PR body. For a mechanism
   that finds on its own, measure what got fixed and how many repairs it
   needed itself.
5. Name what catches the same break once the mechanism is gone, and show it by
   breaking. If nothing turns red, the mechanism is the only guard and stays.
6. If the break need not be caught, write why: it breaks loudly on its own, or
   fixing it after it happens is cheap. **"Cheap to fix after it happens" may
   rest on the present state — before launch, before the repository is
   public — and then the date of the launch or the publication is written as
   the end of that reason.**
7. If a guard is touched, send the retirement to the maintainer. A guard here
   is one of the four that the line against the guard rules names, a required
   check on `main`, security and the supply chain, review and automerge,
   the release, publish and deploy paths, an ADR's decision, or the
   registration of a scheduled run.
8. Write what goes, the lines that go, the numbers of the ADRs that are
   rewritten and how to restore it. **When a mechanism goes, the ADR that
   decided it shrinks in the same PR.**

**Where step 5 cannot break.** Planting a violation and running every local
check answers mechanism step 5 for a `pnpm *:check`, a lint rule or a hook in
about a minute. Four places cannot be broken that way, and each takes a
substitute:

| Place                                                                   | Why breaking does not work                              | Substitute                                                                                                                                                                |
| ----------------------------------------------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A CI job                                                                | It cannot be broken locally, and a trial PR costs money | Split the run history by conclusion and read each red as stopping something or as its own trouble; the issue that deletes the job breaks it once in CI before deleting it |
| A tool whose job is not to go red, such as the check on the merged tree | Breaking it raises no red                               | Count its callers and the results that it left in PR bodies; where they cannot be counted, judge by the cost of carrying it — its lines and its later repairs             |
| The text of a rule                                                      | There is nothing to break                               | Write what a unit would do differently without the sentence, and find one example of the sentence changing a result                                                       |
| A scan that leaves no record when it stops, such as the neighbour scan  | A missing record is no evidence that it does nothing    | Make its stops countable, or judge it by its cost alone — the time that each run takes                                                                                    |

A mechanism whose value is what it finds is judged by the two numbers of
mechanism rule 8.

### Where the policy is carried, and the rules that push the other way

The policy reaches the moment when a mechanism is added through one sentence
in `unit` step 5, the moment when a learning is promoted through one sentence
in `DELIVERY.md` §Verify and record completion, the moment when a PR is read through one 🟡 line in
`.claude/REVIEW.md`, and every reader of `AGENTS.md` through its Testing
sentences. The kinds of test that may be retired, the procedure that decides
a retirement and the guard rules that a retirement leaves standing are
carried by `docs/rules/test-retirement.md`, which whoever retires a test reads
first. The evidence stays here.

A guard of a retired name or behaviour leaves a record of what it stopped,
because step 4 of the procedure for retiring a mechanism looks for one and
found almost nothing. An audit sampled 1,000 failed CI runs of pull requests, from
2026-09-11 to 2026-12-16. The test stage had failed in 420 of them, and the
failed test file could be read for 359. Those held one return that such a guard
had stopped and one guard that was itself wrong. 21 unit-test logs and 33
integration logs had already expired, and no record held a red that a builder
saw before pushing. The builder now writes one line in the PR body for each of
the two cases, in the form that `docs/rules/ship-issue.md` gives, and step 4
looks for that line. The line counts stops and not guards, and no machine reads
it, so it is not the watch over guards that this record refuses below.

Three sentences in the operating documents push toward adding:

- **Promoting a learning that is seen a second time** (`DELIVERY.md` §Verify and record completion) takes a stop condition: the learning goes into
  an existing sentence first, in the order and under the conditions of the
  mechanism rules above. One spec says that a tool and ADR-0184 were filed
  because of this sentence.
- **"Work at the level of rules, not instances"** (`AGENTS.md`) stays as it
  is. Four of 2,771 specs cite it as a reason, and none of them could be
  named as producing a mechanism.
- **Learning from CI failures** (`compound-learning`) stays as it is. It
  already has several stop conditions — no judgement without new material,
  nothing built for a routine repair or for one that an existing sentence
  covers, a time ceiling, at most two filings a day. The daily CI job that
  looked for such learnings on its own does not continue: the maintainer decided
  on 2026-12-14 to remove it under mechanism rule 8, with 26 finished judgments, none
  accepted, and 9 to 11 repairs of itself (ADR-0223).

### No machine watches for superfluous tests or mechanisms

Nothing is added that counts or flags tests or mechanisms. A ceiling on the
number of workflows, check stages or lines becomes a target, as `LOOP.md` sat
just under its byte ceiling for three months. Detecting an end condition that
has expired needs a format for the condition, a check and a ledger, one of
each. Both would be a guard written to watch guards. The maintainer and the
loop read end conditions by running the procedure above by hand. The policy is
carried by the lines named above, the review procedure and this record.

## Alternatives considered

- **Rewrite ADR-0045 in place to carry the policy** — no operating document
  would change, so an author reading `AGENTS.md` would not learn the policy
  exists and review would go on flagging only what is missing; about half of
  ADR-0045 is already the mutation job's mechanics.
- **Put the rules only in the procedures and the review rubric, with no
  ADR** — the agent following a procedure would be reached, but the evidence
  and sources would have no home, against ADR-0212, which puts a rule's
  evidence in its ADR.
- **Keep the one-test-per-criterion rule and add only "one test per criterion
  is a floor, not a reason to add criteria"** — nothing in the
  procedures moves, so it is the safe choice, but a criterion the typecheck
  already settles keeps getting a runtime test.
- **Leave "never delete tests to pass" as written and state the deletion path
  only here** — the agent following the procedure reads `unit`, not this
  record, and a policy deletion would collide with the sentence it reads.
- **Print the ratio of added test lines to added implementation lines in the
  PR body** — the ratio measures nothing: a rename or migration PR adds no
  implementation lines and divides by zero, and it needs a script and that
  script's tests.
- **Widen StrykerJS to find tests that kill nothing** — "killed nothing" is an
  artefact of stopping at the first killer, the tool is confined to pure
  modules (ADR-0045), and the job is already long.

- **A new ADR for the mechanism part, pointed to by a new item in
  `AGENTS.md`** — the item needs 229 bytes, and `AGENTS.md` had 33 left, so at
  least 196 bytes would have to be cut in the same PR.
- **Stop conditions written into the three sentences that push toward adding,
  and nowhere else** — `LOOP.md` sits at its ceiling with no room for the
  rewrite, and the evidence would have no home.
- **Only the lines in `unit` and `.claude/REVIEW.md`, with the rules in a
  record that `AGENTS.md` does not point to** — an author who reads
  `AGENTS.md` would not learn that the policy reaches beyond tests.
- **One numbering for the test part and the mechanism part** — shorter, but
  the test rules are cited by number from ADR-0197, ADR-0220, `unit` step 2
  and two test files, and every one of those citations would have to move in
  the same PR.
- **A ceiling on the number of workflows, check stages, or lines under
  `scripts/` and `packages/harness`** — it fails on a lawful addition too, and
  the ceiling becomes a target.
- **A check that detects an expired end condition** — a condition that is not
  a date, such as "once the baseline is zero", cannot be read by a machine,
  and the check needs a format, a ledger and tests of its own.

The machine options, for tests and for mechanisms alike, lose for the same
reason: the growth this policy answers came from guards written to watch
guards.

## Consequences

- A spec written before this decision keeps its criterion-to-test mapping;
  `specs/archive/` is frozen history and is not rewritten.
- A criterion may now be verified by a check that does not see it. Review's
  break of the named check is the only thing standing against that; a review
  that skips the break lets the criterion ship unverified.
- A break that the author chose is weaker evidence than one that the reviewer
  chose, and rule 5 accepts it only after a refusal. In #8437 the permission
  check refused the reviewer's break. The author had planted four breaks, each
  turned its test red, and the reviewer had read those logs. No procedure said
  what follows. The PR was on hold for about three and a half hours in all, and
  the question went to the maintainer. `unit` step 7 now answers it. The
  refused command is not tried another way, because the refusal is a decision
  of the permission check and not an error to work around.
- A test's retirement is decided by reading, except a regression test's, which
  takes a planted defect (rule 8). The first deletion under the
  earlier procedure read 94 candidates and kept 43, each because a part of
  its claim had no guard; reading alone would have deleted some of
  them, and the maintainer accepted that cost on 2026-12-13. What stands
  against it is each kind above with its Never clause — five of the seven
  provisional yardsticks this policy started from would have deleted an only
  guard when applied by reading alone, and each kind is the narrowed form —
  and step 4, which keeps a test whose claim has a part no guard is named
  for.
- A deletion-only PR can be far larger than a layer of new logic; its size is
  bounded by its table, and review reads every row.
- The lines this policy removes are an upper bound decided test by test, and
  no CI-duration gain is promised from them.
- Retiring a mechanism costs a measured break: two pairs of checks that read
  as overlaps did not overlap once broken.
- In the four places where mechanism step 5 cannot break, the substitute is
  less certain than a break, and a retirement there names the substitute that
  it used.
- Each deletion unit that the consolidation plan filed carries the
  mechanism steps in its PR body as a table, one row per mechanism.
- The operating documents point here from the sentence that applies a rule
  and carry no evidence; the counting rule for a deletion-only PR is stated in
  `unit` step 6 as well, where a layer is sized. A change to a rule is an edit
  to this record first.
