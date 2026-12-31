import { readFileSync } from "node:fs";
import { fetchBreadcrumbScope } from "@matchwire/observability/fetch-breadcrumb-scope";
import {
  onProviderRefusal,
  PROVIDER_REFUSAL_MESSAGE,
  providerRefusalEvent,
} from "@matchwire/observability/provider-failure";
import { scrubHooks } from "@matchwire/observability/scrub-hooks";
import { context } from "@opentelemetry/api";
import * as Sentry from "@sentry/node";

// Backend error tracking (ADR-0032). Env-gated: with no SENTRY_DSN
// (dev / CI / self-host default) this is a no-op. Node loads it via `--import`
// before the app boots — see the Dockerfile CMD and the railway/*.json
// startCommands (explicit flags, not a blanket image NODE_OPTIONS, so the
// Railway preDeploy migrate is untouched).
//
// Error-monitoring-only: skipOpenTelemetrySetup + no tracesSampleRate keeps
// Sentry's tracing away from OpenTelemetry — this process sends no
// transactions (ADR-0020), and the SDK registers nothing in the OpenTelemetry
// API by itself. The one registration this init makes there is Sentry's own
// context manager (below), the one that keeps each request's scope — its
// tags, breadcrumbs and request — apart from every other request's, and each
// job's apart from every other job's: the SDK forks a request's scope, the
// worker forks a job's (src/worker-job-scope.ts), and both forks need this
// seat. The record of a fetch call is carried to the scope of the request or
// job that made it by `beforeBreadcrumb` (below). The tracer provider and
// propagator seats stay empty.
// @matchwire/observability (startObservability() in src/server.ts /
// src/worker.ts, which run after this `--import`) finds that seat taken and
// uses it.

// Single release source for Sentry and Langfuse: the root
// release-please version, i.e. the deploy-prod tag. Derived outside the
// SENTRY_DSN guard so a Langfuse-only deploy (self-host without Sentry) still
// gets a release tag on its traces.
const { version } = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
);
const release = `v${version}`;
// @langfuse/otel's native env seam: LangfuseSpanProcessor (created by
// startObservability() in src/server.ts / src/worker.ts, which run after this
// `--import`) falls back to LANGFUSE_RELEASE when it is given no `release`. `??=`
// keeps an explicitly set env var winning — do NOT set LANGFUSE_RELEASE in
// infra; this in-app derivation is the single source (see
// packages/observability README).
process.env.LANGFUSE_RELEASE ??= release;

if (process.env.SENTRY_DSN) {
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
    skipOpenTelemetrySetup: true,
    // No call this process makes carries `sentry-trace` or `baggage`
    // (ADR-0020). The hosts it calls — LLM providers, Stripe, Twilio, the
    // webhook destinations people register, push services, storage, import
    // sources, a self-hosted reranker, the monitoring service's ingest and the
    // exporters — are none of them a server of ours, and what the SDK would
    // put on the call is the request's own `baggage`, every `sentry-` key
    // unverified, which the context manager seated below carries to the
    // handler — or, on a request without a trace, this init's release,
    // environment and trace id. The empty list stops both transports
    // (node:http and fetch); the integrations' own `tracePropagation`
    // switches stay untouched. The day a call to a server of ours exists,
    // add that server's configured origin as an anchored RegExp — never a
    // string, which the SDK matches by `includes` — after measuring at that
    // destination that the `baggage` it would receive is the record this
    // process received, verbatim.
    tracePropagationTargets: [],
    // Request-derived content is not attached to events (ADR-0020). Entry:
    // the SDK neither copies an incoming body off the stream nor writes a
    // body, or cookies, into the event's request block.
    integrations: [
      Sentry.httpIntegration({ maxIncomingRequestBodySize: "none" }),
      Sentry.requestDataIntegration({ include: { data: false, cookies: false } }),
    ],
    // Exit: the request block — the request that raised the event, kept apart
    // by the context manager seated below — is reduced to the scrubber's
    // allow-list; every URL left on the event keeps scheme, host and path only
    // — a path segment that carries a secret replaced by its name in the
    // route — the record of a call this process made (a webhook delivery, a
    // push, a storage call, an import) keeps the destination's scheme and host
    // and nothing of its path, as this process calls no host of its own, and
    // the text of a failed statement keeps the statement without its
    // arguments, and a model call's error (type `AI_*`) and every exception
    // chained beneath it keep type and stack and none of their text — the
    // provider's wording, or a copy of its answer — next to the deterministic
    // PII/secret scrub of messages,
    // exception values, breadcrumbs (scrubbed in-event, message and data —
    // the scrub needs no beforeBreadcrumb), and extra.
    beforeSend: scrub.beforeSend,
    beforeSendTransaction: scrub.beforeSendTransaction,
    // Not a scrub: where the record of a fetch call goes (ADR-0020). The SDK
    // adds it as the response arrives, on the scope of whichever request or
    // job opened the connection; this puts it on the scope of the one that
    // made the call, as the SDK built it.
    beforeBreadcrumb: fetchBreadcrumbScope({ isolationScope: () => Sentry.getIsolationScope() }),
  });
  // The seat (ADR-0020): Sentry's own context manager, in the OpenTelemetry
  // API's context-manager seat, right after the client exists — the order the
  // SDK's own OpenTelemetry setup takes. It forks the scope on every request
  // the SDK's http integration takes, so an error's tags, breadcrumbs and
  // request are its own request's, a job's report carries no request's tag,
  // and a request's `sentry-trace` reaches the handler across every await,
  // whether or not a trace backend is configured. It is also what lets the
  // worker run each job on a scope of its own (src/worker-job-scope.ts):
  // without it that fork does nothing. The tracer provider and propagator
  // seats stay empty: nothing here starts a transaction.
  context.setGlobalContextManager(new Sentry.SentryContextManager().enable());
  // What reaches neither hook above: the trace record in the header of every
  // envelope, which the SDK copies from the incoming request's `baggage`
  // header — every `sentry-` key, name and value unverified, release and
  // environment among them — which the context manager seated above carries
  // to the handler. Rewritten on the envelope itself to this init's own
  // release, environment and public key plus the received values whose shape
  // is closed (trace id, sampling decision and rates); the event's own trace
  // context, which the SDK checks by shape, still links the caller's trace to
  // this one.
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
