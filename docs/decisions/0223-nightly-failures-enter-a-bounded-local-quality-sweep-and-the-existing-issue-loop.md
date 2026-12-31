# 0223 — Nightly failures enter a bounded local quality sweep that repairs them in GitHub Issues

Status: Accepted (2026-09-05), amended 2026-12-31 — the quality writer files to GitHub, and the sweep repairs and verifies those issues itself, without the general loop; both kinds of repair consume starts

## Context

Live eval failures are visible in Actions. A maintainer-local intake distinguishes
a code bug from unmeasured coverage, configuration trouble or a retired expectation
and carries the code bug through repair. Deterministic PR checks belong to their
implementing PR's repair loop; E2E, mutation and stateful runs therefore do not
enter product intake. Removing their product collector registrations is independent of
the subsequent changes to those workflows' schedules and PR gates.

## Decision

A contributor's report can precede a daily reproduction. Looking only at
the quality label would miss an issue carrying just `bug` and split the
repair history. The [public intake](../../packages/evals/README.md#public-github-reports)
therefore checks both collections. Maintainers confirm the cause against
a native issue before the writer associates an external report. Public
evidence contains only reviewed synthetic data. Publishing raw originals
would expose material that belongs in private triage. The separate
harness label keeps tooling repairs out of the product queue.

Use a local `sweep-quality-issues` procedure under ADR-0209 for both
filing and repair. A deterministic TypeScript collector lives in
`packages/evals/src/quality-signals.ts`, reusing the evals package's Zod,
TypeScript runner and test lane. Its single incremental path enumerates the
30-day retention window's run listing on every run, every page of it, and reads
every attempt of a listed run at least once. Outside `harness-tests.yml` an entry
is settled while its saved snapshot is complete, nothing about it is pending
except the evidence or the writer it waits for, and a success is pending nothing
unless it holds evidence. A settled entry is not reread while its listing row
names the same commit, event and, for the latest attempt, update time; a moved
row or an entry that is not settled returns it to a read, and a new attempt is
read while the older ones stay frozen.
Created-time search intervals split before GitHub's 1,000-result cap; incomplete
intervals never become complete cursors. A pending `harness-tests.yml` run stays
directly addressable outside the window. A run of another workflow is read by ID
there only while one of its entries is not settled; a settled entry that left the
window is kept as saved and unread, so a later deletion or rerun of its run goes
unobserved. Repo, default branch and version bind the
checkpoint. Metadata and checkpoint strings follow ADR-0153's shared tiers,
without truncating identities or evidence references; an invalid or unavailable
checkpoint requires a full-window rescan
and same-key writer reconciliation. Keys include repo, workflow, run and attempt.
Sources are scheduled `eval.yml` and scheduled or manual `quality-daily` runs of
`harness-tests.yml`, identified by its actual producer job. An explicit run also
accepts a default-branch manual eval. Other harness modes and PR failures stay
outside this product intake. Successful actor trials remain writer pending until a
retrieved complete outcome manifest acknowledges their entire inventory.

The wrapper restores, collects and saves through this same path. It never writes
issues or keeps a second repair queue. Healthy fully measured evals have no writer
pending state. Problem inputs are redelivered under the same key until a writer
provides both a processed reference and durable evidence reference. New details
and redeliveries are separate; acknowledged unchanged inputs do not invoke AI.
Missing evidence and incomplete collection survive partial failures.

The CLI also used to collect failures that merged PRs had fixed.
Two jobs in `harness-tests.yml` asked a model what the team could learn
from those repairs. “Quality CI learning daily” ran at the end of the
daily run. A maintainer could start “Quality CI learning” by hand.
The daily job completed 26 judgments and accepted none. The mechanism
itself needed 9 to 11 repairs. On 2026-12-14 the maintainer applied
ADR-0264 and decided to remove it.

Today `compound-learning` records lessons when the loop verifies a repair.
A daily check reads and files failures on `main` (ADR-0262). Repairs
outside the loop get no retrospective review.

To restore the two jobs, use the original Git history. The public squash
does not contain the individual commits. Run
`git log --first-parent --format='%H %s' main` in the original repository.
Look for six consecutive commits with these first and last subject prefixes,
inclusive, in the order shown by the log.

- First `chore(evals): delete the CI learning reader and its leftovers in the kept readers`
- Last `chore(evals): stop the daily CI learning job and its manual proof`

On a separate branch in that history, revert just those six commits newest
first. This restores the reader and processing steps before the jobs that
call them. Leave earlier repairs intact.

The daily run of `harness-tests.yml` is a separate chain, and its history is read
once a day by its diagnosis job (ADR-0224). That read lists the scheduled and
dispatched runs of `main` of the last eight days, which covers the seven days an
original lives, with any older run that was rerun in that time, and reads from each attempt only what its own jobs published: the
producers' originals, the diagnosis documents and the writer documents. It carries
nothing from an earlier run. A record is the complete, digest-checked set of an
attempt's originals. It is done only when a writer document for that inventory says
`complete`. An attempt without published originals is no record and blocks nothing.

The read has one boundary of 2000 requests and 120 seconds. Each request keeps its
existing 30-second maximum (10 seconds for logs), clamped to the remaining time,
including complete body consumption. Synchronous artifact consumers share one
invocation-owned Node worker with manual redirects; URLs travel as message values and
redirects carry no API authorization. Async disposal awaits worker termination on
success, partial completion and thrown errors. Diagnostics separate the conservative
request budget from response-confirmed requests and unknown outcomes. They retain the
fixed operation category, the observed HTTP status (or explicit unknown) and, for a
read that died without a response or mid-body, the exception's identity: its name, its
code chain and a message kept only when it is 120 characters or fewer of letters,
digits, spaces, underscores, parentheses and hyphens with no word of 24 or more
characters and no `bearer`, so no URL, dotted host, address, signed query or token can
pass. A read GitHub failed to answer (a request rejected before any response, or one
answered 500, 502, 503 or 504 without Retry-After) is re-read once per URL per
invocation, at once and under a fresh per-request bound, counted as a second request
and reported as `retried`; a request answered with any other status, one aborted by
its own bound and one past the deadline or request budget are never re-read.

Two failures end green. One is reaching the boundary: the run names the attempts it
did not read, selects only from what it read whole, and the next day continues.
The other is a document that cannot be read and passes over no living record: it is
named, and nothing is left to file. Any other failure of the read, of the selection or of the writer's preparation is red
and names its stage and kind. A living record whose original or document could not be
read or did not match is named too, and makes the run red after the readable records
were handled.

Nothing proves from the history that a writer which left no document wrote nothing.
The next writer does not need it: before each write it searches every Issue and
comment of its scope, closed issues included, for the markers of the same operation,
and it reads its write back afterwards.

_2026-12-20._ Until this date the chain had two more jobs, a collection and
a separate reservation of the diagnosis, and five jobs that a person started by hand
to prove parts of it against a synthetic destination. The collection carried a checkpoint of
the whole history, acknowledged each record from the writer's manifest, and proved
from a run's own workflow text, step rows and action pins that a writer without a
document had never written; the writer's preparation read the history a third time for
the same proof. The proof compared the whole workflow with a reviewed copy, so every
setup change needed an entry in its table, and a run that could not complete it filed
nothing and still ended green. The maintainer chose to remove the proof, the manual
proof runs and the synthetic destination, and to let the search for markers carry the
claim.

To restore this daily chain, use the same first-parent log of the original
history. On a separate branch, revert the two groups below in order, newest
first within each group. The subject prefixes mark both ends of each group.
Include both endpoints and skip the unrelated commits between groups.

1. Restore the collector, producer and writer code and tests. Revert the
   eight consecutive commits from
   `refactor(quality): drop the collector options nothing passes`
   through `test: retire the collector's progress tests and keep its retention pin`.
2. Restore the daily jobs and manual proofs. Revert the six consecutive
   commits from `test: remove the synthetic destination of the quality writer`
   through `ci: remove the manual proof runs of the quality automation`.

A publisher's receipt comes from the authenticated fixed receipt step's job log. It
binds repo, workflow, ref, run, attempt, job and SHA before artifact acquisition.
For each completed, non-skipped fixed publisher whose listed steps are empty, the
reader asks the native job response once. Only steps may be enriched: repository
URLs, run/attempt/job/name, branch/SHA and terminal execution interval must agree. A
job that still has no step published nothing, whatever the reason, so it counts as a
job without a document. Invalid or unavailable metadata fails the read of that job
explicitly, and no log or artifact fallback waives this check.
Partial job reruns can list copies of earlier jobs. Accept an older publication only
after the original attempt metadata, fixed job name, completed execution interval
and successful receipt step agree, and its authenticated original log carries the
identical strict receipt. Keep the original source; do not rewrite it to the copy.
A copy adds no second record and no second start.
Read logs sequentially under the existing per-log and acquisition bounds.

Artifacts use the existing pinned upload action with `archive: false`: one
strict JSON envelope, named with run/attempt/job identifiers, retained for seven
days; summary/checkpoints are retained for 30 days. All metadata pages, the
numeric artifact ID, expiry, repository/run/SHA, immutable name, body manifest
and attempt-specific jobs must agree. A trusted producer's independent ID/digest
receipt is required: the API does not prove artifact-to-job membership directly.
Downloads have an 8MiB ceiling, digest validation, private staging and atomic
promotion. JSON save/load and local retained storage use explicit byte bounds;
the settings live in `quality-storage.ts` and `packages/evals/README.md`.
Unconfirmed evidence may be the only captured copy, so capacity pressure stops
new storage while preserving the prior checkpoint and evidence. The existing
serial driver exclusively owns its directory; Actions runners use separate
local directories. There is no additional persistent lock or GC service.
GitHub-wide usage depends on save frequency and retention; the later production
scheduler measures that total rather than treating a local byte limit as its cap.
Confirmed processed/durable-evidence receipts permit deletion only after matching
local ID/digest/source validation; failed cleanup keeps checkpoint references.
Restore copies are temporary. Unknown files and pending evidence can saturate
the store; they are not silently discarded. Atomic staging needs additional
space, so this is not a whole-disk quota. ZIP inputs are rejected without extraction. Legacy eval ZIPs lacking
the manifest do not erase their measured result; their evidence stays missing.
The scoped writer uses one serial reconciliation driver over typed native
primitives. Its adapter owns trusted scope resolution, complete native reads,
snapshot validation, original transfer and the progress/result codec; it never
adds a retry loop. The writer CLI has one binding, GitHub, and refuses to run
without the operator's configuration of the repository, the release that holds
the originals and the label or issue it may write to. An operation's identity
carries its backend and scope. The binding uploads each reproduction as a
release asset and verifies the downloaded original digest before seven-day
expiry. The driver persists mutation intent
before sending, rediscovers lost responses across all available native pages, and
reads changed fields and known opposite relations after its final report. Its
fixed API host receives a separately configured credential; the
diagnostic/replay process does not. A complete trusted trial
inventory and retrieved outcome manifest are required for a run-wide receipt;
the existing `quality:write --inventory` entrypoint validates every original and
consumes authenticated diagnosis checkpoints with reuse-only revision validation,
then writes serially before producing that manifest. The independent writer job
separates immutable saved intent from current diagnosis. Both entrypoints bind
admitted originals to the saved backend, scope, operation and source revision,
then reconcile attempted native effects through reads before diagnosis can stop
for missing, stale, incomplete or nonbug evidence. Unexecuted steps remain pending
until a complete current bug confirms the same cause identity, contract and path;
continuation uses the saved finding/report verbatim and never resends unknown or
acknowledged effects. Historical completion does not establish current diagnosis.
A trial whose outcome this writer already published needs no current diagnosis:
the outcome was settled against a diagnosis the writer accepted in that run and is carried, for the
same original, from the writer job's own publication after the same reconciliation
(ADR-0224).
A nonbug outcome keeps owner=null and requires all historical obligations settled;
any unresolved diagnosis or writer obligation prevents the complete manifest. The job
uploads its checkpoint; the next read of the history takes the record as done from a
complete one. Stale diagnoses cannot start replay from the writer. Intent and publication snapshots precede each
mutation, including after restoration with unavailable credentials. New evidence
invalidates previous confirmation even alongside explicit older receipts. Nonbug summaries retain digests
and dispositions, not full originals. There is no new queue, distributed lock,
classifier or scheduler. See the evals and backend testing READMEs for the actual
entrypoints.

Freshness is measured from the schedule's creation time (36 hours by default);
only a first-attempt MCP job qualifies for the daily freshness signal. Manual
dispatch, harness-only nights and rerunning an old schedule do not refresh it.
The existing workflow metadata distinguishes disabled/unknown from missing runs. Result and
freshness are separate fields. Exit 0 means a snapshot was obtained; failures,
missing schedules and skipped measurements are reported data, and so is a failed
or cancelled run outside `harness-tests.yml` that nothing names as evidence: it
stays pending that evidence in the checkpoint. Exit 1 carries partial data beside
unavailable workflows or beside an entry a later read can still settle: a
snapshot, metadata or run to read, or evidence still owed either by a
`harness-tests.yml` attempt whose originals are not lost or by an entry outside
it that a receipt, reference or acknowledgement names. Exit 2 has no usable
snapshot.

The collector's three required measurements are structured-output contract smoke,
Promptfoo live eval and golden retrieval with real embeddings. Missing,
renamed or skipped measurement steps are explicitly unmeasured even if their
job reports success. Conditional artifact and notification steps are not
measurements. This measures execution, not the truth of an assertion or whether
a script silently did no work; source-level diagnosis still belongs to the
sweep. The retired negotiation eval is deliberately not a required measure:
ADR-0046's canon remains authoritative, and removing its residual workflow is
separate work rather than a reason to improve its obsolete score.

The sweep reproduces failures against current source and deduplicates both the
exact signal (workflow/run/attempt) and root cause (contract and affected
path). Clear source or test-infrastructure bugs go directly to Todo under the
`quality-bug` label. A repair of the harness itself goes under
`quality-harness`, which is a separate scope. An auth/billing/schema directory
does not itself require human approval. Actual uncertainty about intended
policy is held separately while other bugs continue. The general loop follows
the same rule for its own issues. If an autonomous unit's draft reveals the
uncertainty after filing, Gate 1 records the escalation brief on the issue,
returns the issue to Todo, keeps the claim record and the pushed draft, and
adds the issue to that run's held set in the continuation context; the held
set, not a state change, is what keeps that run from spending a second start
on it. The issue never moves to Backlog: a held issue there waited for a
promotion the maintainer had to remember. A run that stops with issues held
asks about all of them in one message (ADR-0079). A continuation reads the
maintainer's answer on the issue and resumes an explicitly released owned
draft without another start. Unanswered held work retains its debit and hold;
it may be skipped under Gate 1. A genuinely new operation has its own start
accounting, but a wake or scope change is not a new operation. Operational
payloads remain in the existing private queue in matchwire-ee; Sentry-origin
work keeps ADR-0115's private-only route. An unchanged classified signal is
not investigated repeatedly; its owning issue records a recheck condition. No
second issue database or execution ledger is introduced.

New investigations default to three per sweep and new repair starts to one per
invocation, within a shared maximum of two bug/harness starts per local day.
The bug scope and the optional harness scope are separate GitHub labels or
issues of this repository, and the invocation names each one. Both kinds of
repair consume starts. The sweep uses the same issue for intake, reservation,
review and verification. The reservation commit on the issue's branch
identifies the owner even when the response to a write is lost. The sweep
selects and repairs these issues itself and never runs `next` or `loop-issues`
on them. Every other skill leaves issues with the two quality labels alone, so
an issue never gets a second claim (ADR-0239). The sweep takes a ready urgent
bug first and then alternates the two kinds. The operation's existing runtime
reference connects its current and previous scope configurations and issue
start comments; changing configuration cannot erase consumed starts. The
`quality-sweep-admission` helper reads unfinished work and start comments from
GitHub and passes them to the pure calendar rule in `quality-sweep-budget`, with
injected time, requested IANA zone and remaining invocation limit. The caller
cannot declare its work finished, because a wrong declaration once admitted a
second repair while the first was unfinished. A started issue that a person with
write access closes as not planned or duplicate no longer blocks, unless its
pull request is open. The procedure calls the helper on
the actual new-start path, and the reservation refuses a quality issue while
another one is unfinished. Exact duplicates count once; conflicting identities,
invalid/future dates, ambiguous latest days and unknown history stay pending.
The most recent recorded local day retains its zone until its calendar
boundary ends; then the requested zone counts every start falling in its date
by instant, including overlapping dates and DST. The returned effective
zone/date is saved. The IANA timezone defaults to Asia/Tokyo. Start identity
and timestamp are persisted before dispatch, and unknown writes/reads hold
admission rather than count as zero. Held or interrupted drafts consume a
start; resumption and verification do not. Owned work is restored before
selection, including after midnight. A second terminal has no atomic admission
guarantee: this is one serial agent driver's operating policy, not a
distributed lock or subscription sandbox.

All confirmed bugs are filed even when new investigations or starts are exhausted.
The general loop has its own limit, `--max-units`, which counts the starts of
one invocation. The daily limit above applies only to the sweep. Actual quota
responses hold new starts until their provider condition; unavailable consumption
is unknown even on empty wakes, never a guessed zero or paid API fallback.
Learning producers retain their existing reader and diagnostic responsibility,
passing new-history candidates into the same native scope/cause/Todo contract;
prose is not evidence for the v2 violation writer. Issue state remains repair
authority, the runtime reference provides continuation, and PROGRESS remains
only a result ledger. No control issue, state file, executor or scheduler is added.

Post-merge v2 verification runs every original action in a checkout containing
the fix. Existing summarizeReplay binds identity, execution SHA, requested checks,
termination and cleanup; CLI success and reduced cases are insufficient. Operation
coverage remains separate from check completion. Original bytes/digest and pending
verification survive on the same issue with the next condition and bound
PR/owner evidence. Record verification on the original issue after every
original verdict is complete. A merge alone cannot establish that the
repair worked. The sweep installs no recurring schedule.

Accepted-v1 cases remain strict regression inputs: post-fix verification replays
the original, unreduced trace. Selector-result intake is retired. V2 records have
a separate replay boundary; a local record never implies a GitHub run. The bounded
revision driver emits strict diagnosis evidence for the existing sweep/writer.
It reuses prior diagnoses only after occurrence/digest/cause and implementation
path comparison, and performs no tracker search, mutation or processed receipt.
Only docs, specs, README files and the root changelog are excluded from that
comparison; every other changed or unknown path requires recheck, so backend
wiring, DB migrations and build configuration cannot silently reuse old evidence.
Schedule
installation and an observed real run remain separate completion evidence.

The diagnosis job selects one record of that read, replays it and publishes one
document through the same receipt boundary. ADR-0224 holds its selection, allowance,
deadline and credential isolation contract. The writer job reads that one document,
and nothing else of the history.

## Alternatives considered

- A CI-side repair agent — duplicates the existing local credentials and unit
  lifecycle, and spends tokens before classifying whether the failure is a bug.
- File every failure as Todo — confuses operations, flakes and obsolete checks
  with code defects and multiplies identical issues across nightly runs.
- Require approval for all findings — adds human work where existing contracts
  already determine the correct behavior, against the maintainer's decision.
- Hand the filed issues to the general loop — two procedures would then select
  and claim the same issue, and the loop knows nothing of the shared daily
  limit or of the replay that has to pass after the merge.
- Add a new root TypeScript runner/dependency lane — the existing evals package
  already owns evaluation helpers, runtime validation and tests.

## Consequences

The later three discovery mechanisms can share intake, reproduction and repair
without changing the executor. The collector can be used read-only and tested
without GitHub or LLM access. Workflow measurement renames must update the small
registry in the same PR; otherwise coverage becomes visibly unmeasured. Semantic
deduplication and start-count persistence rely on the existing agent harness,
so this is bounded operating policy rather than a guarantee about subscription
usage or exactly-once delivery across simultaneous independent sweep sessions.

The product canon and domain conventions are contract inputs. Changes to
`docs/product-canon.md` or `docs/domain-conventions.md` require recheck before
applying the ordinary documentation exclusion.

Verified repair context enters `compound-learning` before native harness filing.
The current agent reads the external checksum-pinned ce-compound lightweight
closure, including its MIT license, rather than a second learning engine. Its
eligibility counterfactual excludes routine or already documented reasoning.
A thin helper in the harness verifies acquisition, safe artifact/config paths, independent
YAML parsing, two real external Python validators and bounded write differences.
Only a dedicated worktree's solution artifact may change; vocabulary and direct
canonical edits are disabled. This is a publication check, not a host sandbox.

The existing runtime operation retains material identity and one
start/deadline for each serial judgment. Daily and local lanes each allow 900
seconds, including assessment, waits and validation; immediate repair uses its
trigger's lane. Unknown prior elapsed time prevents proving that bound, while
unknown provider usage stays unknown without inventing exhaustion. Actual
quota/deadline leaves incomplete work pending; there is no paid fallback or
separate budget store. In a loop the driver runs the judgment at `LOOP.md`
step 5, one unit at a time, on the repair context that the build child
returns, because the driver holds the continuation that carries the lane's
time. That time is only the count that one run has kept since its local day
began, so a run that started during the day records it on the ledger line of
each unit and judges nothing until the next day. Before this was written, two
texts named two runners and none named the record. Read on 2026-12-28, the
result ledger of the maintainer's checkout and its archive held more than a
hundred lines that say the judgment was held because the lane time was
unknown. The driver prepares in the main checkout, because the run removes a
unit's worktree after the merge, before the seven days for which `retire`
keeps a record there. An accepted candidate contains sanitized correction
evidence, verification, cause, tracked target, expected effect and
failing/passing procedure examples. The existing scoped writer files it under
the harness scope, and the sweep carries that repair like any other. Missing
harness scope preserves pending evidence for explicit driver configuration.
Recurrence effect needs a later comparable application; mechanical acceptance
and a merged procedure change do not prove it.

Local intake uses a separately checksum-pinned external closure of the original
four history readers and MIT license. Compatibility changes live in that upstream
fork, with immutable base/adoption revisions; product code only invokes readers
and validates their JSON outputs. Discovery enumerates trusted session roots,
discovery intersects trusted exact source files before inspecting size/metadata;
metadata narrows by exact canonical repository/worktree and session allowlists,
native target and period, then bounded content reaches skeleton/errors. Unknown
format, missing/conflicting metadata, omitted/truncated output, parse failures,
unknown execution cwd and unresolved parent/child causality stay pending. A
supported zero differs from missing evidence. The repair-only closure
does not depend on local reader compatibility.

The current operation retains metadata references, checked time, material and
assessment/write state without a new persistence engine. Intake starts the same
local allowance inherited by prepare/finish, including waits; unknown earlier
time holds admission, and no new operation resets it. Only a minimum sanitized
correction and independently verified repair may reach judgment. Raw history and
its source mapping stay on the terminal. Synthetic compatibility, real format
coverage, native connection, independent procedure repair and later effect are
separate evidence claims. A bounded evidence selector in the same external reader uses trusted explicit
canonical-record fingerprints, with a body-free native boundary listing under
the same allowance. Inclusive boundaries must be unique and ordered; selected
files and fingerprints qualify continuation scope. It preserves global
identity/parse/unknown-link failures and all linked call/result aliases; only
proven outside diagnostics may be separated from selected evidence. Known typed
context attachments remain omitted evidence inside a selected window and are
counted outside it, while unknown shapes still refuse globally. Whole-file
diagnosis remains the default for the bounded stdin path.

Long-running native histories exceed the 8MiB stdin limit. Raising that limit
would multiply full-history buffers across the caller and readers; cutting raw
files would lose global identity and linkage evidence. Instead, the same upstream
parser and renderer accept an explicit file-input mode with fixed initial
source-prefix size and digest. The caller retains its existing 8MiB stdin admission; the upstream legacy stdin
implementation is unchanged. Across all
explicit files, streamed prefixes total at most 1GiB; a record, selected linked
closure and output each remain at most 8MiB. An ephemeral index stops before
400,000 entries or 48MiB of retained index structure, not total process RSS. It holds bounded linkage facts, never an unbounded body
collection. No spool, raw copy, permanent index or new JSONL parser is introduced.

One retained absolute deadline bounds the entire streamed intake, including
boundary discovery, waits, acquisition and all subprocesses: 180 seconds or the
original local-learning allowance deadline, whichever is earlier. It never
refreshes per reader or between calls. Every pass validates the same prefix.
Nanosecond stat changes during a pass require one extra prefix-hash pass with
stable before/after identity, size and timestamps; further append or replacement
holds instead of retrying. This verification counts toward the same deadline and
read-byte receipts. Append remains outside coverage, and mutation, partial records, late unknown
forms, identity conflicts or unresolved links hold admission. Period/role filters
only narrow boundary output and selected endpoints; they do not remove global
failures. A native user role is not evidence that the author was a human.
Platform detection and tool-consumption transitions are shared with the legacy
readers. A bounded leading-context lookahead (8MiB/400,000 records) preserves
those records for full-prefix checks once the platform is known; it never drops
unknown context. Claude keeps ordered consumption and same-ID fact conflicts;
Codex keeps its existing order-independent join.

The baseline cost is repeated bounded scans: metadata plus selected skeleton/errors
uses five passes, and optional prior boundary discovery adds two. Reader receipts
record actual bytes/passes, elapsed time, peak RSS, index entries/bytes and zero
additional disk bytes; the caller totals receipts across calls. Capacity refusal
remains incomplete evidence, never a supported zero or a learning improvement.

Both full readers retain an identity census over the entire admitted input
(the fixed prefix in streamed mode) for cwd, session, parent, source and CLI version. Every observation must match sampled metadata; late or
conflicting identities, invalid types and required missing identities hold
admission. Native child/sidechain context remains unresolved even without a
parent ID. A format that supplies no optional source in either read remains
explicitly unknown, without inventing one.
A selected result never proves absence of failures outside its range, and a
whole-session fail-closed result alone does not establish usable local learning.
A proven duplicate tool result alone proves neither
the cause nor the repair, and never authorizes a second filing.

The quality writer files to GitHub. Its binding uses a configured release of
the same repository as the container for exact originals and creates no
release or tag. An explicit bug-label identity or a single native Issue bounds
writes; backend, repository ID, scope and container qualify progress. Fresh
operations resolve the shared lifecycle binding and persist explicit native
Todo intent before creating exactly the scope and Todo labels. Saved
operations resolve their own intent against the configured destination before
hashing; absent intent retains the legacy singleton and byte ordering, with no
Todo lookup. Read-only scope and configured destination carry no creation
intent. Original asset names bind the unchanged destination, so mixed
generations reuse the same owner/digest asset. Outcomes validate each
operation while comparing destinations. Existing owners retain lifecycle and
foreign fields; storage completion never marks a repair verified. One
owner/digest asset survives occurrence redelivery, including a lost upload
reply before its report. Completion reads all bytes, not upload metadata. The
8MiB document and 64MiB container limits include every native asset page.
Native next links retain the verified repository name/ID, exact collection and
filters; only Issue listing admits forward/reverse opaque cursors. No next
link is terminal even on a full page, subject to previously advertised
last-page consistency. Reads remain bounded to 100 requests of 100 rows, with
duplicate identities and repeated forward cursors refused before further
evidence is used. Seven-day original expiry permits deletion only with a
trusted complete ownership/protection view; current/pending references stay
protected across ordinary original and 30-day summary/checkpoint expiry.
Incomplete knowledge prevents deletion, and a full container stays pending.
The existing caller persists deletion intent and confirms native absence
before releasing a reference; unknown deletion replies are rediscovered, never
blindly retried. This synchronous lifecycle adds no queue, persistent index,
lock or GC service.

The CLI writes only to the GitHub scope that the operator's configuration names.
It takes that configuration and its credential explicitly, never from a
checkpoint. Complete Outcome manifests retain backend/scope
and exact original references; the collector still downloads the entire manifest.
Restoration validates every embedded binding before mutation and preserves
different local bytes plus unmaterialized restored bytes in pending checkpoints.
A run asked to restore that stops before it has read the publication publishes no
empty replacement: its pending checkpoint names the unread publication, and the
next restore follows that naming under the same checks, for at most eight namings,
so one failed read drops neither the progress nor the outcomes earlier runs settled.
Ahead of all of that, an inventory run inside Actions reads its publication
source: its own run attempt and that attempt's job list. A read that gets no answer
(a failed call, a call past its bound, bytes that are not JSON) is repeated from the
run, three attempts in all with one and three seconds between them; an answer the
checks refuse is never reread. A run whose three attempts all went unanswered
publishes nothing and prints `publication-source-unread`, whether or not it was
asked to restore, and a stop signal during a wait ends the run the same way,
without another read. Such a run
leaves a failed writer job with no publication. The record stays a candidate, and the
next writer of it searches for the markers of anything that run had written. The
printed reason is how such a run is found.
Every writer run an exception ends, this one and any that got further and
published, says on its line the stage it was in and the kind of failure (a failed
read with its operation and HTTP status, the tracker connection, an input's shape,
one of its own named checks), in fixed words, digits and key names and never in the
exception's own text.
A publishing run that ends pending prints, beside its state, how many trials
stopped for which reason, each a word from a fixed list or `other` and never the
reason as it arrived, so a stale diagnosis is told from a missing one in the job
log without the publication.
The CLI supplies the existing native cleanup view only inside the configured serial caller boundary with complete authenticated scope history. A full container remains pending when no eligible original can be reclaimed.
Its existing checkpoint retains every known inventory, native ownership
observation and current/pending/unknown upload state, independently of daily
selection. Complete history requires an explicitly configured serial Actions
caller: exact native workflow identity, all mutation-capable jobs and trusted
producer revisions. GitHub's per-workflow run number starts at one, and its
per-run attempt increments on rerun ([native context contract](https://docs.github.com/en/actions/reference/workflows-and-actions/contexts)).
Unfiltered native run pages, every required attempt/job and authenticated
publication establish coverage; the current admitted attempt alone may remain
running. A current authenticated predecessor carries verified older coverage,
while native metadata detects later reruns of those runs. Lost originals (expired, or
never produced by a finished run) are recorded and leave the history complete;
missing pages/publications, inconsistent bindings and unsettled peers preserve
known state with incomplete history. Empty releases and self-asserted flags
cannot establish genesis. Caller trust is the existing one-scope-owner boundary,
not a guarantee against uncoordinated privileged writers outside it. Different
local bytes and unmaterialized entries remain protected. Scope bytes share the
8MiB document and 64MiB retained-store bounds, with one additional document at
atomic staging peak. A completed reference retires only after exact whole-manifest collector acceptance, terminal operations and fresh full native-byte/hash verification. The collector runs in an owned subtree charged to the parent store; its authority does not expand to native originals. Retirement binds the inventory, selection, operation content and native identity, and becomes deletion-eligible only after a later invocation authenticates its publication. Current, pending, unknown and reselected references remain protected. DELETE intent is saved locally before mutation, and confirmation requires object GET404 plus complete container absence. Remote publication still follows CLI exit; an unrecoverable unpublished attempt may disable cleanup permanently. No remote-before-DELETE durability or new publisher is claimed.

The daily admission checkpoint uses a separate fixed successful receipt step and
marker. It carries no outcome manifest or acknowledgement; publication consumers
never promote its receipt to actor evidence or writer acknowledgement.
