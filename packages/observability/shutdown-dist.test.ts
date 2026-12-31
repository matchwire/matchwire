import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { type AddressInfo, connect, createServer as createTcpServer, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * How a process that calls `shutdownObservability()` ends, read off the real
 * build in a child process: its exit code, everything it wrote to stderr and
 * stdout, and how long it took from ready to gone. The child's environment is
 * exactly what a case passes, and every trace backend is a server this file
 * starts on 127.0.0.1 — one that refuses the connection, one that accepts it
 * and never answers, one that answers 400, one that answers 200.
 *
 * Outside `src/` for the reason `scrub-hooks-dist.test.ts` gives. The cases
 * wait on real time (the two-second deadline, an exporter's own timeout), so
 * they run as one `describe.concurrent` table (docs/decisions/0178).
 */
const DIST_ENTRY = new URL("./dist/index.js", import.meta.url);
const REPO_ROOT = new URL("../../", import.meta.url);

/**
 * The worker's flush and the statement that reads its outcome, from
 * `apps/backend/src/worker-stop.ts`, and the statement the backend's
 * `server.ts` ends with once its listener has closed (`server-stop.ts`
 * calls it from the listener's close). The worker closes its database pool
 * between the two, and ends with code 1 instead after a stop forced five
 * seconds after the signal; this child has no pool and is never forced, so it runs the two
 * alone. The web's
 * `server.ts` ends with the same two statements once its listener has closed,
 * its pool closed between them, so the worker's ending below runs for it too.
 */
const WORKER_FLUSH = "const flush = await shutdownObservability();";
const WORKER_EXIT = 'if (flush === "abandoned") process.exit(0);';
const SERVER_ENDING = "void shutdownObservability().finally(() => process.exit(0));";

const undelivered = (reason: string) =>
  `[observability] spans buffered at shutdown were not delivered: ${reason}\n`;

/** One recognisable value per place a backend's configuration or answer could leak from. */
const MARKS = {
  path: "mark-in-the-path",
  query: "mark-in-the-query",
  header: "mark-in-the-header",
  publicKey: "pk-lf-mark-in-the-public-key",
  secretKey: "sk-lf-mark-in-the-secret-key",
  body: "mark-in-the-answer",
};

const PREAMBLE = `
const { startObservability, shutdownObservability, telemetrySettings } = await import(process.env.PROBE_ENTRY);
startObservability();
telemetrySettings("probe").tracer.startSpan("ai.generateText").end();
`;

/** What the child does once one span is buffered. Each prints `READY` when the clock should start. */
const ENDINGS = {
  /** The worker's: the two statements themselves, at the top level. */
  worker: `${PREAMBLE}console.log("READY");\n${WORKER_FLUSH}\n${WORKER_EXIT}\n`,
  /** The server's: a listener keeps the process alive until SIGTERM closes it, and its close runs the ending. */
  server: `${PREAMBLE}
const { createServer } = await import("node:http");
const server = createServer(() => {}).listen(0, "127.0.0.1", () => console.log("READY"));
process.once("SIGTERM", () => {
  server.close(() => {
    ${SERVER_ENDING}
  });
});
`,
  /** Neither: says what the call resolved with and leaves the process to end by itself. */
  unhurried: `${PREAMBLE}console.log("READY");\nconsole.log("OUTCOME " + (await shutdownObservability()));\n`,
};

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

/** Accepts every connection and never answers. */
async function silent(): Promise<Backend> {
  const accepted: Socket[] = [];
  const server = createTcpServer((socket) => {
    accepted.push(socket);
    socket.on("error", () => {});
    socket.resume();
  });
  const port = await listen(server);
  return {
    port,
    requests: () => [],
    close: async () => {
      for (const socket of accepted) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Answers every request with `status` and a body that carries its own mark. */
async function answering(status: number): Promise<Backend> {
  const requests: string[] = [];
  const server = createHttpServer((request, response) => {
    request.resume().on("end", () => {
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
    tracePath: "/v1/traces",
    plain: (port: number) => ({ OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}` }),
    marked: (port: number) => ({
      OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}/${MARKS.path}?token=${MARKS.query}`,
      OTEL_EXPORTER_OTLP_HEADERS: `authorization=Bearer ${MARKS.header}`,
    }),
  },
  {
    name: "Langfuse",
    tracePath: "/api/public/otel/v1/traces",
    // The exporter's own timeout is raised from five seconds to the OTLP
    // exporter's ten in every case. Against a backend that never answers it
    // then gives up at ten seconds, so a process gone inside eight was ended
    // by the deadline; against one that refuses, an exporter left to give up
    // does so 6.5 seconds in at the earliest, well after the deadline (its
    // retries are jittered, and under five seconds the earliest end falls
    // within half a second of the deadline).
    plain: (port: number) => ({
      LANGFUSE_PUBLIC_KEY: "pk-lf-probe",
      LANGFUSE_SECRET_KEY: "sk-lf-probe",
      LANGFUSE_BASE_URL: `http://127.0.0.1:${port}`,
      LANGFUSE_TIMEOUT: "10",
    }),
    marked: (port: number) => ({
      LANGFUSE_PUBLIC_KEY: MARKS.publicKey,
      LANGFUSE_SECRET_KEY: MARKS.secretKey,
      LANGFUSE_BASE_URL: `http://127.0.0.1:${port}/${MARKS.path}?token=${MARKS.query}`,
      LANGFUSE_TIMEOUT: "10",
    }),
  },
];

interface Ended {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  /** From the child's `READY` to its exit. */
  seconds: number;
}

/** Run one ending in a fresh Node process whose environment is `env` and the build's location, nothing else. */
async function end(ending: keyof typeof ENDINGS, env: Record<string, string>): Promise<Ended> {
  const child = spawn(process.execPath, ["--input-type=module", "--eval", ENDINGS[ending]], {
    env: { ...env, PROBE_ENTRY: DIST_ENTRY.href },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let readyAt: number | undefined;
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
    if (readyAt === undefined && stdout.includes("READY\n")) {
      readyAt = performance.now();
      if (ending === "server") child.kill("SIGTERM");
    }
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve) =>
    child.once("close", (exitCode, exitSignal) => resolve([exitCode, exitSignal])),
  );
  return {
    code,
    signal,
    stdout,
    stderr,
    seconds: (performance.now() - (readyAt ?? Number.NEGATIVE_INFINITY)) / 1000,
  };
}

/** Nothing the backend was configured with, and nothing it answered, is in what the process wrote. */
function expectNoValue(ended: Ended, port: number): void {
  for (const written of [ended.stderr, ended.stdout]) {
    for (const mark of Object.values(MARKS)) expect(written).not.toContain(mark);
    expect(written).not.toContain(String(port));
  }
}

describe("the build this file reads", () => {
  it("is there, and the endings are the apps' own statements", () => {
    expect(
      existsSync(fileURLToPath(DIST_ENTRY)),
      "dist/ is missing — run `pnpm --filter @matchwire/observability build`",
    ).toBe(true);
    const app = (file: string) =>
      readFileSync(new URL(`apps/backend/src/${file}`, REPO_ROOT), "utf8");
    const workerStop = app("worker-stop.ts");
    expect(workerStop).toContain(`\n  ${WORKER_FLUSH}\n`);
    expect(workerStop).toContain(`\n  ${WORKER_EXIT}\n}`);
    expect(app("server.ts")).toContain(`stopOnSigterm(server, () => {\n  ${SERVER_ENDING}\n});`);
    expect(app("server-stop.ts")).toContain("    server.close(() => end());\n");
    const web = readFileSync(new URL("apps/web/server.ts", REPO_ROOT), "utf8");
    expect(web).toContain(`\n      ${WORKER_FLUSH}\n`);
    expect(web).toContain(`\n      ${WORKER_EXIT}\n    });`);
  });
});

describe.concurrent.each(BRANCHES)(
  "a process ending with one span buffered — $name branch",
  (branch) => {
    it("ends 0 after the worker's ending when the backend refuses the connection, with the one line", async () => {
      const backend = await refusing();
      try {
        const ended = await end("worker", branch.marked(backend.port));
        expect(ended.stderr).toBe(undelivered("deadline"));
        expect([ended.code, ended.signal]).toEqual([0, null]);
        expect(ended.stdout).toBe("READY\n");
        expectNoValue(ended, backend.port);
      } finally {
        await backend.close();
      }
    });

    it.each(["worker", "server"] as const)(
      "ends 0 within eight seconds after the %s's ending when the backend never answers, with the one line",
      async (ending) => {
        const backend = await silent();
        try {
          const ended = await end(ending, branch.marked(backend.port));
          expect(ended.stderr).toBe(undelivered("deadline"));
          expect([ended.code, ended.signal]).toEqual([0, null]);
          expect(ended.seconds).toBeLessThan(8);
          expect(ended.stdout).toBe("READY\n");
          expectNoValue(ended, backend.port);
        } finally {
          await backend.close();
        }
      },
    );

    it("ends 0 when the backend answers 400: one POST, and the one line names the status and nothing of the answer", async () => {
      const backend = await answering(400);
      try {
        const ended = await end("worker", branch.marked(backend.port));
        expect(ended.stderr).toBe(undelivered("http 400"));
        expect([ended.code, ended.signal]).toEqual([0, null]);
        expect(backend.requests().filter((request) => request.startsWith("POST "))).toHaveLength(1);
        expect(ended.stdout).toBe("READY\n");
        expectNoValue(ended, backend.port);
      } finally {
        await backend.close();
      }
    });

    it("ends 0 by itself after an abandoned export: the exporter's late failure writes nothing more", async () => {
      const backend = await refusing();
      try {
        const ended = await end("unhurried", branch.plain(backend.port));
        expect(ended.stdout).toBe("READY\nOUTCOME abandoned\n");
        expect(ended.stderr).toBe(undelivered("deadline"));
        expect([ended.code, ended.signal]).toEqual([0, null]);
        // It outlived the deadline: what ended it was the exporter giving up.
        expect(ended.seconds).toBeGreaterThan(2.5);
      } finally {
        await backend.close();
      }
    });

    it("delivers to a backend that answers 200: flushed, one POST to the branch's path, nothing on stderr", async () => {
      const backend = await answering(200);
      try {
        const ended = await end("unhurried", branch.plain(backend.port));
        expect(ended.stdout).toBe("READY\nOUTCOME flushed\n");
        expect(ended.stderr).toBe("");
        expect([ended.code, ended.signal]).toEqual([0, null]);
        expect(backend.requests()).toEqual([`POST ${branch.tracePath}`]);
      } finally {
        await backend.close();
      }
    });
  },
);
