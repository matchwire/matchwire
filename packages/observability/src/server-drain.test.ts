import { once } from "node:events";
import {
  createServer,
  type IncomingMessage,
  type RequestListener,
  type Server,
  type ServerResponse,
} from "node:http";
import { type AddressInfo, connect, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeConnectionsOnceAnswered } from "./server-drain";

/**
 * The connections of a real `node:http` server on 127.0.0.1, read off raw
 * sockets: what each client received, and which side ended the connection.
 * No client here closes its connection unless its case says so — whatever
 * else ends one is the server.
 */

const BIG = Buffer.alloc(40 * 1024 * 1024, 97);

interface Client {
  socket: Socket;
  /** Everything received so far, as latin1 (one char per byte). */
  received(): string;
  bytes(): number;
  /** Whether the server ended the connection. */
  ended(): boolean;
  send(text: string): void;
}

const servers: Server[] = [];
const sockets: Socket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
  }
});

async function listen(handler: RequestListener): Promise<{ server: Server; port: number }> {
  const server = createServer(handler);
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, port: (server.address() as AddressInfo).port };
}

/**
 * A connection that keeps what it receives. `paused` reads nothing until
 * `socket.resume()`; `halfOpen` keeps its own side open after the server has
 * ended the other, as a client slow to let go does.
 */
async function open(port: number, { paused = false, halfOpen = false } = {}): Promise<Client> {
  const socket = connect({ port, host: "127.0.0.1", allowHalfOpen: halfOpen });
  sockets.push(socket);
  const chunks: string[] = [];
  let bytes = 0;
  let ended = false;
  socket.on("data", (chunk: Buffer) => {
    bytes += chunk.length;
    // The head and a small body are all a case reads back as text.
    if (bytes <= 64 * 1024) chunks.push(chunk.toString("latin1"));
  });
  socket.on("end", () => {
    ended = true;
  });
  socket.on("error", () => {});
  if (paused) socket.pause();
  await once(socket, "connect");
  return {
    socket,
    received: () => chunks.join(""),
    bytes: () => bytes,
    ended: () => ended,
    send: (text) => void socket.write(text),
  };
}

const get = (path: string) => `GET ${path} HTTP/1.1\r\nHost: x\r\n\r\n`;

async function until(what: string, met: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (met()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(what);
}

/**
 * How long the server may take to end a connection, or the listener to close,
 * once nothing is left to wait for. Far inside the time after which Node's
 * keep-alive timeout would end the connection anyway, about six seconds.
 */
const PROMPT_MS = 2_000;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The head of the `n`th response a client received (interim answers are not counted). */
function head(client: Client, n = 0): string {
  const heads = client.received().match(/HTTP\/1\.1 [2-5]\d\d [\s\S]*?\r\n\r\n/g) ?? [];
  return heads[n] ?? "";
}

describe("closeConnectionsOnceAnswered", () => {
  it("leaves a response alone before the stop: no Connection: close, and the connection stays open", async () => {
    const { server, port } = await listen((_request, response) => response.end("ok"));
    closeConnectionsOnceAnswered(server);
    const client = await open(port);

    client.send(get("/"));
    await until("no answer", () => client.received().endsWith("ok"));
    expect(head(client)).not.toMatch(/^connection: close/im);
    await pause(100);
    expect(client.ended()).toBe(false);

    // Open still: the same connection answers a second request.
    client.send(get("/"));
    await until("no second answer", () => head(client, 1) !== "");
  });

  it("says Connection: close on a response not started at the stop, and the listener's close follows the answer", async () => {
    let answer: (() => void) | undefined;
    const { server, port } = await listen((_request, response) => {
      answer = () => response.end("ok");
    });
    const beginStop = closeConnectionsOnceAnswered(server);
    const client = await open(port);
    client.send(get("/"));
    await until("the request never arrived", () => answer !== undefined);

    let closed = false;
    beginStop();
    server.close(() => {
      closed = true;
    });
    await pause(50);
    expect(client.ended()).toBe(false);
    expect(closed).toBe(false);

    const answeredAt = performance.now();
    answer?.();
    await until("the server never ended the connection", () => client.ended());
    expect(head(client)).toMatch(/^connection: close\r$/im);
    expect(client.received().endsWith("ok")).toBe(true);
    await until("the listener never closed", () => closed);
    expect(performance.now() - answeredAt).toBeLessThan(PROMPT_MS);
  });

  it("delivers the whole body of a response whose head was written at the stop, then ends that connection", async () => {
    let finish = () => {};
    const { server, port } = await listen((request, response) => {
      if (request.url === "/before") return void response.end("ok");
      response.writeHead(200, { "content-type": "text/plain" });
      response.write("first,");
      finish = () => response.end("last");
    });
    const beginStop = closeConnectionsOnceAnswered(server);
    const client = await open(port);
    // A connection that has answered a request before, as a proxy's has.
    client.send(get("/before"));
    await until("no answer", () => client.received().endsWith("ok"));
    client.send(get("/"));
    await until("the head never came", () => client.received().includes("first,"));

    let closed = false;
    beginStop();
    server.close(() => {
      closed = true;
    });
    await pause(50);
    expect(client.ended()).toBe(false);

    const finishedAt = performance.now();
    finish();
    await until("the server never ended the connection", () => client.ended());
    // The head had gone out before the stop: it could not carry the header.
    expect(head(client, 1)).not.toMatch(/^connection: close/im);
    expect(client.received()).toMatch(/first,\r\n4\r\nlast\r\n0\r\n\r\n$/);
    await until("the listener never closed", () => closed);
    // The server ended it, not the keep-alive timeout.
    expect(performance.now() - finishedAt).toBeLessThan(PROMPT_MS);
  });

  it("does not cut a large response still being written out when another connection's response ends", async () => {
    let endBig: (() => void) | undefined;
    let answerSlow: (() => void) | undefined;
    const { server, port } = await listen((request, response) => {
      if (request.url === "/big") {
        response.writeHead(200, { "content-length": BIG.length });
        endBig = () => response.end(BIG);
      } else answerSlow = () => response.end("ok");
    });
    const beginStop = closeConnectionsOnceAnswered(server);

    // Reads nothing until told to.
    const reader = await open(port, { paused: true });
    reader.send(get("/big"));
    const other = await open(port);
    other.send(get("/slow"));
    await until(
      "the requests never arrived",
      () => endBig !== undefined && answerSlow !== undefined,
    );

    let closed = false;
    beginStop();
    server.close(() => {
      closed = true;
    });
    // Ended, and most of it still in the server: the reader has read nothing.
    endBig?.();
    await pause(300);
    answerSlow?.();
    await until("the other connection was never ended", () => other.ended());
    await pause(100);
    expect(closed).toBe(false);

    const resumedAt = performance.now();
    reader.socket.resume();
    await until("the reader's connection was never ended", () => reader.ended());
    expect(reader.bytes() - head(reader).length).toBe(BIG.length);
    await until("the listener never closed", () => closed);
    expect(performance.now() - resumedAt).toBeLessThan(PROMPT_MS);
  });

  it("says Connection: close on the next request a kept connection sends after the stop", async () => {
    const { server, port } = await listen((_request, response) => response.end("ok"));
    const accepted: Socket[] = [];
    server.on("connection", (socket) => accepted.push(socket));
    const beginStop = closeConnectionsOnceAnswered(server);
    const client = await open(port);
    client.send(get("/"));
    await until("no first answer", () => client.received().endsWith("ok"));
    expect(head(client)).not.toMatch(/^connection: close/im);

    // The next request is on its way — the server has read the start of its
    // head — when the stop begins, so the closing listener keeps the connection.
    const partial = "GET /next HTTP/1.1\r\nHost: x\r\n";
    client.send(partial);
    await until(
      "the server never read the partial head",
      () => (accepted[0]?.bytesRead ?? 0) === get("/").length + partial.length,
    );
    let closed = false;
    beginStop();
    server.close(() => {
      closed = true;
    });
    await pause(50);
    expect(client.ended()).toBe(false);

    const completedAt = performance.now();
    client.send("\r\n");
    await until("the server never ended the connection", () => client.ended());
    expect(head(client, 1)).toMatch(/^connection: close\r$/im);
    await until("the listener never closed", () => closed);
    expect(performance.now() - completedAt).toBeLessThan(PROMPT_MS);
  });

  it("answers every request waiting on one connection: only the last answer says Connection: close", async () => {
    const answers: (() => void)[] = [];
    const { server, port } = await listen((request, response) => {
      answers.push(() => response.end(`answer to ${request.url}`));
    });
    const beginStop = closeConnectionsOnceAnswered(server);
    const client = await open(port);
    // Two on the wire before either is answered, a third after the stop.
    client.send(get("/one") + get("/two"));
    await until("the requests never arrived", () => answers.length === 2);

    let closed = false;
    beginStop();
    server.close(() => {
      closed = true;
    });
    client.send(get("/three"));
    await until("the third request never arrived", () => answers.length === 3);

    for (const answer of answers.slice(0, 2)) answer();
    await until("the second answer never came", () => client.received().endsWith("answer to /two"));
    await pause(100);
    expect(client.ended()).toBe(false);
    expect(closed).toBe(false);
    expect(head(client, 0)).not.toMatch(/^connection: close/im);
    expect(head(client, 1)).not.toMatch(/^connection: close/im);

    const answeredAt = performance.now();
    answers[2]?.();
    await until("the server never ended the connection", () => client.ended());
    expect(head(client, 2)).toMatch(/^connection: close\r$/im);
    expect(client.received().endsWith("answer to /three")).toBe(true);
    await until("the listener never closed", () => closed);
    expect(performance.now() - answeredAt).toBeLessThan(PROMPT_MS);
  });

  it("answers a request that arrives while a response whose head was written at the stop is still going out", async () => {
    let finishFirst: (() => void) | undefined;
    let answerSecond: (() => void) | undefined;
    const { server, port } = await listen((request, response) => {
      if (request.url === "/first") {
        response.writeHead(200, { "content-length": 10 });
        response.write("first");
        finishFirst = () => response.end("-done");
      } else answerSecond = () => response.end("second");
    });
    const beginStop = closeConnectionsOnceAnswered(server);
    const client = await open(port);
    client.send(get("/first"));
    await until("the first head never came", () => client.received().includes("first"));

    let closed = false;
    beginStop();
    server.close(() => {
      closed = true;
    });
    // The first response is now the one the connection would end with — until
    // this arrives.
    client.send(get("/second"));
    await until("the second request never arrived", () => answerSecond !== undefined);
    finishFirst?.();
    await until("the first answer never came", () => client.received().includes("first-done"));
    await pause(100);
    // The connection still owes the second answer.
    expect(client.ended()).toBe(false);
    expect(closed).toBe(false);

    const answeredAt = performance.now();
    answerSecond?.();
    await until("the server never ended the connection", () => client.ended());
    expect(head(client, 1)).toMatch(/^connection: close\r$/im);
    expect(client.received().endsWith("second")).toBe(true);
    await until("the listener never closed", () => closed);
    expect(performance.now() - answeredAt).toBeLessThan(PROMPT_MS);
  });

  /**
   * A response `end()`ed before the stop whose body the client has not read:
   * most of it is still inside the server when `close()` sweeps the idle
   * connections.
   */
  async function unwrittenAtTheStop({ halfOpen = false } = {}) {
    let big: ServerResponse | undefined;
    const { server, port } = await listen((request, response) => {
      if (request.url !== "/big") return void response.end("ok");
      big = response;
      response.writeHead(200, { "content-length": BIG.length });
      response.end(BIG);
    });
    // Nothing but the server's own doing ends a connection inside a case.
    server.keepAliveTimeout = 60_000;
    const beginStop = closeConnectionsOnceAnswered(server);

    // Answered before the stop, and waiting for a next request since.
    const idle = await open(port);
    idle.send(get("/"));
    await until("no answer", () => idle.received().endsWith("ok"));
    // Reads nothing until told to.
    const reader = await open(port, { paused: true, halfOpen });
    reader.send(get("/big"));
    await until("the request never arrived", () => big !== undefined);
    await pause(100);
    expect(big?.writableEnded).toBe(true);
    expect(big?.writableFinished).toBe(false);
    return { server, beginStop, idle, reader };
  }

  it("delivers the whole body of a response ended before the stop and still being written out at it", async () => {
    const { server, beginStop, reader } = await unwrittenAtTheStop();

    let closed = false;
    beginStop();
    server.close(() => {
      closed = true;
    });
    await pause(300);
    expect(reader.ended()).toBe(false);
    expect(closed).toBe(false);

    reader.socket.resume();
    await until("the reader's connection was never ended", () => reader.ended());
    const readAt = performance.now();
    expect(reader.bytes() - head(reader).length).toBe(BIG.length);
    await until("the listener never closed", () => closed);
    expect(performance.now() - readAt).toBeLessThan(PROMPT_MS);
  });

  it("keeps the idle connections until that response is written out, then closes them", async () => {
    // The reader holds on to its connection: the response being over is all
    // the server has to go by.
    const { server, beginStop, idle, reader } = await unwrittenAtTheStop({ halfOpen: true });

    beginStop();
    server.close();
    await pause(300);
    expect(idle.ended()).toBe(false);

    reader.socket.resume();
    await until("the reader's connection was never ended", () => reader.ended());
    const readAt = performance.now();
    await until("the idle connection was never ended", () => idle.ended());
    expect(performance.now() - readAt).toBeLessThan(PROMPT_MS);
  });

  it("waits on for a response ended while it waits, however often close() is called", async () => {
    let endLate: (() => void) | undefined;
    let late: ServerResponse | undefined;
    const { server, port } = await listen((request, response) => {
      if (request.url === "/late") {
        late = response;
        response.writeHead(200, { "content-length": BIG.length });
        endLate = () => response.end(BIG);
      } else if (request.url === "/big") {
        response.writeHead(200, { "content-length": BIG.length });
        response.end(BIG);
      } else response.end("ok");
    });
    server.keepAliveTimeout = 60_000;
    const beginStop = closeConnectionsOnceAnswered(server);
    const idle = await open(port);
    idle.send(get("/"));
    await until("no answer", () => idle.received().endsWith("ok"));
    const first = await open(port, { paused: true });
    first.send(get("/big"));
    const second = await open(port, { paused: true });
    second.send(get("/late"));
    await until("the requests never arrived", () => endLate !== undefined);
    await pause(100);

    // Two signals: the second close() only reports that the first one closed.
    beginStop();
    server.close();
    server.close(() => {});
    // Ended only now, with the wait for the first response under way.
    endLate?.();
    await pause(100);
    expect(late?.writableFinished).toBe(false);

    first.socket.resume();
    await until("the first reader's connection was never ended", () => first.ended());
    expect(first.bytes() - head(first).length).toBe(BIG.length);
    await pause(100);
    expect(second.ended()).toBe(false);
    expect(idle.ended()).toBe(false);

    second.socket.resume();
    await until("the second reader's connection was never ended", () => second.ended());
    const readAt = performance.now();
    expect(second.bytes() - head(second).length).toBe(BIG.length);
    await until("the idle connection was never ended", () => idle.ended());
    expect(performance.now() - readAt).toBeLessThan(PROMPT_MS);
  });

  // A connection opened before it was followed says it is over in another
  // order than one followed from the start; the sweep comes in both.
  it.each([
    ["followed from its start", false],
    ["opened before the server was followed", true],
  ])(
    "closes the idle connections when a connection breaks with an ended response still waiting behind another (%s)",
    async (_name, openedBefore) => {
      const seen: string[] = [];
      const { server, port } = await listen((request, response) => {
        seen.push(request.url ?? "");
        // `/held` writes its head and is never ended; `/ended` waits behind it.
        if (request.url === "/held") response.writeHead(200).write("held");
        else response.end("ok");
      });
      server.keepAliveTimeout = 60_000;
      // Accepted by the server, not only connected, before it is followed.
      const accepted = once(server, "connection");
      const early = openedBefore ? await open(port) : undefined;
      if (early) await accepted;
      const beginStop = closeConnectionsOnceAnswered(server);
      const idle = await open(port);
      idle.send(get("/"));
      await until("no answer", () => idle.received().endsWith("ok"));
      const client = early ?? (await open(port));
      client.send(get("/held") + get("/ended"));
      await until("the requests never arrived", () => seen.includes("/ended"));

      let closed = false;
      beginStop();
      server.close(() => {
        closed = true;
      });
      await pause(100);
      expect(idle.ended()).toBe(false);

      // The one case here where the client leaves.
      const leftAt = performance.now();
      client.socket.destroy();
      await until("the idle connection was never ended", () => idle.ended());
      await until("the listener never closed", () => closed);
      expect(performance.now() - leftAt).toBeLessThan(PROMPT_MS);
    },
  );

  it("closes the idle connections at the stop itself when no ended response is still being written out", async () => {
    const { server, port } = await listen((_request, response) => response.end("ok"));
    server.keepAliveTimeout = 60_000;
    const beginStop = closeConnectionsOnceAnswered(server);
    const idle = await open(port);
    idle.send(get("/"));
    await until("no answer", () => idle.received().endsWith("ok"));

    let closed = false;
    const stoppedAt = performance.now();
    beginStop();
    server.close(() => {
      closed = true;
    });
    await until("the idle connection was never ended", () => idle.ended());
    await until("the listener never closed", () => closed);
    expect(performance.now() - stoppedAt).toBeLessThan(PROMPT_MS);
  });

  it("closes a connection answered before its request had all arrived, once the rest is in", async () => {
    // A handler that refuses without reading the body: the response is over
    // while the request is not.
    const { server, port } = await listen((_request, response) => {
      response.statusCode = 401;
      response.end("no");
    });
    const beginStop = closeConnectionsOnceAnswered(server);
    const client = await open(port);
    client.send("POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\n\r\n12345");
    await until("no answer", () => client.received().endsWith("no"));

    let closed = false;
    beginStop();
    server.close(() => {
      closed = true;
    });
    // Not idle while the body is still arriving, and it owes nothing.
    await pause(100);
    expect(client.ended()).toBe(false);
    expect(closed).toBe(false);

    const arrivedAt = performance.now();
    client.send("67890");
    await until("the server never ended the connection", () => client.ended());
    await until("the listener never closed", () => closed);
    expect(performance.now() - arrivedAt).toBeLessThan(PROMPT_MS);
    expect(head(client)).toMatch(/^HTTP\/1\.1 401 /);
  });

  it.each(["before", "after"])(
    "closes an answered upload that pauses %s the stop and waits for another upload's answer",
    async (when) => {
      let early: IncomingMessage | undefined;
      let answer: (() => void) | undefined;
      const { server, port } = await listen((request, response) => {
        request.once("data", () => {
          if (request.url === "/waiting") {
            request.pause();
            answer = () => response.end("whole answer");
            return;
          }
          early = request;
          if (when === "before") request.pause();
          else request.once("data", () => request.pause());
          response.end("early answer");
        });
      });
      const beginStop = closeConnectionsOnceAnswered(server);
      const upload = (path: string) =>
        `POST ${path} HTTP/1.1\r\nHost: x\r\nContent-Length: 524288\r\n\r\nx`;
      const rest = "a".repeat(512 * 1024 - 1);
      const waiting = await open(port);
      waiting.send(upload("/waiting"));
      const answered = await open(port);
      answered.send(upload("/early") + (when === "before" ? rest : ""));
      await until(
        "the server never took both uploads",
        () => answer !== undefined && answered.received().endsWith("early answer"),
      );
      expect(early?.isPaused()).toBe(when === "before");
      expect(early?.complete).toBe(false);
      expect(early?.readableEnded).toBe(false);
      expect(answered.socket.closed).toBe(false);

      let closed = false;
      const stoppedAt = performance.now();
      beginStop();
      server.close(() => {
        closed = true;
      });
      if (when === "after") answered.send(rest);
      // Closing with unread bytes can reset the socket after the complete answer.
      await until("the answered upload stayed open", () => answered.socket.closed);
      expect(early?.isPaused()).toBe(true);
      expect(performance.now() - stoppedAt).toBeLessThan(PROMPT_MS);
      expect(waiting.socket.closed).toBe(false);
      expect(closed).toBe(false);

      answer?.();
      await until("the listener never closed", () => closed);
      await until("the delayed answer was cut short", () =>
        waiting.received().endsWith("whole answer"),
      );
      expect(performance.now() - stoppedAt).toBeLessThan(PROMPT_MS);
    },
  );

  /**
   * A handler that writes its own `Connection: keep-alive` — an event stream
   * does — replaces the `Connection: close` the stop set, so Node would keep
   * the connection for its keep-alive timeout, about six seconds.
   */
  describe("a response whose own head says Connection: keep-alive", () => {
    const stream = (response: ServerResponse) => {
      response.writeHead(200, { "Content-Type": "text/event-stream", Connection: "keep-alive" });
      response.end("data: ok\n\n");
    };

    it("ends the connection after a response that was in flight at the stop", async () => {
      let answer: (() => void) | undefined;
      const { server, port } = await listen((_request, response) => {
        answer = () => stream(response);
      });
      const beginStop = closeConnectionsOnceAnswered(server);
      const client = await open(port);
      client.send(get("/"));
      await until("the request never arrived", () => answer !== undefined);

      let closed = false;
      beginStop();
      server.close(() => {
        closed = true;
      });
      const answeredAt = performance.now();
      answer?.();
      await until("the server never ended the connection", () => client.ended());
      expect(head(client)).toMatch(/^connection: keep-alive\r$/im);
      expect(client.received().endsWith("data: ok\n\n\r\n0\r\n\r\n")).toBe(true);
      await until("the listener never closed", () => closed);
      expect(performance.now() - answeredAt).toBeLessThan(PROMPT_MS);
    });

    it("ends the connection after the response to a request that arrives after the stop", async () => {
      let answerFirst: (() => void) | undefined;
      const { server, port } = await listen((request, response) => {
        if (request.url === "/first") {
          answerFirst = () => response.end("ok");
          return;
        }
        stream(response);
      });
      const beginStop = closeConnectionsOnceAnswered(server);
      const client = await open(port);
      client.send(get("/first"));
      await until("the request never arrived", () => answerFirst !== undefined);

      let closed = false;
      beginStop();
      server.close(() => {
        closed = true;
      });
      // On the connection the first answer still holds open.
      client.send(get("/after"));
      await pause(50);
      const answeredAt = performance.now();
      answerFirst?.();
      await until("the server never ended the connection", () => client.ended());
      expect(head(client)).not.toMatch(/^connection: close/im);
      expect(head(client, 1)).toMatch(/^connection: keep-alive\r$/im);
      expect(client.received().endsWith("data: ok\n\n\r\n0\r\n\r\n")).toBe(true);
      await until("the listener never closed", () => closed);
      expect(performance.now() - answeredAt).toBeLessThan(PROMPT_MS);
    });
  });
});

/**
 * The one thing server-drain.ts takes from inside Node: `close()` sweeps the
 * idle connections through the instance's own `closeIdleConnections`. A Node
 * that stops doing so turns this red, by name, ahead of the byte counts above.
 */
describe("node:http's close()", () => {
  it("calls the closeIdleConnections found on the server instance, once", async () => {
    const { server } = await listen((_request, response) => response.end("ok"));
    const sweep = vi.fn();
    server.closeIdleConnections = sweep;

    await new Promise((resolve) => server.close(resolve));
    expect(sweep).toHaveBeenCalledTimes(1);
  });
});
