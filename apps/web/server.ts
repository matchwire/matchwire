import { join, posix, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { shutdownObservability } from "@matchwire/observability";
import { createRequestHandler } from "@react-router/express";
import compression from "compression";
import express from "express";
import type { ServerBuild } from "react-router";
import { closeConnectionsOnceAnswered } from "@matchwire/observability/server-drain";
import { accessLog, routeTree } from "./server-access-log.ts";
import { bodyLimit } from "./server-body-limit.ts";
import { oneClientAddress } from "./server-client-address.ts";
import { bundledCloseDb } from "./server-close-db.ts";
import { rootTextFileAsSpelled } from "./server-root-text-file.ts";
import { secretPathAsSpelled } from "./server-secret-path.ts";

/**
 * The web app's production server — what `pnpm start` and the image's `CMD`
 * run, with Node stripping this file's types itself.
 *
 * It is the framework's own bundled production server rebuilt here
 * with five differences: the access log names the matched route, never the URL
 * (server-access-log.ts), the app is told the one address a request came from
 * (server-client-address.ts), a request target that only resolves to a root
 * `<name>.txt` or to a path with a secret segment, without being spelled as
 * it, is answered 404 before the app (server-root-text-file.ts,
 * server-secret-path.ts), a request body over its route's ceiling is answered
 * 413 before the app reads it (server-body-limit.ts), and how it stops (below,
 * `@matchwire/observability/server-drain`) — after
 * the signal each connection is closed once its response is over, a response
 * still being written out at the signal included, and once
 * the listener has closed the spans still buffered for the trace backend are
 * flushed and the bundle's database pool is closed. Everything else is kept
 * as that server had it — compression, the hashed assets served immutable for
 * a year, the client build, `public/` for an hour and `.well-known`, then the
 * framework's express request handler for every other path, `PORT` and `HOST`
 * for `listen`, and `SIGTERM` / `SIGINT` closing the listener.
 *
 * This file imports neither `node:http` nor `node:net`: the Sentry SDK loaded
 * by `--import ./instrument.server.mjs` instruments `node:http` as express
 * `require`s it, and an `import` of the module here would resolve ahead of
 * that and leave every HTTP call of the process unrecorded.
 * `@matchwire/observability` is the copy that instrument file has already
 * loaded and started, so importing it here loads nothing, the build of
 * its `server-drain` entry imports nothing at all, and what the build of
 * `@matchwire/cache/client-address` imports loads no module of Node's.
 */

process.env.NODE_ENV ??= "production";
// Stack frames point at the TypeScript sources, as the former server's
// source-map-support did. Set before the build is loaded.
process.setSourceMapsEnabled(true);

const here = import.meta.dirname;
const buildPath = resolve(here, "build", "server", "index.js");
const build = (await import(pathToFileURL(buildPath).href)) as ServerBuild;
const closeDb = bundledCloseDb(build.entry.module);

const clientDir = resolve(here, build.assetsBuildDirectory);
const publicPath = expressPath(build.publicPath);
const port = parsePort(process.env.PORT);
const host = process.env.HOST;

/**
 * `compression()` and the framework's request handler are typed against the
 * `@types/express` THEIR packages resolve — in this workspace the backend's
 * express 4 types, hoisted beside them — while this file is typed against the
 * express 5 types it declares. The `(req, res, next)` handler is the same at
 * runtime; this only re-labels it for the express 5 `app`.
 */
function expressHandler(handler: (...args: never[]) => unknown): express.RequestHandler {
  return handler as unknown as express.RequestHandler;
}

const app = express();
app.disable("x-powered-by");
// First, so nothing behind it reads an address the sender wrote.
app.use(oneClientAddress());
app.use(expressHandler(compression()));
app.use(
  posix.join(publicPath, "assets"),
  express.static(join(clientDir, "assets"), { immutable: true, maxAge: "1y" }),
);
app.use(publicPath, express.static(clientDir));
app.use(express.static(resolve(here, "public"), { maxAge: "1h" }));
app.use("/.well-known", express.static(join(clientDir, ".well-known")));
// After the static files, so they write no line; before the app, so every
// request the app answers writes exactly one.
const routes = routeTree(build.routes);
app.use(accessLog(routes));
// After the access log, so the refusal writes its line; before the app, so a
// root `<name>.txt` the app answers is answered only under the spelling that
// names it.
app.use(rootTextFileAsSpelled());
// Beside it, for the same reason: a path that carries a secret segment — a
// password reset token — is answered only when spelled as the URL parser
// leaves it and read whole by the scrubber, so that its secret segment is
// replaced on an error-monitoring event.
app.use(secretPathAsSpelled());
// After the access log, so a refused body writes its line like any other
// answer; directly before the app, so nothing the app reads is uncounted.
app.use(bodyLimit(routes));
app.all("/{*splat}", expressHandler(createRequestHandler({ build, mode: process.env.NODE_ENV })));

const onListen = (error?: Error) => {
  if (error) throw error;
  const address = server.address();
  const bound = address !== null && typeof address === "object" ? address.port : port;
  console.log(`[web] listening on http://${host ?? "localhost"}:${bound}`);
};
const server = host ? app.listen(port, host, onListen) : app.listen(port, onListen);

const beginStop = closeConnectionsOnceAnswered(server);

// From the signal on, a connection is closed once its response is over
// (`@matchwire/observability/server-drain`), so the close callback — which runs once every connection
// has ended — comes with the last answer, not with the clients' leave. The
// requests that were in flight are over by then, so the spans they ended are
// in the flush too. The flush never rejects and gives up after two seconds.
// Then the pool: left open it keeps the event loop for the ten seconds an
// idle database connection lives. An export the flush gave up on keeps the
// event loop for as long as the exporter retries, so only then does this
// process end itself — after any other outcome it ends on its own. A second
// signal's callback runs at the same moment, with the error; its call joins
// the flush already under way and finds the pool already closed.
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    beginStop();
    server.close(async (error) => {
      if (error) console.error(`[web] close: ${error.message}`);
      const flush = await shutdownObservability();
      await closeDb();
      if (flush === "abandoned") process.exit(0);
    });
  });
}

/** The framework's public path as an express mount path (`/` for `/` or a URL). */
function expressPath(publicPathOrUrl: string): string {
  let pathname: string;
  try {
    pathname = new URL(publicPathOrUrl).pathname;
  } catch {
    pathname = publicPathOrUrl;
  }
  return pathname.startsWith("/") ? pathname : `/${pathname}`;
}

/** `PORT` as a port number, 3000 when unset; a value that is not one refuses the boot. */
function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw === "") return 3000;
  const port = Number(raw);
  if (Number.isInteger(port) && port >= 0 && port <= 65535) return port;
  throw new Error(`PORT must be a port number (0-65535), got ${JSON.stringify(raw)}`);
}
