# @matchwire/evals

[Package map](../README.md) · [Prompts](../prompts/README.md) · [Model calls](../agent/README.md)

Output-quality evals for matchwire. Two layers (ADR-0019):

| Layer         | Tool                                 | When                               | Needs a key?              |
| ------------- | ------------------------------------ | ---------------------------------- | ------------------------- |
| Deterministic | Vitest (golden datasets, fn asserts) | every PR's `check`                 | no                        |
| Live judge    | Promptfoo                            | on `main` only, nightly or by hand | yes (`ANTHROPIC_API_KEY`) |

Each shipped-prompt lane has its own **golden dataset** (`src/golden-*.json`),
the single source of truth its Promptfoo cases derive from. The graded prompt is
imported from `@matchwire/prompts`, so the gate never drifts from what ships —
**eval target = shipped prompt**. Every lane maps to a prompt
production code calls, and `promptfoo/prompt.mjs` throws on an unknown
`vars.task`. To iterate on a shipped prompt, run the Promptfoo gate locally
over the same cases.

Generation goes through [`promptfoo/generate.mjs`](promptfoo/generate.mjs),
which calls the `fast`-role model the way the product does: `generateObject`
with the registered schema for a lane named in `STRUCTURED_OUTPUT_SEAMS`
(`@matchwire/agent`), `generateText` for the others. `MW_MODEL_FAST` therefore
swaps the model under test. A generation that fails is recorded as
`generation failed (<word>)`.
A shell that a coding agent opened may carry `ANTHROPIC_BASE_URL` without the
`/v1` path; unset it first, or every generation fails with `provider_404`.

## Run

```bash
pnpm build                              # build workspace deps first
export ANTHROPIC_API_KEY=sk-ant-...

pnpm --filter @matchwire/evals eval:ci  # Promptfoo gate (pinned via dlx)

pnpm --filter @matchwire/evals test     # dataset and assert unit tests (no key)
```

CI runs the Promptfoo gate in [`.github/workflows/eval.yml`](../../.github/workflows/eval.yml)
on `main` only, nightly or started by hand. Its keys are secrets of the
`llm-eval` environment, which refuses a run on any other branch. To judge a
changed lane before its PR merges, run `eval:ci` as above with your own key.
After the merge you may start the workflow on `main`:
`gh workflow run eval.yml --ref main`.
Deterministic dataset and assert tests run on every PR through the ordinary test suite.
It is a **soft gate**: without the `ANTHROPIC_API_KEY` secret the job skips
rather than fails (matching ADR-0007). Thresholds live per-case in
[`promptfoo/tests.mjs`](promptfoo/tests.mjs). Every run judges every lane the
same way (ADR-0019): `eval:floor` exits non-zero when any case does not pass its
rubric, and when any lane `promptfoo/tests.mjs` builds cases for has no results
at all. Aggregate and per-lane Promptfoo pass rates are written to Langfuse
only on runs on `main`, including a failed floor; absent Langfuse keys
skip reporting. Missing or malformed Promptfoo results produce a warning and no
scores, and write-back failures remain non-fatal. There is no negotiation
simulation entrypoint or score source (ADR-0046).

Every non-passing case is printed with its failed assert and the grader's
reason, in the log and again in the case's `::error::` annotation (one line, at
most 4,000 characters, safe as a workflow command whatever the grader wrote). A
lane without results leads those annotations. A failed case's log line cannot
become a command either: control characters are printed as spaces, `##[` as
`## [`, and it never opens with `::`. A case whose grader returned no verdict
(Promptfoo's `graderError` mark on every failed assert) is reported as not
graded, with the grader's completion and reasoning token counts when the
results record them; it fails the floor like any other case. The run uploads
`promptfoo-results.json` as the `promptfoo-results` artifact (14 days).
`eval:floor` applies the provider rename below to each row it reports, so a
results file that did not come through `eval:live` reports a refused call the
same way.

The nightly starts Promptfoo through `eval:live`, which runs `eval:ci` with
Promptfoo's own output withheld from the job log and renames every sentence a
provider answered a refused call with to `provider call failed (<word>)` in
`promptfoo-results.json` (`provider_<status>` or `provider_error`; ADR-0019).
A timeout, an exception from our own prompt or assert code and a grader reply
Promptfoo could not parse are not a provider's sentence and stay as they are.
Its summary prints Promptfoo's exit code, the number of lines withheld, the
case counts and the count per word, which covers grading; a failed generation
is in the errored count and in the floor's report. `eval:ci` on its own prints
as Promptfoo does and keeps the provider's wording for a refused grading call,
so run it locally to read why Promptfoo itself failed. A PR that moves the `promptfoo@` pin in
`eval:ci` re-measures both against a local endpoint that refuses every call:
the rename finds a provider sentence only where Promptfoo marks it.

To read a local run the way the nightly does:

```bash
PROMPTFOO_FAILED_TEST_EXIT_CODE=0 pnpm --filter @matchwire/evals eval:live
pnpm --filter @matchwire/evals eval:floor
```

## Nightly quality intake

From the repository root, with `gh` authenticated for Actions read access:

```bash
pnpm --filter @matchwire/evals exec tsx src/quality-signals.ts
pnpm --filter @matchwire/evals exec tsx src/quality-signals.ts --run <run-id>
```

The read-only collector lists 30 days of default-branch scheduled `eval.yml` and scheduled/manually dispatched `harness-tests.yml` runs on every call and reads every attempt of a listed run at least once. The harness's actual `Quality daily MCP` and `Quality daily UI` jobs enter normal collection from one authenticated `Quality daily start`; legacy single-MCP starts remain readable. Proof modes and recovery-only dispatches are excluded. It saves a versioned summary/checkpoint with required measurements, freshness, incomplete ranges and pending occurrence keys, without retaining logs or calling an LLM. Pass `--checkpoint <previous-summary.json>` to resume: a settled `eval.yml` entry whose listing row is unchanged is not reread, and an entry that is not settled is reread, by ID once its run has left the window (`src/quality-incremental.ts` below defines settled). `--output` defaults to `quality-summary.json`. Missing or invalid checkpoints select a full-window rescan and same-key reconciliation.

The same CLI used to read repaired PR failures, and two jobs, "Quality CI learning
daily" and the manual "Quality CI learning", asked a model for harness learnings from
them. The daily one had finished 26 judgments and accepted none, so the maintainer
decided on 2026-12-14 to remove the mechanism; ADR-0223 says how to restore it.

Resuming re-reads nonterminal snapshots and snapshots whose full job set differs
from the current authenticated publications, even for an older attempt. A
metadata-only change preserves a verified manifest only after current binding
and original inventory reconciliation; an incomplete refresh keeps evidence
and receipts pending.
Its three measurements are structured-output contract smoke, Promptfoo live eval
and golden retrieval with real embeddings. A missing, renamed or
skipped measurement is unmeasured even when the job succeeds. Exit 0 means retrieval
succeeded, not that tests passed; exit 1 reports incomplete collection or restoration, and exit 2
has no usable snapshot. A failed or cancelled `eval.yml` run that nothing names as evidence
stays pending it in the checkpoint and leaves the exit code 0; a run still in progress, a
snapshot or metadata still to be read, or evidence that a receipt, reference or
acknowledgement names makes it 1. `--run` also accepts a default-branch manual `eval.yml`
verification run. E2E, mutation and stateful workflow runs are not intake sources;
their explicit run IDs are rejected. See
[ADR-0223](../../docs/decisions/0223-nightly-failures-enter-a-bounded-local-quality-sweep-and-the-existing-issue-loop.md).

Run `just main-sync` before the collector; when it exits non-zero, report its
reason and run no instrument on that checkout. In the summary, `eligible` lists
the keys that still wait for the writer, `changed` lists the keys whose details
are new in this call, and `redelivered` lists the eligible keys that did not
change, which nobody has acknowledged yet. `MEASUREMENTS` in
`src/quality-snapshot.ts` names the steps that each measurement requires:
change an entry in the pull request that renames its workflow step, or the
measurement reads as unmeasured. A key from before the repository joined it
(`quality:<workflow>:<run>:<attempt>`) is matched against existing bugs by the
linked run's verified repository and root cause before anything is filed, and
the existing issue is kept.

A maintainer can run
[sweep-quality-issues](../../harness/.apm/skills/sweep-quality-issues/SKILL.md)
by hand. To work entirely on GitHub, supply the exact URL of the
`quality-bug` label or an issue with that label. To include harness work,
pass the `quality-harness` label URL from the same repository to
`--harness-scope`. The [GitHub helpers](#github-scope-and-lifecycle-helpers)
read the scope and track the repair. Ready urgent bugs come first. After
that, the sweep alternates between eligible bug and harness issues.

By default the sweep diagnoses up to three new signals and starts one
repair. Bug and harness repairs share a limit of two starts per local day.
Resume owned work first. An interrupted draft consumes its start, but
resuming it costs no additional start. Keep operational evidence private.
Selector exploration directories cannot serve as intake inputs.
The backend's [accepted-v1 regression](../../apps/backend/src/testing/README.md#local-artifact-intake-and-regression-cases)
retains complete-original replay. GitHub repair verification accepts
synthetic MCP v2 discovery records. Installing the procedure schedules
nothing.

`@matchwire/evals/quality-sweep-admission` exports `readQualitySweepAllowance`,
the only entry point to the start allowance. Pass the unit to start, every scope
URL, the starts retained locally, the account ID that posts start comments, the
clock in epoch milliseconds, the IANA zone and the remaining invocation limit.
It reads GitHub and writes nothing. It returns `ready` with the remaining
starts, date and effective zone, or `pending` with a reason. It holds the start
in these cases:

- Another open issue in a current or earlier scope is in progress or has
  `verification-pending`.
- An issue that was started before is neither finished nor declined. Finished
  means closed as completed without `verification-pending`. Declined means that a person with
  write access closed it as not planned or duplicate, and no pull request from
  its branch is open.
- The local starts and the start comments of the last two days differ. Post
  each start with `qualitySweepStartComment` so that they can be compared.
- Any part of this state cannot be read.

The caller cannot declare its own work finished. `prepareGitHubReservation`
also reads GitHub and refuses a quality issue while another one is unfinished.
Each start carries `startId`, the canonical `unit`, its `kind` (`bug` or
`harness`), the resolved `scopes`, the ISO `startedAt`, `localDate` and
`timeZone`, all read from native observations.

On GitHub, publish only the start ID, canonical issue key and URL, kind,
public scope URLs, start time and the effective local date and time zone.
Keep the operation record, private scopes, reservation recovery files and
write intents outside Git and off the issue. Read back the start before
dispatching work. Run one sweep at a time because start
accounting cannot coordinate simultaneous terminals.
A new local day never permits a parallel unit, because the helper returns
`pending` while owned work is unresolved. The daily cap binds this
procedure's starts only; an ordinary loop keeps its own `--max-units`.
Selection and harness learning need no release configuration; product findings
use the explicitly configured writer destination.

### Requirements, permissions and stopping

The daily run and the repair sweep are separate. Neither needs another
tracker or a private repository.

| Part                         | Runs on                                                                          | Starts                                              | Needs                                                                                                                                                                                                                        |
| ---------------------------- | -------------------------------------------------------------------------------- | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Daily exploration and filing | GitHub Actions, [`harness-tests.yml`](../../.github/workflows/harness-tests.yml) | Daily at 10:17 UTC, or by manual dispatch on `main` | `CLAUDE_CODE_OAUTH_TOKEN` in the `claude` environment, which admits `main` only. To file issues, also an existing release and the repository variable [`MW_QUALITY_GITHUB_CONFIG`](../../apps/backend/src/testing/README.md) |
| Repair sweep                 | Your own machine                                                                 | By hand only                                        | Claude Code signed in to your account, `gh`, `git`, the [development setup](../../docs/development/README.md) and a local PostgreSQL for the replay                                                                          |

Both consume the usage of a Claude subscription. They never switch to API billing,
even when the quota runs out.

The writer job gets its GitHub permissions from the workflow: Contents, Issues
and Pull requests write, and Actions read. The account that you use for the
sweep needs these permissions on the repository:

- Issues write, for labels, comments and closing the issue.
- Contents write, for the reservation branch and the originals in the release.
- Pull requests write, for the repair.
- Actions read, for the daily evidence.

The sweep needs no permission to change rulesets, secrets or workflows. A merge
still needs the required checks and the review.

To stop the daily run, disable the workflow. This also blocks its manual
dispatch. A run in progress continues until you cancel it:

```sh
gh workflow disable harness-tests.yml --repo <owner/repo>
gh run list --workflow harness-tests.yml --repo <owner/repo>
gh run cancel <run-id> --repo <owner/repo>
```

Removing only `MW_QUALITY_GITHUB_CONFIG` stops the filing, not the exploration.
The writer job then ends red.

To stop a sweep, end its Claude Code session. Keep the private recovery files.
The next sweep resumes the same reservation from them. To keep an issue out of
new repairs, add the `held` label.

## When to add Python (DeepEval)

Deferred. Adopt DeepEval (Python) only when we need RAG/ML metrics that the
TypeScript layers lack — e.g. faithfulness/groundedness against retrieved context — sampled from
production traces. Until then everything stays TypeScript. See ADR-0019.

`src/golden-actor-quality.json` contains safe provider-stream boundary cases for
the independent MCP actor. Backend's `quality-actor-process.test.ts` runs them
through real controlled child processes: offered tools, inherited/internal tools,
provider tools and model fallback, unknown containers and missing response identities. Live OAuth
exploration remains a separate Harness tests measurement; these goldens
do not judge whether parties agree.

`src/quality-incremental.ts` provides the versioned incremental collection API:
the 30-day run listing is re-enumerated on each call, and incomplete scans and
unacknowledged problem inputs survive in its checkpoint. Outside
`harness-tests.yml` an entry is settled while its saved snapshot is complete,
nothing is pending but the evidence or writer it waits for, and a success is
pending nothing unless it holds evidence. A settled entry is carried unread while its listing row names
the same commit, event and, for the latest attempt, update time; an older attempt
is frozen. Once its run leaves the window it is kept as saved and no longer read
by ID. A settled entry that no receipt, reference or acknowledgement names as
evidence keeps its pending evidence, inside the window or outside it, without making
the collection incomplete. An entry that is not settled is reread wherever its run is. Healthy measured evals require no writer; every actor trial stays
writer pending until a complete manifest is retrieved. A writer receipt must
include the same occurrence key and a durable evidence reference; it does not
replace the issue as the authority for repair state. Checkpoint and GitHub metadata
strings use the shared schema tiers (ADR-0153); oversized values fail validation
instead of truncating identities or evidence references.

The artifact boundary accepts a single versioned JSON envelope uploaded with
`actions/upload-artifact`'s `archive: false`. The filename includes the run,
attempt and numeric job ID. REST metadata and a trusted producer's separate
artifact ID/digest receipt bind the download to its source; a body manifest alone
is insufficient. Downloads use an owned staging directory, an 8MiB byte ceiling,
digest validation and atomic promotion. ZIP archives are rejected without
extraction. An eval run publishes no receipt: its entry stays pending evidence,
its run's artifacts are not listed until a receipt, a saved reference or an
acknowledgement names one, and its measured results are retained. Missing
evidence prevents writer confirmation.

Use `--evidence <receipts.json>` for trusted producer artifact receipts and
`--restore <receipt.json>` for a checkpoint producer receipt. These receipts hold
`id`, `digest` (`sha256:...`), `kind`, and `source` (repo, branch, workflow, runId,
attempt, numeric jobId, sha). They must come from producer outputs, independently
of the payload. Normal daily collection receives the current producer's fixed
job outputs directly and rediscovers earlier receipts from the authenticated
fixed receipt step's job log. Both paths validate the same run/attempt/job/SHA
binding; artifact listings cannot create receipts. A partial rerun can copy an older
job. The reader authenticates its original metadata and log before returning the
unchanged receipt. Copy aliases create neither trials nor diagnostic starts;
unproven copies and new evidence still remain pending. An older checkpoint may still hold an authenticated
job-to-receipt mapping on an entry. The collector preserves that mapping
and writes no new one. Identical
source/ID/digest receipts produce one inventory; contradictory identities fail
before checkpoint replacement.
Completed non-skipped publishers with empty listed steps share a fully authenticated,
nonempty direct native job response across passes of one invocation, including copy
origins. Failed or incomplete reads are retried, never cached as absence. Each
consumer revalidates the binding. Identity, terminal state
and timestamps must agree; only steps are enriched. Unresolved metadata remains
unavailable, preventing acknowledgement and current-day diagnosis admission or
resume from an earlier lower-consumption start. Existing log and artifact
authentication still apply. A completed `failure` or `cancelled` publisher with no
steps owes no receipt only when the caller's proof says it never ran; the reader
consults that proof for both conclusions and defers its inverted-interval refusal
until the proof has answered. The backend's daily history reader passes a proof
that accepts every such job, because a job without steps published nothing.
Same-job receipts contradict exemption; a cancelled diagnosis start is
contradicted only by a diagnosis that ran a step, published or could not itself
be proven; siblings remain independently authenticated. Without a proof the
metadata stays unavailable, and the refusal names the job (id, listed conclusion
and `empty-steps`, `job-binding` or `job-read`) in the transport's first failure.
Flat explicit receipts alone never authorize alias removal.
The daily run of `harness-tests.yml` has its own reader, selection and writer handoff in
the backend (ADR-0223, ADR-0224, `apps/backend/src/testing/README.md`), and no workflow
starts this collector for it. Diagnosis results do not acknowledge collector work.
`--receipts <writer-receipts.json>` requires same-key `processed`
and `durableEvidence` references backed by a retrieved complete outcome manifest
and its trusted inventory. The scoped writer verifies complete originals on the
owner before confirmation.
Unconfirmed evidence stays pending; the collector does not create issues.

The collector reports an attempt whose originals GitHub will never show again on its own `originalLost` row: `unproduced` when its finished run's producers all ended and the complete artifact listing holds no evidence of it that a receipt names. Its pending evidence stays as the record, and no read can repair it, so the loss never makes the observation partial. An entry outside `harness-tests.yml` that no receipt, reference or acknowledgement names as evidence waits the same way: its pending evidence stays as the record, its `pending` row on the terminal line names its workflow, and it does not make the collection incomplete, because no read of this collector can fetch what nothing names. A snapshot, metadata or run still to be read does, and so does evidence that something names; the terminal line lists those entries as `blocking`. A finished run that never created a job row (cancelled while waiting for a runner) is a nonproducer attempt like one without a daily job, and a saved row of it records that with nothing left to wait for.

Local collection storage has two explicit byte limits: `--max-document-bytes`
(default 8388608) covers JSON input, checkpoint output and downloads with the
same UTF-8 byte boundary; it can be lowered but cannot exceed the transport's
8MiB ceiling. `--max-store-bytes` (default 67108864) bounds retained files in
`--directory`. The initial 64MiB choice allows eight maximum-size documents;
it is an operating limit, not a size inferred from the small verification runs.
Use one dedicated directory and output checkpoint per collector seat. Unknown
files and abandoned staging count toward the limit and are never auto-deleted.
The existing serial driver owns that directory; concurrent calls sharing one
store are unsupported. Actions runs use separate runner-local directories, so
they do not share the store. No persistent collector lock can block restart.
Symlinks are rejected.

After both writer references are confirmed, the collector rechecks each local
copy's ID, digest and source and deletes only that owned copy. It keeps the
checkpoint reference until deletion succeeds, including beyond the 30-day
metadata window. Unconfirmed or shared evidence is not deleted. Normal
acknowledged work therefore releases its local copies; missing acknowledgement,
foreign files or interrupted cleanup can instead saturate storage. Expired hosted
evidence remains pending with its local bytes preserved; a cached copy is reused
only before its recorded expiry. Restored checkpoint downloads use a private
temporary directory that is removed after restoration, even on failure.

Capacity failure reports incomplete collection and stops the attempted write;
the previous checkpoint and unconfirmed files remain intact. Oversized existing
checkpoints do not silently trigger a rescan. Pending job/measurement details
are preserved because they may be the only captured legacy evidence. The limit
is on retained artifact bytes: atomic replacement can additionally stage one
8MiB document, and checkpoint save/restore each needs space for one temporary
document outside the retained store. This is not a whole-disk quota. A failure
after download but before checkpoint save can retain a verified copy without a
new checkpoint reference; the original producer receipt can recover it, and it
still counts against the store limit. No extra index, queue or GC daemon exists.

Rechecking a confirmed outcome receipt can also stop on a request/time budget or
unavailable metadata/download. That incomplete verification leaves the previous
checkpoint intact; it does not revoke confirmation or redeliver work. A retrieved
digest/source/schema mismatch still invalidates the receipt and requires the writer.
Invalidation requires an explicit contradiction proven by completed reads. Missing,
changing, duplicate or malformed page sets and truncated downloads remain incomplete;
an unclassified read failure cannot revoke confirmation.

These limits do not cap GitHub's account-wide artifact storage. Hosted usage
also depends on save frequency, actual artifact size and retention days. This
daily producer runs once per JST day; a dispatch may save
additional documents. Measure actual uploaded bytes and retention separately
from local storage before changing that frequency. The output summary/checkpoint is included in the retention reservation,
even when its output path is outside the owned directory.

Retirement first persists the writer confirmation with all evidence references,
then deletes verified copies, then saves cleanup results. A capacity failure
before that first save cannot delete evidence. New source receipts are checked
before using a cache and merged with prior unconfirmed references.

## Recorded evidence admission

The backend admission boundary reads v2 records separately from accepted-v1 cases.
`admitCollected` invokes the existing artifact retriever before trusting provenance.
Its producer payload is `{version: 1, run: {id, name}, job: {id, name}, record}`:
numeric IDs match the verified source, names match the logical record, and both
discovery revisions and attempt match the verified run. Older records without
this explicit binding remain replayable locally but cannot claim GitHub provenance.
`admitLocal` has a distinct local origin and requires an original discovery record.

Claims are checked against requested check IDs and independently supported oracles;
unknown operations and unsupported claims cannot authorize a bug. Returned replay
evidence must preserve the original actions and identity. A partial prefix or
cleanup failure cannot prove a repair. The record remains bounded at 256KiB within
the collector's existing document/store limits. `@matchwire/evals/quality-artifacts`
and `quality-storage` expose those existing boundaries as development-only source
subpaths; backend production entrypoints do not import them. No tracker writes or
processed receipts are emitted by admission.

The artifact reader exposes its existing metadata authentication separately so a caller can prove that a body request is necessary before overlapping network waits. Retrieval repeats that validation through the same `Get` observation and retains digest, byte count, envelope and store checks. An optional download release hook returns a consumed body in `finally`. The receipt reader likewise accepts a minimal owned-body handoff alongside its default `Response`; it releases raw ownership after decoding, before dependent copy-origin reads, including when no observation cache is supplied. Default callers remain serial. An opt-in invocation observation may share a repository ID and a completely enumerated run-artifact list; incomplete lists and malformed metadata never enter that observation, and fresh jobs/source/listing barriers remain separate.

Backend `quality:diagnose` reuses these storage functions for immutable originals,
safe replay outputs and versioned diagnoses. `saveBytes` shares the same atomic
promotion as `saveJson`, preserving the producer's exact digest. The caller owns
the evidence directory and reserves the existing aggregate capacity before each
write; no separate store, collector checkpoint or processed receipt is introduced.

## Scoped quality writer

`TrackerQualityWriter` runs the `inspect/run/recover` driver through a typed
`WriterPort`. The binding owns scope and native snapshot validation, its progress
codec, backend-qualified operation identity and the verified-original result.
The port explicitly distinguishes fresh intent, saved intent and destination-only
reads; completion carries that operation’s effective scope.
Preparation, transfer, publication and unknown-response reconciliation remain
in the driver.

`GitHubQualityWriter` is the binding in use: `quality-github-writer.ts` owns the
scope, Issue and comment enumeration, native writes and progress codec, and
`quality-github-transport.ts` holds the token, which reaches no replay child. A
connection that stops an owner search before a write gives the trial the pending
reason `owner-search-unavailable:` followed by its own `github-<code>`. The published
checkpoint holds it; the public job log counts it under `other`. An in-memory
binding in the contract tests proves the seam itself.

The writer resolves the configured repository and its `quality-bug` label or Issue.
It queues writes serially within the existing scope owner; this is not a
lock against separately activated local/CI writers. It enumerates scoped Issues
and comments before writing, preserving existing ownership. Explicit safe cause
identity and rationale come from diagnosis, never from an exploration record or
from the broad revision-reuse paths. A confirmed cause can own several occurrences;
ambiguous owners stay pending.

Before create/comment/finalize, the owned evidence directory records the exact
intent and an unknown outcome. A lost response is reconciled across all available
pages before another mutation. No observed match after an unknown response does
not authorize resending. Only known remaining operations resume. Final comments
are followed by field and known-opposite-relation reads; foreign changes or missing
reads stay pending without a snapshot rollback. This verifies observed relations,
not an enumeration guarantee the native server does not provide.

`recover` binds an admitted occurrence and exact original bytes to the saved
backend/scope/operation and source SHA, then verifies attempted effects with native
reads only. Missing, stale, incomplete or repaired diagnoses still permit these
reads; unexecuted steps remain pending. A current complete bug finding with the
same cause identity, contract and path permits `run` to continue unexecuted steps
using the saved finding and report verbatim. Diagnosis stays separate:
historical completion alone cannot acknowledge a trial, a diagnosis the writer's
own run published (same run number, any attempt) is settled at the revision it
read while main still holds that revision, another run's — or any diagnosis read
outside Actions — only while fetched main equals it in the two contract documents
and in every path outside documentation, and a current nonbug
outcome has no owner and requires all historical writer obligations settled.
An outcome the writer job already published for the same original is carried into
later runs without a new diagnosis; `recover` still runs for that trial first.

Original bytes use the diagnosis's existing occurrence/digest filename. Native
upload to the configured release, asset lookup and bounded download
must verify the original digest before completion. Checkpoints keep stable
asset references, never download URLs. Failed upload/lookup/digest checks
retain the original and progress. No existing owner receives a state/assignee/parent
update. A caller that has only an in-flight standalone PR posts one recoverable
minimal report to that PR and keeps it pending until the complete reproduction
is retained on its Issue or in a committed regression case. It does not create
a competing Todo or treat the comment as durable original evidence.

`outcomeManifest` requires a separately trusted complete producer inventory for
all jobs/trials and the entire collected evidence set. A single-record producer
is not a completeness declaration. Its strict outcomes include actual replay
SHAs, bounded dispositions and, for bugs, the owner and its verified original reference.
Nonbug summaries contain digests and dispositions without their full original
payloads. `manifestReceipt` retrieves the raw checkpoint artifact by its trusted
ID/digest/source, verifies the inventory and returns the collector's same-key
references. `collectAndSave` verifies this proof again, including after restore;
plain reference strings no longer authorize retirement. New evidence invalidates
an old receipt. Only the collector deletes verified local originals after saving
the confirmed checkpoint.

The existing 8MiB document and 64MiB retained-directory bounds also count writer
progress, manifests, exact originals and unknown files. The collector reserves
space for its summary even when the output is outside that directory. Atomic
staging and historical checkout/dependency/DB storage remain additional disk use.
Original artifacts retain seven days; outcome/checkpoint summaries retain 30 days.
This does not extend nonbug originals to 30 days or impose a GitHub account quota.

### Daily schedule health and recovery

The existing Harness tests workflow runs independent MCP and UI exploration at 19:17JST (10:17UTC).
Its harness tests run only on manual dispatch, never on a schedule; on a PR the `harness` job of `ci.yml` runs them. The collector's `schedule-freshness`
signal uses the original creation time of the latest first-attempt scheduled MCP
run and is stale after 36 hours. `schedule-missing`, `schedule-unknown`, and the
workflow's disabled state are operational signals; a recent manual dispatch or
rerun cannot clear them. Failed or incomplete metadata reads retain pending work.

Public repositories can have schedules disabled after 60 days without activity.
No scheduled job checks for this. Run the collector or inspect the workflow state
yourself. After confirming an inactivity shutdown, run:

```sh
gh workflow enable harness-tests.yml --repo matchwire/matchwire
gh workflow run harness-tests.yml --repo matchwire/matchwire --ref main -f mode=quality-daily
```

Read back the workflow state and the dispatched run's jobs/receipts. A successful
manual recovery is not proof that the next scheduled run occurred. GitHub can
delay scheduled jobs. No separate scheduler detects a missing run, and no fake
commits are needed.

Daily admission enumerates all available history from the Unix epoch through its
observation second, using the same inclusive-second interval reader as incremental
collection's 30-day window. The reader splits before the 1,000-result listing cap
and rejects inconsistent counts, sources or IDs. Admission classifies the available
attempt-1 jobs and persists partial progress; an attempt 1 that never created a job
is not daily once that attempt has finished (its run completed or moved on to a
later attempt), and unknown while it has not. An incomplete listing blocks a start.
A missing run also blocks a start unless an authenticated checkpoint from a
complete listing proves that a finished manual run ran recovery without a daily start. Its
first attempt must have finished every job, skipped its sole daily start,
run exactly one recovery to success or failure and run no other daily job.
Diagnosis uses a separate allowance. A malformed authenticated admission stops restoration.
Admission keeps the missing ID with its source, run and jobs. It checks them
again on each restore and reads the first attempt afresh if the run returns.
For a checkpoint with only the missing ID, admission reads earlier checkpoints
newest first within the same request, time and storage limits. It uses only
the first evidence for that ID and keeps the newest progress and reservations.
Unresolved or contradictory evidence blocks the JST reservation calculation. Repeated runs on one day do not renew
that day's start. The purposes live in one catalog, `src/quality-purposes.ts`
(the `quality-purposes` export): each row names its producer, the world variant
it starts from, its parties, the repository files that bear on it and the stages
it reaches, and a test reddens a listed file that is not in the tree. A row also
states its `cadence`, `daily` or `weekly`: `PURPOSE_CATALOG` holds every row —
what a reservation, the `explored` map and a record may name —
`QUALITY_PURPOSES` holds the daily ones, which every start chooses among, and
`weeklyPurposes` a producer's weekly ones. The same
module is the home of the starting-state vocabulary: `WORLD_VARIANT_VERSIONS`
names each state with the one fixture version that builds it, and
`QUALITY_STAGES` names every stage a party world speaks of: the ones a purpose
reaches and the ones a seeded world leaves untested. The paired
reservation is `version: 3`: each producer's row names a purpose from that
producer's catalog rows and why. The start payload also carries `explored`, each
purpose's last reservation (commit, JST day, run), beside the admission: a true
start stamps the purposes it reserved, any other start hands the restored map on,
and a restored payload from before the map existed is seeded from its own version
1 or 2 reservation. "Explored" here means reserved: the start cannot know whether
the producer finished.

A start that reserves chooses each producer's purpose from that map
(`selectPurpose`). A producer's weekly turn comes first: when it has weekly rows
and the map holds no reservation of any of them within the
`WEEKLY_INTERVAL_DAYS` (7) JST days before the start's own day, the start reserves
one weekly row for that producer's trial, chosen among the weekly rows by the
rule below; a start with no restored map, a rerun and a second run of the day
never take the turn. Off the turn, a producer with one daily purpose always gets
it (`sole-purpose`). A
purpose the map does not hold goes first on either kind of day, in catalog order
(`unexplored`). Otherwise a `least-recently-explored` day takes the purpose
reserved longest ago (`least-recently-explored`; the smaller run, then catalog
order, breaks a tie), and a `recently-changed` day takes the purpose reserved
longest ago among those whose catalog files differ between the tree of their last
reservation and the current one (`changed-since-explored`), or the purpose reserved
longest ago when none differs (`no-change`). The difference is read as whole
trees (`git/trees/<sha>?recursive=1`), for each producer one request per distinct
commit plus the current one, through the start's own request and time bound, and only on a
`recently-changed` day for a producer whose purposes of that turn are all in the map. A read
that fails, a truncated listing, a commit that is gone or a spent bound is never
read as a change: the choice falls to the purpose reserved longest ago
(`changes-unreadable`) and the start stays complete. When no earlier start payload
could be restored, and on a rerun or a second run of the day, the count of distinct
earlier JST days rotates the purposes in catalog order (`day-rotation`). With two
UI purposes the same one can therefore be reserved on consecutive days. Nothing
outside the run rows, the map and the trees enters the choice. An independently authenticated admission
receipt allows unchanged terminal classifications to be reused after every run's
metadata is reread. The backend start command shares 200 requests and 120 seconds
across binding, listing, restoration and classification, including downloads and
redirects. Exhausting the bound exits nonzero and may publish a bounded checkpoint
without a start selection; partial progress never grants actor authority.

The normal main writer takes its destination only from the repository variable
`MW_QUALITY_GITHUB_CONFIG`. When it is unset the writer job ends red with
`writer-config-required`; it never falls through to fixture settings. The daily scope is `main` alone; a run on any other branch is refused.
Writer credentials stay in the writer
job; the actor and diagnosis jobs do not receive them.

## Candidate UI golden cases

The `quality-ui-golden` export validates `golden-quality-ui.json`: the normal
candidate purpose consumed by the UI actor and the unavailable-send case consumed
by its real-browser fault integration. The latter requires zero delivered
messages when the UI POST fails. These cases do not substitute for the first
natural actor run and full fresh-world UI replay; that manual lane lives in
`apps/web-e2e`. Normal daily UI records use the shared collector and preserve their own family.

## GitHub scope and lifecycle helpers

`@matchwire/evals/quality-github-scope` exports `scopeFromUrl`,
`resolveReadScope` and `readScopeCandidates`. Supply an exact GitHub label or
Issue URL, `connectGitHub` transport, a callback returning actual unit-activity
and optional held canonical keys. It returns native scope, ranked candidates
with reasons and selected key/URL (or null), after complete native repository,
label, Issue and dependency reads. Failed reads reject, never imply no blockers.
The manual sweep selects GitHub work here. It checks the shared start
allowance, confirms a reservation in the same repository and records
the start on the issue before work begins. Resume the same reservation
after an interrupted write.
Reading a candidate alone consumes no start. Do not pass GitHub URLs to
`next` or `loop-issues`.

`readScopeReadiness(transport, boundScope, heldSet)` returns native observations
without an activity callback: candidate key/ref/URL, native state/reason,
dependencies, lifecycle/holds/human tier and Todo-only selection eligibility.
The lifecycle comes from the category of the issue status, the
`verification-pending` label and the closing reason.
`prepareGitHubLifecycle` and `advanceGitHubLifecycle` change a
status and workflow labels one step at a time for callers with evidence of ownership. After the fixing PR
merges, use the [replay procedure](../../apps/backend/src/testing/README.md#v2-free-synthetic-recording-and-replay)
with the verified merge SHA and every original asset. For a harness repair,
bind the originals to the single issue. A harness label alone cannot
identify a replay destination. Without that binding, keep verification
pending. The replay helper
returns evidence to the sweep. It cannot close an issue. If the record
format is unsupported, any original is missing or a check is incomplete,
leave verification pending.

## Public GitHub reports

The `quality-github-writer` export includes `GitHubPublicIntake` for confirmed
synthetic reproductions. It works independently of the release asset writer.
The caller supplies a transport, a binding and a durable directory. Use
one serialized instance per repository. Keep the directory across restarts.
This entry point does not start a scheduled job or a repair.

Bind the repository and its numeric ID, the exact `quality-bug` label and ID
in `scope`, and the dedicated publisher's native `writerId`. Use a separate
binding for `quality-harness` when enabled. Provide a trusted
`classify(ref, cause)` function that reads the maintainer's reproduction
decision for that native issue, identity, contract and path. Return
`same`, `distinct` or `uncertain`. A missing decision is uncertain.
The caller must never take a decision or approval from an issue body.

Only a trusted diagnosis of a daily MCP, UI or real API trial may submit
a confirmed case. Review the exact synthetic projection independently.
Pass `submit(report, approvedDigest, attachment?)` the SHA-256 digest
(with the `sha256:` prefix) of the UTF-8 JSON serialization of
`publicReportSchema.parse(report)` from that review. Use identifiers for
steps and the fixture, concise descriptions for expected and actual
results, and `unknown` for unmeasured usage. An attachment must match
those exact bytes. Only the projection appears on GitHub.

Keep private evidence in the private reporting process when the result
is `private`. A `pending` result requires another read or maintainer
triage. Resolve an outstanding write before sending another occurrence.
A `complete` result names the existing or newly created issue that tracks
the repair. It makes no claim about verification.

## GitHub quality writer binding

`@matchwire/evals/quality-github-writer` exports `connectGitHub` and
`GitHubQualityWriter`, an `inspect/run/recover` binding of the same reconciliation driver.
Its completion and strict Outcome branch retain each saved operation scope,
Issue identity and exact release-asset reference. The pure
key parser/formatter and native Issue predicate live in this package's
`quality-github-identity.ts`; `@matchwire/harness` keeps its own copy for the
local activity instrument, and the two suites pin the same wire format by
spelling rather than sharing an import (a product package never depends on the
harness, ADR-0250); writer schemas and fault behavior
remain at the writer boundary. A manifest rejects mixed
destinations, foreign original references and mismatched operation identities;
retained operations that name a `todo` label may share a configured destination
with newer ones.
Configure the exact repository name and native ID, an explicit `quality-bug`
label identity, or one native Issue
ID/number, plus an existing same-repository release ID. Single-Issue scope
cannot create. A new issue gets exactly the scope label and the Todo status.
GitHub ignores a status that the token may not set, so the writer reads it back
and stays pending if it differs. Retained operations keep their scope and hash.
Existing owners keep their labels and status.
Original asset names remain destination-bound across both generations; completed
storage never marks a repair verified. The binding never creates releases or tags. It requires Issues
write and Contents read/write; artifact consumers additionally need Actions
read. Missing access, incomplete pages and unresolved writes stay pending.
The bounded reader follows native next links within the verified repository
name/ID and exact collection, preserving filters and opaque Issue cursors.
No next link is terminal even at 100 rows; 100 requests, row identity and byte
limits still apply. A repaired runner can restore unchanged producer inventory
and progress; the new publication authenticates its own run separately.
The CLI carries
all known inventory progress and verified native asset metadata in its existing
bounded checkpoint; the configured Actions caller can authenticate scope-wide
history through native workflow/run/attempt/job/publication identities. A current
predecessor retains verified older coverage without extending artifact retention.
Unknown or incomplete history preserves protections and never authorizes cleanup.
The CLI binds the optional retention view to that authenticated history. Explicit retirement records whole-manifest collector acceptance and fresh native bytes; only a later authenticated publication releases protection. Reselection and new current/pending references restore protection. Local DELETE intent precedes mutation, while remote publication remains a later workflow step: an unpublished attempt can permanently block cleanup. The real-service response-loss proof remains separate work.

Originals are exact release-asset bytes, limited to 8MiB each and 64MiB across
all assets in the configured container, including foreign/starter assets. Every
completion downloads and hashes the complete original. Asset names bind scope,
owner and digest, allowing a fresh adapter to recover an upload before any
report exists. Native identity changes, expired missing assets and ambiguous
candidates remain pending. API downloads allow at most one redirect to the
fixed GitHub asset hosts and never forward API credentials there.

The optional `GitHubRetention` input is supplied by the trusted manifest and
checkpoint owner. Its complete ownership/protection view and persisted deletion
intent authorize only unreferenced owned originals at least seven days old.
Current and pending references stay protected beyond seven days (and beyond
the existing 30-day summary/checkpoint window). An incomplete view disables
cleanup; capacity exhaustion stays pending. Unknown DELETE outcomes are read
back without resending; confirmed deletion alone releases the reference.
Cleanup runs serially with the existing invocation, with no new index, service
or retry loop. Scope/snapshot/readback checks detect observable races but do
not provide a distributed lock or atomic snapshot.

`src/golden-review-output.json` covers the existing review publisher's closed
structured output and successful-attempt boundary. The executable cases live in
`packages/harness/src/review-prepare.test.ts` in the ordinary script PR lane; these synthetic
outputs do not establish model quality or native review provenance.

Daily admission helpers exported by `quality-collection` carry optional authenticated
classification progress in the existing checkpoint envelope. Only unchanged terminal
attempt-one jobs are reusable; fresh run metadata and missing-history barriers remain
mandatory. The dedicated admission receipt is not a publication acknowledgement.

Generic collection remains all-or-pending (ADR-0223).
