import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { once } from "node:events";
import { connect, type Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createTestDb, type TestDb } from "@matchwire/db/testing";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

/**
 * How the server process ends on SIGTERM, measured on the real process
 * (ADR-0020): started the way the `CMD` of `apps/backend/Dockerfile` starts it
 * (`--import` of `instrument.mjs`), on its own source through tsx because the
 * integration lane builds only the packages it depends on, against a real
 * database. A request the process had taken when the signal arrived is
 * answered before it ends, a connected MCP client leaves it nothing to wait
 * for, and it ends with code 0.
 *
 * The one Bearer key that passes is the fixture module's
 * (testing/edition-one-key-fixture.mjs), plugged in as the EE module.
 */
const BACKEND_ROOT = fileURLToPath(new URL("..", import.meta.url));
const FIXTURE = fileURLToPath(new URL("./testing/edition-one-key-fixture.mjs", import.meta.url));
// The entrance's 401 body, as the wire carries it.
const UNAUTHENTICATED =
  '{"error":{"code":"forbidden","reason":"unauthenticated"},"message":"No valid credential came with this request. Connect again, or send a current access token or key in the Authorization header."}';
// The fixture's own values.
const KEY = "server-stop-fixture-key";
const SLOWLY_REFUSED_KEY = "server-stop-fixture-slowly-refused-key";

// Measured end after the signal with nothing in flight: 9–15 ms here. The
// budget says "not seconds" on a 2-core runner under load; what would take
// seconds is a connection left to Node's keep-alive timeout, about six.
const END_BUDGET_MS = 3_000;
// Start-up loads the server's module graph through tsx and installs the queue
// schema: a few seconds here, more beside other gates.
const CHILD_TEST_BUDGET_MS = 60_000;
const READY_BUDGET_MS = 45_000;
// Past this the process is not ending: twice what a connection left to Node's
// keep-alive timeout would take.
const STILL_ALIVE_MS = 12_000;

interface Ended {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Milliseconds from the signal to the exit. */
  afterSignal: number;
  output: string;
}

interface Started {
  port: number;
  /** Send SIGTERM without waiting. */
  sigterm(): void;
  /** How the process ended. */
  ended: Promise<Ended>;
}

let t: TestDb;
const running = new Set<ChildProcessWithoutNullStreams>();
const sockets: Socket[] = [];

beforeAll(async () => {
  t = await createTestDb();
});

afterEach(() => {
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const child of running) child.kill("SIGKILL");
  running.clear();
});

afterAll(async () => {
  await t.drop();
});

/** Start the server on a port the kernel picks, and wait for its listening line. */
async function start(): Promise<Started> {
  const child = spawn(
    process.execPath,
    ["--import", "./instrument.mjs", "--import", "tsx", "--enable-source-maps", "src/server.ts"],
    {
      cwd: BACKEND_ROOT,
      env: { DATABASE_URL: t.url, MW_BACKEND_PORT: "0", HOST: "127.0.0.1", MW_EE_MODULE: FIXTURE },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  running.add(child);
  let output = "";
  let signalledAt = 0;
  let outlived: (error: Error) => void = () => {};
  const stillAlive = new Promise<never>((_resolve, reject) => {
    outlived = reject;
  });
  stillAlive.catch(() => {});
  const exited = once(child, "exit").then(([code, signal]) => {
    running.delete(child);
    return { code: code as number | null, signal: signal as NodeJS.Signals | null };
  });
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`no listening line within ${READY_BUDGET_MS} ms: ${output}`)),
      READY_BUDGET_MS,
    );
    const read = (chunk: Buffer) => {
      output += chunk.toString("utf8");
      const listening = /\[backend\] listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(output);
      if (listening === null) return;
      clearTimeout(timer);
      resolve(Number(listening[1]));
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    void exited.then(({ code, signal }) => {
      clearTimeout(timer);
      reject(new Error(`exited (${code ?? signal}) before listening: ${output}`));
    });
  });
  return {
    port,
    sigterm: () => {
      signalledAt = performance.now();
      child.kill("SIGTERM");
      // A process that outlives the signal says so here, ahead of the case's own timeout.
      const alive = setTimeout(() => {
        outlived(new Error(`still alive ${STILL_ALIVE_MS} ms after SIGTERM: ${output}`));
      }, STILL_ALIVE_MS);
      void exited.then(() => clearTimeout(alive));
    },
    ended: Promise.race([
      exited.then((exit) => ({ ...exit, afterSignal: performance.now() - signalledAt, output })),
      stillAlive,
    ]),
  };
}

/** A raw connection: everything the server sent, and whether it ended the connection itself. */
async function open(port: number) {
  const socket = connect({ port, host: "127.0.0.1" });
  sockets.push(socket);
  let received = "";
  let broken: string | undefined;
  socket.on("data", (chunk: Buffer) => {
    received += chunk.toString("latin1");
  });
  socket.on("error", (error: NodeJS.ErrnoException) => {
    broken = error.code ?? error.message;
  });
  const closed = once(socket, "close");
  await once(socket, "connect");
  return { socket, received: () => received, broken: () => broken, closed };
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

const post = (key: string, path = "/mcp") =>
  `POST ${path} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${key}\r\n` +
  "Content-Type: application/json\r\nAccept: application/json, text/event-stream\r\n" +
  `Content-Length: ${Buffer.byteLength(INITIALIZE)}\r\n\r\n${INITIALIZE}`;

describe("the server process on SIGTERM", () => {
  it("answers a request it was still working on, then ends with code 0", {
    timeout: CHILD_TEST_BUDGET_MS,
  }, async () => {
    const server = await start();
    const client = await open(server.port);
    // Refused only after 400 ms: in flight when the signal arrives.
    client.socket.write(post(SLOWLY_REFUSED_KEY));
    await sleep(100);

    server.sigterm();
    const ended = await server.ended;
    await client.closed;
    expect(client.received(), ended.output).toMatch(/^HTTP\/1\.1 401 Unauthorized\r\n/);
    expect(client.received()).toMatch(/^www-authenticate: Bearer/im);
    expect(client.received().endsWith(UNAUTHENTICATED)).toBe(true);
    expect(client.broken()).toBeUndefined();
    expect(ended, ended.output).toMatchObject({ code: 0, signal: null });
  });

  it("answers a request it had admitted whose body was still arriving at the signal", {
    timeout: CHILD_TEST_BUDGET_MS,
  }, async () => {
    const server = await start();
    const client = await open(server.port);
    const request = post(KEY, "/mcp/org");
    const cut = request.length - 40;
    client.socket.write(request.slice(0, cut));
    await sleep(100);

    server.sigterm();
    await sleep(200);
    client.socket.write(request.slice(cut));
    const ended = await server.ended;
    await client.closed;
    expect(client.received(), ended.output).toMatch(/^HTTP\/1\.1 200 OK\r\n/);
    expect(client.received()).toContain('"serverInfo"');
    expect(client.broken()).toBeUndefined();
    expect(ended, ended.output).toMatchObject({ code: 0, signal: null });
    // It waited for the rest of the body, and no longer than that took.
    expect(ended.afterSignal).toBeGreaterThan(150);
    expect(ended.afterSignal).toBeLessThan(END_BUDGET_MS);
  });

  it("waits for the rest of a body it refused unread before the signal, and no longer", {
    timeout: CHILD_TEST_BUDGET_MS,
  }, async () => {
    const server = await start();
    const client = await open(server.port);
    const request = post("no-such-key");
    const cut = request.length - 40;
    client.socket.write(request.slice(0, cut));
    // Refused before its body is read, so the answer is out while the body is
    // still arriving: nothing is owed at the signal, and the connection is not idle.
    const deadline = Date.now() + 10_000;
    while (!client.received().endsWith(UNAUTHENTICATED) && Date.now() < deadline) await sleep(10);
    expect(client.received()).toMatch(/^HTTP\/1\.1 401 Unauthorized\r\n/);

    server.sigterm();
    await sleep(200);
    client.socket.write(request.slice(cut));
    const ended = await server.ended;
    await client.closed;
    expect(client.received(), ended.output).toMatch(/^HTTP\/1\.1 401 Unauthorized\r\n/);
    expect(client.received().endsWith(UNAUTHENTICATED)).toBe(true);
    expect(client.broken()).toBeUndefined();
    expect(ended, ended.output).toMatchObject({ code: 0, signal: null });
    // It waited for the rest of the body, and no longer than that took.
    expect(ended.afterSignal).toBeGreaterThan(150);
    expect(ended.afterSignal).toBeLessThan(END_BUDGET_MS);
  });

  it("ends with code 0 beside a connected MCP client, which holds no stream and sees no error", {
    timeout: CHILD_TEST_BUDGET_MS,
  }, async () => {
    const server = await start();
    const answers: string[] = [];
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${server.port}/mcp/org`),
      {
        requestInit: { headers: { Authorization: `Bearer ${KEY}` } },
        fetch: async (url, init) => {
          const response = await fetch(url, init);
          answers.push(`${init?.method ?? "GET"} ${response.status}`);
          return response;
        },
      },
    );
    const errors: string[] = [];
    transport.onerror = (error) => errors.push(error.message);
    const client = new Client({ name: "server-stop-test", version: "0" });
    await client.connect(transport);
    // The SDK asks for a stream by itself once connected, and is refused.
    const deadline = Date.now() + 10_000;
    while (!answers.some((answer) => answer.startsWith("GET ")) && Date.now() < deadline) {
      await sleep(10);
    }
    expect(answers).toContain("GET 405");
    expect(answers).not.toContain("GET 200");

    server.sigterm();
    const ended = await server.ended;
    expect(ended, ended.output).toMatchObject({ code: 0, signal: null });
    expect(ended.afterSignal).toBeLessThan(END_BUDGET_MS);
    // No stream was cut under the client: nothing for it to report.
    await sleep(200);
    expect(errors).toEqual([]);
    await client.close();
  });

  it("ends with code 0 at once when nothing is in flight", {
    timeout: CHILD_TEST_BUDGET_MS,
  }, async () => {
    const server = await start();
    expect((await fetch(`http://127.0.0.1:${server.port}/health`)).status).toBe(200);

    server.sigterm();
    const ended = await server.ended;
    expect(ended, ended.output).toMatchObject({ code: 0, signal: null });
    expect(ended.afterSignal).toBeLessThan(END_BUDGET_MS);
  });
});
