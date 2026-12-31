import * as Sentry from "@sentry/react-router";
import { startTransition, StrictMode } from "react";
import { hydrateRoot } from "react-dom/client";
import { HydratedRouter } from "react-router/dom";
import { initBrowserSentry } from "./sentry.client";

// Client-side error / performance tracking (ADR-0032). Env-gated: with no
// VITE_SENTRY_DSN (dev / CI) this is a no-op. Vite inlines import.meta.env.VITE_*
// into the browser bundle at build time. The init itself lives in
// `sentry.client.ts`, where a test can load it.
if (import.meta.env.VITE_SENTRY_DSN) {
  initBrowserSentry({
    dsn: import.meta.env.VITE_SENTRY_DSN,
    environment: import.meta.env.VITE_SENTRY_ENVIRONMENT,
    tracesSampleRate: import.meta.env.VITE_SENTRY_TRACES_SAMPLE_RATE,
  });
}

startTransition(() => {
  hydrateRoot(
    document,
    <StrictMode>
      <HydratedRouter onError={Sentry.sentryOnError} />
    </StrictMode>,
  );
});
