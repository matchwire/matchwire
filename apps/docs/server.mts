import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { NO_BUILD_NAMES_LINE, readBuildNames } from "./lib/build-names.ts";
import { deployedCommit, healthAnswer, isHealthRequest } from "./lib/deployed-commit.ts";
import { deploymentNoindex } from "./lib/deployment-indexing.ts";
import {
  carriesKey,
  DOCS_INDEXNOW_KEY_VARIABLE,
  docsIndexNowKey,
  isKeyFileRequest,
  isRetiredKeyFileRequest,
  keyFileAnswer,
  noSuchFileAnswer,
} from "./lib/indexnow-key.ts";
import { handoffRefusal, thrownLine, withholdFromNext } from "./lib/next-handoff.ts";
import { listenBehindRequestBodyGate } from "./lib/request-body-gate.ts";

const { values } = parseArgs({
  options: {
    dev: { type: "boolean", default: false },
    port: { type: "string", short: "p" },
    hostname: { type: "string", short: "H", default: "0.0.0.0" },
  },
});
const dev = values.dev;
// `just dev` names this checkout's docs port in a variable of its own: the
// servers started beside this one read `PORT` too (docs/decisions/0071).
const requestedPort = Number(values.port ?? process.env.MW_DOCS_PORT ?? process.env.PORT ?? 3000);
const hostname = values.hostname;
Object.assign(process.env, { NODE_ENV: dev ? "development" : "production" });
const commit = deployedCommit(process.env);
const indexNow = docsIndexNowKey(process.env);
// The variable's name only: the value never reaches a log.
if (indexNow.malformed)
  console.error(
    `[docs] ${DOCS_INDEXNOW_KEY_VARIABLE} is not an IndexNow key a host may serve; there is no key file`,
  );
// Read once, before any listener opens; the development server refuses
// nothing and reads none (docs/decisions/0259).
const names = dev ? { all: new Set<string>(), nextOwn: new Set<string>() } : buildNames();
let handle: ((request: IncomingMessage, response: ServerResponse) => Promise<void>) | undefined;
const server = createServer();
// Nothing this server answers reads a body; one that is stated is refused
// before any of the answers below, Next's included (docs/decisions/0254).
listenBehindRequestBodyGate(server, respond, {
  dev,
  noindex: () => deploymentNoindex(process.env),
});
function respond(request: IncomingMessage, response: ServerResponse) {
  // Answered here: a Next route could be prerendered, fixing the build's value.
  if (isHealthRequest(request.url)) {
    const answer = healthAnswer(request.method, commit);
    response.writeHead(answer.status, answer.headers);
    response.end(request.method === "HEAD" ? undefined : answer.body);
    return;
  }
  // The retired fixed file is no key file, on any deployment and whatever the key.
  if (isRetiredKeyFileRequest(request.url)) return void answerNoSuchFile(response);
  if (indexNow.key !== null) {
    // The key file, under the one spelling that names it and in production
    // only: the key is the running process's, and no build holds it.
    if (isKeyFileRequest(request.url, indexNow.key, production())) {
      const answer = keyFileAnswer(request.method, indexNow.key);
      response.writeHead(answer.status, answer.headers);
      response.end(request.method === "HEAD" ? undefined : answer.body);
      return;
    }
    // Any other target that carries the key stops here: the key is not
    // handed to Next, whatever Next does with a path.
    if (carriesKey(request.url, indexNow.key)) return void answerNoSuchFile(response);
  }
  // Next is handed a path asked with GET or HEAD and nothing else: for the
  // rest it writes lines that can carry what was asked, or answers with a
  // page of its own that is no page of the site, or with a 500 for a file it
  // sends from disk (docs/decisions/0259).
  const refusal = handoffRefusal(request.method, request.url, {
    dev,
    noindex: deploymentNoindex(process.env),
    names: names.all,
    nextOwn: names.nextOwn,
  });
  if (refusal !== null) {
    response.writeHead(refusal.status, refusal.headers);
    response.end();
    return;
  }
  // A listener opened before Next is prepared (below) says so.
  if (handle === undefined) {
    response.writeHead(503, { "retry-after": "1" });
    response.end();
    return;
  }
  // A file's sender would refuse over three of these, and Next makes that a
  // 500; over the fourth Next answers `{}` in place of the page or its 404.
  withholdFromNext(request.headers, { dev });
  // Next normalizes some URLs before its configured headers run.
  if (deploymentNoindex(process.env)) response.setHeader("X-Robots-Tag", "noindex");
  void handle(request, response).catch((error: unknown) => {
    // The kind and the place, never the message: Next words it from the request.
    console.error(thrownLine(error));
    if (!response.headersSent) response.writeHead(500);
    response.end();
  });
}
// Port 0 asks the kernel for a free port, and Next writes the port it is told
// into x-forwarded-port and the request's absolute URL (told 0, it writes 80),
// so that listener opens before Next prepares and says 503 meanwhile. The
// development server opens every port that early, so a refused one ends it
// with nothing to close: once Next's config has run, exiting closes the MDX
// file watches one by one, each waiting on the system, and the process — and
// the `just dev` around it — would outlive its own last line by as long. In
// production any other port keeps the listener closed until Next is ready.
if (requestedPort === 0 || dev) await listen(requestedPort);
const port = requestedPort === 0 ? boundPort() : requestedPort;
const { default: next } = await import("next");
const app = next({ dev, hostname, port });
await app.prepare();
handle = app.getRequestHandler();
if (!server.listening) await listen(port);
console.log(`[docs] listening on http://${hostname}:${boundPort()}`);

// A failed listen ends the process here. Next registers an uncaughtException
// handler while it prepares, and an error left to it is printed and then the
// process ends 0 — or, in dev, lives on with no listener.
async function listen(on: number) {
  try {
    server.listen(on, hostname);
    await once(server, "listening");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    // Written and left in one turn. An exit that waited for the write would
    // never come once stderr is broken: Next's handler reports that failure
    // to the same stream, without end.
    console.error(`[docs] cannot listen on http://${hostname}:${on}: ${reason}`);
    process.exit(1);
  }
}

// The build Next serves is the one under the working directory. Without its
// names the refusal in front of Next would pass what it is there to stop, so
// the server ends here, with a line that says nothing of why.
function buildNames() {
  try {
    return readBuildNames(join(process.cwd(), ".next"));
  } catch {
    console.error(NO_BUILD_NAMES_LINE);
    process.exit(1);
  }
}

function answerNoSuchFile(response: ServerResponse) {
  const answer = noSuchFileAnswer();
  response.writeHead(answer.status, answer.headers);
  response.end();
}

/** The same one judgement that lets this deployment's pages be indexed. */
function production() {
  return !deploymentNoindex(process.env);
}

function boundPort() {
  return (server.address() as AddressInfo).port;
}
