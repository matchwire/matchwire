# Retiring a test

Use this guide to decide whether you may remove an existing test.
Start with a test that passes on `main`. Never delete a failing test
to make a check pass.

You need a reason from the nine kinds below, evidence for each part
of the test's claim and a PR devoted to deletions. If a protected rule
applies at step 3, stop and give the decision to the maintainer.

## The procedure that decides a retirement

Decide by reading the tests. As the author, follow steps 1–4 for each
test and put the results in one table at step 5. As the reviewer,
check the table against these rules.

1. **What does the test prove?** State the claim in one sentence.
   List its parts separately. If you cannot state the claim, check
   kind 5 below.
2. **Where did the claim come from?** Cite a public PR condition, an ADR
   or a documented defect. For a claim from an older plan, restate the
   behavior with public evidence and name what protects it today.
3. **Would the deletion affect a protected rule?** Read the four
   [guard rules](#the-guard-rules-that-a-retirement-leaves-standing).
   If it would, stop here and refer the decision to the maintainer.
4. **What would catch the same defect?** Read the remaining checks.
   For each part, name the test file and title, type, lint rule or
   check that covers it. If nothing covers a part, explain why nobody
   needs to catch that failure. If you can do neither, keep the test.
   For a [regression test](#kinds-of-test-that-may-be-retired), reading
   does not name the guard. A planted defect does.
5. **What will the reviewer see?** Open one deletion-only PR. Put the
   answers to steps 1–4 in the body, one row per test. Use that PR's
   CI run to confirm the remaining tests pass, no later test in a
   serial chain depended on state from a deleted test and the required
   `mutation` check meets the StrykerJS threshold. If CI fails because
   of a deletion, restore that test, keep it and name the failure
   in its row.

Use `unit` step 6 to count the size of the PR and decide when to split it.

### Two tests that look redundant

- A higher-level test repeats a claim that a lower-level test already
  checks. If none of the protected rules applies, continue to step 4.
  Name the lower-level test and check the exceptions in kind 4.
- A test checks the exact list of tables that a domain check reads.
  Even if the check passes today, it could silently skip a missing
  table tomorrow. Stop at step 3 and refer it to the maintainer.

## The guard rules that a retirement leaves standing

1. **Never delete a test to pass.** The reviewer checks that the PR
   only deletes tests, that each passed on `main` before the PR and
   that each row names the guard for every part of the claim.
2. **Never fix a failed visual regression test by deleting a baseline
   or widening a mask.** The maintainer protects baselines, the views
   that VRT compares, exception tables and the clock registry. None
   qualifies under the nine kinds.
3. **Keep every coverage registry and choke point in
   `docs/domain-conventions.md` intact.** The maintainer protects each
   check's detection logic and the tests that keep it from passing
   without checking anything. These catch tables and write paths
   outside the named lists. None qualifies under the nine kinds.
4. **Never lower the StrykerJS threshold.** The required `mutation`
   check must meet the threshold on the deletion-only PR.

## Kinds of test that may be retired

Use a kind only when its condition holds and none of its exceptions
applies.

A test that a `fix` commit added is a regression test. Remove it only if
you plant the same defect and see a remaining test fail, at the same or a
lower layer. Name the commit, the planted defect and the test that failed
in its table row. To find the commit, follow the test's body back to the
commit that wrote it, because later commits move, rename and reword tests.

1. **The implementation supplies the expected value.** Confirm that
   the test builds its expectation from the implementation's own
   constants or functions. Keep tests where call count or order is
   itself the contract, as with caching, retries or outbound sends.
2. **A static check already catches the defect.** Name the type, lint
   rule or `pnpm *:check` that fails on the same property. Keep:
   - Tests of declarations that make a tool work, such as a
     `strictObject` that rejects unknown keys.
   - Type annotations and `@ts-expect-error` lines in a test file,
     even if you remove the runtime assertion.
   - End-to-end assertions on copy. `pnpm i18n:check` cannot tell
     whether a particular screen shows a particular sentence.
3. **The test repeats a value or fixes wording, order or membership.**
   This covers repeated assertions on a value, internal wording, order
   or sets, and checks of workflow or document text. In your record, name
   the other guard for the same property. For every text pin, check
   [Text pins that stay](#text-pins-that-stay) before deciding. Keep:
   - Vocabulary that forms an external contract.
   - A safety list whose loss would go unnoticed, or a table where
     losing a row would silently narrow what a check reads.
   - The wording of an evaluation rubric where each clause records
     a defect it fixed.
   - Clauses protected by the ledger in [Text pins that stay](#text-pins-that-stay).
4. **Another test at the same or a lower layer catches the same break.**
   Read the remaining test to confirm the claim matches. Remove the
   higher-layer test. Keep direct tests of a shared library, the one
   thin end-to-end test for each flow and tests that check the
   connection to a real dependency.
5. **The test always passes.** No assertion reads anything the code
   under test produced. This kind has no exceptions. Move any guidance
   the test gave readers into a comment.
6. **The test prevents an internal name from returning.** Confirm
   that the name could return without breaking an external contract.
   Keep checks for names exposed outside the system, such as tool
   names, scopes, notification kinds and stored strings.
7. **The test checks a one-time migration without running its shipped
   SQL.** This includes repeating a completed migration's arithmetic
   without executing the SQL. Keep tests that run the shipped SQL and
   read the result. An older self-hosted database still takes that path.
8. **Assertions reach only test doubles or the test's own constants.**
   Confirm that every assertion stops there. Keep tests where call
   count or order is the contract, as with caching, retries or outbound sends.
9. **The test only shows that a check can fail.** It reads no product
   code and exercises no branch of the check. Keep:
   - Tests that exercise even one input branch of the check. They
     specify its behaviour.
   - A standalone test of a matcher extracted into its own file.
   - Both tests that prevent a gate in `docs/domain-conventions.md` from
     running empty. One plants a violation. The other checks the exact
     list that determines what the gate reads.

## Text pins that stay

A text pin asserts the wording of a workflow, configuration file (a
Dockerfile or the `justfile` included), document or prompt. Look it up in
the [ledger of protected text pins](../development/protected-text-pins.md).

Judge these tests as ordinary tests. They are not text pins and need no row:

- A test that reads its own module's source text.
- A check of a file's size, bytes or frontmatter.
- A test that compares a page of the product documentation with a constant
  of the code, a shipped catalog or a tool contract.

Find the row by **file and test title**. The title is the first argument
to `test(` or `it(`. Use the template for a title that varies by input.
Keep the clauses named under **Property kept**. Apply the retirement
procedure to the rest. If you cannot tell which test or clauses a row
covers, keep the test until the maintainer resolves the question.

A row can have more than one type. Record every type that applies.

- **Negative pin.** Losing the property would let a check or mechanism
  pass silently, or would change something that nobody would notice, such
  as a statement of a document or a setting of a build. Neither zizmor nor
  actionlint has an equivalent. This includes a check for absence and the
  assertion that makes sure the check has something to inspect.
- **Shared anchor.** A wire format forces two parties to use one spelling.
  Someone measured and rejected reading it from a single source, or
  one party cannot read a shared form. Examples include workflow
  expressions, JSON, a `with:` value and a Markdown template.
- **Only guard.** You read the claim and found no other guard, and a
  behaviour test will replace this pin. Name the test and the issue
  that will deliver it. Keep the pin until the replacement checks the
  same claim.

When you retire, rewrite or rename a listed test, update its row in
the same PR. Keep the file, title, types and protected clauses current.
Record the review or change behind the entry under **Joined**.

For an unlisted pin with another guard, follow the retirement procedure.
If it is the only guard and a behaviour test will replace it, add an
**Only guard** row in the same PR. Otherwise, if no guard covers the claim,
ask whether anyone would notice the break without the test:

- **The break stays silent.** Keep the pin and add a row in the same PR,
  as a negative pin or shared anchor. An example is a hook that no longer runs.
- **The break stops the next person who uses the file.** You may retire the
  pin. Write that reason in its table row in the PR. An example is a recipe
  that no longer starts.
- **You cannot tell.** Keep the pin.

A test that tries to get past a ledger entry needs no row of its own.
Keep tests of branches in a checker that lives in a ledger file. Apply
kind 9 to a test that only shows that a row can fail.
