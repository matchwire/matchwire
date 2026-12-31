#!/usr/bin/env node
// The way out of the isolated reader's network for everything but the model
// (ADR-0209 rule 2): a proxy that forwards reads to the package registry and
// refuses everything else. A client asks it for a tunnel to the registry, and
// it ends the TLS connection itself, with the certificate that the image's
// build made and that the agent's container alone trusts. It sends on a `GET`
// or a `HEAD` without a body whose path is one of the three forms below, over
// its own connection, which it verifies as any client would. It sends on none
// of the caller's headers but the four in `FORWARDED`, and none of those whose
// value is longer than a path may be. It prints one JSON line per request,
// which is the record of what the inside asked for: the status of the answer,
// or why the request was refused. An answer that did not arrive whole has
// `broken`, the error's code.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTlsServer, request as httpsRequest } from "node:https";
import { pipeline } from "node:stream";

const REGISTRY = "registry.npmjs.org";
/** The most characters of a path that passes, and of a header that is sent on. */
const TEXT_MAX = 300;
const WORD = "[a-z0-9~][a-z0-9._~-]*";
const NAME = `(?:@${WORD}(?:/|%2f))?${WORD}`;
/** A package's metadata, a tarball and a provenance record. */
const PATHS = [
  `/${NAME}`,
  `/${NAME}/-/${WORD}\\.tgz`,
  `/-/npm/v1/attestations/${NAME}@[0-9][a-z0-9.+-]*`,
].map((form) => new RegExp(`^${form}$`, "i"));
const FORWARDED = ["accept", "accept-encoding", "if-none-match", "if-modified-since"];
/** `set-cookie`, and the headers that describe one hop. */
const NOT_RETURNED = ["set-cookie", "connection", "keep-alive", "transfer-encoding"];

const record = (entry) => console.log(JSON.stringify({ at: new Date().toISOString(), ...entry }));

/** Why a request to the registry is refused, or undefined when it is a read. */
function refusal({ method, url, headers }) {
  if (method !== "GET" && method !== "HEAD") return "method";
  const length = Number(headers["content-length"] ?? 0);
  if (length !== 0 || headers["transfer-encoding"] !== undefined) return "body";
  if (url.length > TEXT_MAX || !PATHS.some((form) => form.test(url))) return "path";
  return undefined;
}

/** Refuses a CONNECT, whose answer is written on the bare socket. */
function refuseConnect(request, client, refused) {
  record({ method: request.method, path: request.url, refused });
  client.on("error", () => {});
  client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
}

const besideThisFile = (name) => readFileSync(new URL(name, import.meta.url));
const registry = createTlsServer(
  { key: besideThisFile("registry.key"), cert: besideThisFile("registry.crt") },
  (request, response) => {
    const entry = { method: request.method, path: request.url };
    const refused = refusal(request);
    if (refused) {
      record({ ...entry, refused });
      response.writeHead(403).end();
      return;
    }
    const headers = {};
    for (const name of FORWARDED) {
      const value = request.headers[name];
      if (value !== undefined && value.length <= TEXT_MAX) headers[name] = value;
    }
    const upstream = httpsRequest(
      { host: REGISTRY, method: request.method, path: request.url, headers },
      (answer) => {
        const returned = { ...answer.headers };
        for (const name of NOT_RETURNED) delete returned[name];
        response.writeHead(answer.statusCode, returned);
        // An answer that breaks off destroys the response, so the client never
        // takes the part it has as the whole.
        pipeline(answer, response, (error) => {
          const broken = error ? { broken: error.code ?? error.name } : {};
          record({ ...entry, status: answer.statusCode, ...broken });
        });
      },
    );
    upstream.on("error", (error) => {
      if (response.headersSent) return;
      record({ ...entry, status: 502, broken: error.code ?? error.name });
      response.writeHead(502).end();
    });
    response.on("close", () => upstream.destroy());
    upstream.end();
  },
);
registry.on("connect", (request, client) => refuseConnect(request, client, "method"));

const server = createServer((request, response) => {
  record({ method: request.method, path: request.url, refused: "host" });
  response.writeHead(403).end();
});
server.on("connect", (request, client, head) => {
  if (request.url?.toLowerCase() !== `${REGISTRY}:443`) {
    refuseConnect(request, client, "host");
    return;
  }
  client.on("error", () => {});
  client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
  if (head.length > 0) client.unshift(head);
  registry.emit("connection", client);
});
server.listen(3128, "0.0.0.0");
