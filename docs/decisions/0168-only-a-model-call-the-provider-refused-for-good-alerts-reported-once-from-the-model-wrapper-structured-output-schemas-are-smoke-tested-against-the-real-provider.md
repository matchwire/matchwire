# 0168 — Only a model call the provider refused for good alerts, reported once from the model wrapper; structured-output schemas are smoke-tested against the real provider

Status: Accepted (2026-08-14)

## Context

An LLM seam that answers instead of throwing has to say something when the call
fails. The cheap answer is a nullable result, and it erases the only distinction
that matters operationally: whether waiting fixes it.

The private-conditions compile seam took that cheap answer. Every failure became
`null`, the DB choke turned `null` into one refusal code, and the person read
"try again in a moment". When the provider began refusing the request outright —
the compiled tool grammar exceeded its ceiling — every save failed in every
environment, and the system reported exactly what it reports for one unlucky
timeout: nothing. It was found by reproducing the API call by hand.

Three properties made it invisible rather than merely unlucky.

The failure was **permanent but wore a provider's status code**, so any policy
that routes "provider failures" to the gen-ai trace and reserves alerting for
"application failures" files it under weather. It is not weather: nothing
recovers until someone changes code or configuration.

Reporting the failure **rested on every seam and every caller**: on the seam
keeping its reason and on its caller passing that reason to the error
tracker. Most seams answer a caller that does nothing
different on any failure — a draft that is not shown, a judgement that is
not made — so they return empty, and a duty that every seam and every caller
must remember is one that a new seam forgets.

The failure was **only observable from a real request**. A structured-output
schema is half ours and half the provider's — it is converted to JSON Schema,
compiled into a grammar at request time, and can be rejected there. Every test in
the lane injects the seam, by design, so nothing in CI ever hands a schema to the
provider. A schema can be valid TypeScript, valid Zod, green across the suite,
and refused 100% of the time in production.

Grammar size is also not a property of the Zod schema alone — it is a property of
the CONVERSION. The same accepted language costs 16.2KB inlined and 6.6KB with
reused subschemas emitted once under `$ref`. Two schemas of nearly identical
serialized size can differ in whether they compile at all, so serialized bytes
are a tripwire, never a verdict.

## Decision

**The alerting split is transient vs not, and the SDK's own verdict draws it.**
`APICallError.isRetryable === false` means `provider_rejected`: the request was
refused and retrying cannot help — a revoked key, exhausted credit, a schema the
provider will not compile, a success status whose body is not an answer: a
shipped defect or a configuration wearing an HTTP status. Timeouts, overload,
rate limits, an unreachable provider and weak model answers stay out of Sentry
and live in the gen-ai trace and the process log. Deferring to the SDK avoids
maintaining a status-code table, and matches the posture the import lane
already takes.

**The model wrapper reports that band, once, for every call.** `modelFor`'s
wrapper is where every model call's attempt passes; it already names each
failed attempt by a closed word (`provider_<status>`, `provider_unreachable`,
`degraded_response`) on the attempt's span and one `model_call_failed` log
line. An attempt in the `provider_rejected` band is also reported there, to the
process's one listener in `@matchwire/observability/provider-failure`, which
the tier owning Sentry seats at start — the web server's and the backend's
instrument files. The event is a fixed message at level `error` with the word
and the model role as tags: two closed vocabularies, checked against their
patterns where the report is taken, and nothing the provider wrote, nothing of
the key, nothing that was sent. It does not name the seam: a revoked key or
exhausted credit fails every call alike, and a refused schema is named per seam
by the live smoke below and by the trace's span of the same moment.

**One event per word per hour per process.** A night's scan with a revoked key
is refused hundreds of times; one cause must not spend the tracker's quota. The
reports held back are counted onto the next event of that word. The listener
lives on `globalThis`, so a process that loads the package twice — the web
server's instrument file and its bundle — still has one listener and one hour.

**A seam returns a typed reason where its caller acts on it.** The shared
vocabulary is `timeout` / `invalid_model_output` / `provider_rejected` /
`model_error`. A seam whose caller acts on the reason — refuses a save, or
answers the person differently — returns it, and that caller may also report
the band under the seam's name; a seam whose caller does the same thing on
every failure may answer empty. Either way the operator hears of the band
from the wrapper; a caller that also reports adds a second event under the
seam's name.

**Every structured-output seam is registered and smoke-tested live.** A registry
enumerates them by the object actually handed to `generateObject` — including the
SDK `Schema` wrapper where a seam controls its own conversion, since the
conversion is where the risk lives. A unit test fails when a call site is missing
from the registry, and a nightly lane issues one deliberately truncated real
request per seam. Truncated because the question is only whether the provider
ACCEPTS the schema; the answer is unusable by construction, which is also why
that lane is exempt from gen-ai telemetry.

A per-seam serialized-size ceiling remains useful as a PR-time tripwire that
fails on structural growth without waiting for the nightly. It does not replace
the live check, because size does not decide acceptance.

## Alternatives considered

- **Every seam returns a typed reason and its caller reports it.** The event
  would name the seam. But the duty sits in every seam and every caller,
  including the worker's jobs, which have no tracker of their own, and code
  that calls `modelFor` directly; a seam or caller that forgets is silent,
  and nothing can check that one did not.
- **Read the reason from the logs and the trace only.** The word is there, but
  nobody reads a log until something else says to look, and a self-hosted
  deployment with no trace backend has no monitor to ring.
- **Report every refused attempt.** A revoked key during a night's scan would
  send hundreds of identical events and use up the tracker's quota on one
  cause.
- **Alert on every LLM failure.** Turns an overloaded provider into a Sentry
  storm and trains people to ignore the alert, which is how the next permanent
  failure hides again.
- **Bound schemas by a byte ceiling alone.** Deterministic and free, but it
  models the wrong quantity. Measured against the provider: the referenced
  compile-result schema is accepted at 6,620 serialized bytes, while an inlined
  variant of the same contract is refused at 6,664 — 44 bytes larger and on the
  other side of the verdict. Kept as a tripwire, rejected as the gate.
- **Put the live smoke on the PR gate.** Fork PRs receive no secrets, so the lane
  would skip silently on exactly the changes it should inspect. Nightly plus the
  opt-in eval label accepts a bounded detection delay for a check that always
  actually runs.

## Consequences

Refusals stay identical for the person, which is correct — the user-facing copy
is honest for the transient band, and the non-transient band is not theirs to
retry. What changes is that the operator hears about it, from every model call
in every process that seats the listener, including seams added later.

Credit exhaustion and a revoked key both classify as `provider_rejected`, so they
alert. That is intended: each fails every call until someone acts. The event
says which status and which role, not which feature; the trace and the
process's log of the same moment say which call.

A refusal on a seam whose caller also reports its reason reaches Sentry twice —
once from the wrapper, once under the seam's name. A process that never seats
a listener reports nothing; the instrument files are where it is seated.

Detection of a refused schema is bounded by the nightly cadence rather than the
PR gate. The registry's coverage test is the PR-time half — it cannot ask the
provider anything, but it guarantees the nightly lane is asking about everything.

The registry must hold the shipped schema object rather than a rebuilt copy, or
it would verify a conversion the seam does not use.
