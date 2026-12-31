import { once } from "node:events";
import { createServer } from "node:http";
import { type AddressInfo, connect, createServer as createTcpServer, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { startEnvelopeSink, startProbeChild } from "@matchwire/observability/testing";
import { describe, expect, it } from "vitest";

/**
 * What a failed embedding call puts on the backend's events, read off the
 * wire (ADR-0020). A child loads `instrument.mjs` the way the start command in
 * `railway/worker.json` does (`--import`) and calls the real `embedTexts` of
 * `@matchwire/rag`, whose provider is a local stand-in on 127.0.0.1; each
 * failure is wrapped the way the re-index job wraps it and reported through
 * the worker's own two halves, `runJobOnItsOwnScope` and `captureJobError`,
 * loaded from source. One more is wrapped the way a search wraps it and
 * reported by `captureException`.
 *
 * The stand-in answers by the kind the sent text names. Every answer carries
 * a marker in each place a provider can put words: its error message — which
 * quotes a key-shaped string or the text it was sent — its body and a header.
 * None of the markers has a shape the text patterns read, as a resume's
 * prose has none.
 */
const BACKEND_ROOT = fileURLToPath(new URL("..", import.meta.url));
const MARKS = {
  sent: "probe-sent-text-mark",
  key: "sk-probe-key-mark",
  wording: "probe-provider-wording-mark",
  echo: "probe-echo-mark",
  body: "probe-response-body-mark",
  header: "probe-response-header-mark",
};

/** What the stand-in answers per kind, the cause word the wrapper names, and the chain the SDK writes, deepest first. */
const KINDS = {
  k401: {
    word: "provider_401_invalid_api_key",
    chain: ["AI_APICallError"],
    leaks: [MARKS.wording, MARKS.key],
    calls: 1,
  },
  k400: {
    word: "provider_400",
    chain: ["AI_APICallError"],
    leaks: [MARKS.wording, MARKS.echo, MARKS.sent],
    calls: 1,
  },
  k429: {
    word: "provider_429_rate_limit_exceeded",
    chain: ["AI_APICallError", "AI_APICallError", "AI_APICallError", "AI_RetryError"],
    leaks: [MARKS.wording],
    calls: 3,
  },
  k200: {
    word: "degraded_response",
    chain: ["ZodError", "AI_TypeValidationError", "AI_APICallError"],
    leaks: [MARKS.body],
    calls: 1,
  },
  k200text: {
    word: "degraded_response",
    chain: ["SyntaxError", "AI_JSONParseError", "AI_APICallError"],
    leaks: [MARKS.body],
    calls: 1,
  },
  k500: {
    word: "provider_500",
    chain: ["AI_APICallError", "AI_APICallError", "AI_APICallError", "AI_RetryError"],
    leaks: [],
    calls: 3,
  },
} as const;
const ANSWERED = Object.keys(KINDS) as (keyof typeof KINDS)[];
/** The kinds whose markers reach an event when nothing scrubs it. */
const LEAKING = ANSWERED.filter((kind) => KINDS[kind].leaks.length > 0);
/**
 * The chain of a call that reaches no listener: three attempts, each with the
 * connection's own error beneath it — the SDK stops reading at its limit of
 * entries, which leaves the last attempt, written first, without its own.
 */
const UNREACHABLE_CHAIN = [
  ...["AI_APICallError", "Error", "AI_APICallError", "Error", "AI_APICallError"],
  "AI_RetryError",
];

interface ProviderStandIn {
  /** The base URL the SDK is pointed at. */
  baseUrl: string;
  /** The kind named by each call received so far, in order of arrival. */
  calls(): string[];
  close(): Promise<void>;
}

async function startProviderStandIn(): Promise<ProviderStandIn> {
  const calls: string[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.once("end", () => {
      const { input } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { input: string[] };
      const text = input[0] ?? "";
      const kind = /^kind=q?(\w+);/.exec(text)?.[1] ?? "";
      calls.push(kind);
      const headers = {
        "content-type": "application/json",
        "x-probe": MARKS.header,
        "retry-after-ms": "1",
      };
      const refuse = (status: number, code: string | null, message: string) =>
        res.writeHead(status, headers).end(
          JSON.stringify({
            error: { message, type: "invalid_request_error", param: null, code },
          }),
        );
      if (kind === "k401") {
        refuse(
          401,
          "invalid_api_key",
          `${MARKS.wording} Incorrect API key provided: ${MARKS.key}.`,
        );
      } else if (kind === "k400") {
        refuse(400, null, `${MARKS.wording} Invalid input: '${MARKS.echo} ${text}'`);
      } else if (kind === "k429") {
        refuse(429, "rate_limit_exceeded", `${MARKS.wording} Rate limit reached`);
      } else if (kind === "k200") {
        res.writeHead(200, headers).end(`{"${MARKS.body}": true}`);
      } else if (kind === "k200text") {
        res.writeHead(200, headers).end(`${MARKS.body} not json`);
      } else {
        res.writeHead(500, headers).end(`${MARKS.body} plain 500`);
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    calls: () => [...calls],
    close: async () => {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
}

/**
 * A base URL on 127.0.0.1 nothing listens at, held until `close`: a server
 * listens on its port, accepts one connection from this file and stops
 * listening, and the accepted connection keeps the server's binding of the
 * port, so every attempt the SDK makes is refused. Linux gives a bound port to
 * no server that asks for any free port meanwhile; a listener that closes with
 * no connection left frees its port for anyone at once.
 */
async function unreachableBaseUrl(): Promise<{ baseUrl: string; close(): Promise<void> }> {
  const held: Socket[] = [];
  const anchor = createTcpServer((socket) => held.push(socket));
  anchor.listen(0, "127.0.0.1");
  await once(anchor, "listening");
  const { port } = anchor.address() as AddressInfo;
  const accepted = once(anchor, "connection");
  const holder = connect(port, "127.0.0.1");
  await accepted;
  // Stops listening at once; the callback waits for the accepted connection.
  const closed = new Promise<void>((resolve) => anchor.close(() => resolve()));
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: async () => {
      holder.destroy();
      for (const socket of held) socket.destroy();
      await closed;
    },
  };
}

// The child follows `startProbeChild`'s protocol: `PORT=0` once it is ready —
// it listens nowhere — and its work when stdin ends. Every kind fails as a
// job of its own, all in flight together; a kind that starts with `q` fails
// as a search does.
const PROBE = `
import * as Sentry from "@sentry/node";
import {
  embedTexts,
  QueryEmbeddingUnavailableError,
  ReindexEmbeddingUnavailableError,
} from "@matchwire/rag";
import { captureJobError, runJobOnItsOwnScope } from "./src/worker-job-scope.ts";
if (process.env.PROBE_BARE_INIT) Sentry.init({ dsn: process.env.SENTRY_DSN, skipOpenTelemetrySetup: true });
const failJob = async (kind) => {
  const job = { id: "1", task_identifier: "probe_" + kind, attempts: 1, max_attempts: 25 };
  let error;
  await runJobOnItsOwnScope(job, async () => {
    try {
      await embedTexts([process.env.PROBE_SENT.replace("KIND", kind)]);
      error = new Error("the embedding call did not fail");
    } catch (cause) {
      error = new ReindexEmbeddingUnavailableError(cause);
    }
  });
  captureJobError({ job, error });
};
const failSearch = async (kind) => {
  try {
    await embedTexts([process.env.PROBE_SENT.replace("KIND", kind)]);
  } catch (cause) {
    Sentry.captureException(new QueryEmbeddingUnavailableError(cause), { tags: { task: "probe_" + kind } });
  }
};
console.log("PORT=0");
process.stdin.resume().once("end", async () => {
  await Promise.all(
    JSON.parse(process.env.PROBE_KINDS).map((kind) => (kind.startsWith("q") ? failSearch(kind) : failJob(kind))),
  );
  await Sentry.flush(10_000);
  process.exit(0);
});
`;

interface ChainEntry {
  type?: string;
  value?: string;
  stacktrace?: { frames?: unknown[] };
}
interface WireEvent {
  tags?: Record<string, string>;
  exception?: { values?: ChainEntry[] };
}

/** Run one child over `kinds` against `baseUrl`; the wire, whole, and each kind's event. */
async function captureFailures(init: "instrument" | "bare", baseUrl: string, kinds: string[]) {
  const sink = await startEnvelopeSink();
  try {
    const child = await startProbeChild({
      cwd: BACKEND_ROOT,
      nodeArgs: [
        ...(init === "instrument" ? ["--import", "./instrument.mjs"] : []),
        "--import",
        "tsx",
      ],
      script: PROBE,
      env: {
        SENTRY_DSN: sink.dsn,
        OPENAI_API_KEY: MARKS.key,
        OPENAI_BASE_URL: baseUrl,
        PROBE_KINDS: JSON.stringify(kinds),
        PROBE_SENT: `kind=KIND; ${MARKS.sent} Work experience: 10 years in sales`,
        ...(init === "bare" ? { PROBE_BARE_INIT: "1" } : {}),
      },
    });
    await child.finish();
    const events = sink
      .items()
      .filter(({ type }) => type === "event")
      .map(({ payload }) => payload as WireEvent);
    return {
      wire: sink.raw().join("\n"),
      eventOf: (kind: string) => events.filter(({ tags }) => tags?.task === `probe_${kind}`),
    };
  } finally {
    await sink.close();
  }
}

const reindexMessage = (word: string) =>
  `re-index embedding unavailable (${word}) — owner chunks cannot be updated`;

// One child loads the worker's halves through tsx and makes its calls; the
// two retried kinds wait out the stand-in's 1 ms `retry-after-ms`, the
// unreachable one the SDK's own backoff, about six seconds.
const CHILD_BUDGET_MS = 60_000;

describe("instrument.mjs model-call errors", () => {
  it("sends each failed embedding call's chain with its types and stacks, and no text beneath the wrapper's", {
    timeout: CHILD_BUDGET_MS,
  }, async () => {
    const provider = await startProviderStandIn();
    const refusing = await unreachableBaseUrl();
    try {
      const [answered, unreachable] = await Promise.all([
        captureFailures("instrument", provider.baseUrl, [...ANSWERED, "qk401"]),
        captureFailures("instrument", refusing.baseUrl, ["unreachable"]),
      ]);

      // Not vacuous: the stand-in was called, as often as the SDK retries each kind.
      for (const kind of ANSWERED) {
        const calls = provider.calls().filter((called) => called === kind);
        expect(calls, kind).toHaveLength(KINDS[kind].calls + (kind === "k401" ? 1 : 0));
      }
      const expected: [
        kind: string,
        from: typeof answered,
        chain: readonly string[],
        top: string,
      ][] = [
        ...ANSWERED.map(
          (kind) =>
            [
              kind,
              answered,
              [...KINDS[kind].chain, "ReindexEmbeddingUnavailableError"],
              reindexMessage(KINDS[kind].word),
            ] as [string, typeof answered, string[], string],
        ),
        [
          "unreachable",
          unreachable,
          [...UNREACHABLE_CHAIN, "ReindexEmbeddingUnavailableError"],
          reindexMessage("provider_unreachable"),
        ],
        [
          "qk401",
          answered,
          ["AI_APICallError", "QueryEmbeddingUnavailableError"],
          "query embedding unavailable (provider_401_invalid_api_key) — free-word search cannot run",
        ],
      ];
      for (const [kind, from, chain, top] of expected) {
        const events = from.eventOf(kind);
        expect(events, kind).toHaveLength(1);
        const values = events[0]?.exception?.values ?? [];
        expect(
          values.map(({ type }) => type),
          kind,
        ).toEqual(chain);
        // The wrapper's own sentence, whole; the marker in place of every text beneath it.
        expect(
          values.map(({ value }) => value),
          kind,
        ).toEqual([...chain.slice(1).map(() => "[REDACTED]"), top]);
        // The stack stays where the SDK's errors and the wrapper have one (a
        // schema library's error beneath them is raised without).
        for (const { type, stacktrace } of values) {
          if (type?.startsWith("AI_") || type === chain.at(-1)) {
            expect(stacktrace?.frames?.length, `${kind}: ${type}`).toBeGreaterThan(0);
          }
        }
      }
      for (const mark of Object.values(MARKS)) {
        expect(answered.wire).not.toContain(mark);
        expect(unreachable.wire).not.toContain(mark);
      }
    } finally {
      await Promise.all([provider.close(), refusing.close()]);
    }
  });

  // Sensitivity control: the same calls under an init with no scrubber. If
  // this goes red, the SDK no longer writes these texts — or the stand-in no
  // longer makes the provider's errors — and the test above may be looking at
  // nothing.
  it("control: a bare init sends the provider's wording, the quoted key, the sent text and the answer's body", {
    timeout: CHILD_BUDGET_MS,
  }, async () => {
    const provider = await startProviderStandIn();
    try {
      const { eventOf } = await captureFailures("bare", provider.baseUrl, LEAKING);

      for (const kind of LEAKING) {
        const events = eventOf(kind);
        expect(events, kind).toHaveLength(1);
        const values = events[0]?.exception?.values ?? [];
        expect(
          values.map(({ type }) => type),
          kind,
        ).toEqual([...KINDS[kind].chain, "ReindexEmbeddingUnavailableError"]);
        const beneath = JSON.stringify(values.slice(0, -1).map(({ value }) => value));
        for (const mark of KINDS[kind].leaks) expect(beneath, `${kind}: ${mark}`).toContain(mark);
      }
    } finally {
      await provider.close();
    }
  });
});
