import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { connect, createServer, type Socket } from "node:net";
import { createTestDb, type TestDb } from "@matchwire/db/testing";
import { type ProbePeer, startProbePeer } from "@matchwire/observability/testing";
import { beforeAll, describe, expect, it } from "vitest";
import {
  ensureServerBundle,
  listeningOrigin,
  productionEnv,
  spawnProductionServer,
} from "./testing/production-server";

/**
 * How the REAL production server ends on SIGTERM when a trace backend is
 * configured: started the way the image starts it — `NODE_OPTIONS` loading
 * `instrument.server.mjs` ahead of `server.ts` — with the exporter pointed at
 * a server this file starts. Read off that server's wire and the child's exit.
 *
 * The server closes each connection once its response is over and closes its
 * database pool after the flush, so it is gone about as soon as its last
 * answer is: `EXIT_WITHIN_MS` after the signal, or after the last response.
 * Both things it would otherwise wait for are longer — the six seconds a
 * client that keeps its connection open is given, and the ten seconds the
 * pool keeps an idle database connection.
 *
 * The exporter's batch timer — five seconds, which no setting of the process
 * moves — would send what is buffered by itself. So a POST counts here only
 * inside `FLUSH_WINDOW_MS` of the moment the server may flush: that one is
 * the flush the server makes as it ends, and the timer's would come after
 * the window. The span itself is ended by a signal
 * (`testing/span-at-signal-preamble.mjs`), so each case decides when, down to
 * which side of SIGTERM.
 *
 * Every case waits on real time, so they run as one concurrent table, each
 * with a database and a child of its own (docs/decisions/0178).
 */

const SPAN_NAME = "probe-span-buffered-at-exit";
const SPAN_ENDED = "[probe] span ended\n";
/**
 * Three seconds: the server's flush gives up after two, and the batch timer
 * fires five after the span ended.
 */
const FLUSH_WINDOW_MS = 3_000;
/** Shorter than the keep-alive timeout's six seconds and the pool's ten. */
const EXIT_WITHIN_MS = 4_000;

beforeAll(() => {
  ensureServerBundle();
}, 300_000);

interface Run {
  child: ChildProcess;
  origin: string;
  stdout(): string;
  stderr(): string;
  /** The child's exit, as `[code, signal]`. */
  exited: Promise<[number | null, NodeJS.Signals | null]>;
  /** Kill the child if it still runs, and drop its database. */
  discard(): Promise<void>;
}

async function start(traceBackend: string): Promise<Run> {
  const db: TestDb = await createTestDb();
  const env = productionEnv(db.url);
  // Only the trace backend below, as this file configures it: no monitoring
  // service, no second backend, no exporter setting from the caller's shell.
  for (const name of Object.keys(env)) {
    if (/^(SENTRY|LANGFUSE|OTEL)_/.test(name)) delete env[name];
  }
  const child = spawnProductionServer({
    ...env,
    // docker/Dockerfile's `ENV NODE_OPTIONS`, plus the preamble that ends a span.
    NODE_OPTIONS:
      "--import ./instrument.server.mjs --import ./app/testing/span-at-signal-preamble.mjs",
    OTEL_EXPORTER_OTLP_ENDPOINT: traceBackend,
    PROBE_SPAN_NAME: SPAN_NAME,
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += String(chunk);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += String(chunk);
  });
  const exited = once(child, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
  const discard = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
    await db.drop();
  };
  // The origin the child prints, and no request to it: a connection of this
  // file's own would be one more thing the listener's close waits for.
  const origin = await Promise.race([
    listeningOrigin(child),
    exited.then(() => undefined),
    new Promise<undefined>((resolve) => setTimeout(resolve, 60_000)),
  ]);
  if (origin === undefined) {
    await discard();
    throw new Error(`the server never listened — stderr:\n${stderr}`);
  }
  return { child, origin, stdout: () => stdout, stderr: () => stderr, exited, discard };
}

/** Poll `met` until it holds; fails with the child's output when it never does. */
async function until(run: Run, what: string, met: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (await met()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`${what} — stdout:\n${run.stdout()}\nstderr:\n${run.stderr()}`);
}

/** End one span in the child, and return once the child has said it did. */
async function endSpan(run: Run): Promise<void> {
  const before = run.stdout().split(SPAN_ENDED).length;
  run.child.kill("SIGUSR2");
  await until(
    run,
    "the child never ended the span",
    () => run.stdout().split(SPAN_ENDED).length > before,
  );
}

/** Whether a new connection to the child's listener is refused. */
function refused(origin: string): Promise<boolean> {
  const { hostname, port } = new URL(origin);
  return new Promise((resolve) => {
    const socket = connect(Number(port), hostname);
    socket.once("connect", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => resolve(true));
  });
}

const INTERIM = "HTTP/1.1 100 Continue\r\n\r\n";

/** A POST the server has taken and cannot answer yet: its body has not come. */
interface HeldRequest {
  socket: Socket;
  /** Everything the server has sent on the connection. */
  answered(): string;
  /** When the last byte of the final response came (`performance.now()`), once it has. */
  answeredAt(): number | undefined;
  /** Whether the server has ended the connection. */
  ended(): boolean;
  /** Send the body the handler is waiting for. */
  sendBody(): void;
}

interface Post {
  path: string;
  contentType: string;
  body: string;
}

/** The sign-in page's form post: its answer is the page, rendered again. */
const SIGN_IN_FORM: Post = {
  path: "/signin",
  contentType: "application/x-www-form-urlencoded",
  body: "a=b",
};
/**
 * The sign-in the page's script makes: it looks the address up in the
 * database — the pool opens a connection — and answers 401. The cases that
 * read how long the pool keeps the process need a request that opened one.
 */
const SIGN_IN_CALL: Post = {
  path: "/api/auth/sign-in/email",
  contentType: "application/json",
  body: JSON.stringify({ email: "nobody@example.com", password: "not-the-password-1" }),
};

/**
 * A POST whose body has not come: its handler is waiting for it. The interim
 * answer to `Expect: 100-continue` is the server saying it read the head and
 * called the handler. Nothing here closes the connection.
 */
async function holdRequest(run: Run, post: Post): Promise<HeldRequest> {
  const { hostname, port } = new URL(run.origin);
  const socket = connect(Number(port), hostname);
  let answered = "";
  let answeredAt: number | undefined;
  let ended = false;
  socket.on("data", (chunk: Buffer) => {
    answered += String(chunk);
    if (completeResponse(answered) !== undefined) answeredAt ??= performance.now();
  });
  socket.on("end", () => {
    ended = true;
  });
  socket.on("error", () => {});
  socket.write(
    [
      `POST ${post.path} HTTP/1.1`,
      `Host: ${hostname}:${port}`,
      `Origin: ${run.origin}`,
      `Content-Type: ${post.contentType}`,
      `Content-Length: ${Buffer.byteLength(post.body)}`,
      "Expect: 100-continue",
      "\r\n",
    ].join("\r\n"),
  );
  await until(run, "the server never took the request", () => answered.startsWith(INTERIM));
  return {
    socket,
    answered: () => answered,
    answeredAt: () => answeredAt,
    ended: () => ended,
    sendBody: () => void socket.write(post.body),
  };
}

/**
 * The final response in what a held request received, when all of it is
 * there: the head, and a body as long as the head says or closed by the last
 * chunk.
 */
function completeResponse(answered: string): { head: string } | undefined {
  const match =
    /^HTTP\/1\.1 100 Continue\r\n\r\n(HTTP\/1\.1 \d{3} [\s\S]*?\r\n\r\n)([\s\S]*)$/.exec(answered);
  if (match === null) return undefined;
  const [, head, body] = match as unknown as [string, string, string];
  const length = /^content-length: (\d+)\r$/im.exec(head)?.[1];
  const whole =
    length === undefined
      ? /^transfer-encoding: chunked\r$/im.test(head) && body.endsWith("0\r\n\r\n")
      : Buffer.byteLength(body) === Number(length);
  return whole ? { head } : undefined;
}

const tracePosts = (peer: ProbePeer) =>
  peer.received().map(({ method, path }) => `${method} ${path}`);

/** Whether the backend receives anything inside `FLUSH_WINDOW_MS` of this call. */
async function flushArrives(peer: ProbePeer): Promise<boolean> {
  const deadline = performance.now() + FLUSH_WINDOW_MS;
  while (performance.now() < deadline) {
    if (peer.received().length > 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

describe.concurrent("the production server ending on SIGTERM beside a trace backend", () => {
  it("sends the span still buffered, in one POST, and exits 0 within four seconds of the signal", {
    timeout: 120_000,
  }, async () => {
    const peer = await startProbePeer();
    let run: Run | undefined;
    try {
      run = await start(peer.origin);
      await endSpan(run);
      expect(tracePosts(peer)).toEqual([]);

      const signalled = performance.now();
      run.child.kill("SIGTERM");

      expect(await flushArrives(peer), "nothing arrived ahead of the batch timer").toBe(true);
      expect(await run.exited).toEqual([0, null]);
      // Not the ten seconds the pool would keep its idle connection.
      expect(performance.now() - signalled).toBeLessThan(EXIT_WITHIN_MS);
      expect(tracePosts(peer)).toEqual(["POST /v1/traces"]);
      expect(peer.received()[0]?.body).toContain(SPAN_NAME);
      expect(run.stderr()).toBe("");
    } finally {
      await run?.discard();
      await peer.close();
    }
  });

  it("keeps the exporter open for a request in flight: a span ended after SIGTERM, before that request is over, is sent, and the page it answers with does not keep the process", {
    timeout: 120_000,
  }, async () => {
    const peer = await startProbePeer();
    let run: Run | undefined;
    let request: Socket | undefined;
    try {
      const started = await start(peer.origin);
      run = started;
      const held = await holdRequest(started, SIGN_IN_FORM);
      request = held.socket;

      started.child.kill("SIGTERM");
      // The handler has run once the listener is gone.
      await until(started, "the listener never closed", () => refused(started.origin));
      await endSpan(started);
      expect(tracePosts(peer)).toEqual([]);
      expect(started.child.exitCode).toBeNull();
      // Still unanswered: nothing but the interim answer has come back.
      expect(held.answered(), "the action answered before its body came: it is not in flight").toBe(
        INTERIM,
      );

      // The request ends: its body, the answer, the connection.
      held.sendBody();
      await until(
        started,
        "the request was never answered",
        () => completeResponse(held.answered()) !== undefined,
      );
      request.destroy();

      expect(await flushArrives(peer), "nothing arrived ahead of the batch timer").toBe(true);
      expect(await started.exited).toEqual([0, null]);
      // The answer was a rendered page: the render's five-second timer went with it.
      expect(performance.now() - (held.answeredAt() as number)).toBeLessThan(EXIT_WITHIN_MS);
      expect(tracePosts(peer)).toEqual(["POST /v1/traces"]);
      expect(peer.received()[0]?.body).toContain(SPAN_NAME);
    } finally {
      request?.destroy();
      await run?.discard();
      await peer.close();
    }
  });

  it("is not kept by a HEAD request for a page, whose body nobody reads: exits 0 within four seconds of the signal", {
    timeout: 120_000,
  }, async () => {
    const peer = await startProbePeer();
    let run: Run | undefined;
    try {
      const started = await start(peer.origin);
      run = started;
      const { hostname, port } = new URL(started.origin);
      const ask = async (method: string) => {
        const socket = connect(Number(port), hostname);
        let answered = "";
        socket.on("data", (chunk: Buffer) => {
          answered += String(chunk);
        });
        socket.on("error", () => {});
        socket.write(
          `${method} /no-such-page HTTP/1.1\r\nHost: ${hostname}:${port}\r\nConnection: close\r\n\r\n`,
        );
        await once(socket, "close");
        return answered;
      };
      // The not-found page, because it is large: far more HTML than the
      // streams between the renderer and the response hold. A page small
      // enough to fit in them is rendered to its end with nobody reading,
      // and would say nothing here.
      const page = await ask("GET");
      expect(page).toMatch(/^HTTP\/1\.1 404 /);
      expect(Buffer.byteLength(page)).toBeGreaterThan(200_000);
      expect(await ask("HEAD")).toMatch(/^HTTP\/1\.1 404 [\s\S]*\r\n\r\n$/);

      const signalled = performance.now();
      started.child.kill("SIGTERM");
      expect(await started.exited).toEqual([0, null]);
      expect(performance.now() - signalled).toBeLessThan(EXIT_WITHIN_MS);
      expect(started.stderr()).toBe("");
    } finally {
      await run?.discard();
      await peer.close();
    }
  });

  it("does not wait for a client that keeps its connection open: the answer says Connection: close, the server ends the connection, flushes and exits 0", {
    timeout: 120_000,
  }, async () => {
    const peer = await startProbePeer();
    let run: Run | undefined;
    let request: Socket | undefined;
    try {
      const started = await start(peer.origin);
      run = started;
      await endSpan(started);
      const held = await holdRequest(started, SIGN_IN_CALL);
      request = held.socket;

      started.child.kill("SIGTERM");
      await until(started, "the listener never closed", () => refused(started.origin));
      expect(tracePosts(peer)).toEqual([]);

      // The body comes, the answer goes out — and this client leaves the
      // connection open, as a proxy that pools its connections does.
      held.sendBody();
      await until(started, "the server never ended the connection", () => held.ended());
      const answer = completeResponse(held.answered());
      expect(answer, `the answer is not whole:\n${held.answered()}`).toBeDefined();
      expect(answer?.head).toMatch(/^HTTP\/1\.1 401 /);
      expect(answer?.head).toMatch(/^connection: close\r$/im);

      expect(await flushArrives(peer), "nothing arrived ahead of the batch timer").toBe(true);
      expect(await started.exited).toEqual([0, null]);
      expect(performance.now() - (held.answeredAt() as number)).toBeLessThan(EXIT_WITHIN_MS);
      expect(tracePosts(peer)).toEqual(["POST /v1/traces"]);
      expect(peer.received()[0]?.body).toContain(SPAN_NAME);
    } finally {
      request?.destroy();
      await run?.discard();
      await peer.close();
    }
  });

  it("ends one answered connection and leaves a request still in flight alone, then exits 0 after that one's answer", {
    timeout: 120_000,
  }, async () => {
    const peer = await startProbePeer();
    let run: Run | undefined;
    const requests: Socket[] = [];
    try {
      const started = await start(peer.origin);
      run = started;
      const first = await holdRequest(started, SIGN_IN_CALL);
      requests.push(first.socket);
      const second = await holdRequest(started, SIGN_IN_CALL);
      requests.push(second.socket);

      started.child.kill("SIGTERM");
      await until(started, "the listener never closed", () => refused(started.origin));

      first.sendBody();
      await until(started, "the server never ended the first connection", () => first.ended());
      expect(completeResponse(first.answered())).toBeDefined();
      // Ended with the answer, not by the keep-alive timeout six seconds on.
      expect(performance.now() - (first.answeredAt() as number)).toBeLessThan(EXIT_WITHIN_MS);
      // Long enough for a server that ended every connection to be gone.
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(second.ended()).toBe(false);
      expect(second.answered()).toBe(INTERIM);
      expect(started.child.exitCode).toBeNull();

      second.sendBody();
      await until(started, "the server never ended the second connection", () => second.ended());
      expect(completeResponse(second.answered())).toBeDefined();
      expect(await started.exited).toEqual([0, null]);
      expect(performance.now() - (second.answeredAt() as number)).toBeLessThan(EXIT_WITHIN_MS);
    } finally {
      for (const request of requests) request.destroy();
      await run?.discard();
      await peer.close();
    }
  });

  it("exits 0 within eight seconds when the trace backend never answers, with the one line", {
    timeout: 120_000,
  }, async () => {
    // Accepts every connection and never answers: the exporter's own timeout
    // is ten seconds, so a process gone inside eight ended itself.
    const accepted: Socket[] = [];
    const silent = createServer((socket) => {
      accepted.push(socket);
      socket.on("error", () => {});
      socket.resume();
    });
    silent.listen(0, "127.0.0.1");
    await once(silent, "listening");
    const { port } = silent.address() as { port: number };
    let run: Run | undefined;
    try {
      run = await start(`http://127.0.0.1:${port}`);
      await endSpan(run);

      const signalled = performance.now();
      run.child.kill("SIGTERM");

      expect(await run.exited).toEqual([0, null]);
      expect((performance.now() - signalled) / 1000).toBeLessThan(8);
      expect(run.stderr()).toBe(
        "[observability] spans buffered at shutdown were not delivered: deadline\n",
      );
    } finally {
      await run?.discard();
      for (const socket of accepted) socket.destroy();
      silent.close();
    }
  });
});
