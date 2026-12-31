# 0224 — Quality exploration replays logical traces in isolated real MCP worlds

Status: Accepted (2026-09-05)

## Context

Fixed journeys, stateful exploration and party-owned AI discovery need the same
reproduction substrate. In-memory transports omit HTTP authentication and mocks
cannot establish persisted ownership. Replaying raw identifiers also silently
depends on the original fixture, while storing arbitrary observations can retain
credentials or counterpart information. Product intent belongs to the canon,
not an exploration agent's judgment.

## Decision

Use a test-only real HTTP MCP world over an owned clone from the existing DB
test harness. Seed distinct candidate and employer principals with person-bound
OAuth credentials. Perform actor actions through MCP or owned, hydrated UI forms. Use direct database
reads only as independent persistence/display oracles, never as action substitutes.
Keep the strict v1 world serial because its pools/providers are process-global.
For independent party connections, give each world its own backend process and
clone. Seed versioned profiles/postings through the existing domain writers, then
seed every starting state's prerequisites through real HTTP: proposal and chat,
and the later states — an opened disclosure setting, a proposed interview slot, an
interview that has ended and been judged, a proposed interview slot in a world
that delivers its own notices, a document the person registered and shared with
the company. A past interview is one the tools
scheduled seconds ahead and the real clock then passed; no row is inserted or moved
and the product gains no clock seam. Credentials and a person's delivery entrances
(a verified sign-in address, a verified contact number, a webhook endpoint) are
part of the foundation, so a state that needs wider credentials or those entrances
belongs to a later fixture version and the earlier version keeps building its own
states unchanged; a record replays on the version its state names. Mark seeded
publication and every seeded move untested, along with matching readiness,
disclosure, the interview itself and notification delivery. A delivery world names
instead the seven things its loopback sinks and on-demand worker cannot reach
(webhook TLS and name resolution, SMTP TLS and authentication, an SMS provider,
push, the message digest, a listening concurrent worker) and its own first
delivery; a registered document's import, which no worker runs, is untested too.
Each state's list is read without building a world, and a world whose seeding ends
with any other list fails. Expose safe metadata separately from privileged in-memory owner and
actor-specific connection handles. Restore/release every acquisition on normal
completion, failure, abort and deadline, stopping process groups before clones.
The fixed Web server and independent backend reuse the same test-only environment,
network preload and reverse-order resource release; no provider secrets or actor
credentials enter the product process environment.

Keep v1's accepted corpus strict. Add a separate v2 boundary for bounded synthetic
JSON and free prose, with explicit path-specific logical bindings and unique
captures at actual structured response paths. Candidacy IDs follow the same
rule as slot IDs: capture the parent from actual slot responses or explicit
selection/pipeline detail and list paths, and resolve the fresh world's value
before each consumer call. Unbound legacy candidacy arguments are invalid, not
a migration opportunity; an ID embedded in free prose remains literal.
Preserve arrays, nesting, null and
literal text without UUID substitution. Record source/execution SHA, stable
artifact and run identity, relative fixture clock, runtime/model/usage and actual
realm tool-schema digests. Validate resolved arguments against tools/list before
send; unsupported capture/oracle targets are unmeasured, never product failures.
Keep independent oracles limited to explicitly supported contracts: interest,
draft ownership, message persistence, thread display facts and ordered message
display, and unchanged conversation, selection and document rows after an explicit typed
refusal of any tool, plus private annotation writes and recorded employer interest
panels, successful S1 workstate patches, and S1 interview-slot proposals, confirmations
and thread slot displays against independently queried slot/candidacy/requisition rows, and a
person's own leaving of a selection, word after an interview, answer to a proposed
interview time, change of a disclosure setting and designation of a company not to be
matched with against the rows each names, read before and after the call; a change of a
disclosure setting must also leave every permission and contact share already given as it
was; and a company's read after the person withdrew a document against that person's
share and withdrawal rows — it must not carry a document whose latest row toward the
company is a withdrawal, and a read made before any withdrawal is untested rather than
passed. The relay asks it only in the state that starts from a shared document and
only after a withdrawal in the same record succeeded, and it never judges whether
everything open is shown. In the delivery state, an interview
time offered, answered, fixed or called off is also asked three checks, each
answered on its own: that every new outward notification row has its attempt and
its queued job, that one drain ended every attempt and left no pinned job, and that
each delivered attempt has exactly one receipt at the recipient's own entrance.
They hold the product's rows, the queue and the receipts against each other and
never say who should be notified; silence of the world's own sinks or worker is
untested, never a violation, and no read and no message is asked them. Workstate checks derive the expected
patch independently from input and the previous SQL row, permit only status,
assignee and update-time changes on an existing row, and require an exact response
shape. Reapplication permits a fresh timestamp; all other snapshot rows and columns
must stay unchanged. Annotation checks allow only the targeted weak history append, compare
strong state and outward effects, and forbid counterpart weak response fields.
Panel checks independently fold SQL events for qualified fixture reads; they do
not claim profile, intent or disclosure-consent coverage. The testing README names the domain tables and public queue
columns; credential/audit records and sequence counters are outside that check.
Keep the before/after snapshots in one call's memory, never in evidence.
Discovery selects applicable checks with the actual outcome and captures;
fresh-world replay never changes the saved checks, expectation or captures.
Unknown errors and failed snapshots cannot complete a refusal check.
A call that was not refused is judged for the connections a scene holds beside its two
parties — the unassigned colleague, the other candidate, the person's read-only and
revoked connections — by what SQL says that connection could never be allowed: any
success of a revoked connection, a changed row behind a read-only one, a changed row or
another's conversation, selection or interview time behind the colleague, another
person's behind the other candidate. The premise is read from SQL, never from a copy of
the product's permission table — for the colleague: every posting assignee-only, none
assigned to them, no conversation open to all staff — and when it does not hold the call
is untested.
A scene that names the person's revoked connection revokes it once, before its first
operation, through one entrance shared by exploration and replay; a revocation is the
person's own act on their screen, never a recorded tool call. The service answers a
revoked, an expired and an unknown credential alike, so that answer counts as a
refusal only when the owner's SQL reads the connection's credential as revoked.
At the recorded-operation entrance, explicitly opt into observing the same
tools/call HTTP response's scope refusal. Keep ordinary SDK/world-call error
semantics. Accept only a bound403 with the entrance's canonical Bearer
insufficient_scope challenge and a bounded, strictly parsed forbidden envelope;
reject duplicate decoded JSON names with the lightweight jsonc-parser grammar reader,
loaded at first use rather than on every CLI start. JSON.parse first rejects JSONC extensions; it alone loses duplicate names.
Validate the formal required scope, its absence from the fixture grant, and
the exact grant-plus-required challenge. Bind actor, endpoint and request
identity/arguments without independently duplicating the tool-to-scope registry.
Keep the handoff local to that call, release its body and join cancellation.
Never resend, widen credentials, convert other transport failures, or alter
saved expectations/checks. A refusal where success was expected stays incomplete.
Compare actual actor reads to direct SQL; do not call the product's
projector for the expected result or add unrecorded counterpart MCP calls.
Unsupported actor/filter/paging/visibility scenes stay untested, and the relay asks
of a call only the checks admission would take a claim of on it. Count checked
operations separately from checks, once per observed replayable operation with
at least one completed check; zero-operation coverage is unknown. A derived
measurement of more checks preserves the original trace and digest and changes
only checks in a separate copy, never immutable replay-action comparison or
discovery evidence. The testing README states each display predicate's reach.
Checkpoint not-sent and sent states before receiving observations; a lost response
stays unknown and is never resent as a known action. New-clone replay resolves
logical IDs afresh, preserves discovery identity and adds its own execution identity.
No raw observations, provider output, credentials, headers, storage state or network
dumps persist. Scan every retained string for known run secrets and established
credential patterns; removed action content becomes explicitly unreplayable, never
an altered replay. Only synthetic provenance is accepted. This cannot guarantee
recognition of unknown secrets inside arbitrary real-user text.

Only a nonempty trace whose requested checks all finish passes. Expected stable
refusals can satisfy a contract; unexpected behavior, environment failures,
invalid input and budget exhaustion have separate outcomes. Count completed
checks and stop starting requests at the operation/time limit. Persist no raw
responses, credentials, headers, DB URLs, errors or stacks. Actor observations
remain in memory for the caller that performed the action.

Pin provider configuration before importing the app and restrict HTTP fetch to the
world's MCP endpoints. A world starts no worker. The one exception is the party
world's delivery starting state: it owns two loopback sinks (mail and webhook),
sends SMS through the product's `log` driver, whose destinations are read from the
worker's output, and runs, on its own clone, a worker limited to five pinned tasks
(the three channel deliveries and the two interview scans that publish through
them), only when the world asks, stopped before the clone is dropped. The initial
six-contract tools cannot send notifications or invoke an LLM. The fixed browser
journey adds real interest, message and slot operations; these may enqueue
synthetic notification events, and in every other world those stay queued. This is a
dedicated test process, not a security boundary for arbitrary code executing inside that process.

Accepted-v1 regression validates the closed canonical schema before initialization
and replays every original operation, including those omitted from a reduced case.
Cleanup failure prevents a passing regression. Selector-result admission is retired;
v2 records retain their separate logical-operation replay boundary. Admission
reuses the collector artifact verifier and an explicit producer binding between
numeric source IDs and logical run/job names. It independently checks claimed
oracles and immutable replay actions; incomplete checks and cleanup remain pending.
A current lifecycle owner starts the tracked worker/runtime/product from each
verified detached revision with its own frozen dependency installation. Source
checkout removal precedes main setup. Candidate work is bounded at 30 minutes
with at most two additional reproductions; signal/deadline handling joins owned
process groups and database cleanup before owned checkout removal. The stored
relative clock remains relative, not a historical wall-clock freeze. Diagnoses
and immutable original bytes share the collector's bounded atomic store; failed
cleanup retains an explicit owned recovery reference.

The fixed MCP/UI measurement owns a separate production web process and two
browser contexts over the same clone. Its server receives an allowlisted
configuration, a preloaded outbound socket/fetch guard permits only its local DB,
and an owned HTTP proxy admits only the exact web origin before opening an
upstream connection, including each redirect hop. Chromium's context routing
alone skips redirected requests; manually fetching and fulfilling a redirect
also permits that escape. The proxy preserves native redirects, POST and cookies
without reimplementing browser history or racing CDP target attachment. It refuses
CONNECT and Upgrade; context routing, WebSocket refusal and service-worker blocking
remain additional restrictions. Raw trusted pages can render file/data documents,
though their cross-origin HTTP requests are refused. This is not an arbitrary-code
sandbox: WebRTC/UDP and all background traffic are unverified, and future browser
tools must constrain their own inputs. The shared owner retains partial and late
acquisitions, shares close completion, and releases every context, browser, proxy
and web process before the runner drops its world/DB, even after one release fails.
The candidate UI exploration lane injects the public launcher matching its pinned
Playwright MCP release into this same owner. The default fixed-journey launcher
remains on its existing Playwright version; the UI lane installs and accounts for
its additional Chromium component independently. The public context getter must
compile without casts and pass the actual adopted operations; text-only runtime
compatibility does not establish the complete upstream context contract. Ordinary
MCP-only execution neither installs nor launches the UI browser.
Candidate UI exploration signs into the production form with a synthetic
credential for the same fixture person, then confirms the session through an
independent SQL identity check. The model receives only bounded UI tools and
sanitized screen meaning. Bind targets to the current snapshot, verify a unique
literal role/name through the public locator tool, and parse its result into a
finite semantic AST. A separate strict UI record checkpoints every actual
operation, preserving free text and mapping observed entity URLs to logical
identities. Replay every original operation in a newly signed-in world and
require a visible new own-message row plus the independent SQL person, thread,
body and one-row difference; never substitute a product MCP/API call.
The discovery applies the same check once the actor finishes. When the person's
send was observed and the check fails, the discovery completes with that
`ui-message` violation and no capture, so replay judges the same body and
diagnosis takes the trial. Only a send that was never observed, or a recording
or oracle failure, leaves the discovery incomplete.
Return the separately recorded snapshot after a successful UI action in the same
actor response, so observing its result does not require another model turn.
Keep both upstream calls, operation checkpoints and budget debits; never replay
the mutation to recover an observation failure. An unexecuted refusal still
requires the actor to request a fresh snapshot explicitly. Both UI relays reuse
the same recorder and sanitized observation rule.
A target previously issued by this boundary but invalidated by a later operation
receives an MCP tool error, without browser dispatch. Record that refusal in the
same operation sequence using its earlier snapshot number and issued ordinal;
charge one actor/tool call and invalidate current targets. Recovery requires a
fresh snapshot and a new target. Replay reconstructs issuance and verifies the
same unexecuted refusal. Unknown or foreign targets, safety violations and any
recording failure stop the trial. The strict reader keeps action/refusal agreement
and one actor call per recorded operation; rejected input is never a product update.
The upstream can write console diagnostics after a product request fails.
Inspect its private output directory after every call before returning results;
unexpected files stop exploration without exposing their contents. Close the
connection and remove the owned directory on every exit. Normal execution's
zero generated files and a fault's temporary diagnostic detection/removal are
separate evidence, not a claim that the upstream never writes files.
The UI lane reuses the existing actor runtime and budgets. Preserve strict `ui-1`
and `mixed-1` readers beside v1/v2, and admit their immutable originals through the
existing collector, revision owner, diagnosis and writer. Mixed discovery shares
one clone between company MCP and candidate UI, with separate actor histories and
one total operation order. Replay uses each original surface, logical slot captures
and the relative fixture clock; independent SQL judges slot state and responses.
Trusted screenshot capture admits only inspected owned product regions, masks
media, bounds two PNGs to 512KiB each, and binds sequence and digests. Authentication,
secret-bearing or uncertain pages yield missing evidence, never a broader capture.
The actor receives no capture or file access. Common daily admission reserves one
MCP and one UI trial, with separate 30-response/100-tool/30-minute budgets. The
purposes are rows of one catalog (producer, cadence, starting variant, parties,
related files, reached stages), and every row is daily or weekly. Each producer has
one trial a day, so a daily row takes that day from the producer's other daily rows,
and a row becomes daily only by decision. A weekly row takes its producer's trial on
one start in seven days: the start that holds, has its last-reservation map restored
and finds no weekly row of that producer reserved in the seven days before its own.
The rule reads that interval and never a weekday, because a scheduled run starts hours
late and a start can fail; it adds no schedule, job or trial, and a weekly trial that
ended early waits for its row's next turn. Scripted integration tests play every row
as well, and a reservation, the last-reservation map and a record may name any row of
their producer. One reading says of any record which of its purpose's stages it reached,
which an independent check judged and which its state's seeding left untested, and
a fixture of scripted readings, one per purpose and per state without one, is held
to the integration tests that play them and to the table the testing README shows.
The reservation names a
purpose and its reason per producer, and the start payload carries each purpose's last
reservation beside the admission. A start chooses each producer's purpose from those
last reservations: one never reserved first, otherwise the one reserved longest ago,
except that a recently-changed day takes, among the purposes whose related files
differ from the tree of their last reservation, the one reserved longest ago, and
the one reserved longest ago of all when none differs. That difference is read inside the start's existing
request and time bound; when it cannot be read it is never assumed, the choice falls
to the purpose reserved longest ago, and the start stays complete. A weekly turn
chooses among its weekly rows the same way. The same daily purpose
may be reserved on consecutive days. Without a restored record, and on a rerun or a
second run of the day, the count of earlier days rotates the daily purposes and no
weekly row is reserved. No planner, weighting or external input chooses. Keep legacy single-MCP history, and keep unknown,
missing or unfinished producer/diagnosis records pending. Diagnosis replays explicit
trial occurrences one after another within its three starts a day.
The fixed runner's readiness probes do not follow redirects. Its finite versioned
plan is separate from the AI trace vocabulary: replay always runs the whole
original plan in a fresh world. Only fixed synthetic final screenshots and
sanitized logical results persist; browser traces and storage state stay off.
The E2E workflow runs this as an independent `fixed-quality` check on every PR
revision and manual dispatch, with zero retries and one worker; the same job
then runs the UI exploration's unit suite (`quality-tests/*.test.ts`), which no
other PR lane runs. CI retains the
sanitized result and available synthetic screenshots for seven days only on
failure; successful runs add no diagnostic artifact storage. Local generation
and full-plan replay remain available. Cancellation alone does not guarantee
an upload. It is not a nightly product-intake source; the PR owner repairs failures.

Party discovery uses fixed Claude Code 2.1.236 with the existing CI OAuth token,
explicitly bound into each isolated process. Empty built-in tools, strict dedicated
MCP configuration, explicit settings without inherited sources, disabled hooks,
plugins and slash commands define its available surface. Candidate and staff have separate owned working/config
directories and sessions; only their own synthetic purpose, observations and MCP
connection enter each process. The MCP-only coordinator plays the scene of one catalog
row: it opens a connection for each party the row names and for nobody else, and takes
the turns from that scene's table — C1, S1, then C1's own continuation for the daily
proposal row. A further connection (the unassigned colleague, the other candidate, the
person's read-only or revoked connection) exists only in the scene of the one row that
names it. The mixed interview purpose schedules S1, C1's UI turn, then S1's own
continuation. It never selects tools, writes message bodies or judges agreement.

Forward actual product tool manifests through a thin actor-bound MCP relay and
record selected calls through the existing v2 recorder. Bind only semantic ID
paths; prose remains literal. Validate successful structured output with the
actual manifest; error responses keep their protocol schema and refusal meaning.
Count distinct streamed assistant response IDs, every product HTTP operation,
and unexpected internal tools. The trial shares 30 responses, 100 calls and 30
minutes across continuations; checkpoint identity and monotonically consumed
budget cannot reset. A missing session/checkpoint or Actions rerun is incomplete.
The existing harness workflow starts normal exploration at 19:17JST. This schedule
and explicit normal dispatch share one start per Asia/Tokyo day from complete
run/job metadata, persists and retrieves its start artifact before the actor, and
never restarts on an Actions attempt increase. Missing metadata fails closed even
without a collector checkpoint.
Start admission reads all available run metadata from the Unix epoch through its
observation second with the shared created-interval reader, then classifies
attempt-1 jobs. An attempt 1 whose complete job list is empty is not daily once that
attempt has finished (its run completed or moved on to a later attempt), and unknown
while it has not. Current binding, listing, authenticated restoration and
classification share 200 requests and 120 seconds, including downloads and
redirects; each request
takes at most 30 seconds or the remaining time. An incomplete read with bound current
source publishes classification progress in the existing start checkpoint, with no
selection or actor permission. The fixed daily job records an independent admission
receipt after upload and retrieval, including partial and complete false starts.
Only unchanged terminal attempt-one evidence can bypass jobs rereads; every run
metadata page is fresh. Losing a row can hide a spent day, so a missing run
blocks admission unless its authenticated first attempt proves recovery
without a daily start. The complete listing that last saw it must show a finished manual run.
Its complete, terminal first attempt must show exactly one skipped daily start, no
exploration that ran, and one job that only `quality-diagnose` starts without them: a
diagnosis that ended, or the recovery job of older runs (before the daily jobs were combined). The same
daily classifier must agree. Later attempts cannot change what spent a day.
The checkpoint keeps the missing ID, source, run and jobs so that every restore
can judge the evidence again. For an older format that retained only the ID,
the reader searches earlier authenticated checkpoints in order for that ID
alone. Taking an older checkpoint wholesale could lose a reservation or a
second missing ID. A contradiction blocks the exception even if an older row
would pass. A malformed authenticated admission can hide a missing ID, so it
blocks fallback. A returning run must match a fresh read of its first attempt
by job ID. A failed read leaves the comparison pending.
Invalid or expired snapshots convey no permission. Start storage and restored copies share the existing
8MiB document and 64MiB directory bounds; rejected writes preserve prior bytes.
Normal mode shares one concurrency group across
refs without cancellation, but pending replacement is not FIFO. The MCP
proposal purpose is honestly selected by both alternating modes; untested
operations remain untested.

The CI owner stops its entire worker/actor process groups within 45 minutes,
then completes bounded DB recovery. Original v2 evidence goes through existing
admission and a fresh-world full replay before completion. Retained record,
document and store bounds are 256KiB, 8MiB and 64MiB through the existing storage
helpers. Actor files, owned checkout/dependencies and DB namespace are measured
separately and removed by their lifecycle owner. A bootstrap uses setup
with installation disabled and remains owned by runner post-processing; the
trial installs frozen dependencies in its own removable worktree. Shared caches
are excluded.
Reported maxima are sampled observations, never claims of continuous peak usage.
Raw sessions, provider output and connection credentials are never uploaded.

The daily chain has five jobs: the start, the two explorations, the diagnosis and the
writer. The diagnosis job reads the history once (ADR-0223) and selects one record a
run. Documents are read newest first, which gives today's starts; originals follow,
the oldest record first, so a read that stops at its boundary has made progress. A
record is a candidate while its originals live, no writer document says it is
complete, and a replay can still settle one of its trials. Candidates go by the later
of their birth and their last writer attempt, oldest first, so a record whose writer
failed goes behind the others and comes back.

A trial that a writer settled needs nothing more. A trial whose settled diagnosis
still holds on current `main` is published again as `reused`, with the start that paid
for it; that check takes at most 30 seconds and fetches `main` alone. A trial whose
original alone shows that no replay can run (a UI or mixed discovery that did not
complete, an MCP operation that was not observed and replayable) is named with its
reason and takes no start. Every other trial takes a start. A day in JST has three
starts. A diagnosis job of that day which ended without a document used up the day, and
a day whose starts could not be read whole gives none. A record is selected only when
the allowance covers every trial it still needs; otherwise it waits, named, and the
run is green. Only the starts of the present day bind a trial, so it may start again on
a later day, and never twice on one day.

The starts one run takes carry one time, so its trials share one 30-minute deadline
across revision setup, full replay and isolated OAuth cause confirmation. The job
replays them one after another. Interruption never refunds known consumption.

The job has two steps with separate credentials. The step that reads and selects holds
the GitHub token and neither the model's nor the tracker's key. It leaves its
selection in a file on the runner, and the replay step checks that file's bindings and
authenticates the originals again before it spends anything. The published document
names the record, its trials, one start for each, their results, and the last writer
document of that record for the writer to restore from. Documents of the earlier
shape stay readable.

_2026-12-20._ Until this date a trial had one start ever. A record whose
writer stopped after the diagnosis could then never be filed once `main` had moved:
the old diagnosis no longer held and no new one was allowed. A separate job reserved
the start and uploaded it before the replay, and a ledger of GitHub's runner-less job
shapes proved that a start had never run, to refund it. The day's limit does the same
work without either: a job that dies uses up its day, and the record waits for the
next one. Two isolated proof runs, of the diagnosis and of a UI record across
revisions, were started by hand. They went with the other manual proofs; the fixed UI
suites and the revision integration suite keep the two halves apart, and only the
daily run joins them.

To restore the earlier workflow, undo the cleanup before splitting the daily
jobs. Restore the collector options and acknowledgement, the writer's history
checks, the producer's preparation mode and the daily CLI's collection mode
with their tests. Then restore the writer's synthetic destination and split
collection and start reservation out of diagnosis. Restore the manual proofs
last, once the jobs they exercise can run separately.

The transport of the daily reads supports opt-in overlap of at most four required network requests. Queue reservations share the absolute 120-second deadline; each dispatched request also retains its existing 10/30-second timeout. A single 8MiB ArrayBuffer moves between the worker and consumer by transfer, with explicit release before another body is read. Headers may arrive out of order, but decoded JSON, receipt logs and artifacts remain sequential consumers. A common start boundary enforces the network limit; request-specific diagnostics survive other reservations. Closing joins the owned worker before refunding individually proven unstarted reservations; started requests without a response remain unknown. This raw backing limit excludes decoded objects and the runtime's socket/stream queues. The default transport remains serial.

Failed HTTP reads of the daily chain retain a fixed endpoint kind, bounded response facts (request ID, rate resource, limit/remaining, observed UTC time and validated reset/retry bounds) and, when the request produced no response or lost its body, the exception's identity: name, code chain and a charset-bounded message that admits no URL, dotted host, address, signed query or token. The shared harness response parser distinguishes primary and secondary rate limits; an unclassified 429 remains quota of unknown kind, a bare 403 remains unknown, and only an explicit permission message proves permission denial. Missing/malformed facts stay unknown. JSON parsing uses the complete error body only when at most 16KiB (top-level message at most 1024 characters); the log stream taps already-consumed chunks without extra reads. Numeric limit/remaining are at most one billion, Retry-After at most seven days, resources are allowlisted and request IDs have bounded colon-separated hex groups. No raw headers, URL, response message or credential enters reports. These diagnostics preserve the first failure and authorize no permission change or successful selection; the one request the transport adds is a single immediate re-read, once per URL and inside the same boundary, of a read GitHub failed to answer (a request rejected before any response, or one answered 500, 502, 503 or 504 without Retry-After), recorded in `retried` by operation, endpoint kind and status or exception; any other status, an own-bound abort or an exhausted boundary never earns one. Redirect hosts cannot prove GitHub quota or permission and remain unknown. Earlier responses whose facts were not recorded cannot establish a quota cause or recovery; a personal-token read does not prove the CI token's state.

Diagnosis receives tracked source and safe evidence
with empty tools and no product or writer credentials. It confirms a completed
violation and a concrete causal source quote, never the trace's assertions or
comparison policy. An independent writer consumes the authenticated result without
starting new replay. It reads the one document of its own run's diagnosis job and no
other run; a document that selects nothing ends it green.
The consumer fetches main again before it uses a diagnosis. A diagnosis
published by the writer's own run — the same run number as the writer job's verified
source, whatever the attempt — is settled at the revision that diagnosis read, as
long as fetched main still holds that revision in its history, whatever merged
after it: the outcome and any filing name the diagnosed revision, never the fetched
one. Another run's diagnosis, and every diagnosis read by a writer outside Actions,
is used only while fetched main equals its revision in the two contract documents
and in every path outside documentation; otherwise its trial stays pending. An outcome
the writer settled stays settled for the same original in
later runs, read back only from the writer job's own publication of that inventory;
a trial without one still needs a diagnosis that passes this check. It preserves pending until every trial has a terminal outcome
and each bug has a downloaded durable original. Only a complete manifest ends a
record. Local revisions remain distinct from natural
discoveries and GitHub provenance.

Exploration exists to discover problems that nobody knows about yet, and
automated tests keep known problems from coming back. So exploration is not
measured against defects that are already fixed: finding one again says nothing
about finding an unknown one. A manual mode that put fixed defects back and
counted how many exploration found again is gone by a decision of 2026-12-20,
with the rule that told agents to cite its result. What failed is that an agent
drafted changes to exploration whose only gain was to find five fixed defects
again, and put them to the maintainer as a question, although an automated test
already guarded each of the five.

The manual and daily jobs that asked a model for harness learnings from repaired
CI failures are gone by a decision of 2026-12-14, when the daily one had finished 26
judgments and accepted none; ADR-0223 says how to restore them.

## Alternatives considered

- A mock negotiation driver: cannot verify real authorization or persistence,
  and evaluating whether parties agree would substitute an invented objective
  for the product's non-judging role.
- Recording complete MCP transcripts: carries unnecessary secret and disclosure
  risks and binds reproductions to one database's identifiers.
- One shared development database: parallel experiments and cleanup would affect
  unrelated work; per-world ownership follows the existing integration harness.

- Reading exploration by its count of findings, or putting it on manual once the
  count stays at zero: a zero count is what a blind search and a sound product
  both produce.
- Counting how many fixed defects exploration finds again, whether a patch, a
  revert or an older commit brings them back: the tests that the fixes added
  already answer whether a fixed defect is back.

Manual UI dispatch selects chat or interview within the existing bounded entry;
interview uses the mixed runtime. This choice neither consumes nor overrides the
daily reservation, and manual evidence does not establish natural daily coverage.

## Consequences

Discovery mechanisms can turn findings into deterministic regressions without
changing product behavior. V2 discovers actual tool schemas rather than a static
menu; new capture targets and independent contracts require explicit support.
V1 accepted-case reading remains closed. Browser parity and scheduled
intake remain separate measurements. Runtime limits bound steps and requests,
not account-wide tokens; the existing quality intake owns triage and repair.
