import { readFileSync } from "node:fs";
import { startObservability } from "@matchwire/observability";
import { fetchBreadcrumbScope } from "@matchwire/observability/fetch-breadcrumb-scope";
import {
  onProviderRefusal,
  PROVIDER_REFUSAL_MESSAGE,
  providerRefusalEvent,
} from "@matchwire/observability/provider-failure";
import { resolveTracesSampleRate } from "@matchwire/observability/sentry-sample-rate";
import { scrubHooks } from "@matchwire/observability/scrub-hooks";
import * as Sentry from "@sentry/react-router";

// Single release source for Sentry and Langfuse: the release
// must equal what the image's build uploaded sourcemaps under — vite.config.ts
// and docker/Dockerfile's `sentry-inputs` stage derive it from the same root
// package.json. Derived outside the SENTRY_DSN guard so a
// Langfuse-only deploy (self-host without Sentry) still gets a release tag.
const { version } = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
);
const release = `v${version}`;
// @langfuse/otel's native env seam: the LangfuseSpanProcessor created by
// startObservability() at the end of this file falls back to LANGFUSE_RELEASE
// when it is given no `release` — so this MUST run before startObservability().
// `??=` keeps an explicitly set env var winning — do NOT set LANGFUSE_RELEASE
// in infra; this in-app derivation is the single source (see
// packages/observability README).
process.env.LANGFUSE_RELEASE ??= release;

// Server-side error / performance tracking (ADR-0032). Env-gated: with no
// SENTRY_DSN (dev / CI / self-host) this is a no-op. Node loads it via `--import`
// before the app boots — see the apps/web `dev` / `start` scripts and the runtime
// NODE_OPTIONS in docker/Dockerfile — so the SDK can instrument the server.
if (process.env.SENTRY_DSN) {
  // Environment comes from IaC (matchwire-infra) on Railway; unset elsewhere.
  // PR environments clone the dev project's SENTRY_ENVIRONMENT=development, so
  // their events would pile into dev's. Railway names each project's
  // primary environment "production" and PR environments after the PR — a
  // non-"production" name IS the PR environment name, so use it as-is.
  const railwayEnvironment = process.env.RAILWAY_ENVIRONMENT_NAME;
  // The scrubber behind its fail-closed guard (ADR-0020): an event the scrub
  // throws on is dropped, an envelope it throws on is emptied, and one report
  // of constants goes out through the client — never the SDK's own unscrubbed
  // substitute for it. `ownEnvelopeTrace`: this is a server, whose envelope
  // headers the SDK writes from the request's `baggage` header (below).
  const scrub = scrubHooks({ client: () => Sentry.getClient(), ownEnvelopeTrace: true });
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    release,
    environment:
      railwayEnvironment && railwayEnvironment !== "production"
        ? railwayEnvironment
        : process.env.SENTRY_ENVIRONMENT,
    // Env-tunable sample rate defaults to 1.0: at near-zero traffic a
    // fractional rate means no traces at all. Lowered via env once real
    // traffic arrives — see docs/llm-ops-runbook.md "Threshold review cycle".
    tracesSampleRate: resolveTracesSampleRate(process.env.SENTRY_TRACES_SAMPLE_RATE),
    // Whose trace this server continues (ADR-0020). The SDK reads an
    // organisation id off the DSN's host (`o<digits>.`), and with this option
    // it continues a request's trace — trace id and sampling decision both —
    // only when the request's `baggage` names that same organisation: the
    // page this server rendered and the browser SDK of this deployment do.
    // Every other request — no header, no `baggage`, no organisation id, or
    // another one's — starts a trace of this server's own, sampled at the rate
    // above. A DSN whose host carries no id (a self-hosted Sentry) turns the
    // rule around: a caller that names no organisation is continued, one that
    // names any is not. The id is public — it is in the `<meta>` of every
    // page — so this is not a ceiling against a caller who copies it; the
    // ceiling on volume is the monitoring service's quota.
    strictTraceContinuation: true,
    // No call this server makes carries `sentry-trace` or `baggage`
    // (ADR-0020). The hosts it calls — LLM providers, Stripe, Twilio, the
    // webhook destinations people register, push services, storage, import
    // sources, a self-hosted reranker, the monitoring service's ingest and the
    // exporters — are none of them a server of ours, and what the SDK would
    // put on the call is the
    // request's own `baggage`, every `sentry-` key unverified, or on a
    // request without a trace this init's release, environment and trace id.
    // The empty list stops both transports (node:http and fetch); the
    // integrations' own `tracePropagation` switches stay untouched. The day a
    // call to a server of ours exists, add that server's configured origin as
    // an anchored RegExp — never a string, which the SDK matches by
    // `includes` — after measuring at that destination that the `baggage`
    // it would receive is the record this server received, verbatim.
    tracePropagationTargets: [],
    // Request-derived content is not attached to events (ADR-0020). Entry:
    // the SDK neither copies an incoming body off the stream nor writes a
    // body, or cookies, into the event's request block.
    integrations: [
      Sentry.httpIntegration({ maxIncomingRequestBodySize: "none" }),
      Sentry.requestDataIntegration({ include: { data: false, cookies: false } }),
    ],
    // Exit, on errors and transactions alike: the request block is reduced to
    // the scrubber's allow-list, every URL to scheme, host and path — a path
    // segment that carries a secret replaced by its name in the route — the
    // record of a call to another host (breadcrumb and `http.client` span) to
    // the destination's scheme and host with nothing of its path, the
    // text of a failed statement to the statement without its arguments, and
    // a model call's error (type `AI_*`) with every exception chained beneath
    // it to type and stack, none of their text — the provider's wording, or
    // a copy of its answer — next
    // to the deterministic PII/secret scrub of messages, exception values,
    // breadcrumbs (scrubbed in-event, message and data — the scrub needs no
    // beforeBreadcrumb), and extra.
    beforeSend: scrub.beforeSend,
    beforeSendTransaction: scrub.beforeSendTransaction,
    // Not a scrub: where the record of a fetch call goes (ADR-0020). The SDK
    // adds it as the response arrives, on the scope of whichever request
    // opened the connection; this puts it on the scope of the one that made
    // the call, as the SDK built it.
    beforeBreadcrumb: fetchBreadcrumbScope({ isolationScope: () => Sentry.getIsolationScope() }),
  });
  // What reaches neither hook above: the trace record in the header of every
  // envelope, which the SDK copies from the incoming request's `baggage`
  // header — every `sentry-` key, name and value unverified, release and
  // environment among them — when it continues the request's trace. Rewritten
  // on the envelope itself to this init's own release, environment and public
  // key plus the received values whose shape is closed (trace id, sampling
  // decision and rates); the event's own trace context, which the SDK checks
  // by shape, still links the browser's trace to this one.
  // Nor does the SDK's own substitute event, sent when its processing of an
  // event throws outside the hooks above (an event processor): it skips
  // beforeSend, so this hook gives it that scrub.
  Sentry.getClient()?.on("beforeEnvelope", scrub.beforeEnvelope);
  // A model call the provider refused for good — a revoked key, exhausted
  // credit, a request it will not accept — fails every call until someone
  // acts, and most code that makes a call does not report it (ADR-0168).
  // `modelFor`'s wrapper reports each one to this listener: one event per
  // word per hour in this process, holding the status word, the model role
  // and the count held back, and nothing the provider wrote.
  onProviderRefusal((refusal) =>
    Sentry.captureMessage(PROVIDER_REFUSAL_MESSAGE, providerRefusalEvent(refusal)),
  );
}

// LLM tracing (ADR-0020): starts the exporter the `experimental_telemetry` on
// AI SDK calls (functionId `rewrite-field`) reaches Langfuse / any OTLP backend
// through. Env-gated no-op when neither LANGFUSE_* keys nor
// OTEL_EXPORTER_OTLP_ENDPOINT is configured.
//
// AFTER Sentry.init, never before it. The SDK above registers its tracer
// provider, propagator and context manager in the OpenTelemetry API, and the
// API keeps whichever registration comes first. startObservability() registers
// one thing there — a context manager, when none is — so run first it would
// take that seat, and Sentry's own, which keeps each request's scope apart,
// would be refused: transactions would still arrive, and an error would carry
// the tags and breadcrumbs of whichever requests were in flight beside it.
startObservability();
