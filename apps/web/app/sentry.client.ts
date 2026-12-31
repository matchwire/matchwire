// Browser-safe subpaths ensure no OTel/Node imports reach the client bundle.
import { resolveTracesSampleRate } from "@matchwire/observability/sentry-sample-rate";
import { scrubHooks } from "@matchwire/observability/scrub-hooks";
import * as Sentry from "@sentry/react-router";

export interface BrowserSentryEnv {
  dsn: string;
  environment: string | undefined;
  tracesSampleRate: string | undefined;
}

/**
 * A `fetch` URL, as the page wrote it, that names a file of the app's own
 * build: under `/assets/` on the page's origin, written from the root or in
 * full. Another host's `/assets/` is not one.
 */
function ownBuildFile(origin: string): RegExp {
  return new RegExp(`^(?:${origin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})?/assets/`);
}

/**
 * The browser's one `Sentry.init` (ADR-0032). It lives here — plain
 * TypeScript, no JSX and no `import.meta` — so a test can load this very init
 * outside a bundle and read what it puts on the wire; `entry.client.tsx` only
 * hands it the build-time values.
 */
export function initBrowserSentry({ dsn, environment, tracesSampleRate }: BrowserSentryEnv): void {
  // The scrubber behind its fail-closed guard (ADR-0020): an event the scrub
  // throws on is dropped, an envelope it throws on is emptied, and one report
  // of constants goes out through the client — never the SDK's own unscrubbed
  // substitute for it.
  const scrub = scrubHooks({ client: () => Sentry.getClient() });
  const buildFile = ownBuildFile(globalThis.location?.origin ?? "");
  // Release comes from the SENTRY_RELEASE global the sentryReactRouter build
  // plugin injects, with no separate inlining path to drift.
  Sentry.init({
    dsn,
    environment,
    integrations: [Sentry.reactRouterTracingIntegration()],
    // Env-tunable sample rate defaults to 1.0: at near-zero traffic a
    // fractional rate means no traces at all. Lowered via env once real
    // traffic arrives — see docs/llm-ops-runbook.md "Threshold review cycle".
    tracesSampleRate: resolveTracesSampleRate(tracesSampleRate),
    // Ad blockers may drop direct ingest requests, so send through the same origin. `api/tunnel.tsx` forwards
    // only envelopes matching this deployment's DSN.
    tunnel: "/api/tunnel",
    // Exit, on errors and transactions alike (ADR-0020): URLs keep scheme,
    // host and path, a path segment that carries a secret replaced by its name
    // in the route, except the record of a fetch or XHR to another host,
    // which keeps the destination's scheme and host and nothing of its path
    // (the page's own data fetches keep theirs); the request block and the request-header attributes are
    // reduced to the scrubber's allow-list; the string the SDK writes for an
    // element of the page — into the breadcrumb of a click or a keypress, the
    // attributes of a page load, the copy of a captured DOM event — ends at
    // the element's first attribute, as an attribute holds text the page
    // shows; and messages, exception values, breadcrumbs (scrubbed in-event,
    // message and data — the scrub needs no beforeBreadcrumb) and extra get the
    // deterministic PII/secret scrub.
    beforeSend: scrub.beforeSend,
    beforeSendTransaction: scrub.beforeSendTransaction,
    // What the record does not hold at all (ADR-0020): the app's `fetch` of
    // a file of its own build. Reading an immutable file ahead of its use is
    // neither something the person did nor part of the page's load — no
    // breadcrumb, no span, and the span's end is not where a transaction
    // ends. The hook passes every other record through as it is.
    ignoreSpans: [{ op: "http.client", attributes: { type: "fetch", url: buildFile } }],
    beforeBreadcrumb: (breadcrumb) => {
      const url: unknown = breadcrumb.category === "fetch" ? breadcrumb.data?.url : undefined;
      return typeof url === "string" && buildFile.test(url) ? null : breadcrumb;
    },
  });
  // What reaches neither hook above: a span the browser SDK sends on its own
  // (an interaction's timing, named after the navigation in flight and
  // described by the element it happened on) and the header of the envelope
  // it travels in. Rewritten on the envelope itself —
  // `beforeSendSpan` would reach the span, but the SDK then drops every
  // transaction's trace links.
  // Nor does the SDK's own substitute event, sent when its processing of an
  // event throws outside the hooks above (an event processor): it skips
  // beforeSend, so this hook gives it that scrub.
  Sentry.getClient()?.on("beforeEnvelope", scrub.beforeEnvelope);
}
