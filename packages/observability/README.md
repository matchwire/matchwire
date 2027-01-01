# @matchwire/observability

[Package map](../README.md) · [LLM operations](../../docs/llm-ops-runbook.md)

AI SDK telemetry → OpenTelemetry → an OTLP backend or Langfuse. Tracing is off
until `OTEL_EXPORTER_OTLP_ENDPOINT` or both `LANGFUSE_PUBLIC_KEY` and
`LANGFUSE_SECRET_KEY` are set. OTLP takes precedence when both are configured.
Sampling and span limits are the SDK's defaults (a parent-based, always-on
sampler): the tracer provider does not read `OTEL_TRACES_SAMPLER` or the
`OTEL_SPAN_*` / `OTEL_ATTRIBUTE_*` limit variables, and the OTLP branch's batch
processor does not read `OTEL_BSP_*`.

## Use

Start tracing at the app's entrypoint (the web host uses
[instrument.server.mjs](../../apps/web/instrument.server.mjs)):

```ts
import { startObservability } from "@matchwire/observability";
// Returns false (no-op) without a configured exporter.
startObservability();
```

The tracer provider stays inside this package: it is not registered in the
OpenTelemetry API, and neither is a propagator. What reaches the exporter is
what this package starts — the spans of an AI SDK call that was given
`telemetrySettings()`, and `recordLaneLatency()`'s — and each is a trace of its
own: a span takes its parent only from a span this package started, never from
the span of a request in flight, a provider another library registered, or a
trace header the request carried. A span another library starts on the API's
tracer never reaches this package's exporter. Both backends receive the same
spans: the Langfuse branch exports everything this package starts, not only
what the Langfuse processor would take for an LLM call's span by default.
[Reading the lane record](../../docs/llm-ops-runbook.md#reaction-lane-latency)
is in the runbook.

The one thing `startObservability()` registers in the API is a context manager
(what keeps a span active across an `await`), and only when none is registered:
a Langfuse-only deployment has no one else to seat one, and without one the AI
SDK's spans lose their parents. The API keeps the first one, so a process that
also runs an SDK with a context manager of its own — Sentry isolates each
request's scope through its one — seats it before calling
`startObservability()`. The web host does that by initialising the SDK, which
registers all three of the API's globals; the backend init, which starts no
tracing (`skipOpenTelemetrySetup: true`), registers Sentry's context manager
by itself and nothing else, and `startObservability()` uses it either way.

Emit spans from any AI SDK call by passing telemetry settings:

```ts
import { draftProfileSummary } from "@matchwire/agent";
import { telemetrySettings } from "@matchwire/observability";

// A summary draft the person reviews alone; `null` means no draft.
const summary = await draftProfileSummary(input, {
  telemetry: telemetrySettings("import-summary", { sourceLabel }),
});
```

The settings carry this package's tracer, so a function that receives them from
its caller hands the object to the AI SDK whole; the telemetry-wiring sweep
(`src/telemetry-coverage.ts`) fails a registered seam whose AI SDK call takes
anything but the `telemetry` of the seam's own parameter.

The public exports are in [src/index.ts](src/index.ts). Input/output content is
excluded by default: `MW_TELEMETRY_RECORD_IO=true` is an explicit opt-in intended
for controlled local tracing. Keep it off for third-party tracing of personal
data. The redacting span processor supplies a second content-filtering boundary,
and under the same switch leaves an error's type name on a span and replaces
the rest of the error — the `exception` event's message and stack trace, and
the status message — with `[REDACTED:ERROR]`: a failed model call's error
text is the provider's wording, which may quote the key or the text it was
sent.

What the provider answered to a failed attempt is one word on that attempt's
span, the attribute `mw.provider_failure`: `provider_<status>`,
`provider_unreachable` or `degraded_response`.
`@matchwire/observability/provider-failure` exports the attribute's name, the
pattern of its words and `recordProviderFailure(word)`, which writes a word
the pattern accepts on the span of this package's tracers active where it is
called and does nothing otherwise. The subpath imports the OpenTelemetry API
only, as `./lane-latency` does; `modelFor` in `@matchwire/agent` is its
caller, so a call site does not call it.
[Reading the word](../../docs/llm-ops-runbook.md#responding-to-an-alert) is in
the runbook.

A call the provider refused for good (ADR-0168) is also reported from there:
`reportProviderRefusal(word, role)` hands the word and the model role — each
checked against its closed pattern — to the process's one listener, seated
with `onProviderRefusal(listener)` on `globalThis`, so a second copy of the
module reaches the same one. A word reaches the listener at most once an hour
per process, with the count of reports held back since. The web server's and
the backend's instrument files seat a listener that sends
`PROVIDER_REFUSAL_MESSAGE` with `providerRefusalEvent(refusal)` to Sentry; with
no listener seated a report does nothing.

Browser-safe Sentry scrubbing is exported separately from
`@matchwire/observability/scrub`; client bundles must use that subpath to avoid
importing Node/OpenTelemetry dependencies. `scrubSentryEvent` redacts
deterministic PII and secret patterns in text — the message, exception values,
and every string of breadcrumb messages, breadcrumb data and extra — drops the
arguments from the text of a failed statement, ends each exception chained to
it at its first quote that names no part of the schema, replaces the text of
every exception whose type starts with `AI_` (an error of the AI SDK, whose
text is the provider's wording or a copy of its answer) and of every exception
chained beneath one, keeping type and stack, ends the string a
browser SDK writes for an element of the page at its first attribute, reduces
request-derived content — the event's `request` block and the request-header
span attributes — to an allow-list, and reduces every URL on the event to
scheme, host and path, replacing a path segment that carries a secret
(`SECRET_PATH_PATTERNS`; a suffixed one such as `/:indexNowKey.txt` is read by
the shape `SECRET_STEM_SHAPES` gives it) by its name in the route pattern and
keeping ids —
except on the record of a call the process made to another host (a breadcrumb
under one of `OUTGOING_BREADCRUMB_CATEGORIES`, a span with op `http.client`,
holding a URL whose host is not the event's request host), which keeps the
scheme and host of its destination and nothing of the path, in every string
and by name (`OUTGOING_PATH_KEYS` dropped from its data).
An init never wires the scrubber directly: `@matchwire/observability/scrub-hooks`
exports `scrubHooks({ client: () => Sentry.getClient(), dropRequest })`, which
returns `beforeSend`, `beforeSendTransaction` and `beforeEnvelope` for
`Sentry.init` and `client.on("beforeEnvelope", …)`. Pass `dropRequest: true`
where an event cannot be attributed to the request that raised it. Every init
registers `beforeEnvelope`: in the browser it rewrites the spans the SDK
sends on their own; on a server, with `ownEnvelopeTrace: true`, it rebuilds
the trace record of every envelope header — which the SDK copies from the
incoming request's `baggage` header, every `sentry-` key unverified — from
the client's own release, environment and DSN public key plus the received
values whose shape is closed (`ENVELOPE_TRACE_SHAPES`: trace id, sampling
decision, the two rates, organisation id), dropping everything else. Every
server init also sets `tracePropagationTargets: []`, so no call the server
makes to another host carries `sentry-trace` or `baggage` — the received
record whole, or the init's own values — through node:http or fetch; a call to
a server of ours, when one exists, joins the list as an anchored regular
expression of its configured origin. The
hooks fail closed: an event the scrub throws on is dropped, an envelope it
throws on is emptied, and one report of constants (`SCRUB_FAILED_MESSAGE`, the
hook's name and the thrown value's class name as tags, the init's release and
environment) goes out through `client.sendEvent` — never the SDK's own
unscrubbed substitute for the dropped event. When the SDK's own processing
of an event throws outside the hooks (an event processor, a `postprocessEvent`
listener), its substitute — an event whose exception mechanism is `internal`
and not handled — is found by that mark in `beforeEnvelope` and given the
event scrub there, so it leaves scrubbed and tells the operator what failed
([ADR-0020](../../docs/decisions/0020-observability.md)). The build keeps
`scrub-hooks`' import of `./scrub.js` external so `dist/scrub.js` stays one
module a test can swap.

`holdsSecretSegment(path)` says whether a path, as a URL parser resolves it,
holds a segment `SECRET_PATH_PATTERNS` has replaced. The web server asks it to refuse a request
target that only resolves to a secret path (`apps/web/server-secret-path.ts`),
so the list of secret paths stays this package's alone.

`@matchwire/observability/fetch-breadcrumb-scope` is for the server inits
alone (it imports `node:diagnostics_channel`, so it is no part of
`scrub-hooks`, which the browser loads). `fetchBreadcrumbScope({
isolationScope: () => Sentry.getIsolationScope() })` returns the init's
`beforeBreadcrumb`: it puts the record of a `fetch` call on the scope of the
request or job that made the call. The SDK adds that record as the response
arrives, on the scope of whichever request or job opened the connection, so
over a connection kept alive a later call's record would land on another
event. The function subscribes to `undici:request:create`, which is published
inside the call, remembers the scope current then under the request object,
and moves the SDK's record there when a different scope is current as it
arrives; every other record passes through, and nothing in it throws. Call it
once per init, inside the DSN branch: each call adds a subscriber for the life
of the process
([ADR-0020](../../docs/decisions/0020-observability.md#error-and-trace-correlation)).

`@matchwire/observability/server-drain` is how a `node:http` server lets go
of its connections as it stops, so that its listener's close — which a server
waits for before `shutdownObservability()` — comes with the last answer and
not with the clients' leave. `closeConnectionsOnceAnswered(server)` follows
the server's connections and returns the function that begins the stop; call
that, then `server.close()`. From then on each connection is ended after the
last byte of the last response it owes: a response in flight at the call and
one to a request that arrives after it are both answered whole. A response not
started yet is also given `Connection: close`; a handler that writes its own
`Connection` header replaces it, and its connection is ended all the same. A
response handed over whole before the call, whose tail the client has not read
yet, is not cut: the idle connections are closed once it has gone out.

When a handler answers early without reading the body, Node discards the rest
as it arrives. The server closes that connection once the body has arrived.
If the handler reads part of the body and pauses, Node leaves the rest unread.
During shutdown the server closes that connection as soon as it has written
every response it owes. The client may see a reset after the answer if unread
bytes remain. There is no deadline. A response that never ends keeps its
connection open and the listener waiting.

The built entry imports nothing, so a server whose
Sentry SDK instruments `node:http` on first load can import it ahead of that.
The web app's production server and the backend's server both stop this way
([ADR-0020](../../docs/decisions/0020-observability.md)).

`@matchwire/observability/testing` is test support for asserting what an init
puts on the wire: `startEnvelopeSink()` hands out a DSN that points at its own
127.0.0.1 port and returns what arrived, decompressed, each envelope's header
beside its items; `startProbeChild()` runs a
script in a fresh Node process with the Node flags the test passes — an
instrument file loaded with `--import`, or browser package resolution — and
exactly the environment the test passes; `startProbePeer()` is a local server
for that script's outbound calls, answering a call that names a path in an
`x-probe-redirect` header with a redirect to that path of its own, and
returning from `received()` every request it took, in order, as the caller's
port (`connection`: the same number means the same connection), method, path,
a copy of the headers and the body (decompressed, one character per byte) —
what the caller put on each call, or what an exporter pointed at it sent;
`captureFetchCallers()` runs a child in which three requests and one caller
outside any request each call a peer once through `fetch`, with a method of
its own (`FETCH_CALLERS`), and returns the connection each call arrived on
and, per caller, the records on its event that name the peer;
`THROWING_SCRUB_PREAMBLE` is the path of a `--import` preamble that swaps the
built scrubber for one that throws on the mark in the child's
`PROBE_SCRUB_THROW_MARK`, for reading what leaves when the scrub fails;
`GLOBAL_EXPORT_PREAMBLE` is the path of a `--import` preamble that registers a
tracer provider carrying this package's export processor in the OpenTelemetry
API — the registration `startObservability()` does not make — as the control
for a test that reads the trace backend's wire, flushed by the probe through
`globalThis[Symbol.for(GLOBAL_EXPORT_FLUSH)]`; `LOCAL_NAMES_PREAMBLE` is the
path of a `--import` preamble under which every host name under `.test`
resolves to 127.0.0.1 in the child, with no resolver asked, so that the sink's
`orgDsn` — the same sink under a made-up host whose first label carries an
organisation id (`PROBE_ORG_ID`), the shape the SDK reads one from — arrives.
The apps' init tests use them.

Call `await shutdownObservability()` when the process ends, to flush buffered
spans. It never rejects, and it resolves within two seconds of the call
whatever the trace backend does, with one of three outcomes (the exported
`ShutdownOutcome` type):

- `flushed` — the backend took the spans buffered at the call, or none was
  buffered. Nothing is written.
- `dropped` — the export failed before the two seconds passed (a wrong key,
  any answer the exporter does not retry). No export is running any more.
- `abandoned` — the two seconds passed with an export still running.

When spans buffered at the call were not delivered, or the two seconds passed
with an export still running, it says so once, through `console.warn`:
`[observability] spans buffered at shutdown were not delivered: <reason>`. The
reason is `deadline`, `http <status>`, a Node error code such as
`ECONNREFUSED`, or `unknown` — never the backend's URL, a header, a key or
anything the backend answered. This line is the record; nothing is sent to
Sentry.

An abandoned export cannot be cancelled, and it can keep the process alive
until the exporter's own timeout (five seconds for Langfuse and ten for OTLP,
unless configured otherwise). A caller that would otherwise end by itself ends
the process after that outcome, as the worker does, and the web server once
its listener has closed:

```ts
const flush = await shutdownObservability();
// …close what else would keep the process: both close their database pool here
if (flush === "abandoned") process.exit(0);
```

A caller that exits whatever the outcome needs nothing more
(`void shutdownObservability().finally(() => process.exit(0))`, what the
backend server runs once its listener has closed). Tracing stops with the call, not with its result:
no span is recorded after it until `startObservability()` runs again, which
builds a new provider after any outcome. A call that finds tracing running
shuts that provider down; a call that finds none running while the most recent
shutdown is still waiting resolves with that shutdown's outcome. An export the
batch timer had already sent when the call came is waited for inside the two
seconds: still running then, the outcome is `abandoned`; ended earlier, its
own failure is not reported here.

While the process runs, the exporter's results are watched, on either
backend. When an export fails while exports have been delivering — the first
export included — one `console.warn` line says so:
`[observability] span export is failing: <reason>`, the reason from the same
vocabulary (`http <status>`, a Node error code such as `ECONNREFUSED`, or
`unknown` — an export the exporter's own timeout ends carries no code and
reads `unknown`). The failures after it write nothing, whatever their reason.
When an export then succeeds, one more line:
`[observability] span export recovered after dropping <n> spans`, where `<n>`
is the number of spans handed to the exports that failed between the two
lines. A backend that delivers writes nothing, and an outage of any length is
two lines, carrying the time it began and the time it ended. Nothing of the
backend's URL, headers, keys or answer is read for either line, and nothing is
sent to Sentry. `shutdownObservability()` mutes this at the call: the
shutdown's own flush, and the late result of an export still running then,
are reported by the shutdown line or not at all. An outage the process ends
in has its first line only — the process's end is the end of the gap.

The Langfuse branch's exporter is built by this package — the exporter the
Langfuse processor builds for itself when given none, with the same URL,
authorization, `x-langfuse-*` headers and timeout from the same environment
variables — and handed to the processor's `exporter` option, so the watcher
above wraps it; a contrast test holds the copy to the processor's own on the
wire.

## Release tagging (`LANGFUSE_RELEASE`)

Langfuse traces carry the same release string as Sentry events (`v<version>`,
the root `package.json` release-please version) so release works as a
bidirectional cross-referencing key (see `docs/llm-ops-runbook.md`). The wiring
uses `@langfuse/otel`'s native env seam — `LangfuseSpanProcessor` falls back to
`LANGFUSE_RELEASE` when constructed without a `release` option — so this
package needs no code for it. The contract:

- **Derived in-app, not in infra.** Each app's instrument file
  (`apps/backend/instrument.mjs`, `apps/web/instrument.server.mjs`) reads the
  root `package.json` version once and assigns
  `process.env.LANGFUSE_RELEASE ??= "v<version>"` before `startObservability()`
  runs. Do NOT set `LANGFUSE_RELEASE` in the deployment configuration — the in-app
  derivation is the single source, and an infra copy would drift.
- **An explicit env var wins** (`??=` — matching `@langfuse/otel`'s own
  explicit-beats-derived convention). Setting `LANGFUSE_RELEASE` yourself is an
  escape hatch, not the normal path.
- The OTLP branch (`OTEL_EXPORTER_OTLP_ENDPOINT`) carries no release
  equivalent — Langfuse only.

## Self-host Langfuse

Langfuse runs in the dev stack's `infra` profile:

```bash
just up   # brings up infra incl. Langfuse web UI on http://localhost:3001
```

Create a project in the UI, copy its keys into `.env`, then build cost/latency/
quality dashboards there. The Langfuse 3 that this stack runs has no alerts. The compose secrets are dev-only
throwaways — regenerate them for any shared deploy (see the file header).

## Checks

From the repository root:

```bash
pnpm --filter @matchwire/observability test
pnpm --filter @matchwire/observability typecheck
pnpm --filter @matchwire/observability mutate
```

`test` reads this package's own `dist/`. The package script expects an earlier
`pnpm --filter @matchwire/observability build`; `pnpm exec turbo run test
--filter=@matchwire/observability` builds it first.

`mutate` runs Stryker over this package's pure modules listed in
`stryker.config.json`, locally and in the shared PR mutation job, which measures
this package only when the PR diff reaches it — a file its sandbox copies, a
workspace or external dependency, or the shared Vitest floor, as decided by
`scripts/mutation-affected.mjs` and turbo's dependency graph — in a
repository-root sandbox that includes
the shared Vitest configuration and only this package's tests and mutation
targets. HTML and JSON reports stay in `packages/observability/reports/mutation/`; CI
retains successful and failed measurements for seven days
([ADR-0045](../../docs/decisions/0045-testing-ai-generated-code.md)).
