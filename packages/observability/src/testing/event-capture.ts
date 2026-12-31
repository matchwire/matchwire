/**
 * Test support for asserting what an error-monitoring SDK would put on the
 * wire, shipped as the `@matchwire/observability/testing` subpath: a local
 * envelope sink, a peer for outbound calls, and a child process started with
 * the Node flags a test passes — an app's instrument file the way production
 * loads it (`--import`), or browser package resolution. Nothing here
 * leaves the machine — the DSN a sink hands out and a peer's origin both point
 * at their own 127.0.0.1 port, and the sink's second DSN names a made-up host
 * that only a child under the `local-names` preamble reaches, at that port.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

/**
 * The preamble that makes the built scrubber throw on a marked input, for
 * `startProbeChild`'s `nodeArgs` as `--import`, placed before the init under
 * test; the child's `PROBE_SCRUB_THROW_MARK` holds the mark. The build puts it
 * beside this module (`throwing-scrub.ts`).
 */
export const THROWING_SCRUB_PREAMBLE = fileURLToPath(
  new URL("./throwing-scrub.js", import.meta.url),
);

/**
 * The preamble that registers, in the OpenTelemetry API, a tracer provider
 * carrying this package's export processor — what `startObservability()` does
 * not do — for `startProbeChild`'s `nodeArgs` as `--import`, placed before the
 * init under test. It is the control beside a test that reads the trace
 * backend's wire: under it, the spans every library starts on the API's
 * tracer are exported too. The build puts it beside this module
 * (`global-export.ts`).
 */
export const GLOBAL_EXPORT_PREAMBLE = fileURLToPath(new URL("./global-export.js", import.meta.url));

export { GLOBAL_EXPORT_FLUSH } from "./global-export-flush";

/**
 * The preamble that resolves every host name under `.test` to 127.0.0.1
 * inside the child, asking no resolver, for `startProbeChild`'s `nodeArgs` as
 * `--import`, placed before the init under test — what `EnvelopeSink.orgDsn`
 * needs to arrive. The build puts it beside this module (`local-names.ts`).
 */
export const LOCAL_NAMES_PREAMBLE = fileURLToPath(new URL("./local-names.js", import.meta.url));

/** The organisation id in the host of `EnvelopeSink.orgDsn`: made up, and plainly so. */
export const PROBE_ORG_ID = "1234567";

export interface EnvelopeItem {
  type: string;
  payload: unknown;
}

/** One envelope as it arrived: its header line, parsed, and its items. */
export interface ReceivedEnvelope {
  header: Record<string, unknown>;
  items: EnvelopeItem[];
}

/** The envelope's header — its first line — parsed; the trace record a header may carry is read from here. */
export function parseEnvelopeHeader(text: string): Record<string, unknown> {
  const [line] = text.split("\n");
  return JSON.parse(line || "{}") as Record<string, unknown>;
}

/** Split one envelope into its items; the envelope header line is skipped. */
export function parseEnvelope(text: string): EnvelopeItem[] {
  const lines = text.split("\n").filter((line) => line !== "");
  const items: EnvelopeItem[] = [];
  for (let i = 1; i + 1 < lines.length; i += 2) {
    const { type } = JSON.parse(lines[i] as string) as { type: string };
    items.push({ type, payload: JSON.parse(lines[i + 1] as string) });
  }
  return items;
}

export interface EnvelopeSink {
  dsn: string;
  /**
   * The same sink under a host that carries an organisation id in its first
   * label (`PROBE_ORG_ID`), the shape the SDK reads one from. The name is made
   * up and resolves nowhere: a child reaches the sink through it only under
   * `LOCAL_NAMES_PREAMBLE`.
   */
  orgDsn: string;
  /** Every envelope received so far, decompressed — the text assertions scan. */
  raw(): string[];
  items(): EnvelopeItem[];
  /** Every envelope received so far, each with its header beside its items. */
  envelopes(): ReceivedEnvelope[];
  close(): Promise<void>;
}

export async function startEnvelopeSink(): Promise<EnvelopeSink> {
  const received: string[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const gzipped = req.headers["content-encoding"] === "gzip";
      received.push((gzipped ? gunzipSync(body) : body).toString("utf8"));
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  return {
    dsn: `http://probe@127.0.0.1:${port}/1`,
    orgDsn: `http://probe@o${PROBE_ORG_ID}.ingest.sentry.test:${port}/1`,
    raw: () => [...received],
    items: () => received.flatMap(parseEnvelope),
    envelopes: () =>
      received.map((text) => ({ header: parseEnvelopeHeader(text), items: parseEnvelope(text) })),
    close: async () => {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
}

/**
 * One request as the peer received it: the caller's port — two requests with
 * the same number came over one connection — the method, the path with its
 * query, a copy of the headers, and the body — decompressed when it came
 * gzipped, and read one character per byte, so a marker scan sees a protobuf
 * body's strings as it sees a JSON body's.
 */
export interface ReceivedRequest {
  connection: number;
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
}

export interface ProbePeer {
  /** `http://127.0.0.1:<port>` — a server of its own, so the sink never reads a probe's call as an envelope. */
  origin: string;
  /** Every request received so far, in order of arrival — what a probe's outbound calls carried. */
  received(): ReceivedRequest[];
  close(): Promise<void>;
}

/**
 * A local server that answers every request 200 — somewhere for a probe's
 * outbound calls to go — except one that names, in an `x-probe-redirect`
 * header, a path of the peer to send the caller on to: that one is answered
 * 302 with the absolute URL of that path in `location`, for a probe that
 * follows a redirect by hand. It records every request it receives, body
 * included, so a test can read what the caller put on each call — and can
 * stand in for a trace backend, whose exporter posts to it.
 */
export async function startProbePeer(): Promise<ProbePeer> {
  let origin = "";
  const received: ReceivedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.once("end", () => {
      const sent = Buffer.concat(chunks);
      const gzipped = req.headers["content-encoding"] === "gzip";
      received.push({
        connection: req.socket.remotePort ?? 0,
        method: req.method ?? "",
        path: req.url ?? "",
        headers: { ...req.headers },
        body: (gzipped ? gunzipSync(sent) : sent).toString("latin1"),
      });
      const redirect = req.headers["x-probe-redirect"];
      if (typeof redirect === "string") res.writeHead(302, { location: `${origin}${redirect}` });
      res.end(typeof redirect === "string" ? undefined : "ok");
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  origin = `http://127.0.0.1:${port}`;
  return {
    origin,
    received: () => received.map((request) => ({ ...request, headers: { ...request.headers } })),
    close: async () => {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
}

export interface ProbeChild {
  /** The port the child's own server listens on. */
  port: number;
  /** Tell the child to flush and exit; resolves once it has. */
  finish(): Promise<void>;
}

/**
 * Run `script` (ES module source) in a fresh Node process. The child's
 * environment is exactly `env` — nothing is inherited. Protocol: the script
 * prints the line `PORT=<n>`, newline-terminated, once its server listens (a
 * number still being written is not read), and flushes and exits 0 when its
 * stdin ends — which also happens if this process dies, so no child outlives
 * the test run.
 */
export async function startProbeChild(options: {
  cwd: string;
  nodeArgs?: string[];
  script: string;
  env: Record<string, string>;
}): Promise<ProbeChild> {
  const child = spawn(
    process.execPath,
    [...(options.nodeArgs ?? []), "--input-type=module", "-e", options.script],
    { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] },
  );
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const exited = once(child, "exit").then(([code]) => {
    if (code !== 0) throw new Error(`probe child exited with ${String(code)}: ${stderr}`);
  });
  const port = await Promise.race([
    new Promise<number>((resolve) => {
      let stdout = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
        const match = /^PORT=(\d+)\n/m.exec(stdout);
        if (match) resolve(Number(match[1]));
      });
    }),
    exited.then(() => {
      throw new Error(`probe child exited before listening: ${stderr}`);
    }),
  ]);
  return {
    port,
    finish: async () => {
      child.stdin.end();
      await exited;
    },
  };
}

/** Who makes a call in `captureFetchCallers`, and the HTTP method that tells its record from the others'. */
export const FETCH_CALLERS = { a: "PUT", b: "PATCH", c: "DELETE", outside: "POST" } as const;
export type FetchCaller = keyof typeof FETCH_CALLERS;

// Request a calls the peer through fetch — opening the connection — and stays
// in flight; b calls once a's response has been read to its end, so the pool
// hands it a's connection, and raises; then a raises. c arrives after both
// have ended, and the last call is made outside any request. A path is cut
// from every record, so each caller has a method of its own.
const fetchCallersProbe = (sdk: string, init: string) => `
import { createServer } from "node:http";
import * as Sentry from ${JSON.stringify(sdk)};
${init}
const methods = ${JSON.stringify(FETCH_CALLERS)};
const call = async (who) => {
  await (await fetch(process.env.PROBE_PEER + "/peer/probe-fetch-path", { method: methods[who] })).text();
  await new Promise((done) => setImmediate(done));
};
const raise = (who) => Sentry.captureException(new Error("raised in " + who));
const called = { a: Promise.withResolvers(), b: Promise.withResolvers() };
const server = createServer(async (req, res) => {
  const who = req.url.slice(1);
  if (who === "b") await called.a.promise;
  await call(who);
  called[who]?.resolve();
  if (who === "a") await called.b.promise;
  raise(who);
  res.end("ok");
});
server.listen(0, "127.0.0.1", () => console.log("PORT=" + server.address().port));
process.stdin.resume().once("end", async () => {
  await call("outside");
  raise("outside");
  await Sentry.flush(10_000);
  process.exit(0);
});
`;

/** One record of a call to the peer, as an event carries it. */
export interface FetchRecord {
  url: string;
  method: string | undefined;
}

interface FetchCallersEvent {
  breadcrumbs?: { data?: { url?: unknown; "http.method"?: string } }[];
  exception?: { values?: { value?: string }[] };
}

/**
 * Which event carries the record of whose `fetch` call, off the wire. A child
 * importing `sdk` — after `nodeArgs`, and after `init` (module source, for a
 * control that inits by itself) — serves three requests and makes one call
 * outside any; each calls one peer once, with its own method, and raises one
 * error. Returns the peer's origin, the connection each call arrived on, and
 * per caller the records on its event that name the peer.
 */
export async function captureFetchCallers(options: {
  cwd: string;
  nodeArgs?: string[];
  sdk: string;
  init?: string;
}): Promise<{
  origin: string;
  connections: Record<string, number>;
  records: Record<FetchCaller, FetchRecord[] | undefined>;
}> {
  const sink = await startEnvelopeSink();
  const peer = await startProbePeer();
  try {
    const child = await startProbeChild({
      cwd: options.cwd,
      nodeArgs: options.nodeArgs,
      script: fetchCallersProbe(options.sdk, options.init ?? ""),
      env: { SENTRY_DSN: sink.dsn, PROBE_PEER: peer.origin },
    });
    const origin = `http://127.0.0.1:${child.port}`;
    try {
      await Promise.all([fetch(`${origin}/a`), fetch(`${origin}/b`)]);
      await fetch(`${origin}/c`);
    } finally {
      await child.finish();
    }
    const events = sink
      .items()
      .filter(({ type }) => type === "event")
      .map(({ payload }) => payload as FetchCallersEvent);
    const recordsOf = (who: FetchCaller) =>
      events
        .find(({ exception }) => exception?.values?.[0]?.value === `raised in ${who}`)
        ?.breadcrumbs?.flatMap(({ data }) =>
          typeof data?.url === "string" && data.url.startsWith(peer.origin)
            ? [{ url: data.url, method: data["http.method"] }]
            : [],
        );
    return {
      origin: peer.origin,
      connections: Object.fromEntries(
        peer.received().map(({ method, connection }) => [method, connection]),
      ),
      records: {
        a: recordsOf("a"),
        b: recordsOf("b"),
        c: recordsOf("c"),
        outside: recordsOf("outside"),
      },
    };
  } finally {
    await peer.close();
    await sink.close();
  }
}
