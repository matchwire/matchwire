# How matchwire is tested

What went wrong?

- [A test used the development database](#which-database-did-the-test-use)
- [A company can see a private file, or an erased person still appears in rankings](#what-can-the-company-still-see)
- [A reply disappears between MCP and the browser](#where-did-the-reply-go)
- [An intermittent failure needs a replay](#what-did-the-exploration-actually-check)
- [A search for DevOps adds an unwanted filter](#why-did-devops-become-a-filter)
- [A button moves, loses its name or loses focus](#what-changed-on-screen)
- [Decide whether to add, reuse or retire a test](#which-test-should-change)

Run commands from the repository root after installing the
[development prerequisites](README.md#prerequisites) and workspace dependencies.
Follow [Check a change](README.md#check-a-change) to stop watchers and install
Chromium before `pnpm test` or `pnpm check`. Both run helper tests that launch
the browser. Database integration, full browser journeys and live model
evaluations each need a separate command.

## Can two integration runs share a checkout?

Yes. Every run names its databases `mw_test_<key>_<run>_…`, where `<run>` is a
token that its setup draws, so two runs in one checkout and runs in several
checkouts go on at the same time and none waits for another
([ADR-0056](../decisions/0056-real-database-test-harness-no-mock-per-worker-taxonomy.md)).
A run drops its own databases when it ends. The databases of a run that was
killed are dropped by the setup of the next run on the machine.

The runs still share the machine's cores. Each test file starts with the
lane's time limits multiplied by the number of runnable processes that wait
for each core, from one to ten, so a run beside several others is slower and
does not fail by its limits.

## Which database did the test use?

Check the runner first. No server or credentials are needed for this test.

```sh
node --test scripts/test-int.test.mjs
```

In [the runner tests](../../scripts/test-int.test.mjs), search for
`the target is db-test on 5433`. If the shell's development `DATABASE_URL`
can select the target, that test fails. The test beginning `a name written in .env`
checks which variables reach each suite. [The runner](../../scripts/test-int.mjs)
chooses the target **before** it removes names assigned by the first `.env`
at or above the checkout root. It passes the chosen URL as `DATABASE_URL`.
Variables set only in the shell can still reach a suite. These tests exercise
the selection logic without running SQL. The `harness` job of the
[CI workflow](../../.github/workflows/ci.yml) runs them on PRs that touch a path
it lists, such as `scripts` or the justfile. A manual run of
[Harness tests](../../.github/workflows/harness-tests.yml) runs them too.

**Before running the database examples**, start Docker. Check both the shell
and that `.env` for `MW_TEST_DATABASE_URL`. If either sets it, stop and use
a shell and checkout without the override. It can direct writes to another
database even when Docker is running. A direct package `test:int` can use
your development database. Use the [integration recipe](../../justfile)
for the examples below.

```sh
just test-int db
```

The runner prints the target with its password hidden, starts the disposable
Compose service `db-test` on loopback (`MW_TEST_DB_PORT`, default 5433)
and builds dependencies. See the [database prerequisites](../../packages/db/README.md#integration-test-preconditions)
if startup fails.

## What can the company still see?

The database command above runs both examples against PostgreSQL.
In [CI](../../.github/workflows/ci.yml), `db-int` runs the integration suites
on ordinary PRs and pushes to `main`. Turbo can replay results for unchanged
inputs. The daily run restores no Turbo cache for this job. On the release PR
the job checks that only the version changed and skips the suites.

**A file appeared after a policy change.** In the
[disclosure test](../../packages/db/src/material-disclosure.integration.test.ts),
find `loosening the policy AFTER`. The company already has full profile
visibility. The candidate and company reach mutual interest while the file
is private. Only then does the candidate choose `on_match`.

The title says “writes nothing”. In fact,
[`setMaterialDisclosurePolicy`](../../packages/db/src/material-disclosure.ts)
adds one consent row. Its kind is `policy_set`, the only kind present.
The receipt count starts at zero and stays there. The notification count
does not change. Even with `level: "full"`,
`listDisclosedMaterialsForOrganization` must return `[]`. That last assertion
would catch a read that exposed the file without writing a grant.

**An erased person still appears in a ranking.** In the
[erasure tests](../../packages/db/src/erase-person.integration.test.ts),
`match_rankings: the fixture seeds BOTH directions` first requires both
`person_to_job` and `job_to_person`. After
[`erasePerson`](../../packages/db/src/delete-person.ts), zero ranking rows
may reference that person. A fixture with only one direction fails before
the deletion even runs.

Search the same file for `SET NULLs the workstate`. A thread starts
`in_progress` with that person assigned. One row must survive with the same
status and a null assignee. Deleting the whole row would also fail. The test
records the keys passed to `deleteStoredObjects` and checks queued requests
to delete SMS records. It cannot tell whether either provider deleted data.

## Where did the reply go?

Use the [browser setup](../../apps/web-e2e/README.md#run-the-lanes).
Start local services with `just up` and stop any dev server on this checkout's
web port. Use a local Compose database with permission to create and drop
[disposable databases](../../apps/web-e2e/README.md#database-isolation).
The browser install downloads Chromium. For the
[fixed journey](../../apps/web-e2e/README.md#fixed-mcpui-quality-journey),
export the local `DATABASE_URL` explicitly in this shell with host
`127.0.0.1`. The runner requires that exact address. It uses synthetic accounts and scripted MCP calls without a model key.

```sh
pnpm build
pnpm --filter @matchwire/web-e2e exec playwright install chromium
pnpm --filter @matchwire/web-e2e quality:fixed
```

In [`fixedJourney`](../../apps/web-e2e/helpers/fixed-quality-journey.ts),
start at `mutual-empty-chat`. Both parties see an empty thread.

1. In `candidate-ai-to-ui`, the candidate's representative calls
   `reply_to_conversation`. The staff browser opens the thread, expands any
   folded messages and must show exactly one matching message. The expected
   sender is the candidate and the origin is `agent`.
2. In `employer-ui-to-mcp`, a staff member fills `reply-body` and submits
   the Web form. The reply must appear in that browser. The expected sender
   is the staff member and the origin is `human`.

After each step, `messages()` compares both `get_conversation` and
`get_employer_thread` with the expected sequence of bodies, senders and
origins. The two MCP views must agree on message IDs. A separate SQL query
checks the ordered bodies, senders and origins. A visible reply stored as
`agent` after the human sent it fails this check.

For the full browser suite, run `just test-e2e` with the same local setup.
It defaults to the dev server. To exercise the production bundle as CI does,
follow the [production steps](../../apps/web-e2e/README.md#run-the-lanes).
On PR revisions and manual runs, [E2E](../../.github/workflows/e2e.yml)
runs `e2e` and `fixed-quality` separately. The release PR skips `e2e` and
keeps `fixed-quality`. The latter also runs the UI helper unit tests.

## What did the exploration actually check?

The fixed journey follows the same script each time. In
[Harness tests](../../.github/workflows/harness-tests.yml), the daily
`quality-actor` and `quality-daily-ui` jobs let models choose actions over
MCP and in a browser when the start job reserves a run. They also support
manual dispatch, on `main` only: on another branch GitHub refuses the job
before its first step. These trials call Claude, require `CLAUDE_CODE_OAUTH_TOKEN`
and consume paid usage. They do not run on each PR.

To test replay without paying for exploration, use the same local database
and production build as above. The UI runner needs a separate Chromium
download. The last command below is for a saved synthetic UI record only. Replace the
path with your own. Follow the [recording rules](../rules/quality-exploration.md)
and keep credentials, raw responses and browser state out of the record.

```sh
node apps/web-e2e/node_modules/quality-playwright/cli.js install --only-shell chromium
pnpm --filter @matchwire/web-e2e quality:ui:int
pnpm --filter @matchwire/web-e2e quality:ui replay /absolute/store/ui-record.json
```

In [`real signin, all UI operations and one own reply replay in a new world`](../../apps/web-e2e/quality-tests/session.integration.ts),
the test sends a reply and checks its trimmed text. It replays every recorded
operation with a different person, thread and database. Changing the stored
message while returning the same browser observations must cause a violation.
When the test marks the last operation as sent with no observation and
unsafe to replay, the runner refuses the record before making another call. This integration test runs only
when you run `quality:ui:int` locally. No workflow runs it, so the UI helper unit tests that pass on a PR do not show that it passed.

Read the [coverage table](../../apps/backend/src/testing/README.md#coverage-by-state-and-purpose)
as examples from scripts. For an actual run, follow
[the run report](../../apps/backend/src/testing/README.md#reading-one-scheduled-run).
Compare the operation lists with [`sceneCoverage`](../../apps/backend/src/testing/quality-scene-coverage.ts).
`reached` records stages exercised. `judged` means a check returned
`passed` or `violation`. Look at the counts for each check, including
`untested`. For example, the scripted material withdrawal reaches registration
and sharing. The check on a later company read cannot establish that the
original registration worked correctly.

## Why did DevOps become a filter?

The [shipped prompt](../../packages/prompts/src/interpret-search-query.ts)
treats a bare keyword as text. In the [English case](../../packages/evals/src/golden-interpret-search-query.json)
`interpret-en-keyword-devops-no-fire`, every condition array, including
`occupationTerms`, should be empty and `residual` should be exactly `DevOps`.
A string in `occupationTerms` can fit the
[production schema](../../packages/agent/src/interpret-search-query.ts)
and still be wrong for this query.

**Check the fixture first.** After `pnpm build`, run the following without
a model key. The PR's `check-rest` job includes these Vitest tests.

```sh
pnpm --filter @matchwire/evals test
```

[`covers bare-keyword and vague-query no-fire rules in en`](../../packages/evals/src/interpret-search-query-dataset.test.ts)
checks that the case ID exists. The suite also checks fixture shape and ID
uniqueness. No model answered the query.

**Check the provider and the answer.** [The live workflow](../../.github/workflows/eval.yml)
runs nightly and on manual dispatch. Without `ANTHROPIC_API_KEY`, the `eval`
job skips both the schema probe and grading. With the key set, the commands
below make paid Anthropic calls. Grading downloads Promptfoo and covers the
entire suite. Keep the key out of the commands and the results private. See
the [evaluation setup](../../packages/evals/README.md#run).

```sh
pnpm --filter @matchwire/agent smoke:live
PROMPTFOO_FAILED_TEST_EXIT_CODE=0 pnpm --filter @matchwire/evals eval:live
pnpm --filter @matchwire/evals eval:floor
```

The [schema probe](../../packages/agent/src/run-structured-output-smoke.ts)
checks whether the provider refuses a schema, including
[`interpret_search_query`](../../packages/agent/src/structured-output-seams.ts).
A timeout gives no verdict. The probe never grades a search answer.

[Promptfoo](../../packages/evals/promptfoo/prompt.mjs) calls the shipped
`interpretSearchQueryPrompt`. The [assertions](../../packages/evals/promptfoo/tests.mjs)
check for the word and ask a model to grade the rubric. A reply that contains
`DevOps` only as an occupation can pass the word check and fail the rubric.
[The floor](../../packages/evals/src/eval-floor.ts) fails on a non-passing
result or an expected lane with no results. Check the case ID in the results
to confirm that this specific query ran.

**Check retrieval separately.** The same workflow's `retrieval-live` job
fails if `OPENAI_API_KEY` is missing. With a workspace build and an explicit
local `DATABASE_URL` for disposable test databases, the command below makes
paid OpenAI embedding requests. [`runGoldenLive`](../../packages/rag/src/testing/golden-retrieval/live-run.ts)
records retrieval scores without a minimum score. An API error can fail it.
A successful run says nothing about the answer to the prompt above.

```sh
pnpm --filter @matchwire/rag golden:live
```

## What changed on screen?

Use the [browser setup](#where-did-the-reply-go) with the dev server stopped.
[CI](../../.github/workflows/ci.yml) runs these in order in `vrt` on ordinary
PRs and pushes to `main`. The release PR and the daily schedule skip this job.
A red `vrt` fails the required `check`, so a PR cannot merge while it is red.

```sh
just test-vrt
WEB_E2E_PORT=$(node scripts/dev-ports.mjs web) pnpm --filter @matchwire/web-e2e test:axe
```

- **The button moved.** In [`confirm section @desktop`](../../apps/web-e2e/tests/vrt/styleguide.vrt.spec.ts),
  the test isolates the Confirm section and waits for fonts before capture.
  [`shootMasked`](../../apps/web-e2e/helpers/vrt-shoot.ts) calls
  `toHaveScreenshot`. Compare a failing image with the
  [light Linux baseline](../../apps/web-e2e/tests/vrt/__screenshots__/sg-confirm-desktop-light-linux.png).
  A change beyond the comparison tolerance fails. Follow the
  [baseline procedure](../../apps/web-e2e/README.md#harvest-vrt-baselines-from-ci)
  for an intended change. The picture cannot show where focus moves after Enter.
- **The button lost its accessible name.** Look for
  [`has no untracked axe findings`](../../apps/web-e2e/tests/axe/pages.axe.spec.ts).
  For example, a new `button-name` finding on a scanned page fails.
  [The comparison](../../apps/web-e2e/helpers/axe-baseline.ts) matches page,
  theme, viewport, impact, rule and target. Fix new findings. A stale entry
  also fails when the finding disappears. Remove the obsolete entry. A scan
  of the initial page can miss a control that appears only after a press.
- **Focus disappeared.** After the suites exit, start the
  [local app](README.md#start-from-a-fresh-checkout) with `just dev`.
  Open [`/styleguide`](../../apps/web/app/routes/styleguide.tsx).
  In Confirm, Tab to the first trigger (`sg-confirm-trigger`) and press Enter.
  Wait for the focus ring on Cancel. Press Escape and expect the ring back on
  the trigger. Compare [`Confirm`](../../apps/web/app/components/ui/confirm.tsx)
  with [design §12](../design/README.md#12-accessibility-requirements).
  This manual check covers that keyboard path in your browser. It cannot tell
  you what a screen reader announced.

## Which test should change?

Suppose a contributor reports a disclosure bug.

- **Reuse.** If changing the policy after mutual interest makes a private
  file appear, run the existing company-list assertion above. It already
  observes that failure.
- **Add.** Suppose a new filter in the company query leaks a file only when
  two conditions coincide. If no test fails for that combination, reproduce
  it with one PostgreSQL case and assert which file IDs the company receives.
  If a pure predicate alone fails, test that predicate directly. See
  [choosing database cases](../rules/integration-tests.md#choosing-cases-for-the-real-database).
- **Consider retirement.** Suppose a higher-level test merely repeats a
  lower-level assertion about the predicate. Read both and account for every
  claim before proposing deletion. Keep the test that connects the real
  query to PostgreSQL and the one thin end-to-end test for the flow.
  [Kind 4 and its exceptions](../rules/test-retirement.md#kinds-of-test-that-may-be-retired)
  explain why. Follow the [retirement procedure](../rules/test-retirement.md#the-procedure-that-decides-a-retirement)
  for a separate deletion-only PR with the evidence for each test.
