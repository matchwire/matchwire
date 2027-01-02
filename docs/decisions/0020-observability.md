# 0020 — LLM observability: OpenTelemetry seam (Langfuse default, OTLP-swappable)

Status: Accepted (2026-06-23)

## Context

The product needs latency, token/cost, and quality visibility for the
AI coordinator's language-model calls across the summary/draft features, RAG,
prompts, and evals.
Instrumentation must be self-hostable, TypeScript-first, backend-swappable, and
safe for candidate PII.
The managed trace backend is outside the consent ledger and `erasePerson`
reach, so recording prompt/output content by default would create unerasable
copies.

Sentry owns application errors. Joining Sentry, HTTP/DB spans, and LLM spans
would add new instrumentation dependencies and PII-bearing attributes, so the
correlation boundary must also be explicit.

## Decision

### OpenTelemetry instrumentation seam

`@matchwire/observability` owns one OpenTelemetry tracer provider and keeps it
to itself. The provider carries the export processor and is not registered in
the OpenTelemetry API, and the package registers no propagator; the one
registration it makes there is a context manager, when none is registered.

What is exported is what the package starts on its own tracer. AI SDK calls
receive `telemetrySettings(functionId, metadata)` — the settings carry that
tracer — and emit `gen_ai.*` spans; the reaction-lane latency record
(ADR-0199) is the one non-LLM span, started the same way. A span takes its
parent only from a span this tracer started. It inherits no trace id, trace
state or sampling decision from a span another library made active or from a
trace header a request carried, and it does not become the API's active span.
A span another SDK in the process starts on the API's tracer therefore never
reaches the trace backend, whatever else is configured beside it.

What the trace backend does never decides how a process ends.
`shutdownObservability()` does not reject, and it resolves within two seconds
of the call — flush and provider shutdown together — with one of three
outcomes: `flushed`; `dropped`, when the backend refused the spans and no
export is running any more; `abandoned`, when the two seconds passed with an
export still running. Spans buffered at the call that were not delivered, and
a deadline that passed with an export still running, are reported once, in one
`console.warn` line whose reason comes from a closed vocabulary (`deadline`,
`http <status>`, a Node error code, `unknown`): the exporter's error carries
the backend's address and the backend's answer, so nothing else of it is
written. The line is the record; a trace backend's outage is not an
application error and is not sent to Sentry. The package cannot cancel an
export it stopped waiting for, and that export can hold the event loop until
the exporter's own timeout, so ending the process after `abandoned` is the
caller's step: the worker takes it with exit code 0, because its stop was a
normal one, and after any other outcome a process ends as it would have. The
worker reaches this call on a stop signal only because it takes the signal
itself and stops its job runner: Graphile Worker's own handlers end the process
by sending the signal again once the runner has stopped, before any statement
after it runs. After the call, whatever its outcome, the worker closes its
database pool, whose idle connections would otherwise keep the process alive
for their timeout; a stop forced five seconds after the signal is the exception, and ends the
process with code 1 after the call, since a failed job's code may still hold a
client of that pool. Two seconds is a deadline of this call only. The
exporters' own timeouts and retries also bound every export made while the
process runs and stay as configured; a healthy backend takes a flush in well
under a second, the exporter's first retry falls inside the two, and a backend
slower than that costs the last batch, not the process.

A server answers the requests it has taken, closes its listener, and only then
makes that call: a span ends with its request, so a flush made earlier would
leave the last requests' spans behind. A listener's close waits for every
connection, and a connection outlives its answer until the client lets go of
it, so from the stop signal on a server ends each connection after the last
response it owes. That rule is this package's `server-drain` entry, though
closing connections is not observability by name. It is here because it is
the first step of the ending this decision orders and this package's tests
pin, and because every server process already depends on this package and
loads it before anything else. A package of its own would add a member to the
published set for one function with no dependency, and a copy in each app
would rest twice on the one Node internal the rule needs — `close()` reaching
the idle sweep through the server instance. The web app's production server
and the backend's server both stop this way. The backend holds no response
that would never end by itself: its MCP entrances open no stream for the server's own
messages (ADR-0014), so every response it waits for is an answer to a
request. Neither server sets a deadline for the
answers it waits for: how long a stopping process may live is the platform's
window, and a second signal ends the backend where it stands.

An export that fails while the process runs is reported the same way, and
only when the backend's state changes: the first export to fail while exports
have been delivering is one `console.warn` line with a reason from the same
vocabulary, and the first export to succeed after it is one more, carrying
the number of spans the failed exports between the two were handed. The
failures between write nothing, however their reason changes, so an outage
of any length is two lines and a delivering backend none; a line per failure
would repeat every batch interval, and a count or a periodic reminder would
be a metric this package does not keep. The seat is a decorator around each
branch's exporter, because the exporter's result callback is the one place
both a failure and the success that ends it arrive: the SDK's global error
handler sees no success and is a different copy under the Langfuse
processor, and the API's diagnostic channel carries the backend's address
and answer. The Langfuse processor's exporter is therefore built by the
package, as the processor builds it for itself, and handed to the
processor's `exporter` option. A shutdown mutes the decorator at the call,
so the shutdown line and the running notice never report one failure twice.

A DB-free coverage test fails when a production AI SDK call omits
`telemetrySettings()` or hand-rolls its telemetry object, and when a registered
passthrough seam's AI SDK call is written with anything but the `telemetry` of
the seam's own parameter.

The export backend is selected by configuration:

- Langfuse is the default. A `LangfuseSpanProcessor` exports to the configured
  Langfuse project.
- `OTEL_EXPORTER_OTLP_ENDPOINT` selects a generic OTLP backend such as Arize
  Phoenix with no call-site changes.
- With no backend credentials/endpoint, observability is a no-op.

The choice decides where spans go, never which: either backend receives every
span the package starts. The Langfuse processor's own default exports only the
spans it takes for an LLM call's — a guard against other libraries' spans,
which this provider never carries — and the package does not use it, so the
reaction-lane record is exported to Langfuse as it is over OTLP.

The backend is an operational choice per environment:

- Managed prod uses Langfuse Cloud through Railway-injected credentials.
- Local development uses the self-hosted Langfuse compose stack with headless
  initial organization/project/key provisioning.
- Environment tags are mandatory: `prod`, `dev` (including PR clones),
  `local`, and `ci` for eval write-back. Monitors filter by environment. The
  latency monitor also filters by observation name: it leaves the
  reaction-lane record out, whose duration is the wait for an outcome and not
  a call's, and the change that makes the package start another span that is
  not an LLM call's adds that span's name to the monitor's filter.
- The self-host distribution retains the compose stack; managed use of Cloud
  does not create a managed-only code path.

Dashboards are runtime configuration over this trace data. The degradation
monitors read the same data on a schedule. Their inventory and the method for
choosing their thresholds live in `docs/llm-ops-runbook.md`, and ADR-0086
records who evaluates them and where their alerts go.

### PII posture

`telemetrySettings()` always sets `recordInputs` and `recordOutputs`
explicitly. Both are false unless `MW_TELEMETRY_RECORD_IO=true`. The flag is
environment-wide rather than per call, because a per-function claim that
content is PII-free is too easy to get wrong.

`startObservability()` wraps either exporter in `RedactingSpanProcessor`.
Unless the same flag is enabled, it replaces content-bearing AI SDK and
`gen_ai` prompt/completion/tool-call attributes at the export choke point.
This catches manually constructed telemetry as a defense in depth.

At the same choke point, under the same flag, a span keeps nothing of an
error but its type's name. The AI SDK writes a failed call's error on the
call's span and on each attempt's — an `exception` event holding the type,
the message and the stack trace, and the message again as the span's status
message — and no setting of the SDK withholds it; the record-off default
governs inputs and outputs only. The message is the provider's own wording,
which quotes what it was given: part of the key, the text it was sent. So an
`exception` event keeps `exception.type` when that value is an identifier of
at most 64 characters, and every other attribute of the event — by an
allowlist of that one name, so an attribute added later is covered — becomes
`[REDACTED:ERROR]`, a marker apart from the content marker so the backend
shows which of the two was withheld. The stack trace goes whole: it opens
with the message, which may run over lines, and the span's name and
`functionId` already say where. A status message becomes the type name the
span's last `exception` event kept, or the marker; the status code stays.
Nothing is read out of the text, for the reason the Sentry rule below gives.
Events under any other name are not touched.

What the provider answered is said beside the type, in one word. Where a
model call is made — `modelFor`, ADR-0018 — a failed attempt reads the status
of the SDK's error, and nothing the provider wrote in it, and writes
`provider_<status>`, `provider_unreachable` (no status: the provider was not
reached) or `degraded_response` (a success status whose body is not the
model's answer) twice: as the attribute `mw.provider_failure` on that
attempt's span, through `@matchwire/observability/provider-failure`, and as
one `model_call_failed` line of the process's log, with the role. The word is
per attempt, so the call's outer span does not carry it, and a call that
timed out has none. The attribute is not
content and the processor leaves it as it is, with the flag on or off: the
function that writes it accepts a word of that vocabulary and no other
string, so the provider cannot write into it.

A search whose query could not be embedded has the same kind of line and no
span. The embedding function of `@matchwire/rag` writes
`query_embedding_failed { cause }` to the log of its process when a call that
was handed a signal fails: once for the call, not for each attempt, with the
cause word of the embedding wrappers and nothing of the text, the key or the
provider's wording. An answer that the function returned and a search then
refuses, for its vector count or width, writes no line. Only a search hands a
signal, which is its time limit, so the background embedding writes no line;
the queue records its cause, as the next paragraph says. The query embedding is not traced, so no span and
no `mw.provider_failure` attribute carry the word, and a failed search sends
no error report: it fails once for each request while the provider is down.

A job that wraps a failed model call in a sentence of its own and throws it
back to the queue puts that word in the sentence and nothing of the SDK's
message: the queue writes a thrown error's message to the worker's log and
the job row's `last_error`, and the error report carries it. The import
workers say `import source: extraction unavailable (<word>)`, as the index
task says `re-index embedding unavailable (<cause>)`; a model answer they
cannot read is said to be no JSON, or named by the kinds of its validation
failure, never by a piece of the answer.

The import workers name three more failures the same way. A stored file that
cannot be read back is `import source: stored file unavailable (<word>)`,
where the word is the storage package's: that package replaces whatever its
client throws with an error of the operation and a closed word —
`store_<status>` and the store's error name when that is letters and digits
alone, `store_unreachable` with the runtime's error code or `timeout`,
`store_no_body`, `store_unknown` — and keeps neither the client's message nor
the error as a cause, because a store may name the key in the sentence it
answers with and the key names a person's or organization's id and the
original file name (ADR-0050). A page or a connector that cannot be fetched is
`URL fetch failed (<word>)`, `URL body read failed (<word>)` or `<provider>
fetch failed (<word>)`: the word is the runtime's error code, or `timeout`,
and is left out with its brackets when the error has neither; the runtime's
message and its cause's, which hold the host and the port, are not read.

The thumbnail job says its failures the same way, as `thumbnail render: <sentence>`.
A browser that does not start is `chromium launch failed`; a page that cannot
be opened, `navigation failed`; a capture that fails after that, `url
screenshot failed`, with `timeout` for Playwright's timeout or
`browser_closed` when the job's own browser reports itself disconnected; a PDF
that does not render, `pdf render failed`; and the stored file and the
uploaded image carry the storage package's word. Nothing Playwright, the
browser or the PDF renderer wrote is read: Playwright appends the browser's
stderr to the errors it throws, and the browser writes there what a page put
on its console, with the page's URL — the address a person gave, query and
all. A failure the job does not retry, and the last attempt of one it does,
settles the thumbnail `failed` without a throw, so the queue records nothing;
the job writes the same sentence as one line of the worker's log instead, and
a fixed line for a failure it does not classify.

`.env.example` may enable content recording for local self-hosted Langfuse.
Managed production must keep it off while the trace store is third-party and
outside consent/erasure control.

Sentry events pass through `scrubSentryEvent`, which holds six rules. Every
init — web server, backend, browser — wires it through the hooks
`@matchwire/observability/scrub-hooks` returns, as both `beforeSend` and
`beforeSendTransaction`, so a transaction gets the same treatment as an error.
The browser SDK also sends spans on their own — an interaction's timing,
carrying the name of the navigation in flight — which pass through neither
hook; the browser init registers the same module's `beforeEnvelope` hook,
which rewrites each such span by `scrubSentryEnvelope`'s rules and cuts the
transaction name an envelope header repeats when the name's source is not a
URL. The SDK's `beforeSendSpan` option is not used: with it set, the SDK also
passes every transaction's root span through it and, whenever the hook returns
a span, drops the trace's links on the way. The server inits register the same
hook with `ownEnvelopeTrace`: when a server continues the trace a request
brings (`sentry-trace` and `baggage`, which anyone can write), the SDK copies
every `sentry-` key of the baggage, name and value unverified, into the trace
record of every envelope header the request's events travel under — release
and environment among them, which the service uses to route and count. The
hook rebuilds that record from the init's own release, environment and public
key plus the received keys whose values have a closed shape (`trace_id`,
`sampled`, `sample_rate`, `sample_rand`, `org_id`; `ENVELOPE_TRACE_SHAPES`),
each kept only when the value fits; every other key is dropped. The event's
own trace context keeps the trace id and parent span id, which the SDK checks
by shape, so the browser's trace and the server's remain one. The SDK offers
no setting that stops the continuation itself. The web server's init sets
`strictTraceContinuation`, which narrows whose trace it continues to a caller
that names the DSN's organisation (Error and trace correlation, below); the
option compares only that id, a public value any caller can copy, so it
replaces neither the rewrite nor the empty propagation list that follows.

The same record would leave on every call a server makes to another host: the
SDK puts `sentry-trace` and `baggage` on each outgoing request (node:http and
fetch alike) when it continues a trace, copying the received `baggage` whole,
every `sentry-` key unverified, and on a request that brought no trace the
init's own release, environment and trace id. The hosts the servers call — LLM
providers, Stripe, Twilio, the webhook destinations people register, push
services, storage, import sources, a self-hosted reranker, the monitoring
service's ingest and the exporters — are none of them a server of ours; the
web server and the backend
share a database and never call each other over the network. So both inits set
`tracePropagationTargets: []`: an empty list, which the SDK matches no URL
against, stops both transports with one setting and leaves the integrations'
own `tracePropagation` switches alone; the record of the call (its `http.client`
span and breadcrumb) stays. The day a call to a server of ours exists, that
server's configured origin joins the list as an anchored regular expression —
never a string, which the SDK matches by `includes`, so a configured `localhost`
would also match a registered webhook — after measuring at that destination
that the `baggage` it would receive is the received record verbatim, and
deciding then whether that `baggage` is rebuilt the way the envelope header is.

The hooks fail closed. When the scrub throws, the SDK on its own would drop the
event and send the thrown value as a new event that skips `beforeSend` and the
event processors while still carrying the scope's breadcrumbs and `extra` — the
data the scrub failed on; a throw from `beforeEnvelope` is resent by the SDK's
unhandled-rejection handler and throws again until the process dies. So the
hooks catch: an event the scrub throws on is dropped (`null`), an envelope it
throws on is emptied (the transport sends nothing for an envelope without
items), and one report goes out through `client.sendEvent`, the path that
skips scope merging, event processors and the hooks. The report holds
constants only — a fixed message, the hook's name and the thrown value's class
name as tags, the init's release and environment — never a string of the
failed event, nor the thrown value's message or stack. A failure while the
report itself is being sent empties that envelope and sends no second report.
The SDK sends the same kind of substitute when its own processing of an event
throws outside the hooks — an event processor or a `postprocessEvent`
listener: an event marked with the mechanism `internal`, not handled, that
skips `beforeSend` while carrying the scope's breadcrumbs and `extra`. Its
envelope still passes `beforeEnvelope`, so that hook finds it by the mark and
gives it the event scrub `beforeSend` would have, before it leaves; a throw
there empties the envelope and reports like any other. That event, scrubbed,
is what tells the operator the SDK failed, with the thrown value's type and
stack.
The scrubber keeps its pure contract and may throw; the catch lives in the
hooks, so the apps' wire tests can swap the built scrubber for a throwing one
with a Node loader hook and read what leaves.

- **Text is pattern-scrubbed.** Deterministic email, phone (contiguous E.164
  and Japanese domestic forms), API-key, and webhook secret patterns are
  redacted in the message, in exception values, and in every string, at any
  depth, of a breadcrumb's message, a breadcrumb's data and extra — the places
  the application and the SDK put text and values into; a log line's
  breadcrumb holds the line in its message and again in its data. The patterns
  are not applied to tags, contexts, stack frames or spans: those hold ids and
  file paths, and a pattern that reads runs of digits and `@` rewrites some of
  them. The places the patterns do reach pay that price: of random values, a
  UUID is rewritten about six times in a thousand and a 16-digit hex id about
  four times in a hundred thousand, so a URL path that carries a UUID, or the
  span id the SDK keeps in a breadcrumb's data, now and then loses a stretch
  of digits there. The event's own ids are elsewhere and untouched. Free-text
  names and separator-formatted
  foreign numbers are not reliably detectable; record-off is the control for
  that residual risk.
- **Values quoted in error text are not attached to events.** The text the
  ORM gives a failed statement — `Failed query: ` and the statement, then the
  label `params: ` and the statement's arguments — keeps the statement and
  loses everything behind that label, to the end of the string, whatever the
  arguments look like and in every string of the event. The list has no end
  to read: its values are joined by commas and may hold commas and line
  feeds, and what a log line appends behind it (the error's properties, its
  cause, the server's detail) repeats the same values. The label is read
  wherever it first follows the lead, not only at the head of a line as the
  ORM writes it: a logger prints a nested error with every line indented and
  a long string in pieces, and a serializer writes the line feed out. A
  statement that holds the label itself loses its tail, the direction that
  keeps no argument. On an event whose exception chain holds such a text, as
  it comes in or once the string rules have read it, the other exceptions of
  the chain (the database server's own message among them) keep, of what
  they quote, only a double-quoted identifier right behind a kind word
  (`column`, `constraint`, `function`, `index`, `relation`, `schema`,
  `sequence`, `table`, `type`), and are cut at the
  first other quote — a typographic one included, as a server set to another
  language writes them: the server quotes the values it was given and the
  schema names it refers to the same way, and listing what stays means a
  message in a wording this rule does not know loses its tail instead of
  keeping a value. A chained message is cut as the event comes in, before
  the other rules read it, and once more behind them, where a name the
  patterns rewrote is a name no longer; each cut leaves alone only the
  statement's own text, a message whose lead comes before any quote in it,
  read on the value that cut reads. A server echoing back a value that holds
  the lead is cut like any other message, and so is a statement's text
  behind a quote (wrapped in another message, or serialized), which then
  loses its statement rather than keep a value. Where a chain is cut, a
  second reference to one of its original parts from elsewhere in the event
  is dropped with it.
  What these rules do not reach: a value a message repeats without quoting
  it, or quotes with a character this rule does not list; a chained message
  that reaches an event outside the exception chain, such as a cause logged
  on its own; the error's own properties written out without its text — the
  error serialized as JSON, or its arguments logged on their own; the
  statement itself, which the application writes with placeholders; and
  application error text that quotes a value in a form none of these rules
  read.
- **A model call's error text is not attached to events.** An entry of an
  event's exception chain whose type starts with `AI_` — the name every error
  of the AI SDK carries — keeps its type, stack and mechanism and has its
  text replaced by the marker, whole. So does every entry chained beneath it:
  what the monitoring SDK read from its `cause`, at any depth, and each
  attempt of a retried call. The text of such an error is the provider's own
  wording, or a copy of the answer the SDK could not read. A provider quotes
  what it was given — part of the key, the text it was sent — and an answer
  that failed to parse or to fit its schema is written into the message as
  it came: for an embedding call that is a resume or a posting, for any
  other model call the model's own writing about a person. None of it has a
  shape the text patterns read. No part of the text is kept: where the SDK's
  words end and the provider's start differs by error type and by release,
  and a table of those places, once stale, keeps a value. The type says most
  of what the SDK's own words did, and the stack says where.
  "Beneath" is read from the two numbers the monitoring SDK links a chain
  by, an entry's own and its parent's. Where they cannot say — the entry
  above carries no number, or the entry in question names no parent —
  position decides, toward removing: the SDK writes the deeper entry first,
  so every entry in front of one already counted is counted too. The rule
  runs behind the failed-statement cut, which still reads these texts as
  they came in: a failed statement beneath a model call's error cuts the
  messages above it as it does anywhere. A second reference to a replaced
  entry from elsewhere in the event is dropped with it. The entry above — the
  application's wrapper — is left to the other rules; the embedding wrappers
  name the cause as one word of a closed vocabulary and nothing else of it.
  What the event does not say: the status a provider answered with. The
  embedding wrappers' word carries it; for a model call it is on the
  attempt's span as `mw.provider_failure` and in the process's log as a
  `model_call_failed` line, one word of a closed vocabulary each (PII
  posture above).
  What the rule does not reach: an error the SDK raises under a name without
  the lead — none that the calls this repository makes can raise; a wrapper
  that copies its cause's text into its own; and the breadcrumb of a line
  that logged such an error itself, cause and properties printed out.
- **An element's string ends at its first attribute.** The browser SDK writes
  an element of the page as a string: the tag, `#` and the id, `.` and each
  class, then the attributes it reads
  (`[aria-label="…"][type="…"][name="…"][title="…"][alt="…"]`), with up to
  four ancestors in front, joined by `>`. It puts that string into the
  breadcrumb of a click and of a keypress, into the attributes of a page
  load's trace (`lcp.element`, `cls.source.N`), into the description of the
  interaction span it sends on its own, into the `extra` of a captured DOM
  event, and into the breadcrumb of a logged element. An attribute's value is
  text the page shows or reads out — a person's name, a company's, a job's
  title. In every string of the event, the first opening of an attribute —
  `[`, a name, `="` — and everything behind it, to the end of the string,
  become one marker; what stands in front stays, and says which element it
  was. The rule goes by shape in every string, not by place: the SDK builds
  the string in many places and adds more. The name is not a list either —
  any run without whitespace, a bracket, `=` or a quote — so an attribute the
  SDK reads later, or one its `serializeAttribute` option adds, is cut the
  same, and `type` goes with the rest. The string is cut to its end because a
  value has no end to read: the SDK quotes it without escaping, so it may
  hold `"]`, `>` and the opening of another attribute. An ancestor with an
  attribute therefore ends the string, and the elements below it are not
  readable. The cut runs in front of the URL rule, which would replace a
  secret segment that holds an opening and leave the value behind it, and
  once more behind it, where what that rule removed — a query, credentials,
  a secret segment — can have closed one. A field that is a URL by name is
  read once more as a path without its leading `/`, which changes what is
  read as a URL behind it; the cut and the URL rule read such a field again
  behind that. Text that only looks alike — a selector quoted in an error
  message — is cut as well, which loses text and keeps no value.
  What the rule does not read: the id and the classes, which stand in front
  of the first attribute and have no shape — the page keeps a person's text
  out of them, and a record's id stays, as it does in a path; an element's
  string written into another string with its quotes escaped, which neither
  the SDK nor the application does; text that would be an opening only inside
  one reading of the URL rule, which closes it and replaces the secret
  segment its `=` sits in at once — a query or a fragment between the `=` and
  the quote, or credentials inside the name — and which nothing writes; and a
  value the application writes into a message itself.
- **Request-derived content is not attached to events.** What the SDK derives
  from an incoming request is reduced to an allow-list instead of being
  pattern-scrubbed: the event's `request` block keeps `method`, `url` and
  six headers (`accept`, `accept-language`,
  `content-length`, `content-type`, `host`, `user-agent`), and the span
  attributes the SDK copies request headers into keep the same six. Inside
  those two places — the block, and the `http.request.header.` attribute
  prefix — a name outside the list is dropped, one the SDK adds later
  included; a deny-list would let it through. A value the list keeps is read
  like every other string of the event: the URL rule, the failed-statement cut
  and the element cut apply to it, the text patterns do not — the list says
  which values stay, not that nothing else reads them. An attribute the SDK
  introduces under a different name is outside this rule until it is listed,
  and because the SDK spells `-` as `_` in an attribute key, a header literally
  named with `_` cannot be told from its allow-listed twin there and passes.
  The server inits also configure the SDK not to copy an incoming body off the
  stream and not to write a body or cookies into the block, so on neither
  server does a copy exist for another SDK path to read. The block is the
  request that raised the event on both servers: each init seats the SDK's
  context manager (below), which keeps the requests in flight apart, so the
  backend's block is reduced like the web server's, not removed — what stays
  says which entrance an error came through and which client sent it.
- **A URL keeps its scheme, host and path; the record of a call to another
  host keeps scheme and host only.** Credentials, the query string and the
  fragment are removed from every URL on an event, by shape: any string
  value, at any depth, is searched for an absolute URL or a word that starts
  with `/`, so the rule reaches the request URL, span and breadcrumb data, a
  span description, and an attribute the SDK adds later alike. Where a URL has
  no shape the rule goes by name: in the `data` of the trace context, a span
  or a breadcrumb, the keys that are URLs however they are written (`url`,
  `http.url`, `http.target`, `url.full`, `from`, `to`) are cut at the first
  `?` or `#`, and the keys that hold only a query string or a fragment
  (`http.query`, `url.query`, `http.fragment`, `url.fragment`) are dropped —
  as `query_string` is from the `request` block. Those two lists are
  deny-lists: a name the SDK adds later is outside them until it is listed.
  The transaction name is cut the same way, and a name that was nothing but a
  query — a navigation that changes only the query — becomes the path of the
  event's request URL. The query is dropped whole, key names included: nothing
  has to parse it, and a key an investigation turns out to need can be
  allow-listed later. Scheme and host stay: on the web server they are
  assembled from the forwarding headers and say which public host a request
  came to, in line with the `host` header the request rule keeps. The path is
  kept as sent, ids included, except for a segment that carries a secret
  (below) — and except on the record of a call the process made to another
  host. The SDKs write such a call as a breadcrumb under the category `http`,
  `fetch` or `xhr` and as a span with the op `http.client` — the trace context
  of a transaction rooted in the call, when it was made outside any request,
  included; a record of that kind that holds a URL whose host is not the host
  of the event's request URL (any host, on an event with no request URL — a
  backend event, a span sent on its own, such a transaction) keeps, in every
  one of its strings, the scheme and host of each URL and nothing of its path,
  a word that starts with `/` becomes `/`, the `data` keys that hold the path
  alone (`url.path`, `http.target`) are dropped, and the name of such a
  transaction loses the path the same way.
  The host says which service the call went to; the path is the destination's
  to name — a receiver a customer registered, a push subscription, a stored
  file's key, a document a person chose at a provider, a customer's id at a
  payment or identity provider — and no fixed list of hosts can say whose
  paths are safe to keep, since the operator configures the storage, tracing
  and cache hosts and the provider-issued ids name people and customers too. A
  dropped path cannot be read back; a host whose paths an investigation needs
  can be allow-listed later. A call to the event's own host keeps its path: in
  the browser that is the data fetch of a route, which says what the page was
  loading when it failed. Two readings of the shape are deliberate:
  credentials are recognised where a URL parser reads them, before the first
  `/`, `?` or `#`, so a password holding one of those raw is not; and a
  URL-shaped part ends at the first whitespace or quote, so what follows a raw
  space inside a query is plain text to this rule. The exception is a string the text patterns apply
  to as well: this rule, the failed-statement cut, the element cut and the
  patterns take turns on it until none changes it, and one they are still
  changing at the eighth round is replaced whole by the `[REDACTED]` those
  patterns write.

  A path segment that carries a secret — a value that opens something by
  being known — is replaced by its name in the route pattern. Two paths the
  app answers carry one: each realm's password reset link
  (`/api/auth/reset-password/:token`, `/api/org-auth/reset-password/:token`).
  A third stays on the list though nothing answers it any more: the staff
  invitation link's retired path form (`/org/invite/:token`, D-232),
  because a link mailed in that form still carries a live token to the
  catch-all when a self-hosted server skips straight past its seven-day
  window. In every URL this rule reads, by
  shape or by name, whose path starts with one of them, the segment becomes
  `:token`, whole, up to the next `/` or the end; the URL then reads as its
  route, which is all an investigation needs of that page. The fixed segments
  are compared without regard to case, the way the router matches them, and
  the fields that are URLs by name — the request URL, the transaction name and
  the `data` keys above — are read even when written without the leading `/`.
  A redaction marker another rule wrote into the segment stays behind the
  name, so the rule applied twice gives what it gave once.
  The patterns are a named list in the scrubber (`SECRET_PATH_PATTERNS`),
  because which segment is a secret cannot be read off its shape — an
  invitation token carries no prefix — and only whoever declares a route
  knows. The list is spelled as the route patterns themselves, and a test in
  `apps/web` holds it complete: it walks the route table and the endpoints
  both realms' auth library mounts, requires every parameter name, every
  splat route and every endpoint whose path takes a value to be classified
  as secret or kept, with a reason, and goes red when the secret ones and the
  list differ in either direction. A retired secret path is spelled in a
  table of its own beside the walk, with its reason: the list is the secret
  ones the walk finds plus that table, and the test goes red when the route
  table or an endpoint answers a retired path's shape again.

  One pattern's secret is only part of its segment: `/:indexNowKey.txt`, the
  host's IndexNow key file, which is named after the key (ADR-0251). A
  `:name` with a fixed suffix is read by shape, because here the shape can be
  read: a segment whose text, percent-escapes decoded, is a key's up to its
  first `.` — 8 to 128 letters, digits and `-` (`SECRET_STEM_SHAPES`) —
  followed by the suffix in any case, and then nothing or anything but a
  letter or digit (a data request's `.data`, the punctuation behind a URL in
  a sentence), becomes `:indexNowKey.txt`, whole. The scrubber reads no
  environment and knows no key, so it replaces on every deployment, key or
  none, and it replaces a file that merely has the shape (`/security.txt`,
  `/llms-full.txt`) — the direction that keeps no key; a shorter name
  (`/robots.txt`) stays. That holds at any depth and for any host's URL: a
  stack frame's `…/LICENSE-MIT.txt:12:5` loses its file name and what trails
  it. The key file has one spelling a request is answered under, like every
  secret path (below): the web server refuses, before the app, a target that
  only resolves to a root `<name>.txt` — the key's or not
  (`apps/web/server-root-text-file.ts`) — because a URL on an
  event is the target as it was sent and no reading of it here can be held
  equal to the server's parser for every spelling (a quote ends a URL for
  this module and not for the parser). Behind that, and for requests the
  server answers 404, the pattern is read at every segment of a path and
  before the other patterns, on the path twice — as the URL parser resolves
  it (dot segments, a `\` for a `/`), written resolved when it then holds
  the name, and as it is spelled — which replaces more spellings, not all:
  a name behind a quote inside a path, or behind an encoded separator, stays.
  Sentry is the only exit a request's path has: the trace
  provider of this package is not registered in the OpenTelemetry API, so
  the OTLP or Langfuse exporter is handed only the spans this package starts
  — the model calls and the lane-latency measure — and none of them carries
  a request's URL.

  Ids stay in the path of the process's own URLs. An id opens nothing by
  being known: every route that
  takes one checks the session and the owner on the server, and a public
  job's id is public. The application sets no user and no record id on an
  event by itself, so the URL is the only place an event says which record it
  is about. What the service receives is the id and the fact that an event
  happened on that page, never the record's content, and its retention is the
  service's rolling window. And a rule that replaces ids can be added later,
  while an id once dropped cannot be read back. One kept value is not an id:
  the `ref` of a candidate's decision screen can be the name of a profile
  section, on a path only its owner's session opens.

  A secret path is answered only under a spelling this rule replaces the
  secret segment of. The rule reads
  a path as it was sent, from its head, and the server hands its router the
  path a URL parser resolved: a `.` or `..` segment, written plainly or as
  `%2e`, in front of the pattern or inside it, and a `\` standing for a `/`,
  all resolve to the endpoint while the rule reads something else. So the web
  server refuses, before the app, a request target that resolves to a path
  with a secret segment without being spelled as that path — 404, no body
  (`apps/web/server-secret-path.ts`) — and, the same way, a path so spelled
  whose secret segment holds a `'`: a quote ends a URL for this rule and not
  for the parser, so the rule would replace the segment up to the quote and
  leave the rest. What is answered is a spelling the parser leaves as it is
  — the plain one, or one that differs inside the secret segment alone (an
  escaped character, a `;`), which is replaced whole. Which paths those are it asks the
  scrubber (`holdsSecretSegment`), so the list stays one; a test generates
  the spellings, asks the route table and both realms' auth library which of
  them the app would answer, and requires that every one which passes the
  server's refusal and is answered leaves no token on an event, a
  transaction or a span.

  What the secret-segment rule does not read: a spelling nothing answers —
  a fixed segment percent-encoded, or a doubled or encoded separator, which
  the route table or the auth library answers 404; any other prefix in front
  of the pattern, which is read from the head of the path; and a target the
  web server refused, which is on the record as it was sent — spellings only
  someone already holding the token can write; and a path in text that is
  not URL-shaped, as for the rest of this rule. The host is not read, so
  another host's path of the same shape is replaced as well. The test's reach
  ends at a parameter name already classified as kept and reused for a secret,
  and at the routes a module named by `MW_EE_WEB_MODULE` adds from outside
  this repository. The SDK sends no transaction for a response that redirects
  or is not found, so a reset link, which ends in a redirect, seldom reaches
  an event; the rule does not rely on that.

The request and URL rules, the failed-statement cut, the element cut, the
model-call rule and the places the text patterns reach are pinned at the wire, not at the
configuration: per init, a
test loads the init the way production does — a server's instrument file with
`--import`, the browser's init module under browser package resolution on a
jsdom page — drives it with requests, outbound calls, navigations, log lines
— among them a request, a page, a navigation and a log line for a path that
carries a secret segment — on the servers, a statement that fails in the
application's own database client, and in the browser, elements with text in
the attributes the SDK reads, pressed, typed into, logged and captured with
the event they raised — all carrying markers, and reads the raw envelopes a
local sink received. A control run with a bare init must still deliver the markers — when
an SDK default moves, the control goes red instead of the guard passing over
nothing; for the elements, the control also holds what the SDK does not read
of one — its other attributes, its content, a field's value and what is typed
into it — so it goes red when the SDK starts to. jsdom has no performance
timeline, so the spans a real browser derives from one, and the elements it
names in a page load's attributes and in an interaction's span, are held by
the rules' own tests, not at the wire. The model-call rule is pinned at the
backend's wire alone, where the calls are made from: a child calls the real
embedding function against a local stand-in for the provider, whose answers
carry markers in the error's wording, a quoted key, the echoed input, the
body and a header, and fails each call as a job and one as a search; the
control goes red when the SDK stops writing those texts, and the test when an
error's name loses its lead. The span rule is pinned at the trace
backend's wire, on both export branches: a real `generateText` over a model
that throws a provider's refusal with a marker in its wording, exported to a
local sink, whose body holds the error's type and no marker; the control,
with content recording on, goes red when the SDK stops writing an error's
text on its spans. The
two wordings the failed-statement rule reads without owning them — the ORM's
text and the server's messages — are pinned against a real database in
`packages/db`'s integration suite, which goes red when either changes.

The server process's own stdout and stderr are a separate surface with the
same concern — the access log and the rendering of a failed database call —
decided in ADR-0247: the access log names the matched route and an exception is
folded to name, message, frames and cause, so neither stream carries a URL, a
path value or a statement's arguments.

### What the browser's record leaves out

The browser's record holds no trace of the app's `fetch` of a file of its own
build — a URL under `/assets/` on the page's origin. The app reads code ahead
of its first use — its routes without a page, and every route of the role on
screen (ADR-0261) — one `fetch` per file; left to the SDK each becomes a breadcrumb and, while a
page load or a navigation is traced, an `http.client` span whose end becomes
the end of the transaction. Measured on a production build in a real browser,
an error early in a document carried little but those breadcrumbs, a light
page's load transaction about twice its spans and more than twice its
payload, and the recorded length of every page load included the read-ahead.
Reading an immutable file is neither something the person did nor part of the
page's load: the router's own `import()` of the same file has never been a
breadcrumb or an `http.client` span, and the rule makes the two ways of
reading it agree.

The browser init states it once (`apps/web/app/sentry.client.ts`): one pattern
over the URL as the page wrote it, given to `ignoreSpans` — which drops the
span from the transaction sent and leaves its end out of the reckoning of
where the transaction ends — and read by a `beforeBreadcrumb` that drops the
record and passes every other one through untouched. The rule is about what
was read, not who read it, so the reader knows nothing of the reporting setup.
A read of the page's own data, a call to another host — whatever its path —
and the spans the browser derives from the document's own scripts and
stylesheets stay as they were. A read still in flight keeps an idle
transaction open as any request does: the transaction is sent after it, and
ends where its other spans ended. The SDK counts each span it leaves out, in
its client report or, for a read that began after the transaction's end, in
the transaction's own count of discarded spans. The wire test above holds the
rule — no breadcrumb, no span, a navigation that ends where it did before a
later read — with a control init that still records each read and ends on it;
that a real page load ends before the read-ahead starts was measured in a
browser and is not held by a test. The integration's own
`shouldCreateSpanForRequest` is not reachable: the React Router tracing
integration does not pass options to the browser tracing it wraps.

### Error and trace correlation

The trace backend receives no HTTP, Postgres, job, or queue span: what is
exported there is what `@matchwire/observability` starts on its own tracer
(above).

The SDK's context manager is what keeps each request's scope — and so each
error's tags, breadcrumbs and request — apart from every other request's and
from every job's, and it carries a request's `sentry-trace` to the handler
across every `await`, whether or not a trace backend is configured. Each
server's init seats it in the OpenTelemetry API before `startObservability()`
runs, because the API keeps the first registration and `startObservability()`
registers its own context manager only into an empty seat.

A request's scope is forked by the SDK's own handling of the request. A job
starts outside any request, so nothing forks one for it: the worker does. It
runs every job — a core task or one an EE module's bundle added — on a scope
of its own and reports that job's failure on the same scope, so a failed
job's event carries the tags that job set and the lines that job logged, and
no other job's. The job runner raises a job's failure outside the task, back
in its own loop, where a scope forked around the task is no longer the
current one; the worker therefore ties the scope to the job the runner made
for that attempt, and the one failure report reads it back from there.
Forking around the task alone would leave the report without the job's own
lines, and forking at the report alone would change nothing.

A job's scope starts as a copy of the process's with no breadcrumbs. The
runner logs every job's completion and failure outside any job — a failure
with that job's error and stack — so a copy that kept those lines would put
other jobs' failures on this job's event. The cost is that a job's event
carries nothing logged before that job began. The copy is emptied, never the
process's own scope, so a process where nothing forks loses no line. This
fork rides the seat above: with no context manager seated, jobs share one
scope.

The record of a `fetch` call goes on the scope of the request or job that made
the call. The SDK adds that record when the response arrives, on the scope
current at that moment, and over a connection kept alive from an earlier call
that is the scope of whichever request or job opened the connection — so
every later call to the same destination would be recorded on another
request's or job's event, or on a scope whose request has already ended.
Both server inits therefore remember, as each call is made, the scope current
then, and their `beforeBreadcrumb` puts the record there
(`@matchwire/observability/fetch-breadcrumb-scope`). The record is still the
SDK's, added as the SDK built it, and what an event keeps of it is the rule
under PII posture: the destination's scheme and host. A call through
`node:http` is recorded on its caller's scope by the SDK itself and is left
alone. A failure inside the hook leaves the record where the SDK puts it —
on the opener's event as well, if the caller's scope failed only after taking
it — and never fails the call. The moved record is added to the caller's
scope directly, under the scope's default cap and past the client's
`beforeAddBreadcrumb` listeners: neither server init sets `maxBreadcrumbs` or
has such a listener, and one that gains either changes the hook with it.

On the web server the Sentry SDK holds all three registrations of the API —
tracer provider, propagator and context manager. Web Sentry tracing samples
browser and server transactions (`VITE_SENTRY_TRACES_SAMPLE_RATE` and
`SENTRY_TRACES_SAMPLE_RATE`; which decides which request is below), and for the
server's it instruments incoming and outgoing HTTP and the database client
itself. Those spans go to Sentry alone, under the scrub rules above; they do
not share trace ids with Langfuse, and Sentry's sampling does not decide
whether an LLM span is exported.

Whose trace the web server continues is decided by the organisation id. The
SDK reads one off the DSN's host (a first label of `o` and digits), and the
init sets `strictTraceContinuation: true`: the server continues a request's
trace — its trace id and its sampling decision, sent or not sent — only when
the request's `baggage` names that same id in `sentry-org_id`. Two callers do:
the page while it loads, which sends back the trace data the server wrote into
its `<meta>`, and the browser SDK of the same deployment, which writes the id
of its own DSN onto every request to the page's origin, a decision not to
sample included. Every other request — no `sentry-trace`, no `baggage`, a
`baggage` without the id, or with another organisation's — starts a trace of
the server's own, sampled at `SENTRY_TRACES_SAMPLE_RATE`, with neither the
caller's trace id nor its `sentry-sample_rand`; `traceparent` is not read at
all. Under a DSN whose host carries no id (a self-hosted Sentry) the rule
turns around: a caller that names no organisation is continued, and one that
names any is not.

So each rate has its own requests. The server's rate decides a request that
brings no trace — a document request, a caller that is not the page — and,
through the `<meta>`, the page's own requests for as long as that load's trace
is current. The browser's rate (`VITE_SENTRY_TRACES_SAMPLE_RATE`) decides an
in-app navigation and the requests made during it, and the server follows that
decision. Neither rate is a ceiling on volume against a caller who means to
raise it: the organisation id is on every page, and a sampled `sentry-trace`
whose `baggage` copies it is continued; and the browser's DSN is public, so a
transaction can be posted to the service's ingest under it without passing
the server's sampling at all. The ceiling is the monitoring service's
quota and rate limits, held in the service and by no setting of this
repository.

The backend Sentry SDK runs with `skipOpenTelemetrySetup: true` and error
monitoring only: its init registers the SDK's context manager in the API
itself and nothing else, so the tracer provider and propagator seats stay
empty and the process sends no transaction.

Therefore:

- LLM traces are parentless root trees rather than request→DB→LLM trees, in
  every configuration: a request's `sentry-trace`, `traceparent` or `baggage`
  header changes neither whether an LLM span is exported nor anything on it,
  and neither does `SENTRY_TRACES_SAMPLE_RATE`.
- Sentry events and Langfuse traces have no shared trace id. Incident
  investigation correlates them manually by environment, release, time
  window, and `functionId`, following the runbook.

HTTP/DB spans in the trace backend get their own design unit when an incident
proves manual correlation too costly, request→DB performance causality
becomes a requirement, per-request Sentry enrichment returns, or
multi-step LLM chains make root traces insufficient. Before enabling it
against a third-party backend, the export redactor must cover new attributes
such as `http.url` and `db.statement`.

## Alternatives considered

- **Direct Langfuse calls at every model call site** — couples product code to
  one backend and makes a Phoenix/OTLP swap invasive.
- **A bespoke trace/log table** — reimplements trace trees, token/cost
  accounting, and a UI without providing a standard export seam.
- **Always self-host Langfuse for managed production** — adds a multi-service
  ClickHouse/Postgres/Redis/object-storage stack to Railway. Cloud is the
  lower-operations managed default; self-host remains available through the
  same code seam.
- **Always record prompts and outputs** — copies candidate PII into a store
  that consent withdrawal and erasure cannot reach.
- **Per-call PII opt-out** — makes safety depend on every caller remembering
  the flag. Environment-wide record-off plus export redaction is fail-closed.
- **One tracer provider shared by Sentry and the trace exporter** — in either
  direction: Sentry's processor, sampler, propagator and context manager on
  this package's provider, or this package's export processor on Sentry's
  (`openTelemetrySpanProcessors`). Measured on the web server with both
  configured, each direction does three things this decision rules out.
  Sentry's sampler writes the request's full URL into the trace state, a
  child LLM span inherits it, and so an export of nothing but LLM spans would
  still send the request's path and query to the trace backend — and this
  package's export, which takes every span its provider is handed, would
  receive every HTTP and database span. A Sentry sampling
  rate of 0, or a request header saying its caller did not sample, stops the
  LLM export. And an LLM span becomes a child of the request's HTTP span,
  sharing its trace id, and is sent to Sentry as well.
- **Register the provider in the OpenTelemetry API and filter at export** — a
  registered provider receives every span any library in the process starts
  on the API's tracer, so what leaves is decided by a deny-list of attribute
  names that has to follow each SDK's releases, and a value carried in a
  span's trace state escapes it. Starting the exported spans on a tracer
  nothing else can reach is the smaller rule.
- **Turn the SDK's `fetch` record off and write our own** — the record's
  shape (category, URL, method, status, level) becomes ours to keep in step
  with the SDK and with the scrubber's rule for a call to another host.
  Moving the SDK's own record changes where it lands and nothing else.
- **Leave the `fetch` record where the SDK puts it** — it is not an occasional
  mix-up: every call after the first to a destination whose connection is
  kept alive lands on the opener's scope, so for a provider called again and
  again most records are lost or sit on another request's or job's event.
- **Braintrust or Logfire as the default** — do not meet the self-hostability
  requirement. Phoenix remains a valid OTLP alternative.

## Consequences

- Model calls inherit one backend-neutral telemetry API and one mechanical
  coverage gate.
- What the trace backend receives does not depend on what else runs in the
  process: another SDK's spans cannot reach it.
- An SDK whose context manager keeps each request's scope apart is seated in
  the OpenTelemetry API before `startObservability()` runs, which takes only
  an empty seat. That order is the one coupling between the two, and each
  init's wire test holds it: with the seat empty, or taken the other way
  round, an error carries the tags and breadcrumbs of whichever request was
  in flight beside it, and on the web server transactions still arrive. The
  worker's per-job scope depends on the same seat, and its own wire test —
  a real job runner in a worker-shaped process — holds that a failed job's
  event is that job's alone.
- Where a `fetch` call's record lands is decided by the SDK, Node and undici
  together, and each init's wire test carries a control without the hook: the
  day the SDK records the call on its caller's scope by itself, the control
  goes red and the hook comes out.
- Token, latency, model, and evaluation metadata remain observable in managed
  production without exporting prompt/output content.
- Local operators can opt into full content against their own trace store;
  the managed posture remains record-off.
- Managed and self-host deployments use different backend operations but the
  same instrumentation code and semantic attributes.
- Error↔trace investigation is manual and lacks request/DB causality. That is
  an accepted limitation with explicit adoption triggers rather than an
  accidental missing integration.
- Any future automatic instrumentation must expand redaction before it expands
  span coverage.
