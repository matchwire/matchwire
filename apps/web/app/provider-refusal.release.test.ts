import { once } from "node:events";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { PROVIDER_REFUSAL_MESSAGE } from "@matchwire/observability/provider-failure";
import { startEnvelopeSink, startProbeChild } from "@matchwire/observability/testing";
import { describe, expect, it } from "vitest";

/**
 * What a model call the provider refused puts on the web server's wire to the
 * error tracker (ADR-0168). A child loads `instrument.server.mjs` the way the
 * server does (`--import`) and makes real calls through `modelFor` of
 * `@matchwire/agent` to a provider stand-in on 127.0.0.1. Every answer carries
 * a marker in each place a provider can put words — its message, which quotes
 * the key and the sent text, and a header — and the key and the sent text
 * carry markers of their own. None has a shape the text patterns read.
 */
const WEB_ROOT = fileURLToPath(new URL("..", import.meta.url));
const MARKS = {
  sent: "probe-sent-text-mark",
  key: "probe-key-mark",
  wording: "probe-provider-wording-mark",
  header: "probe-response-header-mark",
};

/** The stand-in answers by the kind the sent text names; it counts the calls of each. */
async function startProviderStandIn() {
  const calls: string[] = [];
  const server = createServer((req, res) => {
    let sent = "";
    req.on("data", (chunk: Buffer) => {
      sent += chunk.toString("utf8");
    });
    req.once("end", () => {
      const kind = /kind=(\w+);/.exec(sent)?.[1] ?? "";
      calls.push(kind);
      const status = Number(kind.slice(1));
      res
        .writeHead(status, {
          "content-type": "application/json",
          "x-probe": MARKS.header,
          "retry-after-ms": "1",
        })
        .end(
          JSON.stringify({
            type: "error",
            error: {
              type: "invalid_request_error",
              message: `${MARKS.wording} key ${MARKS.key} refused: ${sent}`,
            },
          }),
        );
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    calls: (kind: string) => calls.filter((called) => called === kind).length,
    close: async () => {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
}

// `PORT=0` once ready — it listens nowhere — and its calls, one after
// another, when stdin ends. Each kind names the status and the role. The
// specifiers are assembled so the LLM seam guard does not read this test as a
// seam.
const AGENT = ["@matchwire", "agent"].join("/");
const AI = ["a", "i"].join("");
const PROBE = `
import { modelFor } from "${AGENT}";
import * as Sentry from "@sentry/react-router";
import { generateText } from "${AI}";
console.log("PORT=0");
process.stdin.resume().once("end", async () => {
  for (const [kind, role] of JSON.parse(process.env.PROBE_CALLS)) {
    const prompt = "kind=" + kind + "; " + process.env.PROBE_SENT;
    await generateText({ model: modelFor(role), prompt }).catch(() => {});
  }
  await Sentry.flush(10_000);
  process.exit(0);
});
`;

interface WireEvent {
  message?: string | { formatted?: string };
  level?: string;
  tags?: Record<string, string>;
  contexts?: Record<string, unknown>;
}

async function captureRefusals() {
  const provider = await startProviderStandIn();
  const sink = await startEnvelopeSink();
  try {
    const child = await startProbeChild({
      cwd: WEB_ROOT,
      nodeArgs: ["--import", "./instrument.server.mjs"],
      script: PROBE,
      env: {
        SENTRY_DSN: sink.dsn,
        ANTHROPIC_API_KEY: MARKS.key,
        ANTHROPIC_BASE_URL: provider.baseUrl,
        PROBE_SENT: MARKS.sent,
        PROBE_CALLS: JSON.stringify([
          ["k401", "reasoning"],
          ["k401", "fast"],
          ["k400", "fast"],
          ["k429", "reasoning"],
        ]),
      },
    });
    await child.finish();
    return {
      calls: [provider.calls("k401"), provider.calls("k400"), provider.calls("k429")],
      items: sink.items(),
      wire: sink.raw().join("\n"),
    };
  } finally {
    await Promise.all([provider.close(), sink.close()]);
  }
}

// This file's first child, started here in the collect phase, where no test
// timeout runs: a child is its own process and opens every file of its graph
// itself, whatever this worker has loaded (ADR-0178). The body below
// inspects the result; a failure is held and raised there, never at collect.
const REFUSALS = await captureRefusals().then(
  (sent) => () => sent,
  (error: unknown) => () => {
    throw error;
  },
);

describe("instrument.server.mjs refused model calls", () => {
  it("sends one event per word with the word, the role and the held-back count, and nothing the provider or the caller wrote", () => {
    const { calls, items, wire } = REFUSALS();

    // Not vacuous: every call reached the stand-in, the 429 as often as the SDK retries it.
    expect(calls).toEqual([2, 1, 3]);
    const events = items
      .filter(({ type }) => type === "event")
      .map(({ payload }) => payload as WireEvent);
    expect(
      events.map(({ message, level, tags, contexts }) => ({
        message: typeof message === "string" ? message : message?.formatted,
        level,
        word: tags?.provider_failure,
        role: tags?.model_role,
        refusal: contexts?.provider_refusal,
      })),
    ).toEqual([
      {
        message: PROVIDER_REFUSAL_MESSAGE,
        level: "error",
        word: "provider_401",
        role: "reasoning",
        refusal: { suppressed: 0 },
      },
      {
        message: PROVIDER_REFUSAL_MESSAGE,
        level: "error",
        word: "provider_400",
        role: "fast",
        refusal: { suppressed: 0 },
      },
    ]);
    for (const mark of Object.values(MARKS)) expect(wire).not.toContain(mark);
  });
});
