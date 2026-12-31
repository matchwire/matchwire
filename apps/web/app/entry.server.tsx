import * as Sentry from "@sentry/react-router";
import { type HandleErrorFunction, isRouteErrorResponse } from "react-router";
// The server entry is always in the production bundle, so fail fast on
// environment configuration. This side-effect import guarantees the DATABASE_URL
// guard runs at boot — missing env fails the deploy, never a per-request 500.
import "./db.server";
// Edition detection must complete before the first request (ADR-0037):
// the loader boots community, loads the EE module named by MW_EE_MODULE, or
// fails the boot — reads before it ran are hard errors, never a silent
// community fallback.
import "./edition.server";
import { isBodyLimitCut } from "../server-body-limit";
import { documentRequestHandler } from "./document-response.server";
import { logServerError } from "./error-log.server";

// The production server closes the database pool as it stops (server.ts). The
// pool lives in this bundle's own copy of `@matchwire/db`, so the bundle hands
// over the function that closes it: the server reads it off the build's entry
// module, and refuses to boot on a build that has none.
export { closeDb } from "@matchwire/db";

// Abort the SSR stream after this long; React Router also reads this export.
export const streamTimeout = 5_000;

// Sentry-instrumented request handler (ADR-0032): request isolation, route
// parametrization, and distributed-trace meta-tag injection. The server SDK is
// only initialized when SENTRY_DSN is set (see instrument.server.mjs), so with no
// DSN the wrapper names nothing and the page goes out with nothing added. The
// rendering itself is this app's own (document-response.server.tsx), so the
// timer that cuts a render off is cleared when the render is over.
export default Sentry.wrapSentryHandleRequest(documentRequestHandler(streamTimeout));

function isClientErrorResponse(error: unknown) {
  return isRouteErrorResponse(error) && error.status < 500;
}

// Report uncaught server errors (loaders / actions / rendering) to Sentry, and
// keep logging them — through the error writer, so a failed statement is
// written without its parameters. Hand-rolled instead of Sentry.createSentryHandleError,
// which captures every non-aborted error INCLUDING 4xx route responses — in
// prod, scanner traffic (404s for /.env and friends, 405 bot POSTs) flooded
// Sentry with non-defects. A 4xx is an expected
// answer to bad traffic; 5xx and real exceptions still get captured.
export const handleError: HandleErrorFunction = (error, { request }) => {
  // A body the production server cut at its route's ceiling was answered 413
  // there; the read that failed here is that answer's echo, not a defect.
  if (request.signal.aborted || isClientErrorResponse(error) || isBodyLimitCut(error)) return;
  Sentry.captureException(error, { mechanism: { type: "react-router", handled: false } });
  // A 5xx route response is written as its status line — its `data` is the
  // route's own payload and may quote what the request supplied.
  logServerError(isRouteErrorResponse(error) ? `${error.status} ${error.statusText}` : error);
};
