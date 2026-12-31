import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { type AddressInfo, connect, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  listenBehindRequestBodyGate,
  REFUSED_BODY_LINGER_BYTES,
  REFUSED_BODY_LINGER_MS,
  statesBody,
} from "../lib/request-body-gate.ts";
import { LOOPBACK_SERVER_ARGS, listeningOrigin, spawnTestServer } from "./test-server.mts";

/**
 * The gate in front of a plain `node:http` server on 127.0.0.1, and then the
 * real `server.mts` over the build, both driven over raw sockets so each case
 * decides its own framing and when — or whether — a body byte is sent.
 */

const DOCS_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MIB = 1024 * 1024;
/** The gate's lingering time in the cases that measure it; the server's own is seconds. */
const LINGER_MS = 150;
/**
 * The gate's lingering time in every other case without Next: longer than any
 * wait here, so a pause of this process never ends a connection the case meant
 * to end another way.
 */
const UNTIMED_LINGER_MS = 60_000;
/** The most the gate reads and drops of a refused body in those cases. */
const LINGER_BYTES = 2 * MIB;
const REFUSED = "HTTP/1.1 413 Payload Too Large";
/**
 * What two loopback sockets can hold between them: the receiving side's and the
 * sending side's kernel buffer at their largest. Linux states both maxima
 * (`tcp_rmem` and `tcp_wmem`, third field), and they differ by machine: the
 * 2-core GitHub-hosted runner allows 6 + 4 MiB, a Blacksmith runner 136 MiB
 * (the client wrote 36.4-37 MB there before the close). Elsewhere 24 MiB, the
 * old fixed allowance.
 */
function socketBufferBytes(): number {
  try {
    const most = (name: string) =>
      Number(readFileSync(`/proc/sys/net/ipv4/${name}`, "utf8").trim().split(/\s+/)[2]);
    const total = most("tcp_rmem") + most("tcp_wmem");
    if (Number.isSafeInteger(total) && total > 0) return total;
  } catch {}
  return 24 * MIB;
}

interface Reached {
  method: string | undefined;
  url: string | undefined;
  /** Bytes of body the listener behind the gate was handed. */
  body: number;
}

const servers: Server[] = [];
const sockets: Socket[] = [];

async function close(server: Server) {
  server.closeAllConnections();
  if (server.listening) await new Promise((resolve) => server.close(resolve));
}

/** A server whose one listener stands behind the gate, or, with `gate: false`, behind nothing. */
async function listen({
  dev = false,
  noindex = false,
  gate = true,
  lingerMs = UNTIMED_LINGER_MS,
} = {}) {
  const reached: Reached[] = [];
  /** Every request the server parsed, refused or not. */
  const requests: IncomingMessage[] = [];
  // Without it Node itself ends, after a few seconds, a connection the gate left open.
  const server = createServer({ keepAliveTimeout: 0 });
  server.on("request", (request) => requests.push(request));
  // Only beside the gate's own: a listener here takes the event from Node.
  if (gate) server.on("checkContinue", (request) => requests.push(request));
  const behind = (request: IncomingMessage, response: import("node:http").ServerResponse) => {
    const record: Reached = { method: request.method, url: request.url, body: 0 };
    reached.push(record);
    request.on("data", (chunk: Buffer) => {
      record.body += chunk.length;
    });
    request.on("end", () => {
      response.writeHead(200, { "Content-Length": "6", "X-Behind": "1" });
      response.end(request.method === "HEAD" ? undefined : "behind");
    });
  };
  if (gate)
    listenBehindRequestBodyGate(server, behind, {
      dev,
      noindex: () => noindex,
      lingerMs,
      lingerBytes: LINGER_BYTES,
    });
  else server.on("request", behind);
  server.listen(0, "127.0.0.1");
  servers.push(server);
  await once(server, "listening");
  return { port: (server.address() as AddressInfo).port, reached, requests };
}

interface Client {
  socket: Socket;
  received(): string;
  /** Resolves once the connection is closed. */
  ended: Promise<void>;
  /** Write, swallowing the reset a server that has stopped reading answers with. */
  send(data: string | Buffer): Promise<void>;
}

async function open(port: number): Promise<Client> {
  const socket = connect({ port, host: "127.0.0.1" });
  sockets.push(socket);
  let text = "";
  socket.on("data", (chunk: Buffer) => {
    text += chunk.toString("latin1");
  });
  socket.on("error", () => {});
  const ended = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  await once(socket, "connect");
  return {
    socket,
    received: () => text,
    ended,
    send: (data) =>
      new Promise((resolve) => {
        if (socket.destroyed) resolve();
        else socket.write(data, () => resolve());
      }),
  };
}

type Headers = Record<string, string | number>;

function head(method: string, path: string, headers: Headers = {}) {
  const lines = [`${method} ${path} HTTP/1.1`, "Host: docs.test"];
  for (const [name, value] of Object.entries(headers)) lines.push(`${name}: ${value}`);
  return `${lines.join("\r\n")}\r\n\r\n`;
}

/** One HTTP chunk of a chunked body. */
function chunk(bytes: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from(`${bytes.length.toString(16)}\r\n`),
    bytes,
    Buffer.from("\r\n"),
  ]);
}

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** The connection's close, or a failure: a case never waits on a server that keeps it open. */
async function closed(client: Client): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      client.ended,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("the connection was left open")), 10_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const answered = (client: Client) => client.received().includes("\r\n\r\n");
const statusOf = (client: Client) => client.received().split("\r\n", 1)[0];

/** Send a head and nothing after it, and wait for the answer to it. */
async function sendHead(port: number, text: string): Promise<Client> {
  const client = await open(port);
  await client.send(text);
  await until(() => answered(client), `the answer to ${text.split("\r\n", 1)[0]}`);
  return client;
}

/** Keep writing a body the head stated until the server ends the connection; the bytes written. */
async function flood(client: Client, total: number, frame = (piece: Buffer) => piece) {
  const piece = frame(Buffer.alloc(256 * 1024, 97));
  let sent = 0;
  const deadline = Date.now() + 10_000;
  while (!client.socket.destroyed && sent < total && Date.now() < deadline) {
    await client.send(piece);
    sent += piece.length;
  }
  return sent;
}

test("a head states a body with any Transfer-Encoding or a Content-Length that is not zero", () => {
  for (const headers of [
    { "content-length": "1" },
    { "content-length": "10" },
    { "content-length": "010" },
    { "content-length": "209715200" },
    { "content-length": "" },
    { "transfer-encoding": "chunked" },
    { "transfer-encoding": "gzip, chunked" },
    { "transfer-encoding": "" },
    { "transfer-encoding": "chunked", "content-length": "0" },
  ])
    assert.equal(statesBody(headers), true, JSON.stringify(headers));
  for (const headers of [
    {},
    { "content-length": "0" },
    { "content-length": "000" },
    { "content-type": "application/json", expect: "100-continue" },
  ])
    assert.equal(statesBody(headers), false, JSON.stringify(headers));
});

test("the server's own lingering is five seconds and eight mebibytes", () => {
  assert.equal(REFUSED_BODY_LINGER_MS, 5_000);
  assert.equal(REFUSED_BODY_LINGER_BYTES, 8 * MIB);
});

describe("the gate in front of a listener", () => {
  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.destroy();
    for (const server of servers.splice(0)) await close(server);
  });

  test("a stated length is refused on the head alone, whatever the method", async () => {
    const { port, reached } = await listen();
    for (const method of ["GET", "HEAD", "POST", "OPTIONS", "PUT"]) {
      // Not one byte of body is sent.
      const client = await sendHead(port, head(method, "/docs", { "Content-Length": 1 }));
      const [headText, body] = client.received().split("\r\n\r\n");
      assert.equal(statusOf(client), REFUSED, method);
      assert.match(headText ?? "", /\r\nContent-Length: 0(\r\n|$)/, method);
      assert.doesNotMatch(headText ?? "", /X-Robots-Tag/i, method);
      assert.equal(body, "", method);
    }
    assert.deepEqual(reached, []);
  });

  test("a chunked body is refused before its first chunk, whatever the method", async () => {
    const { port, reached } = await listen();
    for (const method of ["GET", "POST", "OPTIONS"]) {
      const client = await sendHead(
        port,
        head(method, "/docs", { "Transfer-Encoding": "chunked" }),
      );
      assert.equal(statusOf(client), REFUSED, method);
      assert.equal(client.received().split("\r\n\r\n")[1], "", method);
    }
    assert.deepEqual(reached, []);
  });

  test("a head that states both framings is Node's to refuse, and reaches no listener either", async () => {
    const { port, reached, requests } = await listen();
    for (const headers of [
      { "Content-Length": 5, "Transfer-Encoding": "chunked" },
      { "Transfer-Encoding": "chunked", "Content-Length": 5 },
    ]) {
      const client = await open(port);
      await client.send(head("POST", "/docs", headers));
      await closed(client);
      assert.equal(statusOf(client), "HTTP/1.1 400 Bad Request", JSON.stringify(headers));
    }
    assert.deepEqual(requests, []);
    assert.deepEqual(reached, []);
  });

  test("the refusal carries noindex where the deployment's answers do", async () => {
    const { port } = await listen({ noindex: true });
    const client = await sendHead(port, head("POST", "/docs", { "Content-Length": 1 }));
    assert.equal(statusOf(client), REFUSED);
    assert.match(client.received(), /\r\nX-Robots-Tag: noindex\r\n/);
  });

  test("a request that states no body reaches the listener, and the gate adds nothing to its answer", async () => {
    const gated = await listen({ noindex: true });
    const bare = await listen({ gate: false });
    const withoutDate = (text: string) => text.replace(/\r\nDate: [^\r]*/, "");
    for (const [method, headers] of [
      ["GET", {}],
      ["HEAD", {}],
      ["POST", {}],
      ["DELETE", {}],
      ["GET", { "Content-Length": 0 }],
      ["POST", { "Content-Length": 0 }],
      ["PUT", { "Content-Length": "00" }],
    ] as const) {
      const text = head(method, "/docs?q=1", { ...headers, Connection: "close" });
      const [through, direct] = await Promise.all([open(gated.port), open(bare.port)]);
      await Promise.all([through.send(text), direct.send(text)]);
      await Promise.all([closed(through), closed(direct)]);
      assert.equal(statusOf(through), "HTTP/1.1 200 OK", text);
      assert.equal(withoutDate(through.received()), withoutDate(direct.received()), text);
    }
    assert.deepEqual(gated.reached, bare.reached);
    assert.equal(gated.reached.length, 7);
  });

  test("a refused body that arrives whole leaves the connection to its next request", async () => {
    const { port, reached } = await listen();
    const stated = Buffer.alloc(MIB, 97);
    const chunked = Buffer.concat([chunk(Buffer.alloc(MIB, 97)), Buffer.from("0\r\n\r\n")]);
    for (const [headers, body] of [
      [{ "Content-Length": stated.length }, stated],
      [{ "Transfer-Encoding": "chunked" }, chunked],
    ] as const) {
      reached.length = 0;
      const client = await open(port);
      // The head and the whole body in one write: the client is mid-send when the 413 is written.
      await client.send(Buffer.concat([Buffer.from(head("POST", "/docs", headers)), body]));
      await until(() => answered(client), "the refusal");
      assert.equal(statusOf(client), REFUSED);
      assert.deepEqual(reached, []);

      await client.send(head("GET", "/next", { Connection: "close" }));
      await closed(client);
      assert.match(client.received().split("\r\n\r\n")[1] ?? "", /^HTTP\/1\.1 200 OK\r\n/);
      assert.deepEqual(reached, [{ method: "GET", url: "/next", body: 0 }]);
    }
  });

  test("a refused body that never comes is not waited for past the lingering time", async () => {
    // The time is what ends this connection: nothing is sent after the head.
    const { port, reached } = await listen({ lingerMs: LINGER_MS });
    const framings: Headers[] = [
      { "Content-Length": 64 * MIB },
      { "Transfer-Encoding": "chunked" },
    ];
    for (const headers of framings) {
      const client = await open(port);
      const sentAt = performance.now();
      await client.send(head("POST", "/docs", headers));
      await closed(client);
      const elapsed = performance.now() - sentAt;
      assert.equal(statusOf(client), REFUSED);
      assert.ok(elapsed >= LINGER_MS - 20, `closed after ${elapsed} ms`);
    }
    assert.deepEqual(reached, []);
  });

  test("a refused body is not waited for past the lingering time, however slowly it keeps coming", async () => {
    // The time is what ends this connection: the trickle stays far under the lingering bytes.
    const { port, reached, requests } = await listen({ lingerMs: LINGER_MS });
    const client = await open(port);
    const sentAt = performance.now();
    await client.send(head("POST", "/docs", { "Content-Length": 64 * MIB }));
    // A byte every few milliseconds: were the time counted from the last byte, this would never end.
    const trickle = setInterval(() => void client.send("a"), 5);
    await closed(client).finally(() => clearInterval(trickle));
    const elapsed = performance.now() - sentAt;

    assert.equal(statusOf(client), REFUSED);
    assert.ok(elapsed >= LINGER_MS - 20, `closed after ${elapsed} ms`);
    assert.deepEqual(reached, []);
    assert.equal(requests[0]?.readableLength, 0);
  });

  test("a refused body is not read past the lingering bytes, however fast it keeps coming, and none of it is kept", async () => {
    const { port, reached, requests } = await listen();
    for (const [headers, frame] of [
      [{ "Content-Length": 64 * MIB }, undefined],
      [{ "Transfer-Encoding": "chunked" }, chunk],
    ] as const) {
      requests.length = 0;
      const client = await open(port);
      await client.send(head("POST", "/docs", headers));
      const sent = await flood(client, 64 * MIB, frame);
      await closed(client);

      // Ended with the body far from whole, and the answer was there to read.
      assert.ok(sent < 64 * MIB, `sent ${sent}`);
      assert.equal(statusOf(client), REFUSED);
      const request = requests[0];
      assert.ok(request !== undefined);
      // What the server took off the wire: the allowance, and what was already in flight.
      assert.ok(request.socket.bytesRead > LINGER_BYTES, `read ${request.socket.bytesRead}`);
      assert.ok(request.socket.bytesRead < LINGER_BYTES + MIB, `read ${request.socket.bytesRead}`);
      // Nothing of it was left buffered on the request.
      assert.equal(request.readableLength, 0);
    }
    assert.deepEqual(reached, []);
  });

  test("Expect: 100-continue beside a stated body is refused without being told to continue", async () => {
    const { port, reached } = await listen();
    const framings: Headers[] = [{ "Content-Length": 5 }, { "Transfer-Encoding": "chunked" }];
    for (const headers of framings) {
      const client = await open(port);
      await client.send(head("POST", "/docs", { ...headers, Expect: "100-continue" }));
      // Node ends this connection with the answer: a client never told to continue has sent nothing,
      // and the gate's lingering time is past what this wait allows.
      await closed(client);
      assert.equal(statusOf(client), REFUSED);
      assert.doesNotMatch(client.received(), /100 Continue/);
    }
    assert.deepEqual(reached, []);

    // With no body stated, the client is told to continue and answered, as Node itself does.
    const bare = await listen({ gate: false });
    const text = head("GET", "/docs", { Expect: "100-continue", Connection: "close" });
    const [through, direct] = await Promise.all([open(port), open(bare.port)]);
    await Promise.all([through.send(text), direct.send(text)]);
    await Promise.all([closed(through), closed(direct)]);
    const statuses = (client: Client) => client.received().match(/^HTTP\/1\.1 \d{3} .*$/gm);
    assert.deepEqual(statuses(through), ["HTTP/1.1 100 Continue", "HTTP/1.1 200 OK"]);
    assert.deepEqual(statuses(through), statuses(direct));
    assert.deepEqual(reached, [{ method: "GET", url: "/docs", body: 0 }]);
  });

  test("the development server refuses nothing: a stated body reaches the listener whole", async () => {
    const { port, reached } = await listen({ dev: true });
    for (const [headers, body] of [
      [{ "Content-Length": 5 }, "hello"],
      [{ "Transfer-Encoding": "chunked" }, "5\r\nhello\r\n0\r\n\r\n"],
      [{ "Content-Length": 5, Expect: "100-continue" }, "hello"],
    ] as const) {
      const client = await open(port);
      await client.send(head("POST", "/__nextjs", { ...headers, Connection: "close" }));
      if ("Expect" in headers) await until(() => answered(client), "100 Continue");
      await client.send(body);
      await closed(client);
      assert.match(client.received(), /HTTP\/1\.1 200 OK\r\n/, JSON.stringify(headers));
      assert.doesNotMatch(client.received(), / 413 /);
    }
    assert.deepEqual(
      reached,
      [1, 2, 3].map(() => ({ method: "POST", url: "/__nextjs", body: 5 })),
    );
  });
});

describe("the production server over the build", () => {
  let owned: ReturnType<typeof spawnTestServer>;
  let origin: string;
  let port: number;
  let stdout = "";
  let stderr = "";

  before(async () => {
    owned = spawnTestServer(
      process.execPath,
      ["--experimental-strip-types", join(DOCS_ROOT, "server.mts"), ...LOOPBACK_SERVER_ARGS],
      { cwd: DOCS_ROOT, env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" } },
    );
    await owned.spawned;
    owned.child.stdout?.on("data", (data: Buffer) => {
      stdout += String(data);
    });
    owned.child.stderr?.on("data", (data: Buffer) => {
      stderr += String(data);
    });
    origin = await listeningOrigin(owned.child, () => stdout + stderr);
    port = Number(new URL(origin).port);
    // The first page render, so nothing a first request writes is taken for a refusal's.
    assert.equal((await fetch(`${origin}/docs`)).status, 200);
  });

  after(async () => {
    for (const socket of sockets.splice(0)) socket.destroy();
    await owned?.stop();
  });

  test("answers 413 before any body byte, on every path and in either framing", async () => {
    const framings: Headers[] = [{ "Content-Length": 5 }, { "Transfer-Encoding": "chunked" }];
    const cases: [string, string][] = [
      ["POST", "/"],
      ["POST", "/docs"],
      ["POST", "/en/docs/mcp"],
      ["POST", "/api/search"],
      ["POST", "/api/health"],
      ["POST", "/schema/candidate-profile/1"],
      ["POST", "/llms.txt"],
      ["POST", "/indexnow-key.txt"],
      ["POST", "/no-route-reaches-this"],
      ["OPTIONS", "/docs"],
      ["GET", "/docs"],
    ];
    for (const [method, path] of cases)
      for (const framing of framings) {
        const label = `${method} ${path} ${JSON.stringify(framing)}`;
        const client = await sendHead(port, head(method, path, framing));
        const [headText, body] = client.received().split("\r\n\r\n");
        assert.equal(statusOf(client), REFUSED, label);
        assert.match(headText ?? "", /\r\nContent-Length: 0(\r\n|$)/, label);
        assert.equal(body, "", label);
        client.socket.destroy();
      }
    // And a client that waits to be told to continue is refused instead.
    const waiting = await open(port);
    await waiting.send(head("POST", "/docs", { "Content-Length": 5, Expect: "100-continue" }));
    await closed(waiting);
    assert.equal(statusOf(waiting), REFUSED);
    assert.doesNotMatch(waiting.received(), /100 Continue/);
  });

  test("stops reading a body that keeps coming, and writes nothing of the request anywhere", async () => {
    const quiet = stderr;
    const bound = REFUSED_BODY_LINGER_BYTES + socketBufferBytes();
    // The client offers more than the bound, so a server that kept reading would pass it.
    const offered = bound + 16 * MIB;
    for (const [framing, frame] of [
      [{ "Content-Length": offered }, undefined],
      [{ "Transfer-Encoding": "chunked" }, chunk],
    ] as const) {
      const client = await open(port);
      await client.send(head("POST", "/docs/marker-path-value?token=marker-query-value", framing));
      // Read before the flood: Node discards a socket whose write fails, unread answer and all.
      await until(() => answered(client), "the refusal");
      assert.equal(statusOf(client), REFUSED);
      const sent = await flood(client, offered, frame);
      await closed(client);
      // Eight mebibytes read and dropped, and what the two sockets' buffers held.
      assert.ok(sent <= bound, `the client wrote ${sent} bytes of at most ${bound}`);
    }
    // The server is still answering, so anything it had to say has been said.
    assert.equal((await fetch(`${origin}/api/health`)).status, 200);
    assert.doesNotMatch(stdout + stderr, /marker-(path|query)-value/);
    assert.equal(stderr, quiet);
    assert.equal(stderr, "");
  });

  test("answers a request without a body as before", async () => {
    for (const [method, path, status] of [
      ["GET", "/docs", 200],
      ["HEAD", "/docs", 200],
      ["GET", "/api/search?locale=en&query=match", 200],
      ["GET", "/api/health", 200],
      ["HEAD", "/api/health", 200],
      // `fetch` states `Content-Length: 0` for these.
      ["POST", "/api/health", 405],
      ["POST", "/docs", 405],
      ["PUT", "/docs", 405],
    ] as const) {
      const response = await fetch(origin + path, { method, redirect: "manual" });
      assert.equal(response.status, status, `${method} ${path}`);
      await response.arrayBuffer();
    }
    // And with neither header at all.
    for (const [method, path, status] of [
      ["POST", "/docs", "405 Method Not Allowed"],
      ["DELETE", "/docs", "405 Method Not Allowed"],
      ["POST", "/api/health", "405 Method Not Allowed"],
    ] as const) {
      const client = await sendHead(port, head(method, path, { Connection: "close" }));
      assert.equal(statusOf(client), `HTTP/1.1 ${status}`, `${method} ${path}`);
      client.socket.destroy();
    }
  });
});
