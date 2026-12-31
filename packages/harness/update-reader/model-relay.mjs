#!/usr/bin/env node
// The way from the isolated update reader to the model (ADR-0209 rule 2). The
// inside sends a request with a placeholder credential; this process, which
// runs outside that container, drops the placeholder, adds the real one and
// forwards to one upstream. It forwards one method and one path, for the model
// names on its list, up to a number of requests and a number of bytes in a
// run: code of an updated dependency can call it too, and those limits are
// what that costs at most. The credential is one injected value,
// `MODEL_KEY`. A subscription token (`sk-ant-oat…`) goes out as a bearer
// token and anything else as an API key. It prints one JSON line per request,
// and a refusal by the upstream is recorded with the start of what it said. An
// answer that breaks off after its head was sent has `broken`, the error's code.
import { createServer } from "node:http";
import { Readable } from "node:stream";

const key = process.env.MODEL_KEY ?? "";
const upstream = process.env.MODEL_UPSTREAM ?? "https://api.anthropic.com";
const models = new Set((process.env.MODEL_ALLOW ?? "").split(",").filter(Boolean));
const maxRequests = Number(process.env.MODEL_MAX_REQUESTS ?? 400);
const maxBytes = Number(process.env.MODEL_MAX_BYTES ?? 64 * 1024 * 1024);
if (key === "" || models.size === 0) {
  console.error("model-relay: MODEL_KEY and MODEL_ALLOW are required");
  process.exit(2);
}
/** Headers the relay sets itself or that describe one hop. */
const DROPPED = new Set([
  "authorization",
  "x-api-key",
  "host",
  "connection",
  "content-length",
  "accept-encoding",
  "proxy-authorization",
  "transfer-encoding",
]);

const REFUSAL_BYTES = 2000;

let requests = 0;
let bytes = 0;
const record = (entry) => console.log(JSON.stringify({ at: new Date().toISOString(), ...entry }));

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > maxBytes) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

createServer(async (request, response) => {
  const refuse = (status, reason) => {
    record({ path: request.url, status, reason });
    response.writeHead(status, { "content-type": "application/json" });
    response.end(
      JSON.stringify({ type: "error", error: { type: "relay_refused", message: reason } }),
    );
  };
  /** The record of the forwarded request, once the upstream sent its head. */
  let forwarded = {};
  let sent = 0;
  try {
    const url = new URL(request.url ?? "/", "http://relay");
    const query = url.search === "" || url.search === "?beta=true";
    if (request.method !== "POST" || url.pathname !== "/v1/messages" || !query) {
      return refuse(404, "only POST /v1/messages is forwarded");
    }
    requests += 1;
    if (requests > maxRequests) return refuse(429, "the run's request limit is spent");
    const body = await readBody(request);
    if (body === null) return refuse(429, "the run's byte limit is spent");
    let model;
    try {
      model = JSON.parse(body.toString("utf8")).model;
    } catch {
      return refuse(400, "the body is not JSON");
    }
    if (!models.has(model)) return refuse(403, "the model is not on the list");

    const headers = {};
    for (const [name, value] of Object.entries(request.headers)) {
      if (!DROPPED.has(name) && typeof value === "string") headers[name] = value;
    }
    if (key.startsWith("sk-ant-oat")) headers.authorization = `Bearer ${key}`;
    else headers["x-api-key"] = key;
    // The two addresses the relay sends to are written out here; nothing of
    // the request chooses where it goes.
    const target =
      url.search === "" ? `${upstream}/v1/messages` : `${upstream}/v1/messages?beta=true`;
    const answer = await fetch(target, { method: "POST", headers, body, redirect: "error" });
    forwarded = { path: request.url, model, status: answer.status, received: body.length };
    response.writeHead(answer.status, {
      "content-type": answer.headers.get("content-type") ?? "application/json",
    });
    // What the upstream said when it refused, for the run's record: the start
    // of the body, with the key taken out should the upstream ever repeat it.
    const refusal = [];
    for await (const chunk of Readable.fromWeb(answer.body)) {
      if (answer.status >= 400 && sent < REFUSAL_BYTES) refusal.push(chunk);
      sent += chunk.length;
      bytes += chunk.length;
      response.write(chunk);
    }
    response.end();
    const said = Buffer.concat(refusal).subarray(0, REFUSAL_BYTES).toString("utf8");
    record({
      ...forwarded,
      sent,
      ...(answer.status >= 400 ? { said: said.split(key).join("[key]") } : {}),
    });
  } catch (error) {
    if (response.headersSent) {
      record({ ...forwarded, sent, broken: error.cause?.code ?? error.code ?? error.name });
      response.destroy();
    } else refuse(502, `the upstream could not be reached: ${error.code ?? error.name}`);
  }
}).listen(8080, "0.0.0.0");
