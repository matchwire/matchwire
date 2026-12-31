import { fileURLToPath } from "node:url";
import { PROVIDER_REFUSAL_MESSAGE } from "@matchwire/observability/provider-failure";
import { startEnvelopeSink, startProbeChild } from "@matchwire/observability/testing";
import { describe, expect, it } from "vitest";

/**
 * What a model call the provider refused puts on the backend's wire to the
 * error tracker (ADR-0168). A child loads `instrument.mjs` the way the `CMD`
 * of `apps/backend/Dockerfile` and the start command in `railway/worker.json`
 * do (`--import`) and reports refusals the way
 * `modelFor`'s wrapper in `@matchwire/agent` does — the wrapper's own calls
 * are read off a provider stand-in by the web server's test of the same
 * name; this one reads the backend's listener.
 */
const BACKEND_ROOT = fileURLToPath(new URL("..", import.meta.url));
const MARK = "probe-provider-wording-mark";

const PROBE = `
import { reportProviderRefusal } from "@matchwire/observability/provider-failure";
import * as Sentry from "@sentry/node";
console.log("PORT=0");
process.stdin.resume().once("end", async () => {
  reportProviderRefusal("provider_401", "reasoning");
  reportProviderRefusal("provider_401", "fast");
  reportProviderRefusal("provider_400", "fast");
  reportProviderRefusal(process.env.PROBE_MARK, "reasoning");
  reportProviderRefusal("provider_403", process.env.PROBE_MARK);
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
  const sink = await startEnvelopeSink();
  try {
    const child = await startProbeChild({
      cwd: BACKEND_ROOT,
      nodeArgs: ["--import", "./instrument.mjs"],
      script: PROBE,
      env: { SENTRY_DSN: sink.dsn, PROBE_MARK: MARK },
    });
    await child.finish();
    return { items: sink.items(), wire: sink.raw().join("\n") };
  } finally {
    await sink.close();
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

describe("instrument.mjs refused model calls", () => {
  it("sends one event per word with the word, the role and the held-back count", () => {
    const { items, wire } = REFUSALS();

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
    ).toEqual(
      [
        ["provider_401", "reasoning"],
        ["provider_400", "fast"],
      ].map(([word, role]) => ({
        message: PROVIDER_REFUSAL_MESSAGE,
        level: "error",
        word,
        role,
        refusal: { suppressed: 0 },
      })),
    );
    expect(wire).not.toContain(MARK);
  });
});
