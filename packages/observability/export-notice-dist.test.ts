import { spawn } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { type AddressInfo, connect, createServer as createTcpServer, type Socket } from "node:net";
import { describe, expect, it } from "vitest";

/**
 * What a running process writes while its span exports fail and when they
 * deliver again, read off the real build in a child process: everything it
 * wrote to stderr and stdout. The child ends enough spans for two or three
 * batches to leave while it runs, waits for the exporter to settle, and only
 * then shuts tracing down, so what it writes is the running process's notice
 * and not the shutdown line. The child's environment is exactly what a case
 * passes, and every trace backend is a server this file starts on 127.0.0.1 —
 * one that refuses the connection, one that answers 401, one that answers 200,
 * one that answers 401 twice and then 200.
 *
 * Outside `src/` for the reason `scrub-hooks-dist.test.ts` gives. The cases
 * wait on real time (the exporter's timeout, the settle wait), so they run as
 * one `describe.concurrent` table (docs/decisions/0178).
 */
const DIST_ENTRY = new URL("./dist/index.js", import.meta.url);

const failing = (reason: string) => `[observability] span export is failing: ${reason}\n`;
const recovered = (n: number) =>
  `[observability] span export recovered after dropping ${n} spans\n`;

/**
 * Both branches' batch size under the environment the cases pass: the OTLP
 * branch's processor (`@opentelemetry/sdk-trace`) is built with no batch-size option
 * and reads no variable, so it takes the SDK's 512; the Langfuse branch's
 * inner processor takes `LANGFUSE_FLUSH_AT`, else `OTEL_BSP_MAX_EXPORT_BATCH_SIZE`,
 * else the same 512, and the cases set neither. Ending a multiple of it at
 * once sends that many batches, one after another, as soon as each export
 * ends.
 */
const BATCH = 512;
/**
 * How long the child waits after the spans ended before it shuts down. The
 * exporters' timeout is cut to half a second in every case (a refused
 * connection fails at once and the first retry would fall past the timeout,
 * so no retry is made), and a refusal or an answer ends an export in
 * milliseconds; the wait is the margin for a loaded machine.
 */
const SETTLE_MS = 4000;

/** One recognisable value per place a backend's configuration or answer could leak from. */
const MARKS = {
  path: "mark-in-the-path",
  query: "mark-in-the-query",
  header: "mark-in-the-header",
  publicKey: "pk-lf-mark-in-the-public-key",
  secretKey: "sk-lf-mark-in-the-secret-key",
  body: "mark-in-the-answer",
};

/** One run of tracing, `PROBE_RUNS` times over: start, end the spans, settle, shut down. */
const SCRIPT = `
const { startObservability, shutdownObservability, telemetrySettings } = await import(process.env.PROBE_ENTRY);
for (let run = 0; run < Number(process.env.PROBE_RUNS); run++) {
  startObservability();
  const tracer = telemetrySettings("probe").tracer;
  for (let i = 0; i < Number(process.env.PROBE_SPANS); i++) tracer.startSpan("ai.generateText").end();
  console.log("ENDED");
  await new Promise((resolve) => setTimeout(resolve, Number(process.env.PROBE_SETTLE_MS)));
  console.log("OUTCOME " + (await shutdownObservability()));
}
`;
const SIGNALS = "ENDED\nOUTCOME flushed\n";

interface Backend {
  port: number;
  /** Every request that arrived, as `METHOD path`. */
  requests(): string[];
  close(): Promise<void>;
}

const listen = (server: ReturnType<typeof createTcpServer>) =>
  new Promise<number>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)),
  );

/**
 * A port where nothing listens, held for as long as the case runs: a server
 * listens on it, accepts one connection from this file and stops listening,
 * and the accepted connection keeps the server's binding of the port, so a
 * connection to it is refused. Linux picks a bound port neither as the local
 * end of a new connection nor for a server that asks for any free port
 * meanwhile (a listener that closes with no connection left frees its port
 * for anyone). The local end of this file's connection would not do: Linux
 * lets connections to different destinations share a local port, so the
 * exporter could pick that port as its own local end and connect to itself.
 */
async function refusing(): Promise<Backend> {
  const held: Socket[] = [];
  const anchor = createTcpServer((socket) => held.push(socket));
  const port = await listen(anchor);
  const accepted = new Promise<void>((resolve) => anchor.once("connection", () => resolve()));
  const holder = connect(port, "127.0.0.1");
  await accepted;
  // Stops listening at once; the callback waits for the accepted connection.
  const closed = new Promise<void>((resolve) => anchor.close(() => resolve()));
  return {
    port,
    requests: () => [],
    close: async () => {
      holder.destroy();
      for (const socket of held) socket.destroy();
      await closed;
    },
  };
}

/**
 * Answers the i-th request with `statuses[i]`, and every request past the end
 * of the list with its last status; every answer carries the body mark.
 */
async function answering(...statuses: number[]): Promise<Backend> {
  const requests: string[] = [];
  const server = createHttpServer((request, response) => {
    request.resume().on("end", () => {
      const status = statuses[Math.min(requests.length, statuses.length - 1)] as number;
      requests.push(`${request.method} ${request.url}`);
      response
        .writeHead(status, { "content-type": "application/json" })
        .end(JSON.stringify({ message: MARKS.body }));
    });
  });
  const port = await listen(server);
  return {
    port,
    requests: () => requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const BRANCHES = [
  {
    name: "OTLP",
    env: (port: number) => ({
      OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}/${MARKS.path}?token=${MARKS.query}`,
      OTEL_EXPORTER_OTLP_HEADERS: `authorization=Bearer ${MARKS.header}`,
      OTEL_EXPORTER_OTLP_TIMEOUT: "500",
    }),
  },
  {
    name: "Langfuse",
    env: (port: number) => ({
      LANGFUSE_PUBLIC_KEY: MARKS.publicKey,
      LANGFUSE_SECRET_KEY: MARKS.secretKey,
      LANGFUSE_BASE_URL: `http://127.0.0.1:${port}/${MARKS.path}?token=${MARKS.query}`,
      LANGFUSE_TIMEOUT: "0.5",
    }),
  },
];

interface Ended {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

/** Run the script in a fresh Node process whose environment is `env`, the counts and the build's location, nothing else. */
async function run(spans: number, env: Record<string, string>, runs = 1): Promise<Ended> {
  const child = spawn(process.execPath, ["--input-type=module", "--eval", SCRIPT], {
    env: {
      ...env,
      PROBE_ENTRY: DIST_ENTRY.href,
      PROBE_SPANS: String(spans),
      PROBE_SETTLE_MS: String(SETTLE_MS),
      PROBE_RUNS: String(runs),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve) =>
    child.once("close", (exitCode, exitSignal) => resolve([exitCode, exitSignal])),
  );
  return { code, signal, stdout, stderr };
}

/** Nothing the backend was configured with, and nothing it answered, is in what the process wrote. */
function expectNoValue(ended: Ended, port: number): void {
  for (const written of [ended.stderr, ended.stdout]) {
    for (const mark of Object.values(MARKS)) expect(written).not.toContain(mark);
    expect(written).not.toContain(String(port));
  }
}

const posts = (backend: Backend) =>
  backend.requests().filter((request) => request.startsWith("POST "));

describe.concurrent.each(BRANCHES)("a running process's span exports — $name branch", (branch) => {
  it("writes one line, ECONNREFUSED, when two batches are refused the connection; ends 0 with the signals alone on stdout", async () => {
    const backend = await refusing();
    try {
      const ended = await run(2 * BATCH, branch.env(backend.port));
      expect(ended.stderr).toBe(failing("ECONNREFUSED"));
      expect(ended.stdout).toBe(SIGNALS);
      expect([ended.code, ended.signal]).toEqual([0, null]);
      expectNoValue(ended, backend.port);
    } finally {
      await backend.close();
    }
  });

  it("writes one line, http 401, when two batches are answered 401, and nothing of the answer", async () => {
    const backend = await answering(401);
    try {
      const ended = await run(2 * BATCH, branch.env(backend.port));
      expect(ended.stderr).toBe(failing("http 401"));
      expect(ended.stdout).toBe(SIGNALS);
      expect([ended.code, ended.signal]).toEqual([0, null]);
      expect(posts(backend).length).toBeGreaterThanOrEqual(2);
      expectNoValue(ended, backend.port);
    } finally {
      await backend.close();
    }
  });

  it("writes nothing when two batches are answered 200", async () => {
    const backend = await answering(200);
    try {
      const ended = await run(2 * BATCH, branch.env(backend.port));
      expect(ended.stderr).toBe("");
      expect(ended.stdout).toBe(SIGNALS);
      expect([ended.code, ended.signal]).toEqual([0, null]);
      expect(posts(backend).length).toBeGreaterThanOrEqual(2);
    } finally {
      await backend.close();
    }
  });

  it("starts over with the next provider: a second run against the same refusing backend writes the failing line again", async () => {
    const backend = await answering(401);
    try {
      const ended = await run(BATCH, branch.env(backend.port), 2);
      expect(ended.stderr).toBe(failing("http 401") + failing("http 401"));
      expect(ended.stdout).toBe(SIGNALS + SIGNALS);
      expect([ended.code, ended.signal]).toEqual([0, null]);
      expect(posts(backend).length).toBeGreaterThanOrEqual(2);
      expectNoValue(ended, backend.port);
    } finally {
      await backend.close();
    }
  });

  it("writes the failing line and then the recovery line counting the two refused batches when 401, 401 is followed by 200", async () => {
    const backend = await answering(401, 401, 200);
    try {
      const ended = await run(3 * BATCH, branch.env(backend.port));
      expect(ended.stderr).toBe(failing("http 401") + recovered(2 * BATCH));
      expect(ended.stdout).toBe(SIGNALS);
      expect([ended.code, ended.signal]).toEqual([0, null]);
      expect(posts(backend).length).toBeGreaterThanOrEqual(3);
      expectNoValue(ended, backend.port);
    } finally {
      await backend.close();
    }
  });
});
