# Synthetic quality world

[Backend](../../README.md) · [DB test prerequisites](../../../../packages/db/README.md#integration-test-preconditions)

`createQualityWorld()` creates an isolated template-cloned database and a real
HTTP MCP server. Its candidate and employer clients hold distinct person-bound
OAuth credentials. The first fixture supports private saves, organization-owned
drafts, and cross-person refusal.

```bash
pnpm turbo run build --filter=@matchwire/backend^...
DATABASE_URL=postgresql://matchwire:matchwire@localhost:5432/matchwire \
  pnpm --filter @matchwire/backend test:int src/quality-world.integration.test.ts
pnpm --filter @matchwire/backend test src/quality-trace.test.ts
```

Use the database port from your local setup. The integration global setup owns
the template; each world owns only its clone. Standalone callers must initialize
the existing DB test harness first in a dedicated process and checkout-specific
namespace. Never point cleanup at an arbitrary database. Only one world may be
active in a process because the app caches its pool and providers process-wide.

```typescript
const world = await createQualityWorld();
try {
  const trace = smokeTrace(sourceSha);
  const result = await world.replay(trace, {
    executionSha,
    maxSteps: 20,
    timeoutMs: 20_000,
  });
  // Persist serializeTrace(trace) and JSON.stringify(result) only.
} finally {
  await world.close();
}
```

Trace version 1 names its fixture, scenario, source SHA, actors, tools and
meaning contracts. Argument strings come from an explicit synthetic corpus;
arbitrary generated prose, UUIDs, credentials and URLs are rejected. Extend the
reviewed vocabulary/argument schemas and matching independent oracle together
for new cases. References use standalone `{"$ref":"candidate"}`, `outsider`,
`job` or `draft` objects. A prior creation step captures `jobId` as `draft`;
forward, missing or duplicate captures fail rather than reuse an old world's ID.

The `driver.call` seam returns only that actor's MCP observation in memory; it
does not serialize it. `replayTrace` invokes the driver's registered oracle and
emits only source/execution SHAs, status, contract IDs and completed check counts.
`passed` means every nonempty requested step and check completed;
`contract_violation`, `environment_error`, `budget_exhausted` and `invalid_trace`
remain distinct. A budget governs operation starts and request timeouts, not
subscription tokens. Always close in `finally`, including early exits.

Provider credentials are unset, provider URLs are pinned locally before app
import, and fetch permits only this world's two MCP endpoints. No worker starts;
queue writes stay inside the clone. An attempted external fetch is rejected and
invalidates the oracle. This is a test harness, not a sandbox for untrusted code:
callers must use the registered tools and must not start workers or import live
providers before creating a world. `disconnect(actor)` enables transport-failure
tests; diagnostics contain counts only. Initialization failures close acquired
resources, restore environment/fetch, and drop only the owned clone.

## Stateful campaigns

`quality:stateful` uses fast-check commands over the six existing contracts.
Private-save reads require a prior save; a draft read requires a prior creation.
Each generated trial, shrink candidate and final replay gets a fresh world,
closed before the next starts. Models advance only after a successful check.

```bash
pnpm turbo run build --filter=@matchwire/backend^...
pnpm --filter @matchwire/backend quality:stateful --seed 1849 --output /tmp/quality-result.json
# Read config, path and commandPath from the result to reproduce a fast-check failure:
pnpm --filter @matchwire/backend quality:stateful --seed 1849 --path 2:2 --command-path B:C
# Exact saved trace replay does not depend on fast-check's shrink path:
pnpm --filter @matchwire/backend quality:stateful --replay /tmp/quality-result.json
pnpm --filter @matchwire/backend test:int src/quality-stateful.integration.test.ts
```

The path values above illustrate syntax; use all three values and the same
configuration and fast-check version from your own result. `--replay` accepts
an envelope with a non-null trace or a version-1 trace directly, preserving its
source SHA and recording the current execution SHA. Run from a clean committed
tree when comparing SHAs. A trace with missing state prerequisites is invalid.

Defaults are 20 valid trials, 20 generated steps per trial, 60 world starts
including the final replay, 100 discards, 180 seconds and 30 seconds of cleanup
grace. Flags `--trials`, `--max-steps`, `--max-worlds`, `--max-discards`,
`--timeout-ms` and `--cleanup-ms` accept finite positive integers up to 100,
100, 200, 1000, 600000 and 30000 respectively. Empty/all-skipped trials consume
the discard budget, never successful coverage. Counters distinguish generated,
precondition-skipped, unvisited and sent steps, and completed oracle checks.

The standalone supervisor requires POSIX process groups (Linux/macOS). It terminates
its owned process group, including descendants, before namespace cleanup; unsupported
platforms return an environment result without starting a worker. It creates a distinct `MW_TEST_DB_KEY` before the worker imports
DB code. It includes template preparation in the deadline, requests termination
at that deadline, force-stops an unresponsive worker within half the cleanup
grace, then uses the remaining half for the existing namespace-only teardown.
World cleanup time and final namespace cleanup time are recorded. A stuck
cleanup can leave owned databases behind; the result stays non-successful.
The PR `db-int` job runs real HTTP integration tests for stateful reduction,
new-world replay and accepted regression cases. Unit tests use injected worlds
and bounded child fixtures. The CLI remains available for manual reproduction;
there is no separate stateful scheduled or dispatch workflow.

Results are atomically checkpointed before work and after observations. Only a
strict metadata envelope and the synthetic trace corpus are persisted; child
stdout/stderr and raw errors are discarded. The finding and termination are
separate, so a budget or environment failure cannot erase an observed violation.
Shrink status says whether fast-check completed its search; it makes no global
shortest-sequence claim. A final replay can be unmeasured when budget is gone.
Only completed requested trials or a successful exact replay exit zero.

The local default seed is 1849; explicit `--seed` overrides it. Reproduce a
stored result using its `config.seed`, remaining configuration and paths on the
same source/dependencies, or replay its saved trace as above. Stateful runs are
not sources for the nightly quality collector.

Browser equivalence, generated state sequences, AI exploration and nightly
scheduling are separate consumers; this backend smoke does not claim those
measurements.

## Independent actor MCP trial

Dispatch the existing **Harness tests** workflow on `main` with `mode=quality-actor` to run
`quality:ai manual`: the actual proposal/chat exploration, local v2 admission and a
full new-world replay. The job uploads the record with its receipt, and no other job
collects it. The job takes `CLAUDE_CODE_OAUTH_TOKEN` from the `claude` environment, which
admits `main` only, so on another branch GitHub refuses it before its first step. It never
uses API billing. It refuses Actions reruns without surviving state.

The actor relay's authenticated HTTP transport is shared with the candidate UI
runner in `apps/web-e2e`. Its connection exposes only that runner's bounded UI
tools; the MCP binding and v2 recorder remain here. UI exploration uses its own
`ui-1` record, real sign-in, independent SQL oracle and all-operation browser
replay. A strict `mixed-1` envelope orders company MCP and candidate UI operations
on one shared world. Its recorded slot captures bind candidate choices in a fresh
world; company slot facts and candidate responses are independently checked in SQL.
Both surface families enter the existing admission, revision owner, diagnosis and
tracker-neutral writer without changing their original actions. See the web-e2e
README for local commands and the manual `quality-ui` workflow mode. Importing or running the MCP-only lane does not load or install
the UI browser.

The 19:17JST (10:17UTC) schedule and `mode=quality-daily` use the same bounded actor on the workflow's Blacksmith
4-vCPU Ubuntu runner, followed by the diagnosis and the writer. Before starting, it reads every metadata
page, reserves one MCP and one UI trial per Asia/Tokyo day, uploads the shared start checkpoint and
retrieves its exact bytes. The start checkpoint also carries authenticated classification
progress when admission is incomplete or false. All run metadata is reread; unchanged
terminal attempt-one jobs alone may be reused. The current run is bound to its row in
the listing by attempt, commit and event, not by creation time: the listing and the
attempt endpoint can state one run's creation a second apart. Current binding, restoration and
classification share 200 requests and 120 seconds. Partial history publishes with
`start=false` and no selection; only a complete true start and retrieved bytes allow
the actor. The dedicated admission receipt is independent of ordinary publication
receipts. Saves and restored copies share the existing 8MiB/64MiB storage bounds. Reruns and further dispatches go on to the diagnosis without starting
another world. The daily scope is `main` alone, and only `main` receives the schedule. The workflow's harness tests run only on manual dispatch; on a PR the `harness` job of `ci.yml` runs them.
Actions pending replacement is not FIFO.
The two selection modes alternate across reserved trial days. The paired
reservation (`version: 3`) reads each producer's purposes from the catalog in
`@matchwire/evals/quality-purposes` and records why on each trial row: the MCP
producer's one daily purpose, `proposal` (`sole-purpose`), or on its weekly turn
one of its four weekly purposes, and for the UI producer the
one of `chat` and `interview` the rule in `@matchwire/evals` chose from the
restored `explored` map: a purpose never reserved (`unexplored`), the one reserved
longest ago (`least-recently-explored`), or on a `recently-changed` day the one
reserved longest ago among those whose catalog files changed since their last
reservation (`changed-since-explored`), and the one reserved longest ago when
none changed (`no-change`). The start reads those whole trees after it has settled that
the history is complete, inside the same 200 requests and 120 seconds; a tree it
cannot read moves the choice to the purpose reserved longest ago
(`changes-unreadable`) and never makes the start incomplete. With no restored
map, and on a rerun or a second run of the day, the day count rotates the two
(`day-rotation`). The MCP producer's weekly turn is a start that holds, has its
map restored and finds no weekly purpose reserved on any of the seven JST days
before its own: a reservation six days old keeps `proposal`, one seven days old
gives the turn. The turn takes the MCP trial of that start — the start count
and the UI trial stay as they are — and chooses among the four weekly purposes
by the same rule and reasons as above, so the first four turns play them once
each in catalog order. The rule reads an interval and not a weekday because a
scheduled run starts hours late and a day's start can fail: the turn then falls
on the next start that holds. A reservation counts from the day it was made,
whatever became of its trial, so a weekly trial that ended early is not played
again until its row's next turn. With no restored map, and on a rerun or a
second run of the day, no weekly purpose is reserved. A start that reserves stamps
those purposes into the payload's `explored` map; every other start carries the
restored map on unchanged. The single-MCP reservation keeps `single eligible
purpose`, and the reservations written as versions 1 and 2 stay readable.
Use `mode=quality-diagnose` to run the diagnosis and the writer alone, even on a new
day: the start and both explorations are skipped, so such a run never enters the
actor reservation population or changes the purpose sequence. Every daily mode shares
the same non-cancelling concurrency group.

### The daily chain after the explorations

Each exploration uploads its originals and writes their receipt in a dedicated step of
its own job. The `Quality diagnosis` job then reads the history once
(`quality-daily-records.ts`): the scheduled and dispatched runs of `main` of the last
eight days, an older run that was rerun in that time, and of each attempt only the documents that its producers, its diagnosis and
its writer published. A receipt comes from the fixed receipt step of the job's log and
is authenticated with its run, attempt, job and artifact before the bytes are used; an
artifact listing cannot manufacture one. A copy of a job that a partial rerun lists
counts once, as its original. A job without a step published nothing. A complete
producer set becomes one record through the existing admission; an attempt without
published originals is no record and blocks nothing. A record is done when a writer
document for its inventory says `complete`.

The read shares one boundary of 2000 requests and 120 seconds. Documents come first,
newest first, then originals, the oldest record first. Reaching the boundary ends
green: the summary line names it as `bound` and lists the attempts not
read under `unread`. A failed listing makes the run red at once. A document that could
not be read is listed under `unreadable`. A living record that it may speak of, or whose
original could not be read, is listed under `refused`, and the run goes red after the
other records were handled. A document that passes over no living record leaves the run
green, since there is nothing to file.

Each actor has an owned cwd/config/session and only its own MCP connection. The
host forwards actual tool manifests, records free arguments and plays the turns
of one scene. A scene belongs to a row of the purpose catalog
(`quality-actor-scenes.ts`): the row's `parties` are the only connections the
relay opens — no other connection's token, config directory or existence
reaches any actor — and the scene's turns name exactly those parties. The daily
`proposal` scene alternates C1, S1 and C1's continuation. Four rows are
weekly. Two add C1's read-only and revoked connections to a disclosure scene, and
the unassigned colleague S2 and the other candidate C2 to a scene after an
interview. The third, `material-withdrawal`, starts from `material-shared` with
C1 and S1 alone: the company opens, the person looks again at the document they
gave it and may take it back or leave it, and the company continues with what it
is still shown. The fourth, `interview-notices`, starts from `delivery-open` with
C1 and S1 alone: the person answers the interview time the company offered, the
staff member settles the interview with that answer, and the person continues.
The daily MCP job plays the row its reservation names, from that row's starting
state and with its parties, and a manual `quality-actor` run, which reserves
nothing, plays `proposal`; a reservation naming anything but an MCP row ends the
trial without a scene. A prompt states what the
person wants and will not accept, and names no tool and no order of operations.
A record names its scene's row in `purposeId` when its caller named one. The
host does not prescribe operations or agreement. A trial
shares 30 actual assistant responses, 100 product calls and 30 minutes; its
process-group owner stops within 45 minutes. Missing session/checkpoint data
cannot restart the budget. Internal tools, plugins and inherited settings are
excluded and checked at initialization. The process boundary does not sandbox
arbitrary code deliberately escaping its group.

Safe records, documents and the retained store use the existing 256KiB, 8MiB and
64MiB limits. Reports separate fixture setup, exploration and replay, list actual
manifest digests, usage or unknown, sampled actor/DB/checkout bytes and cleanup
residue. Sampling is not continuous peak measurement. The dedicated CI job
removes actor files, DB namespace and checkout/dependencies after upload; shared
pnpm caches are excluded. A bootstrap with installation disabled remains
for runner post-processing; the measured trial worktree owns its frozen install.
Raw transcripts and credentials are never artifacts.
Missing evidence, incomplete replay or cleanup failure prevents completion.

## Local artifact intake and regression cases

`quality:intake --replay` validates a strict accepted-v1 case and runs its complete
original trace through the existing stateful executor. The canonical six-step
schema remains closed; arbitrary actor, argument, expectation or capture changes
are invalid evidence. It no longer consumes selector exploration directories.

`pnpm --filter @matchwire/backend quality:intake --replay /absolute/accepted-case.json --output /absolute/verification.json`

Build dependencies and supply the local DATABASE_URL as for the world above.
The standalone process owns its DB namespace. Input validation precedes DB
initialization; a 180-second replay budget includes initialization. Exit 0 means
all original checks passed; a recurring violation or incomplete run exits 1.
World and namespace cleanup failures prevent a passing result.

The integration test enumerates every accepted [quality case](quality-cases),
checks its strict envelope and replays all original operations through real MCP.
The private-save case is a controlled synthetic leak specimen, not a historical
production incident. Injecting that leak fails the regression; the correct world
passes. V2 records use their separate replay boundary below. These commands do
not install a schedule or imply an observed recurring run. When a bug comes
from a local accepted case, the unit that fixes it saves the case under
`quality-cases/` so that this test replays it, and never commits an assertion
that expects the bug.

The fixed browser lane opts into `browserJourney` with a synthetic password
hash. This adds conversation/thread/pipeline scopes, a read-only candidate
credential, and an in-memory `journey` seam for the owned DB and principals.
Default private-save, stateful and AI-intake worlds retain their original
six-contract vocabulary and scopes. Never serialize the seam. See the
[fixed MCP/UI lane](../../../web-e2e/README.md#fixed-mcpui-quality-journey)
for production-server isolation and complete-original replay.

The browser-only synthetic organization explicitly disables its configurable
staff MFA requirement; authentication still uses real, separate realm login
forms and password credentials. Other quality worlds retain their defaults.

## Independent party worlds

`createPartyWorld({seed, sourceSha, executionSha, variant: "new"})` owns a real
backend child process and a dedicated clone. Multiple worlds may coexist; closing
one never sweeps the checkout namespace. `proposal` seeds candidate interest and
an employer proposal, and `chat` additionally seeds an opening message through
real HTTP tools. Seeded publication and earlier actions are explicitly untested;
matching/index readiness and later scenes are also unmeasured.

Five later states continue from `chat`'s moves, each through the realm's own
tools and never through SQL; the first three are built on `party-world-2`. `disclosure-open` first has C1 set email to
`on_match`, so the match itself opens it. `slot-proposed` adds S1's proposal of a
60-minute slot seven days after the anchor; the proposal reaches the scheduling
stage, which opens C1's email under the default setting. `post-interview` has S1
propose a one-second slot two seconds after the anchor, C1 accept, S1 confirm,
waits on the real clock until the slot has ended, and records S1's `passed`
verdict: an interview that ended seconds ago, with the candidate's intent still
open. What needs time to pass after an interview (reminders, periodic completion
notices) is out of reach from it and stays under `interview` and
`notification-delivery` (listed with everything else nothing examines under
"What nothing examines"). Slot times are the anchor plus `SLOT_OFFSETS_MS`;
`metadata.clock.anchor` is taken just before the first time-dependent call, and
`owner.refs` carries `thread`, `slot` and `candidacy`. A refused or failed seeding
move fails the world during `seed` and releases the clone and the process, and on
every version after `party-world-1` so does an answer that does not fit the
tool's listed output schema; the verdict is sent once.
`seededUntested(variant)` in `quality-seed-plan.ts` names what a world of each
state leaves unexamined, without building one: what no party world exercises, the
state's `SEED_PLAN` moves, and what those moves queued or the world itself
delivered. A world whose seeding ends with any other list fails before it is
returned.

Each state is built on one fixture version (`WORLD_VARIANT_VERSIONS` in
`@matchwire/evals/quality-purposes`). `party-world-1` builds `new`, `proposal` and
`chat`; `party-world-2` builds `disclosure-open`, `slot-proposed` and
`post-interview` and differs in its credentials only by giving
the full candidate connections (C1, C2, `revocable`) the `disclosure` and
`application` scopes those scenes need. The tool lists are the same under both.
`party-world-3` builds `delivery-open` and adds C1's delivery entrances to the
second version: C1's own sign-in address is verified (the `reader` and `revocable`
rows of the same person are not), and a contact number and one webhook endpoint
on `https://hook-quality.test` are registered through the product's writers.
`party-world-4` builds `material-shared` and adds `material:read` and
`material:write` to the second version's full candidate connections; `reader` and
the staff connections hold what they held. On every earlier version a document
tool is listed and refused for want of that scope.

`material-shared` continues from `chat`'s moves with two more, both C1's: a
document registered from pasted text, and that document shared with the company
of the conversation. `owner.refs` carries it as `material` beside `thread`. The
two moves are `material-registration` and `material-share` in `untested`; the
import the registration queued is never run, since this world has no worker, and
is `material-import` there (also in "What nothing examines"). The state holds no selection: the company's read of
one carries documents only after an interview time has been proposed. A document made from pasted text
needs no file store and reaches a company in those two calls; a file or a URL
would not.

`delivery-open` is `slot-proposed` with delivery opened, and the only state that
owns more than a backend: two loopback sinks (`quality-delivery-sinks.ts`: a
minimal SMTP answer and an HTTP receiver that keep recipients, subjects and event
ids, never bodies or secrets) and one worker child on the same clone
(`quality-delivery-worker.ts`, started by `quality-delivery-process.ts`; the names both sides share are in `quality-delivery-tasks.ts`, which imports nothing). The backend and the worker share one delivery
configuration: the mail sink's URL, a synthetic sender, the SMS `log` driver and
`MW_SMS_ALLOWED_COUNTRIES=US`, the country of the fixture's fiction-reserved number.
The worker runs Graphile Worker's `runOnce` over the tasks named in
`DELIVERY_TASKS` (the three channel deliveries and the two interview scans) and
only when `owner.delivery.drain(tasks)` asks; a name outside the set is refused
and every other queued job stays queued, untouched. Its preload opens the clone's
DB, the two sink ports and one fetch origin, which it hands to the webhook sink.
The worker gives the product's task list a webhook POST over that `fetch` in place
of the product's guarded fetch, which would resolve `.test` and fail; the product's
written-form URL guard and signature still run before it, so a loopback target
still fails permanently at send time, and the check of what a name resolves to is
`webhook-name-resolution` below. Before the world is returned, what seeding
queued is drained once and the match's notice must be on both sinks for C1;
otherwise creation fails during `delivery` and releases everything. That first
delivery is `seed-delivery` in `untested`, and `notification-delivery` is replaced
there by what loopback sinks and an on-demand worker cannot reach: `webhook-tls`,
`webhook-name-resolution`, `smtp-tls-auth`, `sms-provider`, `push-delivery`,
`message-digest` and `worker-listen-concurrency` (also in "What nothing
examines"). Close stops the worker, then the
backend, then the sinks, then drops the clone; `deliveryFault` is the tests' hook
for taking one of these parts away.
`beforeSeedStep` is the tests' fault hook before each seeding move. The fixture uses
versioned domain writers for C1/C2, E1/E2, S1/S2 and jobs A/B. S1 is assigned to
assignee-only jobs; S2 is a same-company staff member without that access.

Use `world.listTools(actor)` for the actual realm surface and `world.call(actor,
name, args)` for real HTTP. `reader` has read-only intent scope; `revocable` starts
valid and `world.owner.revoke()` invalidates that actual credential. Each
`world.owner.connection(actor)` contains only that actor's endpoint and credential.
The `owner` handle (DB, logical references, credentials, process diagnostics) is
privileged in-memory state, never an artifact or actor prompt. Directory separation
is not a shell sandbox; a later actor runtime must restrict its own tools.

`recordingSession` opts each MCP operation into `call`'s `observeScopeRefusal`
option; actor accounting and mixed replay's time-shift wrapper forward it.
Default `world.call` retains the SDK's HTTP-error behavior. The opt-in observes
the same request's403, validates the canonical Bearer insufficient_scope challenge
and strict JSON body (the envelope and the entrance's one sentence beside it), and
passes the typed refusal to the existing oracle as the bare envelope, so a stored
observation holds no sentence.
The required scope must be in the formal scope vocabulary, absent from the
fixture grant, and the challenge must equal grant plus required scope. The
observer binds the request/actor/endpoint; it does not independently recompute
the product registry's tool-to-scope mapping. Headers are limited to4096bytes
and the inspected body to16KiB; malformed, ambiguous, mismatched, oversized
or ordinary403 responses remain errors, and so does a 401 other than the one of
a connection SQL reads as revoked (see `refusal-no-effects` below). The directly declared jsonc-parser grammar
reader is loaded only for a candidate refusal to reject duplicate decoded keys
that JSON.parse alone would discard. There is no second POST, reauthorization,
raw-response artifact or change to saved expectations. Unknown
errors and unexpected refusals cannot satisfy an expected success. The SDK fetch
seam uses call-local context, aborts and joins its pending response at exit, and
keeps normal success/output-schema validation. It is not another MCP client.

The shared `quality-network.ts` preload blocks fetch, external/Unix TCP and UDP
before importing either product server; the local owned DB is its only dialable
endpoint, and only a delivery worker is also given its world's two sinks and one
fetch origin. `quality-process.ts` allowlists product environment fields and stops the
owned process group before clone release. It raises the product's per-address request
limit (`MW_API_RATE_LIMIT`) for these worlds alone: a replay has no model's thinking
time, so a whole record is sent inside one limiter window. No worker runs, except the delivery
worker of a `delivery-open` party world described above. This contains accidental
provider/delivery calls, not hostile native code. Always `await world.close()` in
`finally`; an abort/deadline interrupts the owned session, and failed cleanup
rejects rather than reporting success. That rejection's `cause` names each
release that did not complete (`client`, `process`, `delivery-worker`, `sink`,
`database`, `signal`) with what it said, and a backend or delivery worker that
ended before it was ready carries its exit code and signal in the `cause` of
`unavailable`; a reason is one line of at most 200 characters with every URL
replaced, and no child output is read for it. The fixed Web journey reuses
these pieces.

```bash
pnpm --filter @matchwire/backend test:int src/quality-party-world.integration.test.ts
pnpm --filter @matchwire/backend test src/quality-process.test.ts
```

Initialization hooks and fixture work race the owner's abort signal. Acquired
resources remain registered before the next wait; an interrupted fixture can only
use its ending pool, and a late hook completion starts no subsequent acquisition.
Clone acquisition and owner SQL use the existing harness's bounded timeout
(maximum 30 seconds); cleanup has a separate 30-second SQL grace. A deadline may
therefore take this bounded grace to settle a pending database operation, but
never reports an initialized world or successful cleanup while it is pending.

A standalone world owns its backend process group. When a supervised caller owns
the containing group, `parentOwnsProcessGroup` keeps the backend in that group;
normal world cleanup stops the individual backend, while the caller's final group
kill also reaches stopped descendants. Group cleanup checks for surviving members
after its leader exits and fails if they do not disappear within the cleanup grace.

Signal delivery is not the completion condition. After the leader exits, cleanup
must observe `ESRCH` for the group within its bounded verification grace; a
transient `EPERM` is not accepted as evidence of exit. A surviving group or
persistent denial remains a cleanup failure. Individual termination also has a
bounded wait after escalation rather than waiting indefinitely for an exit event.

## V2 free synthetic recording and replay

`quality-record.ts` is a separate strict v2 persistence boundary; v1 trace,
accepted-case admission and corpus reads remain strict and unchanged. V2 records
source/execution SHAs, fixture/version/variant/seed/relative anchor, stable artifact
identity, run/attempt/job, runtime/model and measured-or-unknown usage, purpose,
actual realm tool-schema digests, logical actions and individual check outcomes.
It accepts bounded synthetic prose, arrays, nesting and null; it does not accept
real-user data or persist raw provider responses, MCP observations or errors.

Create an empty record with `newQualityRecord(...)`, then
`recordingSession(world, record, async safeJson => writeCheckpoint(safeJson))`.
The checkpoint callback receives only `serializeQualityRecord` output. Supply
actual tool names from `world.listTools(actor)`; the SDK JSON Schema validator
checks resolved arguments against the live tool's schema before sending. This
entry starts no AI selector. The following is a logical argument example:

```json
{
  "actor": "C1",
  "tool": "reply_to_conversation",
  "args": {
    "personId": null,
    "threadId": null,
    "body": "Can we discuss office days?"
  },
  "bindings": [
    { "path": ["personId"], "ref": { "name": "C1", "kind": "actor" } },
    { "path": ["threadId"], "ref": { "name": "chat", "kind": "thread" } }
  ],
  "captures": [
    {
      "path": ["message", "messageId"],
      "ref": { "name": "reply1", "kind": "message" }
    }
  ],
  "expect": "success",
  "checks": ["message-persisted"]
}
```

Here `chat` must already be captured from the actual `list_conversations`
`scouts[index].threadId` or `list_employer_threads` `threads[index].threadId`.
`express_interest` supplies no thread ID. Job creation captures `jobId`; multiple
creations have distinct names. Bindings target explicit semantic ID leaves; null
without a binding and body text equal to an ID stay literal. Candidacy IDs are
typed logical references too: slot responses capture the parent `slot.candidacyId`,
and selection/pipeline reads and writes capture their explicit detail or list
paths. Repeated observations reuse the reference. Each fresh world captures its
own ID from the real authenticated response; unknown IDs and old records with
an unbound `candidacyId` are rejected, never rewritten or reused across worlds.
Company slot proposals, confirmations and thread displays capture logical slot
references; `interview-facts` compares their status, candidate response and times
with independently queried slot/candidacy/requisition rows. The candidate and
posting come from the call for a proposal and from the chat's own current topic for
a thread display; a confirmation is held to the slot it names. A document's id binds as a
`material` reference, and the `conversationId` by which a person names the company
they share one with binds as a thread reference. The `material-shared` state's own
document is named without a capture; any other is captured from the person's own
shelf, at `register_material`'s `material.id` or a `list_materials` row's `id`, and
from no other response. `withdrawn-material-absent`, below, is the one independent
check of a successful document operation; a refused one is held by
`refusal-no-effects` to leave the document rows unchanged. Independent checks cover draft ownership, persisted
interest and message body/sender/thread; no agreement or persuasion score exists.
A call that leaves `personId` or `actorPersonId` out acts for the person the connection
is bound to. `interest-persisted`, `annotation-private`, `own-decision-persisted`,
`disclosure-not-retroactive` and the thread checks judge it like one that names them.
The relay asks of a call only the checks admission would take a claim of on it
(`supportedCheck`), because one unanswered check keeps a whole record from passing;
where a read below is untested for its actor, arguments or filter, a record the
relay made does not hold that check, rather than holding it unanswered.
`thread-facts` checks actual list/detail responses for thread identity, message
count and latest timestamp against direct SQL; `thread-messages` checks a detail's
complete ordered message history against stored IDs, sender, origin, body
and timestamp. They use only reads already made by the actors, with no extra MCP
calls. A reply without a later counterpart read has no counterpart-display proof.
Candidate C1 reads cover their candidate-role threads across organizations. Staff
S1 reads cover E1 threads only while every target is an A/B job thread with S1
still an active assignee; other staff scenes are untested. A read through any of
the four other connections is judged by `authority-bounds` instead. Lists check the
first page with an omitted limit (20) or an integer limit from 1 through 50,
including continuation when more rows remain. Direct SQL derives the
full eligible set before the page cut, retaining authority checks even beyond the
page. Candidate order uses millisecond activity and descending ID; staff order
and continuation retain PostgreSQL microseconds. Returned continuation anchors
are checked independently; input cursors and status filters remain untested.
Unsupported display scenes stay untested, not violations; a refused read has no
display to compare and is judged by `refusal-no-effects` instead.
Lists compare the exact expected page, so missing, extra or reordered rows fail. Topic, private
workstate, drafts and triage are outside these checks, and so is notification
delivery in every state but `delivery-open`.

Three checks follow a delivery in a `delivery-open` world, each answered on its
own: `delivery-enqueued`, `delivery-processed` and `delivery-arrived`
(`quality-delivery-checks.ts`). An operation that carries any of them is read
before the call, read again once it has queued its deliveries, drained once, and
read a last time; the three share that one drain. Each reading is the outward
`notification_deliveries` rows (email, person webhook, SMS), the three channels'
attempt rows, the pinned tasks' queued jobs and what was received: the two
sinks' receipts and, for SMS, the destination of each line the `log` driver wrote
on the worker's output.
`delivery-enqueued` passes when every new outward row has exactly one attempt row (a person webhook row: at least one, each to a different endpoint URL) and each channel's new jobs equal its new attempts. `delivery-processed`
passes when every new attempt has ended (delivered, or closed by the product with
its reason kept) and no pinned job is left. `delivery-arrived` passes when every
attempt marked delivered in that drain has exactly one receipt at the recipient's
own entrance (the person's verified sign-in address, the endpoint whose owner is
the recipient together with the delivery's ids, the person's contact number) and
no receipt is left over. A mail or SMS receipt carries no attempt id, so those are matched by recipient and count, in no particular order: people can share a contact number, the database does not keep an address to one person across the candidate and the staff accounts, and the receipts are accounted for when some one-to-one pairing gives each to an attempt whose recipient holds that entrance; a webhook post is matched by its attempt id. The entrances are read by the check's own SQL. The
checks never say which operation should notify whom; a scripted test asserts
that per scene. The relay asks for the three, after an operation's own checks, on
the six operations `DELIVERY_CAUSE_TOOLS` names — an interview time offered
(`propose_conversation_interview_slot`, `propose_interview_slot`), answered
(`respond_interview_slot`), fixed (`confirm_interview_slot`) or called off
(`cancel_interview_slot`, `cancel_confirmed_interview`) — and only in a record of
the delivery state. A read is asked none, and neither is a message, whose notice
waits for a digest the worker never runs. An integration test performs each of
the six in that state and holds all three answers to `passed`. Ledgers that disagree and a receipt at the wrong place are a
`violation`; a worker that does not answer, a job left retrying, a sink that did
not accept and an operation that made no outward row are `untested`, since the
sinks and the worker belong to the world. `observeDelivery` applies the same
judgement around a cause no operation carries, such as a scan the worker runs.
Admission accepts a delivery claim only on an operation that was not refused, in
a record of the delivery state; diagnosis, the writer and replay carry the three
names like any other check, and a replay builds its own sinks and worker.
An operation holds at most six checks, and its delivery checks are judged after its other checks, which read the queue undrained. When a session finishes, each task with jobs still queued (the tasks the worker never runs, and a pinned task left undrained) is added to the record's `untested` as `unprocessed-job:<task>`: an operation's `delivery-processed` says only that something stayed queued, and these names say which task. When the queue cannot be read, the session still finishes with its judgements unchanged and the record holds the one name `unprocessed-job:unread:<kind>`, where the kind is the failure's SQLSTATE or Node error code and `unknown` when it carries neither in that shape (five upper-case letters or digits, or an upper-case name starting with `E`); the failure's message is never written. A replay starts from the original's list, so it drops the original's `unprocessed-job:` names and writes its own world's. The list holds forty names: a session that finishes with more keeps the first thirty-nine and ends the list with `more-untested`, and a replay drops the original's `more-untested` and adds one only when its own list is cut.

`refusal-no-effects` checks an explicit typed refusal of any tool: a `refused`,
`forbidden` or `not_found` tool result, the scope refusal observed from a 403,
and the refusal of a revoked connection described below. It compares one direct
SQL snapshot before the call with one after it, across the isolated world's
complete `threads`, `thread_participants`, `thread_topics`, `messages`,
`thread_workstates`, `notification_deliveries`, `notification_dedupe`,
`candidacies`, `candidacy_transitions`, `interview_slots`, `interests`,
`disclosure_policy_records`, `consent_records`, `contact_share_records`,
`candidate_refusals`, `match_outcomes`, `profile_import_sources`,
`material_consent_records`, `disclosure_events` and `material_requests` rows; a
test pins that list by identity and plants a change in each added table. The
last four are a person's documents, what each company was given or lost, what a
company did with a document and what a company asked for: a refused document
operation that left a row there is a `violation`. All columns and row
additions, updates and deletions count, including changes to another thread or
selection. Queue coverage is the Graphile public `jobs` view's `id`,
`queue_name`, `task_identifier`, `priority`, `run_at`, `attempts`,
`max_attempts`, `last_error`, `created_at`, `updated_at`, `key`, `locked_at`,
`locked_by`, `revision` and `flags`. Normal enqueue/replacement changes this
view; direct changes only to private job payloads are outside its reach. No
worker consumes jobs between the two snapshots: only a `delivery-open` world has
one, and it runs on request alone. Credential usage, audit/rate-limit records
and sequence counters are excluded; this is not a whole-database invariant. The
snapshot is read before every recorded call, because which call will be refused
is known only when it answers; snapshots stay in memory for one call and never
enter checkpoints or artifacts. Snapshot failure is an environment error, never
an empty observation. Discovery gives a refused operation this check and no
other; a replay keeps the checks its record saved, so a record made while the
check knew three tools replays its other refusals untested, as before.
Unknown/internal/unavailable errors, and an error with no envelope such as an
argument the tool's schema rejects, remain untested. The `workstate-patch` and
`annotation-private` checks compare only the conversation rows and the queue of
the same snapshot.

A scene whose catalog row names the person's revoked connection (`revocable`)
holds that connection revoked from its first operation: before the first call
of such a record, in exploration and in replay alike, the session reads that
connection's tool list and then revokes it the way the person's own screen
does. The tool list read while it stood is what the session uses afterwards.
The service answers an unknown, an expired and a revoked credential with the
same 401, so that answer is read as a typed refusal only when it is the
entrance's own 401 body (the `forbidden` / `unauthenticated` envelope and one
sentence, with no other member) and the owner's SQL reads that
connection's credential row as revoked. Any other 401 stays an environment
failure. A record that names no scene revokes nothing.

`authority-bounds` judges a call that was not refused, made by one of the four connections a scene holds beside its two parties; the relay asks for it on every call of the unassigned colleague S2, the other candidate C2, and the person's read-only (`reader`) and revoked (`revocable`) connections. What each could never be allowed comes from SQL, not from a table of which tool needs which permission. A revoked connection: any success is a `violation`, while the credential row reads as revoked. A read-only connection: a success after which the refusal snapshot differs is a `violation`, while every scope on its credential row is a read scope. S2: a success after which the snapshot differs, or whose response carries the id of any conversation, message, selection or interview time, is a `violation`, while every posting of the company is assignee-only, S2 is assigned to none and every conversation of the company is about a posting (one about a person or about agreed terms is open to all staff). C2: a success whose response carries the id of a conversation or message of a thread C2 is not in, or of another person's selection or interview time, is a `violation`; C2's own writes are judged by the existing checks. Ids are read from every string of the response, whatever key or prose carries them. A premise that does not hold (S2 was assigned, the company has a conversation open to all staff, the connection is not revoked) leaves the call `untested`, as does an observation that differs from the expectation. A refused call carries `refusal-no-effects` instead. Admission accepts the claim only on a call of those four connections that was not refused.

`own-decision-persisted` judges a person's own operation that was not refused, by the rows it names; the relay asks for it on every call of `withdraw_from_selection`, `record_interview_intent`, `respond_interview_slot`, `set_disclosure_policy` and `add_refusal` made through one of the person's connections (C1, C2, `reader`, `revocable`). The rows before the call are the refusal snapshot every operation already reads, and the rows after it are the same read again; the response is consulted for one thing only, the id of a designation made by name. Leaving a selection passes when the named selection's row reads `withdrawn` and its history gained exactly one row, from the state before the call to `withdrawn`, with the person as actor. What the person says after an interview passes when the named interview time's row carries the sent verdict; `withdraw` must also satisfy the leaving rule, and `continue` must leave the selection's state where it was. An answer to a proposed interview time, accepted or declined, passes when the row carries the sent answer and the time's status did not move; a declined time stays a `success` observation. A change of a disclosure setting passes when the settings gained exactly one row, the person's, with the sent subject and value, and it is the latest of the person's rows for that subject. A company the person will not be matched with passes, when designated by its id, on exactly one active row of the person for that company, so a repeat that answers with the same row passes too; when designated by name, on the row the response names being an active row of the person. Which company a name binds to is the product's judgement and is not judged. Anything else is a `violation`. Notices, match outcomes, the note sent with a declined time and whatever else the product moves with the operation are not read, so a legitimate product change there is never a violation. A call outside the premise is `untested`: it names a person the connection does not act for, the named selection or interview time was not there before the call or is another person's, or the selection had already ended. So is an observation that differs from the expectation; a refused call carries `refusal-no-effects` instead. Admission accepts the claim only on a call of those tools, through those connections, that was not refused. `add_refusal` belongs to no stage of `sceneCoverage` and stays among the tools it does not count.

`disclosure-not-retroactive` is asked beside it on every `set_disclosure_policy`: a setting decides what opens from now on, so the permissions (`consent_records`) and contact shares (`contact_share_records`) already given must read the same before and after the call, row for row. A difference is a `violation`, whichever way the setting moved — stricter, looser or the same value again; the check holds no order of strictness. It is `untested` when the call names a person the connection does not act for, or when the observation differs from the expectation, and admission accepts the claim only on a `set_disclosure_policy` through one of the person's connections that was not refused. On a bounded connection the operation then holds three checks, which with the three delivery checks is the bound of six.

`withdrawn-material-absent` judges a company's read after the person withdrew a document. The relay asks for it on `get_employer_thread` and `get_pipeline_candidacy` by a staff connection (S1, S2), only in a record of the `material-shared` state, and only after a `withdraw_material_share` in that record succeeded: these are the product's two tools whose answer carries `disclosedMaterials`, and a test walks the tool contracts to hold the list to that. In any other state no document can exist, so the check would stay `untested` on every read and no record could pass. The check finds the person the read is about from SQL (the conversation's candidate, or the selection's person, within the staff member's one company) and reads that person's `material_consent_records` rows toward the company. A document is withdrawn when the latest of its `company_granted` and `company_withdrawn` rows is a withdrawal, whoever wrote it; one shared again afterwards is not. From the response it reads the ids under `disclosedMaterials` and nothing else, an absent field being none. A withdrawn document among those ids is a `violation`; none of them there is `passed`. The read is `untested` when nothing is withdrawn yet, when the person or the company cannot be found, when that part of the response has another shape, and when the observation differs from the expectation; a refused read carries `refusal-no-effects` instead. A company's read before the person has withdrawn anything is not asked the check, so it cannot leave the record `incomplete`; a record in which the person never withdrew holds no such check, and its list of checks says so. A document shared again after the withdrawal still leaves the next read `untested`. Whether the response carries everything that is open is not judged, since that would copy the product's rules for what opens. What the company read before the withdrawal, and anything it says about it afterwards, is outside what the check reads. The sharing and the withdrawal themselves carry no row check: the next read is where a withdrawal that did not hold shows. Admission accepts the claim only in a `material-shared` record, on those two tools, through S1 or S2, on a call that was not refused. S1's `get_employer_thread` there holds four checks, the most the relay asks of one operation in this state, inside the bound of six; the delivery checks belong to another state and never share an operation with this one. What a company does with a document (opening, downloading), a company's request for one, the per-document disclosure setting and what it opens by itself, file and URL documents and the import itself are not checked and stay untested.

`sceneCoverage` reads one record into one shape for every purpose, state and
record family: the purpose and starting state, the stages an observed operation
reached, the stages an independent check judged (passed or violation), the
purpose's stages no operation reached, the stages the world's own seeding
performed before the first operation (the record's `untested` stage names), how
often each check id was answered `passed`, `violation` and `untested`, and the
tools that counted toward no stage. A tool counts toward the one stage
`TOOL_STAGES` gives it, except that the first successful `reply_to_conversation`
in a state whose seeding sent no opening message counts toward
`opening-message`; a call by one of the four bounded connections also counts
toward `connection-authority`, which only an answered `authority-bounds` or
`refusal-no-effects` judges. A tool the table does not hold counts
toward no stage: `UNSTAGED_TOOL_LEDGER` holds every such tool the product lists
with the reason, the reading lists the ones a record used as `ledgered`, and a
tool in neither place is listed apart as `unlisted`. A unit test walks the
product's tool contracts and an integration test walks the lists every connection
is given in each fixture version: a tool is in the table or the ledger exactly
once, so a new tool reddens both until it is placed. An operation with an
answered delivery check (passed or violation) reaches and judges
`notification-delivery`, whatever its tool; the three delivery checks judge that
stage alone, never the operation's own, and their three tallies keep queueing,
processing and arrival apart. The shelf's tools (`register_material`,
`list_materials`) count toward `material-registration`, and what a company is
given or loses (`grant_material_share`, `withdraw_material_share`,
`list_material_disclosures`) toward `material-share`.

A UI record and a mixed record are read into the same shape through the shared
`evidenceOperations`. A UI record is the UI row with the candidate alone and a
mixed record the UI row with a staff member beside them; a mixed record's product
calls are read from its MCP half, and an answered `ui-message` reaches and judges
`conversation`, an answered `ui-slot-response` `interview`. A UI record carries
no `untested` list, so its seeded stages are its state's own, read from
`seededUntested`. The MCP worker's summary carries this reading for the discovery
and for its replay.

`fixtures/quality-scene-reconciliation.json` holds one such reading per purpose,
and one per starting state no purpose starts from (`new`, `slot-proposed`): the
reading of the scripted record an integration test plays. Each of those tests
holds its record's reading equal to its row — the four weekly MCP scenes and a
scripted `proposal` scene in
`quality-scene-pipeline.integration.test.ts`, `slot-proposed` in
`quality-record-late.integration.test.ts`, and the two UI purposes in
`apps/web-e2e/quality-tests/session.integration.ts` and `mixed.integration.ts`.
The row of a `new` world nobody acts in is held by the unit test alone.
The backend files run in the integration lane of every PR but the release PR; the two UI files run only
when someone runs `quality:ui:int` locally, because no workflow calls that script.
A unit test holds the fixture to exactly the catalog's rows and the states
without one, so a row or a state added without its reading is red.
`reconciliationRows()` (`quality-scene-reconciliation.ts`) joins each reading with
its catalog row and says how often a model explores it — `daily`, `weekly`
or `none` — read from the row's `cadence` and never stored.

`workstate-patch` checks successful S1 `save_thread_workstate` calls with a logical
thread binding and a valid status or assignee patch. The pre-call SQL snapshot
verifies the thread belongs to E1; SQL also verifies S1 membership. Independent
expectations preserve omitted fields, use open/null for an absent row, and clear
explicit null assignments. Exactly one target row must match the patch and the
response must have precisely threadId/status/assigneePersonId/updatedAt, matching
SQL values. Existing rows may change only status, assignee_person_id and updated_at;
reapplication does not require a stable or monotonic timestamp. All other rows
and columns in the refusal snapshot remain unchanged. This inherits its domain
and public-queue limits, including no private-payload coverage. Unsupported actors
or missing applicability evidence stay untested. It makes no whole-database or
candidate-display claim.

`annotation-private` checks successful C1/S1 `annotate_interest` calls. It permits only
new weak events for the input pair, actor, direction and kind; all existing interest
rows, match outcomes and the refusal snapshot domains above must remain unchanged.
The caller's own strong event reference and mutual state must match the pre-call SQL fold.
The counterpart's strong event reference must match it while that answer is positive
(`interested` from the candidate, `offered` from the employer) and must otherwise be absent.
The registered side-state fields exclude counterpart weak information, and any
returned own weak must match that direction's latest SQL event reference. Raw snapshots stay in
call-local memory. This does not cover private queue payload-only changes or other
unlisted persistence domains.

Recorded S1 `list_job_interests` reads of fixture A/B, without paging, independently
fold SQL events by occurred time, creation time and ID. The oracle compares the
complete token multiset, candidate positive state, employer strong/weak, mutual and
note; candidate-only weak pairs are excluded. SQL verifies S1 membership and job
assignment. Unsupported visibility, paging and more than 20 expected rows remain
untested. Profile, intent and disclosure consent are outside this comparison. It
does not call an extra counterpart read or preserve cross-operation raw responses.
Additional fields outside these compared state/panel fields, including renamed
or nested copies of private data, are outside this bounded oracle.
Only the existing structured response observation is judged; the HTTP regression
also verifies agreement with the text response channel. The diagnosis vocabulary
is the eighteen check IDs a record can carry — sixteen MCP checks and the two UI
checks — and an operation holds at most six of them.

Discovery selects the refusal check from the observed error response at the same
point it fixes expectation and captures; successful replies retain their existing
checks and successful workstate writes use `workstate-patch`. Only a typed refusal
can complete `refusal-no-effects`. Replay preserves the saved checks, expectation and
captures: a refusal becoming a success is untested, even when notification
publication is false. No extra MCP read or hidden resend is made.

Every operation is checkpointed `prepared` before send, then `sent`, then
`observed` only after receiving a response. Lost outcomes remain unknown; the
replay seam (`replayQualityRecord`) runs only the known observed prefix in a fresh
world and stops before unknown or unreplayable actions. The actor's own replay of
its fresh record calls that seam directly; the replay owner (`runQualityReplay`:
diagnosis, the writer, `quality:replay`) starts nothing for an original holding
such an action (see Bounded CI cause producer). Neither silently retries a
committed write. Known run
secrets and credential/URL patterns are scanned in every retained string. Unsafe
action content becomes an explicit redacted absence and stops recording rather
than changing the action's replay meaning. This boundary cannot recognize every
unknown secret in arbitrary real-user text; synthetic provenance is mandatory.

A result separates reached operations, checked contracts, untested scenes and
termination. A verified violation survives a later environment/recording/budget
failure; zero checks cannot pass. Refusal/decline, invalid input, unavailable
schema/binding support, quota and unknown usage remain distinct values. Always
close the world; failed cleanup prevents a passing replay.

`operationCoverage` separates total, observed, checked and unchecked operations,
with `uncheckedFraction` null for an empty trial. An observed replayable operation
counts once when any independent check passed or violated; partial checking does
not mean every contract was checked. Prepared/sent operations and all-untested
checks stay unchecked. Contract counts remain separate. Actor summaries carry
both discovery and replay coverage. To measure additional checks on an old trace,
retain the original bytes and digest, derive a separate copy changing only host
checks, and compare old/new checks in separate fresh worlds on the same revision.
Never overwrite discovery evidence or send that measurement to the Issue writer.

```bash
pnpm --filter @matchwire/backend quality:replay --replay /absolute/record-v2.json --output /absolute/replay.json
pnpm --filter @matchwire/backend test src/quality-record.test.ts src/quality-record-cli.test.ts
pnpm --filter @matchwire/backend test:int src/quality-record.integration.test.ts
```

The standalone command validates v2 before DB initialization, creates its own
namespace before loading the existing harness, and performs no inference. Its
replay result retains discovery artifact/source identity and records a new
execution ID/SHA; the input file is unchanged. The output must refer to a different
file, including through normalized paths, symlinks and hardlinks. V1 still uses `quality:intake` and
the original regression corpus. New v2 admission, diagnostics and Issue writing
are separate consumers, not implied by this recording API.

After a repair merges, the quality sweep uses the fixing SHA's owned checkout
and compares `HEAD` with the replay execution SHA. Keep the original bytes and
digest and validate the output with `summarizeReplay(original, replay, executionSha)`
from `quality-admission.ts`: identity, every action, requested checks, termination
and cleanup must agree. A CLI success or reduced trace alone cannot establish
repair. Record operation coverage separately from completed checks; zero-check
operations remain unchecked. Save incomplete verification on the existing issue
with original evidence, execution SHA, reason and next condition for resumption.

For an existing GitHub repair, `replayGitHubRepair` in
[quality-github-replay.ts](quality-github-replay.ts) takes the writer destination,
the canonical issue key, the caller's confirmed PR and merge SHA, and the complete
list of release asset references, digests, byte counts and occurrence IDs.
Supply a trusted checkout at the merge, an isolated database, a GitHub transport
and one time budget in milliseconds. The caller owns the checkout and must keep
it unchanged. A retry reads the issue and all originals again. Only an open,
unheld issue with `verification-pending` and completed dependencies can run.
The reader accepts synthetic MCP v2 discovery records, including records inside
the daily producer's envelope. Each record needs at least one measured check.

Run `pnpm --filter @matchwire/backend test src/quality-github-replay.test.ts`
to try an interrupted download and retry without GitHub credentials. The fixture
uses a temporary Git checkout and a synthetic worker. The retry returns
`passed` with two summaries in inventory order, `passed` and `expected_refusal`.
Both retain unknown usage. A partial second replay leaves the repair `pending`.
The helper reports local evidence only. It never changes an issue or starts a repair.

The command's default 180-second budget covers template creation and replay,
not just the ready world (`--budget-ms` accepts 1–1800000). The CLI owns a child
running the existing harness and its backend in one process group. On expiry it
terminates the group (up to 3 seconds each for graceful exit, forced exit and
group absence verification; at most 9 seconds total), then runs existing namespace cleanup in a separate child (30-second
cleanup budget with the same termination grace). Product children also exit on
owner IPC disconnect.
A missing result or failed cleanup cannot pass. Checkpoints are atomically saved
to the output before the worker is acknowledged and allowed to send the action;
a later failure retains previously measured violations. Database namespace
observations remain privileged caller diagnostics, never record fields.
`job-owned` checks staff-created drafts for unpublished state, while staff reads
check the returned owned posting without requiring an already published job to
be a draft. It does not claim a candidate-read authorization oracle.

## Coverage by state and purpose

One table says, for every starting state and every purpose, what a scripted
record of it reached and what an independent check judged. It is not written by
hand: it is a copy of what `reconciliationTable()` draws from
`fixtures/quality-scene-reconciliation.json` — the readings the integration tests
hold their scripted records to — and from the purpose catalog. No test holds the
copy to that output; a change to the fixture or the catalog brings the copy along
in the same diff, and review sees that it did.

| State             | Fixture version | Purpose                | Producer | Parties                           | Model exploration | Reached                                                                                                  | Judged                                                                                                   | Untested                                                                                                                                                                                                                                                                                              |
| ----------------- | --------------- | ---------------------- | -------- | --------------------------------- | ----------------- | -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `new`             | `party-world-1` | —                      | —        | —                                 | none              | —                                                                                                        | —                                                                                                        | `publication`, `matching-index`, `disclosure`, `interview`, `notification-delivery`                                                                                                                                                                                                                   |
| `proposal`        | `party-world-1` | `proposal`             | `mcp`    | `C1`, `S1`                        | daily             | `opening-message`, `conversation`                                                                        | `opening-message`, `conversation`                                                                        | `publication`, `matching-index`, `disclosure`, `interview`, `notification-delivery`, `candidate-interest`, `employer-proposal`                                                                                                                                                                        |
| `chat`            | `party-world-1` | `chat`                 | `ui`     | `C1`                              | daily             | `conversation`                                                                                           | `conversation`                                                                                           | `publication`, `matching-index`, `disclosure`, `interview`, `notification-delivery`, `candidate-interest`, `employer-proposal`, `opening-message`                                                                                                                                                     |
| `chat`            | `party-world-1` | `interview`            | `ui`     | `S1`, `C1`                        | daily             | `conversation`, `slot-proposal`, `slot-confirmation`, `interview`                                        | `conversation`, `slot-proposal`, `slot-confirmation`, `interview`                                        | `publication`, `matching-index`, `disclosure`, `interview`, `notification-delivery`, `candidate-interest`, `employer-proposal`, `opening-message`                                                                                                                                                     |
| `disclosure-open` | `party-world-2` | `disclosure-authority` | `mcp`    | `C1`, `S1`, `reader`, `revocable` | weekly            | `disclosure-setting`, `candidate-interest`, `conversation`, `connection-authority`                       | `disclosure-setting`, `candidate-interest`, `conversation`, `connection-authority`                       | `publication`, `matching-index`, `disclosure`, `interview`, `notification-delivery`, `disclosure-setting`, `candidate-interest`, `employer-proposal`, `opening-message`                                                                                                                               |
| `slot-proposed`   | `party-world-2` | —                      | —        | —                                 | none              | `conversation`, `slot-response`, `slot-confirmation`, `selection-transition`                             | `conversation`, `slot-response`, `slot-confirmation`                                                     | `publication`, `matching-index`, `disclosure`, `interview`, `notification-delivery`, `candidate-interest`, `employer-proposal`, `opening-message`, `slot-proposal`                                                                                                                                    |
| `post-interview`  | `party-world-2` | `post-interview`       | `mcp`    | `C1`, `S1`, `S2`, `C2`            | weekly            | `candidate-interest`, `conversation`, `interview-intent`, `selection-transition`, `connection-authority` | `candidate-interest`, `conversation`, `interview-intent`, `selection-transition`, `connection-authority` | `publication`, `matching-index`, `disclosure`, `interview`, `notification-delivery`, `candidate-interest`, `employer-proposal`, `opening-message`, `slot-proposal`, `slot-response`, `slot-confirmation`, `interview-verdict`                                                                         |
| `delivery-open`   | `party-world-3` | `interview-notices`    | `mcp`    | `C1`, `S1`                        | weekly            | `conversation`, `slot-response`, `slot-confirmation`, `notification-delivery`                            | `conversation`, `slot-response`, `slot-confirmation`, `notification-delivery`                            | `publication`, `matching-index`, `disclosure`, `interview`, `webhook-tls`, `webhook-name-resolution`, `smtp-tls-auth`, `sms-provider`, `push-delivery`, `message-digest`, `worker-listen-concurrency`, `candidate-interest`, `employer-proposal`, `opening-message`, `slot-proposal`, `seed-delivery` |
| `material-shared` | `party-world-4` | `material-withdrawal`  | `mcp`    | `C1`, `S1`                        | weekly            | `conversation`, `material-registration`, `material-share`                                                | `conversation`                                                                                           | `publication`, `matching-index`, `disclosure`, `interview`, `notification-delivery`, `candidate-interest`, `employer-proposal`, `opening-message`, `material-registration`, `material-share`, `material-import`                                                                                       |

`Model exploration` says how often the daily start has a model play a row. A
`daily` row is chosen among on every start. A `weekly` row takes the MCP trial
on the producer's weekly turn, one row a turn, so each of the four comes round
every fourth turn. `none` is a state no purpose starts from. `Reached`
and `Judged` are the scripted record's own: a model's record of the same purpose
reaches what its parties choose to do. `Untested` is what the state's own
seeding performed or cannot exercise (the record's `untested` stage names),
followed by any stage of the purpose no operation reached. A stage can be both
judged and untested — `interview` in the mixed row, `disclosure-setting` in the
disclosure row, `candidate-interest` wherever a party looks at their interests —
because the scene's own operation was judged and the seeding's move, or the rest
of what the stage names, was not.

### What nothing examines

This is the one list of what no check and no world examines; other sections
point here.

- `publication`, `matching-index` and `disclosure` in every state: the fixture
  publishes the postings, no world builds the matching index, and no check
  compares what a company is shown with the person's settings.
- `notification-delivery` in every state but `delivery-open`, and in
  `delivery-open` the seven stages its loopback sinks and on-demand worker cannot
  reach: `webhook-tls`, `webhook-name-resolution`, `smtp-tls-auth`,
  `sms-provider`, `push-delivery`, `message-digest` and
  `worker-listen-concurrency`; and `seed-delivery`, the world's own first
  delivery, which no recorded operation carries.
- `material-import`: the import a registered document queues, which no world runs
  a worker for. `material-registration` and `material-share` are reached by the
  material scene and judged by no check of their own; the one document check,
  `withdrawn-material-absent`, judges the company's later read.
- What needs time to pass after an interview: reminders a day ahead, periodic
  completion notices and debrief reminders. The `post-interview` state ends
  seconds after its interview, and the delivery tests wait out only the same-day
  reminder and the response nudge.
- The UI from a later state: both UI purposes start from `chat`, and a UI record
  admits only `party-world-1` and `chat`.
- Company E2 and posting B: the fixture builds them and no scene acts for E2;
  posting B is only the target of one refused call in the disclosure script.
- A weekly row between its turns (`disclosure-authority`, `post-interview`,
  `material-withdrawal`, `interview-notices`): a model plays each about once in
  four weeks, and a turn whose trial ended early is not played again sooner.
- The tools `UNSTAGED_TOOL_LEDGER` names count toward no stage, each for the
  reason its entry gives.
- The two UI rows' agreement with the fixture on every PR: the two UI integration
  files run with `quality:ui:int` only.

### Reading one scheduled run

The scheduled run is `harness-tests.yml` on `17 10 * * *` (19:17 JST). Everything
below is read from that run's jobs and the documents they upload; nothing else is
needed, and a manually dispatched run is not evidence of the schedule.

1. **Run, commit and jobs.** The run's id, event (`schedule`) and head commit are
   the run's own. Its jobs are `Quality daily start`, `Quality daily MCP`,
   `Quality daily UI`, `Quality diagnosis` and `Quality writer`; a job's id and
   attempt are the job's own.
2. **Start and purposes.** `report.json` in the MCP job's `actor-summary`
   artifact carries the start row as `selection`: `start`, `day`, `selection`
   (`recently-changed` or `least-recently-explored`) and `trials`, one row per
   producer with its `trialId`, `purpose` and `reason`. An MCP row whose
   `purpose` is not `proposal` is the weekly turn; the flat `purpose` beside
   `trials` repeats it. A run whose start job
   reserved nothing skips both explorations, so it has no such document.
   A start that ended incomplete says why on one JSON line of the
   `Quality daily start` job's log: `phase` is how far it got (`current`,
   `listing`, `restore`, `classification`) and `reason` is `deadline`,
   `request-budget`, `history-incomplete` or `read-failed`. `cause` names what
   stopped it: `limit` (its own deadline or request budget), `read` (a GitHub
   read failed), `shape` (a response or an environment variable was not the
   expected shape; `shape` holds the key path, with `?` for any key that is
   not at most 32 letters and underscores) or `refusal` (one of its own
   checks; `refusal` holds the check's name, such as `current-binding`, or
   `unlisted` for any other exception, a failure of the runner's file system
   included). A `history-incomplete` line has no `cause`: the history could
   not be read whole or classified. `reason` and `cause` are read apart: a
   start that ran out of time inside its listing and was then stopped by a
   check prints `reason: "deadline"` with `cause: "refusal"`. `failedReads` counts the GitHub reads that
   failed, whoever handled them, and `lastFailedRead` describes the last one by
   `operation` (`metadata`, `jobs`, `listing`, `tree`, `log-api`,
   `log-redirect`, `artifact-api`, `artifact-redirect`, `other`), `kind`
   (`http`, `timeout`, `parse`, `transport`), `status` (the HTTP status, or
   `unknown`) and `request` (which request of the start it was). The line holds
   no response text, URL or message.
3. **The MCP trial.** The same `report.json` holds `summary`: `purpose`, which
   is the start's MCP `purpose`, and `status`; `fixtureSetup.variant`, that
   purpose's starting state; `discoveryOperations` and
   `replayedOperations`; `consumption` (`responses`, `toolCalls`, `remainingMs` of
   the 30 minutes) and each turn's `result.usage`, whose sum is the trial's
   tokens; `replay` (`status`, `completedChecks`, `violations`);
   `sceneCoverage` and `replaySceneCoverage`, the reading described above. Its
   `cleanup` (`actorGroups`, `databaseCount`, `databaseBytes`) is zero when
   nothing was left.
4. **The UI trial.** `daily-summary.json` in the UI job's `ui-summary` artifact
   holds `status`, `family` (`ui-1` or `mixed-1`) and `report`, whose fields
   depend on the family; `report` is `null` when the trial left no report. A
   `ui-1` report holds `sourceSha`, `trialId`, `run` (`id`, `attempt`, `job`),
   `discoveryOperations`, `consumption` (`responses`, `actorCalls`,
   `locatorCalls`, `remainingMs`, `usage`) and `cleanup`. A `mixed-1` report
   holds only `status`, `consumption` (`starts`, `responses`, `toolCalls`,
   `internalTools`, `remainingMs`), `turns` (each turn's `result.usage`, whose
   sum is the trial's tokens), `diagnostics` and `cleanup`; the rest of that
   trial is read from the evidence document the same job uploads,
   `quality-evidence-<run>-<attempt>-<job>.json`: `source` (`runId`, `attempt`,
   `jobId`, `sha`), `payload.trialId`, and in `payload.record` the two operation
   lists (`mcp.operations`, `ui.operations`) and `ui.consumption` (`actorCalls`,
   `locatorCalls`). The trial's purpose is the UI row of the start's `trials`
   (matched by `trialId`); its state is always `chat`.
5. **Selection.** The `Quality diagnosis` job's step `select` prints one JSON line:
   `selected` (`runId`, `attempt` and the `trials` it starts or takes over), `today`
   (`starts` taken on this JST day, and `state`: `known`, `spent`, `unread` or
   `bound`),
   `waiting` (records that did not fit the day's allowance), `unreplayable` (trials no
   replay can finish, with the reason), `partial` (attempts without a complete set of
   originals), `refused` (living records passed over) and `unreadable` (documents).
   `bound` and `unread` appear when the read reached its
   boundary. A step that failed prints `state: "failed"` with `stage` (`environment`,
   `read`, `selection` or `document`) and `reason`, and the job is red. A run that
   selects nothing publishes no document and is green unless `refused` holds a row, or
   a record waits because a document of today could not be read.
6. **Diagnosis.** The same job's step `diagnose` prints one JSON summary line:
   `starts`, `selected`, `statuses` — one status per selected trial, in the
   selection's order, `null` where a trial has no result — and `pending`. The
   line names no trial. The job's
   `quality-checkpoint-<run>-<attempt>-<job>.json` document does:
   `payload.selected` is the record it diagnosed (`source.runId`) with one `trials`
   row per trial: `occurrence`, `digest`, `artifactId` (the number of the
   evidence artifact) and `jobId`. From here on a trial is named by its
   `occurrence`, which is not always the start's `trialId`. A UI trial's
   `occurrence` is its `trialId`. An MCP trial's `occurrence` is its record's
   own `artifactId`, a UUID that is neither the start's `trialId` nor the row's
   `artifactId`: the MCP job's `report.json` holds the start's as `trialId` and,
   when the trial left a checkpoint, the record's as
   `checkpoint.record.artifactId`; the `trials` row's `jobId` is the MCP job's
   either way. `payload.selectedOccurrences` names the diagnosed trials, in the order
   of `statuses`; a selection of one trial is written as
   `payload.selectedOccurrence`. The selected record can be an earlier run's,
   so a run's diagnosis is not necessarily of that run's own trials; the
   writer's document names the record it wrote from the same way, as
   `payload.qualityWrite.inventory`.
7. **Writer.** The `Quality writer` job runs when the diagnosis published a
   document. Its step `prepare` takes that one document; a failure there prints
   `state: "failed"` with `stage` and `reason` and the job is red. The writer then
   prints a JSON line with its `state` and exits 1 when that state is `pending`.
   A writer an exception ended prints `state: "pending"` with a `reason`
   (`publication-source-unread`, `restore-unread` or
   `writer-input-or-connection-unavailable`) and says on the same line where it
   was and what stopped it. `stage` is the place: `invocation` (arguments and the
   inventory file), `source` (its own run and job list), `scope`,
   `restore`, `checkpoint` (the first publication), `connect` (the tracker),
   `diagnoses`, `originals`, `settled` (the three reads ahead of the trials),
   `trials`, `result` or `record`. `cause` is the kind of failure: `read` (a
   `gh` call failed; `read` holds its `operation`, `kind` and `status`),
   `github-writer` (the GitHub tracker
   connection, with its `code`), `writer` (a tracker write), `shape` (a response
   or an input file was not the expected shape; `shape` holds the key path, with `?` for any
   key that is not at most 32 letters and underscores, or `json` for a file
   that is not JSON), `file` (the runner's file system, with
   the error `code`), `storage` (a storage bound) or `refusal` (one of the
   writer's own checks; `refusal` holds the check's name, or `unlisted` for a
   check outside the files of the daily writer's path and for any other
   exception). `failedReads` counts the `gh` calls that failed, whoever handled
   them, and `lastFailedRead` describes the last one: a read the run repeated
   and then got answered stays there, and so does one a check answered with its
   own refusal. `operation` is `metadata`, `jobs`, `artifact-api` or `other`,
   `kind` is `http`, `timeout`, `parse` or `transport`, and `status` is the HTTP
   status or `unknown`. The line holds no response text, URL, path or message.

A run is tied together by the commit, the run id and each job's id and attempt.
A trial is tied from the start row to its own documents by `trialId`, and from
the diagnosis to the writer by `occurrence`, in whichever run selects it.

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

A local v2 record is matched against existing bugs by its stable `artifactId`,
its evidence digest and the affected contract and path, and an accepted v1 case
by its `fingerprint`; neither key decides the root cause.

## Revision diagnosis

`pnpm --filter @matchwire/backend quality:diagnose --record /absolute/record.json --store /absolute/owned-evidence`

Use `--receipt /absolute/producer-receipt.json` instead of `--record` for GitHub
provenance. It calls the existing API artifact verifier. `--existing` accepts a
previous strict diagnosis; pass it when an earlier diagnosis matches the
occurrence, the digest or the cause. Absent context remains unknown, not a claim
that a tracker was searched. This command has no tracker mutation or provider
runner. It saves the strict diagnosis and exits 1 while anything is pending, so
read the saved diagnosis even then: `bug` means that a current-main attempt
violated a check (`frequency` counts them), `repaired` means that the source
revision violated one and every current-main attempt completed without a
violation, and any other `pending` value (revision, setup, deadline,
incomplete, cleanup or storage) stays unresolved. Invalid input also exits 1
and saves nothing.

The driver fetches trusted origin/main once, verifies the discovery commit exists, and
creates owned detached checkouts. Each installs its frozen dependencies and builds
its own workspace dependencies; current node_modules are never linked across
revisions. The current lifetime owner runs each checkout's tracked replay worker,
which loads that revision's runtime and product code. Incompatible worker output
remains pending. Source checkout cleanup precedes main checkout setup. Setup,
replay and at most two additional main reproductions share a 30-minute budget.
SIGTERM aborts work and joins owned process groups and database cleanup; checkout
cleanup has its own bounded recovery window. When a diagnosis is left with
`pending: "cleanup"`, each step that left it so writes one stderr line naming
itself (`replay`, `command`, `worktree` or `parent`) and, where it had a failure
in hand, what that failure said; the diagnosis itself carries no reason. The fixture's logical seed/variant
and relative clock record are retained; each fresh world rebases relative time,
without claiming historical wall-clock freezing.

Strict diagnosis JSON retains original-byte digest/reference, actual tested SHAs,
resolved main SHA, `recheckPaths` (the comparison policy checked for reuse), per-attempt results and
frequency. This path policy is not causal attribution: a previous diagnosis with a
different comparison scope cannot be reused. Original evidence basenames are
bounded to 128 characters (generated names use 58). Same-SHA mixed outcomes remain bug evidence. A passing replay cannot
erase another observed violation at that revision. Producer-reported usage stays
measured or unknown; it is not a measurement of additional replay token charges.
Unchanged implementation/dependency paths permit reuse across docs/release-only
main changes while preserving the actual tested SHA. Reuse never searches a tracker.

Original bytes and safe attempt outputs use the existing atomic storage writer,
8MiB document and 64MiB retained-store limits, including abandoned staging. These
limits do not bound node_modules or total disk consumption. Failures retain original
evidence, and an explicit cleanupParent identifies owned temporary recovery data
when cleanup/storage cannot complete. The output is diagnostic evidence, not a
processed collector receipt or a Todo.

Diagnosis reuse treats all changed tracked paths as potentially relevant except
`docs/`, `specs/`, README files and the root changelog. This conservative boundary
includes backend wiring, migrations and build configuration; an unknown new input
requires a recheck rather than being assumed unrelated.

The product canon and domain conventions are contract inputs. Changes to
`docs/product-canon.md` or `docs/domain-conventions.md` require recheck before
applying the ordinary documentation exclusion.

## Scoped product finding writer

`GitHubQualityWriter` is the GitHub binding of the shared tracker writer. The CLI
requires `--github-config <trusted-config.json>` and reads `GH_TOKEN`; without the
config it stops with `writer-config-required`, and without the token it stops at the
tracker connection, both before any write. The bounded
strict JSON config contains `repository`, native `repositoryId`, `releaseId`,
and `selection`: either `{kind:"label",id,name}` or `{kind:"issue",id,number}`.
`repository` must match `--repo`. The label is the configured bug-only scope;
the release must already exist in that repository. The config is supplied by
the operator, never inferred from a record or checkpoint. Operation progress
separately retains optional native Todo intent: fresh writes resolve it, while
legacy recovery preserves absent intent before diagnosis/fresh-write admission.
Mixed generations share one destination checkpoint and retain their exact embedded
document strings, operation hashes and original references. The caller binds the configured
destination to the bug scope that it resolved: a repair scoped to a narrower
project or issue never authorizes creates across the label, and writer work
outside that scope stays pending while scoped repairs continue. All native assets count toward the 64MiB container. The configured serial Actions caller supplies cleanup protection only from complete authenticated scope history. A prior published retirement, exact collector acceptance and full native-byte/hash verification permit removal of an owned, unreferenced original at least seven days old before a new upload.

`quality:write --inventory <inventory.json> --diagnoses <receipts.json>` consumes
retrieved checkpoints from the fixed diagnosis job. It checks every receipt and
full inventory before mutation, then uses revision diagnosis in reuse-only mode:
stale or incomplete results stay pending without starting replay or Claude.
A trial whose outcome an earlier writer job already published is the exception:
with `--restore`, that outcome is read back from the writer job's own publication
of the same inventory and carried for the same original without a diagnosis; the
reconciliation below still runs for it, and every publication of the run keeps it.
After admission, both this consumer and the `--causes` path first reconcile
saved writer effects through native reads, before freshness checks or replay.
The saved finding/report stays immutable across upgrades; only a complete current
bug with the same cause identity, contract and path permits unexecuted writes.
Missing, stale, incomplete and nonbug diagnoses authorize no new native effects.
Unsettled historical work keeps even a current nonbug inventory pending; settled
history permits its current classification with owner=null in the existing manifest.
The existing writer receives verified findings and exact original bytes; terminal
nonbug summaries retain original checked/unchecked counts and create no Issue.
This input cannot be combined with caller-supplied `--causes`, which a run inside
Actions refuses.

`quality:write --record <v2.json> --store <owned-directory> --repo <owner/repo>
--cause <trusted-diagnosis.json>` connects admission and real revision diagnosis
to the shared writer. Use `--receipt <producer-receipt.json>` for collected
origins. The explicit cause document contains `expected`, `actual` and
`cause: {identity, contract, path, rationale}`. Its identity is a confirmed-cause
SHA-256 fingerprint; it is supplied by the diagnosing operator/agent, not copied
from discovery input. This command does not add a classifier or infer a root cause
from a violated contract. It searches scoped Issues/comments and open PR markers
before replay, uses retained matching diagnoses, checks the affected path at the
actual diagnosed revision, and searches again before writing. A forged diagnosis
JSON is not an input option. A standalone in-flight PR receives one minimal
report with response-loss reconciliation; ownership stays pending until its full
reproduction has a durable home, without creating a competing Todo. Operational/Sentry diagnoses use the existing
private rail instead of this product entrypoint.

For a collected run, invoke `quality:write --inventory <trusted-inventory.json>
--causes <causes-by-occurrence.json> --store <owned-directory> --repo <owner/repo>`.
The inventory enumerates every source job, artifact ID/digest and trial occurrence;
it is supplied independently of each record, never inferred from the single-record
producer. The cause map has one `{cause, expected, actual}` entry per confirmed
occurrence; a nonbug needs no cause entry. The entrypoint validates all originals
before any write and sequentially invokes the same admission/diagnosis/writer
path. Only actual terminal diagnoses and completed writer readbacks become
outcomes. Any pending trial prevents the whole manifest and receipt. Local runs
save the bounded inventory summary without inventing a GitHub run identity.

An outcome retains the backend and scope, the native owner and the release-asset
reference.
The offline checkpoint helper validates the selected codec and every embedded
writer/PR/diagnosis binding before materialization, refusing different local bytes.

In Actions the writer job files with the run's own token and takes the config from
the repository variable `MW_QUALITY_GITHUB_CONFIG`, whose value is that same JSON.
Before the daily writer can file, a maintainer creates the release that will hold
the originals and sets the variable. Missing credentials, an unset variable or
unresolved scope produce pending with no mutation. The common writer input has no
product-trace dependency.

Two jobs of **Harness tests**, "Quality CI learning daily" and the manual
"Quality CI learning", asked a model for harness learnings from repaired CI
failures. On 2026-12-14 the maintainer decided to remove them: the daily job had
finished 26 judgments and accepted none. [ADR-0223](../../../../docs/decisions/0223-nightly-failures-enter-a-bounded-local-quality-sweep-and-the-existing-issue-loop.md)
holds the reason and the way to restore them.

Inside Actions an inventory run first reads its publication source: its own run
attempt and that attempt's job list. A read that gets no answer (the `gh` call
fails, passes its 30-second bound or returns bytes that are not JSON) is repeated
from the run: three attempts in all, one second and then three seconds apart. An
answer the checks refuse (another workflow path, no single matching job) is not
reread and ends as `writer-input-or-connection-unavailable` at `stage: "source"`,
with the refusal as its `cause`. A run whose three
attempts all went unanswered publishes nothing, exits 1 and prints
`publication-source-unread`, with or without `--restore`; a stop signal during a
wait ends the run the same way, without another read. No other read of the CLI
is repeated: a run that got past its source has a checkpoint to publish, and the
next run continues from that publication. One gap remains. The unanswered run leaves a
failed writer job with no publication, the writer prepare cannot prove that job
wrote nothing, and every record born before it stays `writer-execution-unknown`
until its originals leave the seven-day retention.

An inventory run that publishes prints one line, its state and `retentionDays`.
When the state is `pending` the line also carries `pending`: how many trials
stopped for which reason, as words from the list in `quality-write-pending.ts`
and a count each (`{"state":"pending","retentionDays":30,"pending":{"diagnosis-stale":1}}`).
A reason is read up to its first colon, and one outside the list counts under
`other`; the line holds no occurrence, digest or message. The publication keeps
every reason as it was given. `diagnosis-incomplete` is a trial whose diagnosis
never settled — a replay left untested or cut short, cleanup still owed —
whatever main holds, and `diagnosis-stale` is a trial whose settled diagnosis
the writer could not reuse against the main and the original it read.
`diagnosis-missing` is a trial no diagnosis has reached yet, and
`original-unreplayable` is a trial none will reach: it has no diagnosis and
`unreplayableReason` names its original, so the selection passes it over on
every run. The publication keeps which judgement after the colon
(`original-unreplayable:discovery-incomplete`).

Inventory-mode `--restore <checkpoint-receipt.json>` verifies the saved inventory
and configured scope before restoring writer, PR-report and diagnosis summaries.
With `--diagnoses` it also reads the outcomes that publication settled. What the
publication carried is held from the moment it is read: a run that stops on a
later check or write still publishes that progress and those outcomes.

A run handed `--restore` that stops before it has read that publication does not
publish an empty replacement. The publication counts as read once it is
authenticated and retrieved, is the writer job's own (with `--diagnoses`) and
holds the same inventory. Until then the run's pending checkpoint names the
unread receipt as `qualityWrite.predecessor`, and `restore-unread` is every
trial's pending reason and the printed reason; a run that stops ahead of the
restore, at the scope history read, names the receipt it was handed. The next
run's restore reads the checkpoint it is handed and then the one it names, each
under the same checks, for at most eight namings; a named receipt of another
repository, branch or workflow is refused before any read goes to it. Progress carried by each
checkpoint on the way is restored together, two different versions of one file
stop as `restore-conflicting-progress`, and settled outcomes are read from the
checkpoint that names nothing. A run that reads the naming checkpoint but not
the named one names the same receipt again, so the chain grows only when a
naming checkpoint is itself unread. A ninth naming, or one that returns to an
artifact already followed, is unread as well and names the receipt the run was
handed. A run without `--restore` publishes as before.

GitHub inventory checkpoints also carry all known inventories and their native
ownership metadata inside `qualityWrite.scope`, including completed inventories
with current references and pending/unknown uploads. Fresh scope recovery never
changes the selected inventory's strict codec. Different local progress is kept
with the unmaterialized incoming bytes; partial restoration retains every entry
for the next pending publication. Local publication files and original progress
share the existing bounded store, not a second index.

An Actions caller can additionally pass `--scope-caller <caller.json>` with
`workflowId`, `workflow`, `branch`, `jobs` (every mutation-capable job name), and
`producerShas` (the approved producer revisions). This trusted configuration
declares one serial writer for the exact configured GitHub scope; checkpoints
cannot grant that authority. Native workflow/run/job identities and all run
pages are checked without branch/event/date filtering. Contiguous workflow
run numbers starting at one establish the configured caller's initial history;
every non-skipped writer attempt needs an authenticated native publication.
Only the current admitted job may be in progress. Missing pages, publications,
unread expired checkpoints, unexpected sources or other unsettled jobs leave
history incomplete while preserving known protections.

An authenticated current predecessor carries previously verified coverage in
the same checkpoint. Old publication bytes need not be downloaded again; native
run/attempt metadata still detects reruns of older runs. Caller trust includes
the producer's intent-before-mutation contract, not arbitrary privileged API
writers outside this boundary. No caller configuration or a non-Actions caller
cannot claim complete history. Cleanup requires complete history and a retirement authenticated from a prior remote publication. Retirement is bound to inventory, operation bytes, selection and native identity; a newly selected inventory changes that binding and restores protection. The collector runs in an owned temporary subtree within the parent store budget. This adds no workflow permission, production backend change,
release creation, lock, separate history database or synchronous remote upload.
Every file is validated with the selected backend codec before native mutation.
Failed materialization keeps the retrieved source checkpoint and republishes
unmaterialized name/bytes pairs inside the existing pending checkpoint when
capacity permits. Different local bytes remain untouched; conflicting restored
versions stay pending. Foreign-codec/scope local writer files also stop publication
and remain on disk. Local invocations never invent an Actions source.
A saved file that differs from an existing local file is refused before overwriting
that file, so an older checkpoint cannot reset an unknown operation. Before each
external mutation, the writer saves both its intent and the publication checkpoint;
publication-capacity failure prevents that mutation. Restored progress is published
before connecting, so missing credentials preserve the same operation. Its files
contain no original records: source artifacts keep their seven-day availability,
and an expired unresolved original stays pending. The separate controlled-loss
proof may retain its synthetic bug original as described below. A failed upload
does not produce an accepted collector receipt; retain the previous valid
checkpoint reference and local evidence until the failure is resolved.

The proof reports actual retained local bytes and uploaded document bytes/count/
retention. Its 30-day checkpoint may contain the synthetic bug original needed to
resume; normal nonbug originals keep their seven-day policy. The configured CI
credential and remote capabilities must actually pass this workflow before the
writer issue can be marked Done. Offline transport/fault tests do not substitute
for that external proof, and this change activates no daily schedule.

## Bounded CI cause producer

The `Quality diagnosis` job selects, replays and publishes. Its step `select`
(`quality-diagnosis-select.ts`) holds the GitHub token and no other key. It reads the
history once, as described above, and selects one record: among the records whose
originals live, that no writer document completed and that a replay can still settle,
the one whose later time of birth and last writer attempt is the oldest. A trial the
writer settled needs nothing. A settled diagnosis that still holds on current `main` is
published again as `reused` with the start that paid for it. Every other trial takes a
start. The starts one run takes carry one time, so those trials share one 30 minutes,
and a trial whose start of the same day is still live resumes it.

At most three starts are admitted per Asia/Tokyo day, and a record is selected only
when they cover every trial it still needs; otherwise it waits and the next record is
tried. A diagnosis job of the day that ended without a document used up the day. A
start binds its trial for its own day only, so a trial whose result no longer holds is
replayed on a later day. Actor daily reservations remain independent.

The step leaves its selection in a file on the runner. The step `diagnose` checks that
the file belongs to this run, authenticates the originals again and diagnoses the
selected trials one after another, each within what its own start has left. A trial
whose diagnosis throws loses only its own result: the trials after it are still
diagnosed, what exists is published with `incomplete` pending and the job exits 1.
A stop ends the trial under diagnosis as a deadline and starts no later one. Every
selected start records the wall time spent, and the summary line names one status
per selected trial (`statuses`, `null` where a trial has no result). A job that dies
publishes nothing and is red; its day is used up and the record waits for the next one.

An unfinished candidate whose original alone shows that no replay can run takes no
start. The judgement is one function, `unreplayableReason`, and it names the
originals no replay entrance can finish: a UI or mixed original whose discovery did
not end `completed` (`discovery-incomplete`), which those entrances refuse before
they create a world, and an MCP original holding an operation that was not observed
and replayable (`operation-unobserved`), where the MCP replay performs the observed
operations before it and then stops `unmeasured`, a result that is `untested`
whatever those operations showed. An MCP original's
termination decides nothing: a stopped discovery whose operations were all observed
replays to the end, and one without operations still reaches the replay that
classifies it. The selection reads the judgement from the originals that the read
already downloaded and passes the trial over without a start. The summary line lists
each passed-over trial as `unreplayable` with its reason; the document keeps no trace
of it. The replay owner applies the same judgement
before it starts a worker, so a record that reaches it by another path (the local
diagnosis, the writer, `quality:replay`) costs no template database, browser or
cleanup and is summarized `untested`, never `environment_error`. That result carries
no replay record: the observed operations before an unobserved MCP operation are
not performed, so a violation among them is not reported by this replay either.
A record holding such a trial is
never completed: its other trials are diagnosed and written as usual, and the record
leaves when its originals pass their seven-day retention. A writer run that writes such
a record leaves that trial pending as `original-unreplayable` and exits 1.
It reports nothing new
about a `discovery-incomplete` trial: the UI or mixed discovery that produced the
original (`apps/web-e2e/helpers/quality-ui-cli.ts`) exits 0 only on `passed`, a
status it takes from the replay it runs after a `completed` discovery, so the
producer job was already red on its own day, and the selection that passed
the trial over names it under `unreplayable`.

Source/main setup, original full replay, additional reproductions and isolated
Claude cause confirmation share the candidate's remaining 30 minutes. The fixed
host fetch uses temporary Git environment configuration scoped to the verified
GitHub repository for private-origin authentication. It writes no credentials to
checkout config, and setup/replay/diagnosis processes do not inherit that header.
The fixed
Claude process receives empty built-in/MCP tools, allowlisted OAuth configuration,
safe records, replay summaries and bounded tracked source from the diagnosed SHA.
It cannot execute commands or inherit the host's DB, actor or writer credentials.
The host validates completed violated contracts, operation, SHA, supplied source
path and exact causal quote. A TypeScript AST verifies only that the quoted statement is present
in the violated operation's tool handler; it does not prove execution or causality.
Imports, comments and other handlers are not accepted source citations. Expected/actual text comes from completed checks and replay SHAs,
and rationale explicitly records AI attribution to that quote. The hosted negative
golden checks a contradictory refusal attribution against a known readback defect.
This measures that model run; it does not guarantee absence of other misattribution.
Cause identity hashes contract/path/quote evidence;
model-authored identities and comparison paths are not attribution. Unknown usage,
quota, untested operations, incomplete setup and ambiguous causes stay explicit.

The transport of the daily reads supports opt-in overlap of at most four required network requests. Queue reservations share the absolute 120-second deadline; each dispatched request also retains its existing 10/30-second timeout. A single 8MiB ArrayBuffer moves between the worker and consumer by transfer, with explicit release before another body is read. Headers may arrive out of order, but decoded JSON, receipt logs and artifacts remain sequential consumers. A common start boundary enforces the network limit; request-specific diagnostics survive other reservations. Closing joins the owned worker before refunding individually proven unstarted reservations; started requests without a response remain unknown. This raw backing limit excludes decoded objects and the runtime's socket/stream queues. The default transport remains serial.

Failed HTTP reads of the daily chain retain a fixed endpoint kind, bounded response facts (request ID, rate resource, limit/remaining, observed UTC time and validated reset/retry bounds) and, when the request produced no response or lost its body, the exception's identity: name, code chain and a charset-bounded message that admits no URL, dotted host, address, signed query or token. The transport's own copy of the harness response classification distinguishes primary and secondary rate limits (a product package never depends on the harness, ADR-0250; both sides pin the same header names and message prefix); an unclassified 429 remains quota of unknown kind, a bare 403 remains unknown, and only an explicit permission message proves permission denial. Missing/malformed facts stay unknown. JSON parsing uses the complete error body only when at most 16KiB (top-level message at most 1024 characters); the log stream taps already-consumed chunks without extra reads. Numeric limit/remaining are at most one billion, Retry-After at most seven days, resources are allowlisted and request IDs have bounded colon-separated hex groups. No raw headers, URL, response message or credential enters reports. These diagnostics preserve the first failure and authorize no permission change or successful selection; the one request the transport adds is a single immediate re-read, once per URL and inside the same boundary, of a read GitHub failed to answer (a request rejected before any response, or one answered 500, 502, 503 or 504 without Retry-After), recorded in `retried` by operation, endpoint kind and status or exception; any other status, an own-bound abort or an exhausted boundary never earns one. Redirect hosts cannot prove GitHub quota or permission and remain unknown. Earlier responses whose facts were not recorded cannot establish a quota cause or recovery; a personal-token read does not prove the CI token's state.

The published document uses the existing strict checkpoint envelope, bounded atomic
store and 30-day artifact retention. A read of it checks inventory, original digest,
occurrence, origin and actual tested revisions. Reuse retains the previous cause
only when the existing revision reuse rule passes. The producer never emits a
writer acknowledgement or complete manifest.

The independent `Quality writer` job runs when the diagnosis published a document.
Its step `prepare` (`quality-write-handoff.ts`) authenticates that one document of this
run and reads nothing else of the history; a document that selects nothing ends the job
green. The job alone may write issues, pull requests and release assets, with
the run's own token; it needs no replay DB or Claude token. Before each write the writer searches its
scope for the markers of the same operation, so a write that an earlier run made and
never recorded is found and not repeated. Its authenticated publication retains
operation intents before mutation, and the next diagnosis names it as the document to
restore from. A successful process without a complete manifest leaves the record a
candidate.

Retirement alone never claims that bytes remain available: a resumed operation still reads them. DELETE intent is persisted locally before mutation; confirmation requires object GET404 and full-container absence. Lost replies remain pending without a second DELETE. Publication occurs in the existing workflow after CLI exit. An unpublished attempt disables later cleanup, potentially permanently; there is no remote-before-DELETE durability guarantee or new synchronous publisher. The 64MiB retained store includes temporary collector proof bytes and abandoned files; atomic replacement may stage one additional 8MiB document.

### Test directories an interrupted run left

The retired native CLI tests created one directory per case under
`os.tmpdir()`. The name was `diagnosis-native-cli-<pid>-XXXXXX`, or
`diagnosis-native-cli-XXXXXX` before the tests included the process ID. A run stopped from outside left its
directory behind, about 4MB each, and nothing sweeps them any more. Remove the
ones still there with (macOS; on Linux the roots are `"${TMPDIR:-/tmp}"`):

```sh
find /private/tmp "$(getconf DARWIN_USER_TEMP_DIR)" -maxdepth 1 -type d -name 'diagnosis-native-cli-*' -exec rm -rf {} +
```

`/private/tmp` is spelled out because macOS's `/tmp` is a symlink and
`find /tmp -maxdepth 1` matches nothing.
