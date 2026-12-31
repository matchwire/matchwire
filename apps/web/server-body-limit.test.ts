import { once } from "node:events";
import type { Server } from "node:http";
import { type AddressInfo, connect, type Socket } from "node:net";
import { createReadableStreamFromReadable } from "@react-router/node";
import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { accessLog, routeTree } from "./server-access-log.ts";
import {
  AVATAR_BODY_LIMIT_BYTES,
  BODY_LIMIT_CUT,
  bodyLimit,
  bodyLimitFor,
  DEFAULT_BODY_LIMIT_BYTES,
  IMPORT_BATCH_BODY_LIMIT_BYTES,
  isBodyLimitCut,
  SINGLE_DOCUMENT_BODY_LIMIT_BYTES,
} from "./server-body-limit.ts";

/**
 * The gate in front of a real express app on 127.0.0.1, driven over raw
 * sockets so each case decides its own framing. The app behind it reads the
 * body the way the framework's handler does — the same stream pump, a
 * `Request`, one whole-body read — and keeps what it was handed.
 */

const MANIFEST = {
  root: { id: "root", path: "" },
  "routes/api-locale": { id: "routes/api-locale", parentId: "root", path: "api/locale" },
  "routes/decisions": { id: "routes/decisions", parentId: "root", path: "decisions" },
  "routes/org-decisions": { id: "routes/org-decisions", parentId: "root", path: "org/decisions" },
  "routes/api-settings-account": {
    id: "routes/api-settings-account",
    parentId: "root",
    path: "api/settings-account",
  },
  "layouts/shell": { id: "layouts/shell", parentId: "root" },
  "routes/profile": { id: "routes/profile", parentId: "layouts/shell", path: "profile" },
  "routes/job-brief": {
    id: "routes/job-brief",
    parentId: "layouts/shell",
    path: "jobs/:jobId/brief",
  },
  "routes/catch-all": { id: "routes/catch-all", parentId: "root", path: "*" },
};

const tree = routeTree(MANIFEST);
const LIMIT = DEFAULT_BODY_LIMIT_BYTES;
/** The type a browser states for a form that carries a file. */
const MULTIPART = "multipart/form-data; boundary=----probe";
/** The gate's lingering time in the cases that measure it; the server's own is seconds. */
const LINGER_MS = 150;
/**
 * The lingering time in every other case, longer than any test may run: a
 * process that stops for a moment in the middle of a body comes back to its
 * expired timers first, so a short one would end the connection before the
 * bytes already delivered were read.
 */
const NEVER_LINGER_MS = 10 * 60_000;
/** The most the gate reads and drops of a refused body in these cases. */
const LINGER_BYTES = 6 * 1024 * 1024;

interface Handed {
  method: string;
  /** Bytes the stream gave the app's side, counted on the stream itself. */
  streamed: number;
  /** The whole-body read's outcome: its byte length, or what it rejected with. */
  read?: number;
  failure?: unknown;
}

const servers: Server[] = [];
const sockets: Socket[] = [];
/** The waits still open, each with what it is waiting for. */
const waiting = new Set<{ what: string }>();

afterEach(async () => {
  vi.restoreAllMocks();
  // A test the lane's timeout ended says what it was waiting for, and its waits stop.
  for (const { what } of waiting) console.error(`ended still waiting for ${what}`);
  waiting.clear();
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
  }
});

async function listen({ lingerMs = NEVER_LINGER_MS } = {}) {
  const handed: Handed[] = [];
  const lines: string[] = [];
  const settled: Promise<void>[] = [];
  const requests: express.Request[] = [];
  // `/slow` holds its answer until the test lets it go, as a response still being produced does.
  let answerSlow = () => {};
  const slow = new Promise<void>((resolve) => {
    answerSlow = resolve;
  });
  const app = express();
  app.use(accessLog(tree, (line) => lines.push(line)));
  app.use((req, _res, next) => {
    requests.push(req);
    next();
  });
  app.use(bodyLimit(tree, { lingerMs, lingerBytes: LINGER_BYTES }));
  app.all("/{*splat}", (req, res) => {
    const record: Handed = { method: req.method, streamed: 0 };
    handed.push(record);
    if (req.method === "GET" || req.method === "HEAD") {
      const answer = () => res.status(200).end("ok");
      if (req.path === "/slow") void slow.then(answer);
      else answer();
      return;
    }
    req.on("data", (chunk: Buffer) => {
      record.streamed += chunk.length;
    });
    const request = new Request("http://app.test/", {
      method: req.method,
      body: createReadableStreamFromReadable(req),
      duplex: "half",
    } as RequestInit);
    settled.push(
      request.arrayBuffer().then(
        (body) => {
          record.read = body.byteLength;
          // As the framework's handler does: nothing is written to an ended response.
          if (!res.writableEnded) res.status(200).end("ok");
        },
        (error: unknown) => {
          record.failure = error;
          if (!res.writableEnded) res.status(500).end();
        },
      ),
    );
  });
  const server = app.listen(0, "127.0.0.1");
  servers.push(server);
  await once(server, "listening");
  return {
    port: (server.address() as AddressInfo).port,
    handed,
    lines,
    settled,
    requests,
    answerSlow,
  };
}

interface Client {
  socket: Socket;
  received(): string;
  /** Resolves once the server has ended the connection. */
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

function head(path: string, headers: Record<string, string | number>, method = "POST"): string {
  const lines = [`${method} ${path} HTTP/1.1`, "Host: app.test"];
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

/**
 * Send a chunked body to exactly the ceiling, wait until the app's side has taken all of it, and
 * only then send one byte across, with `after` in the same write: a client with a write unfinished
 * when the server ends the connection is reset, and loses an answer it had not read yet.
 */
async function sendChunkedPast(
  client: Client,
  limit: number,
  streamed: () => number | undefined,
  after = "",
): Promise<void> {
  const piece = chunk(Buffer.alloc(64 * 1024, 97));
  for (let sent = 0; sent < limit; sent += 64 * 1024) await client.send(piece);
  await until(() => streamed() === limit, "the app's side to take the body up to the ceiling");
  await client.send(Buffer.concat([chunk(Buffer.from("a")), Buffer.from(after)]));
}

/** Wait for a condition, with no deadline of its own: the lane's timeout ends a test that waits forever. */
async function until(condition: () => boolean, what: string): Promise<void> {
  const wait = { what };
  waiting.add(wait);
  while (!condition()) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (!waiting.has(wait)) throw new Error(`the test ended still waiting for ${what}`);
  }
  waiting.delete(wait);
}

const statusOf = (client: Client) => client.received().split("\r\n", 1)[0];

function quietStreams() {
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  return () => [...stderr.mock.calls, ...error.mock.calls, ...warn.mock.calls];
}

describe("a body that states its length", () => {
  it("is answered 413 one byte over the ceiling, with none of it handed to the app", async () => {
    const written = quietStreams();
    const { port, handed, lines } = await listen({ lingerMs: LINGER_MS });
    const client = await open(port);
    const sentAt = performance.now();
    await client.send(head("/api/locale", { "Content-Length": LIMIT + 1 }));
    // The answer comes on the head alone: not one byte of body has been sent.
    await until(() => client.received().includes("\r\n\r\n"), "the answer");

    const [headText, body] = client.received().split("\r\n\r\n");
    expect(statusOf(client)).toBe("HTTP/1.1 413 Payload Too Large");
    expect(headText).toMatch(/\r\nContent-Length: 0(\r\n|$)/);
    expect(body).toBe("");
    expect(handed).toEqual([]);
    // One access-log line, the route's shape and the status; nothing on stderr.
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^POST \/api\/locale 413 0 - \d+\.\d{3} ms$/);
    expect(written()).toEqual([]);

    // A body that never comes is not waited for past the lingering time.
    await client.ended;
    expect(performance.now() - sentAt).toBeGreaterThanOrEqual(LINGER_MS - 20);
    expect(client.received().split("\r\n\r\n")).toHaveLength(2);
  });

  it("is answered 413 to a client still sending, which reads the answer and keeps its connection", async () => {
    // No lingering time to race: only the body's own end lets the connection go on.
    const { port, handed, lines } = await listen();
    const client = await open(port);
    const body = Buffer.alloc(4 * LIMIT, 97);
    // The head and the whole body in one write: the client is mid-send when the 413 is written.
    await client.send(
      Buffer.concat([Buffer.from(head("/api/locale", { "Content-Length": body.length })), body]),
    );
    await until(() => client.received().includes("\r\n\r\n"), "the answer");
    expect(statusOf(client)).toBe("HTTP/1.1 413 Payload Too Large");
    expect(handed).toEqual([]);

    // The body was dropped whole, so the connection answers its next request.
    await client.send(head("/api/locale", { "Content-Length": 2, Connection: "close" }));
    await client.send("ok");
    await client.ended;
    expect(client.received().split("\r\n\r\n")[1]).toContain("HTTP/1.1 200 OK");
    expect(handed).toEqual([{ method: "POST", streamed: 2, read: 2 }]);
    expect(lines.map((line) => line.split(" ").slice(0, 3).join(" "))).toEqual([
      "POST /api/locale 413",
      "POST /api/locale 200",
    ]);
  });

  it("is not waited for past the lingering time, however slowly it keeps coming", async () => {
    const { port, handed, requests } = await listen({ lingerMs: LINGER_MS });
    const client = await open(port);
    const sentAt = performance.now();
    await client.send(head("/api/locale", { "Content-Length": 64 * LIMIT }));
    // A byte every few milliseconds: were the time counted from the last byte, this would never end.
    const trickle = setInterval(() => void client.send("a"), 5);
    // No upper bound on the clock: a time the bytes extended would never let this line be passed.
    await client.ended;
    clearInterval(trickle);
    const elapsed = performance.now() - sentAt;

    expect(statusOf(client)).toBe("HTTP/1.1 413 Payload Too Large");
    expect(elapsed).toBeGreaterThanOrEqual(LINGER_MS - 20);
    expect(handed).toEqual([]);
    expect(requests[0]?.readableLength).toBe(0);
  });

  it("is not read past the lingering bytes, however fast it keeps coming, and none of it is kept", async () => {
    // No lingering time to race: only the count of dropped bytes can end this connection.
    const { port, handed, requests } = await listen();
    const client = await open(port);
    await client.send(head("/api/locale", { "Content-Length": 64 * LIMIT }));
    const piece = Buffer.alloc(256 * 1024, 97);
    let sent = 0;
    while (!client.socket.destroyed && sent < 64 * LIMIT) {
      await client.send(piece);
      sent += piece.length;
    }
    await client.ended;

    // Ended with the body far from whole.
    expect(sent).toBeLessThan(64 * LIMIT);
    const request = requests[0];
    expect(request?.socket.bytesRead).toBeGreaterThan(LINGER_BYTES);
    // What the server took off the wire: the allowance, and what was already in flight.
    expect(request?.socket.bytesRead).toBeLessThan(LINGER_BYTES + 2 * LIMIT);
    // Nothing of it was handed to the app or left buffered on the request.
    expect(handed).toEqual([]);
    expect(request?.readableLength).toBe(0);
  });

  it("is handed whole to the app at exactly the ceiling", async () => {
    const { port, handed, lines } = await listen();
    const client = await open(port);
    await client.send(head("/api/locale", { "Content-Length": LIMIT, Connection: "close" }));
    await client.send(Buffer.alloc(LIMIT, 97));
    await client.ended;

    expect(statusOf(client)).toBe("HTTP/1.1 200 OK");
    expect(handed).toEqual([{ method: "POST", streamed: LIMIT, read: LIMIT }]);
    expect(lines[0]).toMatch(/^POST \/api\/locale 200 /);
  });

  it("cannot hand the app more than it stated", async () => {
    const { port, handed, settled } = await listen();
    const client = await open(port);
    await client.send(head("/api/locale", { "Content-Length": 100 }));
    await client.send(Buffer.alloc(3 * 1024 * 1024, 97));
    await until(() => handed.length > 0 && settled.length > 0, "the app's read");
    await Promise.all(settled);

    // Node's parser gives the request its 100 bytes; the rest is not this request's body.
    expect(handed[0]).toEqual({ method: "POST", streamed: 100, read: 100 });
    expect(handed.filter((record) => record.method === "POST")).toHaveLength(1);
  });
});

describe("a body that states no length", () => {
  it("is cut at the ceiling: 413, the app's read rejected, and nothing written to stderr", async () => {
    const written = quietStreams();
    const { port, handed, lines, settled } = await listen();
    const client = await open(port);
    await client.send(head("/api/locale", { "Transfer-Encoding": "chunked" }));
    // Never terminated: only the gate can end this.
    await sendChunkedPast(client, LIMIT, () => handed[0]?.streamed);
    await client.ended;
    await Promise.all(settled);

    const [headText, body] = client.received().split("\r\n\r\n");
    expect(statusOf(client)).toBe("HTTP/1.1 413 Payload Too Large");
    expect(headText).toMatch(/\r\nConnection: close(\r\n|$)/);
    expect(body).toBe("");
    // The app's side saw the ceiling and at most what was already in flight when it was crossed.
    expect(handed).toHaveLength(1);
    expect(handed[0]?.streamed).toBeGreaterThan(LIMIT);
    expect(handed[0]?.streamed).toBeLessThanOrEqual(LIMIT + 64 * 1024);
    // The read waiting in the app ended, as a rejection the app can tell apart — never as a body.
    expect(handed[0]?.read).toBeUndefined();
    expect(isBodyLimitCut(handed[0]?.failure)).toBe(true);
    expect(handed[0]?.failure).toMatchObject({ name: BODY_LIMIT_CUT });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^POST \/api\/locale 413 0 - \d+\.\d{3} ms$/);
    expect(written()).toEqual([]);
  });

  it("is handed whole to the app at exactly the ceiling", async () => {
    const { port, handed } = await listen();
    const client = await open(port);
    await client.send(head("/api/locale", { "Transfer-Encoding": "chunked", Connection: "close" }));
    for (let sent = 0; sent < LIMIT; sent += 64 * 1024) {
      await client.send(chunk(Buffer.alloc(64 * 1024, 97)));
    }
    await client.send("0\r\n\r\n");
    await client.ended;

    expect(statusOf(client)).toBe("HTTP/1.1 200 OK");
    expect(handed).toEqual([{ method: "POST", streamed: LIMIT, read: LIMIT }]);
  });

  it("is cut just as soon while an earlier request on the connection is still being answered", async () => {
    const { port, handed, settled, answerSlow } = await listen();
    const client = await open(port);
    const post = () => handed.find((record) => record.method === "POST");
    // A pipelined pair: the 413 cannot be written until `/slow` has been answered.
    await client.send(head("/slow", {}, "GET"));
    await client.send(head("/api/locale", { "Transfer-Encoding": "chunked" }));
    // A whole body, terminated in the write that crosses: nothing but the gate stands between it and the app.
    await sendChunkedPast(client, LIMIT, () => post()?.streamed, "0\r\n\r\n");
    await client.ended;
    await Promise.all(settled);
    // `/slow` is let go only now, so the cut came while its answer was still held.
    expect(client.received()).toBe("");
    answerSlow();

    // Cut when the ceiling was crossed: the whole body never reached the app's read.
    expect(post()?.streamed).toBeLessThanOrEqual(LIMIT + 64 * 1024);
    expect(post()?.read).toBeUndefined();
    expect(isBodyLimitCut(post()?.failure)).toBe(true);
  });

  it("is handed to the app from its first byte when the body comes in the same write as the head", async () => {
    const { port, handed } = await listen();
    const client = await open(port);
    await client.send(
      Buffer.concat([
        Buffer.from(head("/api/locale", { "Transfer-Encoding": "chunked", Connection: "close" })),
        chunk(Buffer.from("locale=en")),
        Buffer.from("0\r\n\r\n"),
      ]),
    );
    await client.ended;

    expect(statusOf(client)).toBe("HTTP/1.1 200 OK");
    expect(handed).toEqual([{ method: "POST", streamed: 9, read: 9 }]);
  });

  it("is counted when a length is stated beside the chunked framing", async () => {
    const { port, handed, settled, requests } = await listen();
    const client = await open(port);
    await client.send(
      head("/api/locale", { "Transfer-Encoding": "chunked", "Content-Length": 10 }),
    );
    // The body goes only to a request that was handed on: written into a connection
    // Node is ending, it would cost the client the answer it had not read yet.
    await until(
      () => client.received() !== "" || requests.length > 0 || client.socket.destroyed,
      "the head to be answered or handed on",
    );
    if (requests.length > 0) await sendChunkedPast(client, LIMIT, () => handed[0]?.streamed);
    await client.ended;
    await Promise.all(settled);

    // Node refuses the pair outright (400) or reads it as chunked; either way the stated 10 is no pass.
    expect(["HTTP/1.1 400 Bad Request", "HTTP/1.1 413 Payload Too Large"]).toContain(
      statusOf(client),
    );
    expect(handed.every((record) => record.read === undefined)).toBe(true);
    expect(handed.every((record) => record.streamed <= LIMIT + 64 * 1024)).toBe(true);
  });
});

describe("the ceiling a request is held to", () => {
  it("is the route's own: a body over the default reaches a raised route and no other", async () => {
    const { port, handed, lines } = await listen();
    const body = Buffer.alloc(2 * LIMIT, 97);
    const answers: string[] = [];
    for (const path of ["/decisions", "/decisions.data", "/org/decisions", "/no/such/route"]) {
      const client = await open(port);
      await client.send(head(path, { "Content-Type": MULTIPART, "Content-Length": body.length }));
      await client.send(body);
      await until(() => client.received().includes("\r\n\r\n"), `the answer for ${path}`);
      answers.push(`${path} ${statusOf(client)}`);
      client.socket.destroy();
    }

    expect(answers).toEqual([
      "/decisions HTTP/1.1 200 OK",
      "/decisions.data HTTP/1.1 200 OK",
      "/org/decisions HTTP/1.1 413 Payload Too Large",
      "/no/such/route HTTP/1.1 413 Payload Too Large",
    ]);
    expect(handed.map((record) => record.read)).toEqual([body.length, body.length]);
    expect(lines.map((line) => line.split(" ").slice(0, 3).join(" "))).toEqual([
      "POST /decisions 200",
      "POST /decisions.data 200",
      "POST /org/decisions 413",
      "POST /* 413",
    ]);
  });

  it.each([
    ["a form in the URL encoding", { "Content-Type": "application/x-www-form-urlencoded" }],
    ["JSON", { "Content-Type": "application/json" }],
    ["text", { "Content-Type": "text/plain;charset=UTF-8" }],
    ["a type that only begins like multipart", { "Content-Type": "multipart/form-data-x" }],
    ["another multipart type", { "Content-Type": "multipart/mixed; boundary=x" }],
    ["no stated type", {}],
  ])("holds %s to the default on a raised route, stated or counted", async (_what, type) => {
    const { port, handed, settled } = await listen();
    const stated = await open(port);
    await stated.send(head("/profile", { ...type, "Content-Length": LIMIT + 1 }));
    await until(() => stated.received().includes("\r\n\r\n"), "the answer to the stated body");
    expect(statusOf(stated)).toBe("HTTP/1.1 413 Payload Too Large");
    expect(handed).toEqual([]);

    const counted = await open(port);
    await counted.send(head("/profile", { ...type, "Transfer-Encoding": "chunked" }));
    await sendChunkedPast(counted, LIMIT, () => handed[0]?.streamed);
    await until(() => counted.received().includes("\r\n\r\n"), "the answer to the counted body");
    await Promise.all(settled);
    expect(statusOf(counted)).toBe("HTTP/1.1 413 Payload Too Large");
    expect(handed.map((record) => record.read)).toEqual([undefined]);
    expect(isBodyLimitCut(handed[0]?.failure)).toBe(true);

    // At the default the same body is the app's.
    const inside = await open(port);
    await inside.send(head("/profile", { ...type, "Content-Length": LIMIT }));
    await inside.send(Buffer.alloc(LIMIT, 97));
    await until(() => inside.received().includes("\r\n\r\n"), "the answer at the default");
    expect(statusOf(inside)).toBe("HTTP/1.1 200 OK");
  });

  it.each([
    ["as browsers send it", MULTIPART],
    ["in another case", "Multipart/Form-Data; boundary=x"],
    ["with space before its parameters", "multipart/form-data ; boundary=x"],
    ["without a parameter", "multipart/form-data"],
  ])("opens a raised route's ceiling to multipart %s, stated or counted", async (_what, type) => {
    const { port, handed, settled } = await listen();
    const body = Buffer.alloc(LIMIT + 1, 97);
    const stated = await open(port);
    await stated.send(head("/profile", { "Content-Type": type, "Content-Length": body.length }));
    await stated.send(body);
    await until(() => stated.received().includes("\r\n\r\n"), "the answer to the stated body");
    expect(statusOf(stated)).toBe("HTTP/1.1 200 OK");

    const counted = await open(port);
    await counted.send(head("/profile", { "Content-Type": type, "Transfer-Encoding": "chunked" }));
    await counted.send(chunk(body));
    await counted.send("0\r\n\r\n");
    await until(() => counted.received().includes("\r\n\r\n"), "the answer to the counted body");
    await Promise.all(settled);
    expect(statusOf(counted)).toBe("HTTP/1.1 200 OK");
    expect(handed.map((record) => record.read)).toEqual([body.length, body.length]);
  });

  it("gives multipart no more than the default on a route that is not raised", async () => {
    const { port, handed } = await listen();
    const client = await open(port);
    await client.send(
      head("/api/locale", { "Content-Type": MULTIPART, "Content-Length": LIMIT + 1 }),
    );
    await until(() => client.received().includes("\r\n\r\n"), "the answer");
    expect(statusOf(client)).toBe("HTTP/1.1 413 Payload Too Large");
    expect(handed).toEqual([]);
  });

  it("holds every method that carries a body, and no GET or HEAD", async () => {
    const { port } = await listen();
    const answers: string[] = [];
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS", "GET", "HEAD"]) {
      const client = await open(port);
      await client.send(
        head("/api/locale", { "Content-Length": LIMIT + 1, Connection: "close" }, method),
      );
      await until(() => client.received().includes("\r\n\r\n"), `the answer to ${method}`);
      answers.push(`${method} ${statusOf(client)}`);
    }

    expect(answers).toEqual([
      "POST HTTP/1.1 413 Payload Too Large",
      "PUT HTTP/1.1 413 Payload Too Large",
      "PATCH HTTP/1.1 413 Payload Too Large",
      "DELETE HTTP/1.1 413 Payload Too Large",
      "OPTIONS HTTP/1.1 413 Payload Too Large",
      "GET HTTP/1.1 200 OK",
      "HEAD HTTP/1.1 200 OK",
    ]);
  });

  it.each([
    ["/api/locale", DEFAULT_BODY_LIMIT_BYTES],
    ["/api/locale.data", DEFAULT_BODY_LIMIT_BYTES],
    ["/org/decisions", DEFAULT_BODY_LIMIT_BYTES],
    ["/no/such/route", DEFAULT_BODY_LIMIT_BYTES],
    ["/%E0%A4%A", DEFAULT_BODY_LIMIT_BYTES],
    ["/decisions", SINGLE_DOCUMENT_BODY_LIMIT_BYTES],
    ["/decisions/", SINGLE_DOCUMENT_BODY_LIMIT_BYTES],
    ["/decisions.data", SINGLE_DOCUMENT_BODY_LIMIT_BYTES],
    ["/decisions/_.data", SINGLE_DOCUMENT_BODY_LIMIT_BYTES],
    ["/api/settings-account", AVATAR_BODY_LIMIT_BYTES],
    ["/profile", IMPORT_BATCH_BODY_LIMIT_BYTES],
    ["/jobs/42/brief", IMPORT_BATCH_BODY_LIMIT_BYTES],
    ["/jobs/42/brief.data", IMPORT_BATCH_BODY_LIMIT_BYTES],
    // A route id that is also a property every object has is no entry of the table.
    ["/constructor", DEFAULT_BODY_LIMIT_BYTES],
  ])("%s → %d bytes", (path, limit) => {
    expect(bodyLimitFor(tree, path)).toBe(limit);
  });

  it("does not take an inherited property for a route's entry", () => {
    const odd = routeTree({
      root: { id: "root", path: "" },
      constructor: { id: "constructor", parentId: "root", path: "constructor" },
      toString: { id: "toString", parentId: "root", path: "to-string" },
    });
    expect(bodyLimitFor(odd, "/constructor")).toBe(DEFAULT_BODY_LIMIT_BYTES);
    expect(bodyLimitFor(odd, "/to-string")).toBe(DEFAULT_BODY_LIMIT_BYTES);
  });
});

describe("isBodyLimitCut", () => {
  it("knows the gate's cut by name, across module copies, and nothing else", () => {
    const cut = new Error("anything");
    cut.name = BODY_LIMIT_CUT;
    expect(isBodyLimitCut(cut)).toBe(true);
    expect(isBodyLimitCut(new Error(BODY_LIMIT_CUT))).toBe(false);
    expect(isBodyLimitCut(new TypeError("Failed to parse body as FormData."))).toBe(false);
    expect(isBodyLimitCut({ name: BODY_LIMIT_CUT })).toBe(false);
    expect(isBodyLimitCut(undefined)).toBe(false);
  });
});
