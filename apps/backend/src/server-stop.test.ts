import { once } from "node:events";
import type { Server } from "node:http";
import { type AddressInfo, connect, type Socket } from "node:net";
import {
  bearerKeyExtensionSlot,
  type EditionRegistry,
  editionMetadataSlot,
  type HttpRouteContribution,
  httpRouteBundleSlot,
  loadEdition,
} from "@matchwire/edition";
import {
  loadInlineEdition,
  oneBearerKeyExtension,
  resetEditionState,
} from "@matchwire/edition/testing";
import type { Request, Response } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app";
import { stopOnSigterm } from "./server-stop";

/**
 * The server's stop, on the real app over a real `node:http` listener on
 * 127.0.0.1, read off raw sockets: what each client received and which side
 * ended its connection. The signal is a function the case calls, and the end
 * of the process — the span flush and the exit in server.ts — is a recorder.
 * No client here closes its connection; whatever ends one is the server.
 *
 * The credentials are the edition's Bearer key slot, answered by a fake, so
 * nothing here reaches a database. The real process on a real SIGTERM is
 * server-stop.integration.test.ts's.
 */

vi.mock("@matchwire/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/db")>()),
  getDb: vi.fn(() => ({}) as never),
}));

const KEY = "unit-key";
/** A key whose resolution takes long enough for a stop to begin under it. */
const SLOW_KEY = "unit-slow-key";
const SLOW_KEY_MS = 300;
const SLOW_ROUTE_MS = 300;
/**
 * How long the server may take to end a connection, or to reach its end,
 * once nothing is left to wait for. Far inside the six seconds or so after
 * which Node's keep-alive timeout would end a connection anyway.
 */
const PROMPT_MS = 2_000;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A route that answers after a while, as a handler waiting on a database does. */
const slowRoute: HttpRouteContribution = {
  method: "get",
  path: "/test-ee-slow",
  access: { kind: "public" },
  handler: async (_req: Request, res: Response) => {
    await pause(SLOW_ROUTE_MS);
    res.status(200).json({ slow: true });
  },
};

interface Client {
  socket: Socket;
  received(): string;
  /** Whether the server ended the connection — its FIN, not a reset. */
  ended(): boolean;
  /** The error the connection broke with, if it did. */
  broken(): string | undefined;
  send(text: string): void;
}

interface Stopping {
  port: number;
  /** Deliver the signal. */
  sigterm(): void;
  /** Each time the end of the process was reached, as milliseconds since the signal. */
  ends: number[];
}

const servers: Server[] = [];
const sockets: Socket[] = [];

async function serve(): Promise<Stopping> {
  const server = createApp().listen(0, "127.0.0.1");
  servers.push(server);
  await once(server, "listening");
  let handler: (() => void) | undefined;
  let signalledAt = 0;
  const ends: number[] = [];
  stopOnSigterm(server, () => ends.push(performance.now() - signalledAt), {
    once: (signal, listener) => {
      expect(signal).toBe("SIGTERM");
      handler = listener as () => void;
      return process;
    },
  });
  return {
    port: (server.address() as AddressInfo).port,
    sigterm: () => {
      signalledAt = performance.now();
      handler?.();
    },
    ends,
  };
}

async function open(port: number): Promise<Client> {
  const socket = connect({ port, host: "127.0.0.1" });
  sockets.push(socket);
  let received = "";
  let ended = false;
  let broken: string | undefined;
  socket.on("data", (chunk: Buffer) => {
    received += chunk.toString("latin1");
  });
  socket.on("end", () => {
    ended = true;
  });
  socket.on("error", (error: NodeJS.ErrnoException) => {
    broken = error.code ?? error.message;
  });
  await once(socket, "connect");
  return {
    socket,
    received: () => received,
    ended: () => ended,
    broken: () => broken,
    send: (text) => void socket.write(text),
  };
}

const INITIALIZE = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "server-stop-test", version: "0" },
  },
});

const post = (path: string, key: string, body: string) =>
  `POST ${path} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${key}\r\n` +
  "Content-Type: application/json\r\nAccept: application/json, text/event-stream\r\n" +
  `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;

async function until(what: string, met: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (met()) return;
    await pause(5);
  }
  throw new Error(what);
}

beforeEach(async () => {
  // The mounted bundle's log line is edition-routes.test.ts's subject.
  vi.spyOn(console, "info").mockImplementation(() => {});
  const keys = oneBearerKeyExtension(async ({ secret }) => {
    if (secret === SLOW_KEY) await pause(SLOW_KEY_MS);
    if (secret !== KEY && secret !== SLOW_KEY) return null;
    return {
      organizationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      subjectToken: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      scopes: [],
      personId: null,
      credentialId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    };
  });
  await loadInlineEdition((registry: EditionRegistry) => {
    registry.register(editionMetadataSlot, {
      name: "@matchwire/server-stop-test",
      version: "0.0.1",
    });
    registry.register(bearerKeyExtensionSlot, keys);
    registry.register(httpRouteBundleSlot, [slowRoute]);
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
  }
  // Restore the lane's community pin for any later test in this file.
  resetEditionState();
  await loadEdition({ env: {} });
});

describe("the server's stop", () => {
  it("answers a request in flight in full, ends its connection, and only then reaches its end, once", async () => {
    const server = await serve();
    const client = await open(server.port);
    client.send("GET /test-ee-slow HTTP/1.1\r\nHost: x\r\nAccept: text/event-stream\r\n\r\n");
    await pause(50);

    server.sigterm();
    await pause(SLOW_ROUTE_MS / 3);
    // Still answering: nothing has arrived, and the process has not ended.
    expect(client.received()).toBe("");
    expect(server.ends).toEqual([]);

    await until("the server never ended the connection", () => client.ended());
    expect(client.received()).toMatch(/^HTTP\/1\.1 200 OK\r\n/);
    expect(client.received().endsWith('{"slow":true}')).toBe(true);
    expect(client.broken()).toBeUndefined();
    await until("the end was never reached", () => server.ends.length > 0);
    await pause(100);
    expect(server.ends).toHaveLength(1);
    // After the answer, which took the route's own time from the request.
    expect(server.ends[0]).toBeGreaterThan(SLOW_ROUTE_MS / 2);
  });

  it("delivers the whole answer of an MCP call in flight, then ends its connection", async () => {
    const server = await serve();
    const client = await open(server.port);
    client.send(post("/mcp", SLOW_KEY, INITIALIZE));
    await pause(50);

    server.sigterm();
    await until("no answer", () => client.received().includes("\r\n\r\n"));
    const answeredAt = performance.now();
    await until("the server never ended the connection", () => client.ended());
    expect(performance.now() - answeredAt).toBeLessThan(PROMPT_MS);
    expect(client.received()).toMatch(/^HTTP\/1\.1 200 OK\r\n/);
    expect(client.received()).toMatch(/^content-type: text\/event-stream\r$/im);
    expect(client.received()).toContain('"protocolVersion":"2025-06-18"');
    // The answer is written in chunks, and the empty chunk ends it: all of it
    // arrived.
    expect(client.received()).toMatch(/^transfer-encoding: chunked\r$/im);
    expect(client.received().endsWith('"jsonrpc":"2.0","id":1}\n\n\r\n0\r\n\r\n')).toBe(true);
    expect(client.broken()).toBeUndefined();
    await until("the end was never reached", () => server.ends.length > 0);
    expect(server.ends).toHaveLength(1);
  });

  it("reaches its end at once when nothing is in flight, a kept connection or not", async () => {
    const server = await serve();
    const client = await open(server.port);
    client.send("GET /health HTTP/1.1\r\nHost: x\r\n\r\n");
    await until("no answer", () => client.received().includes('"status":"ok"'));

    server.sigterm();
    await until("the end was never reached", () => server.ends.length > 0);
    expect(server.ends[0]).toBeLessThan(PROMPT_MS);
    await until("the kept connection was never ended", () => client.ended());
  });
});
