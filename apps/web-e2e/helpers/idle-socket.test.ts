import { strict as assert } from "node:assert";
import { once } from "node:events";
import {
  Agent,
  type ClientRequest,
  createServer,
  type IncomingMessage,
  request,
  type Server,
} from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { test } from "node:test";
import { request as playwrightRequest } from "@playwright/test";
import { releaseIdleSocketsBeforeTheServerCloses } from "./idle-socket.ts";

// The early release patches a seam inside Node's agent that Playwright's API
// request context sends through. These tests hold that seam on real sockets: a
// Node or Playwright release that moves it turns them red instead of leaving
// the e2e lanes unprotected. No browser, no database.

releaseIdleSocketsBeforeTheServerCloses();

/** What the server saw of one connection, in the order it saw it. */
type Connection = { events: ("client-ended" | "server-clock")[]; closed: Promise<unknown> };

/**
 * A server on 127.0.0.1 that names `seconds` as its idle window (and closes a
 * second after it, Node's default buffer). `answerAfterMs` delays answers to
 * `/slow`.
 */
async function listenNaming(seconds: number, answerAfterMs = 0) {
  const connections: Connection[] = [];
  const server: Server = createServer((req, res) => {
    req.resume();
    req.on("end", () => setTimeout(() => res.end("ok"), req.url === "/slow" ? answerAfterMs : 0));
  });
  server.keepAliveTimeout = seconds * 1_000;
  server.on("connection", (socket) => {
    const connection: Connection = { events: [], closed: once(socket, "close") };
    socket.on("end", () => connection.events.push("client-ended"));
    socket.on("timeout", () => connection.events.push("server-clock"));
    connections.push(connection);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  // The lanes name their servers `localhost`, and Playwright opens a named
  // host's socket through its own connector, which destroys the socket on a
  // `timeout` event; an IP literal skips that connector.
  return {
    server,
    connections,
    origin: `http://127.0.0.1:${port}`,
    named: `http://localhost:${port}`,
  };
}

/** One request through `agent`, read to its end and until the agent has decided over its socket. */
async function ask(agent: Agent, url: string) {
  const req: ClientRequest = request(url, { agent });
  req.end();
  const [socket] = (await once(req, "socket")) as [Socket];
  // The agent keeps the socket (`free`) or drops it (`close`) right after the
  // answer's end; `closed` is taken now because a dropped socket closes at once.
  const decided = Promise.race([once(socket, "free"), once(socket, "close")]);
  const closed = once(socket, "close");
  const [res] = (await once(req, "response")) as [IncomingMessage];
  res.resume();
  await decided;
  return { req, res, socket, closed };
}

test("an idle socket is let go by the client one second before the window the server named", async () => {
  const { server, connections, origin } = await listenNaming(3);
  // The shape of Playwright's agent: keep-alive, no `timeout`.
  const agent = new Agent({ keepAlive: true });
  try {
    const { res, socket, closed } = await ask(agent, origin);
    assert.equal(res.headers["keep-alive"], "timeout=3");
    assert.equal(socket.timeout, 2_000);
    await closed;
    assert.deepEqual(Object.keys(agent.freeSockets), []);
    await connections[0]?.closed;
    assert.deepEqual(connections[0]?.events, ["client-ended"]);
  } finally {
    agent.destroy();
    server.close();
  }
});

test("Playwright's API request context lets its idle socket go before the server's clock", async () => {
  const { server, connections, named } = await listenNaming(2);
  const api = await playwrightRequest.newContext();
  try {
    assert.equal((await api.get(named)).headers()["keep-alive"], "timeout=2");
    await connections[0]?.closed;
    assert.deepEqual(connections[0]?.events, ["client-ended"]);
    assert.equal((await api.get(named)).status(), 200);
    assert.equal(connections.length, 2);
  } finally {
    await api.dispose();
    server.close();
  }
});

test("an answer slower than the release clock still arrives on a socket Playwright reuses", async () => {
  const { server, connections, named } = await listenNaming(3, 2_500);
  const api = await playwrightRequest.newContext();
  try {
    assert.equal((await api.get(named)).status(), 200);
    assert.equal((await api.get(`${named}/slow`)).status(), 200);
    assert.equal(connections.length, 1);
  } finally {
    await api.dispose();
    server.close();
  }
});

test("a window of one second leaves no margin, so the socket is not reused", async () => {
  const { server, connections, origin } = await listenNaming(1);
  const agent = new Agent({ keepAlive: true });
  try {
    const first = await ask(agent, origin);
    assert.equal(first.res.headers["keep-alive"], "timeout=1");
    await first.closed;
    const second = await ask(agent, origin);
    assert.equal(second.req.reusedSocket, false);
    assert.equal(connections.length, 2);
  } finally {
    agent.destroy();
    server.close();
  }
});
