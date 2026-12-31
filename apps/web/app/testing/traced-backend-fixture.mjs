// The child program of instrument.server.release.test.ts's "with a trace backend
// beside the DSN" block, run under `--import ./instrument.server.mjs`. Two
// requests overlap — each handler waits for the other to arrive, sets a tag
// and writes a log line of its own, and the one named slow raises last. Every
// other request makes one call to the peer, runs one statement through the
// application's database client, makes one AI SDK call over a mock model with
// `telemetrySettings()`, and records one lane latency.
//
// A plain .mjs file, not a string in the test: the child really imports the
// AI SDK, and the test only names this file. What the test chooses arrives in
// the environment: PROBE_PEER, PROBE_CALL (the path and query of the call),
// PROBE_PROMPT, PROBE_FUNCTION (the function id's prefix) and PROBE_FLUSH (the
// registered symbol a control preamble leaves its flush under).
//
// node:http comes in through require, the way express loads it under the
// app's server: the SDK instruments a require as it happens.
import { createRequire } from "node:module";
import { getDb } from "@matchwire/db";
import { shutdownObservability, telemetrySettings } from "@matchwire/observability";
import { recordLaneLatency } from "@matchwire/observability/lane-latency";
import * as Sentry from "@sentry/react-router";
import { generateText } from "ai";
import { MockLanguageModelV3 } from "ai/test";

const { createServer } = createRequire(import.meta.url)("node:http");
const { PROBE_PEER, PROBE_CALL, PROBE_PROMPT, PROBE_FUNCTION, PROBE_FLUSH } = process.env;
const model = new MockLanguageModelV3({
  doGenerate: async () => ({
    content: [{ type: "text", text: "probe" }],
    finishReason: { unified: "stop", raw: "stop" },
    usage: {
      inputTokens: { total: 3, noCache: 3, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 5, text: 5, reasoning: 0 },
    },
    warnings: [],
  }),
});
const arrived = { slow: Promise.withResolvers(), fast: Promise.withResolvers() };
const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://probe");
  if (url.pathname.endsWith("-request")) {
    const who = url.pathname.includes("slow") ? "slow" : "fast";
    Sentry.getIsolationScope().setTag("who", who);
    console.log(`probe-crumb-${who}`);
    arrived[who].resolve();
    await arrived[who === "slow" ? "fast" : "slow"].promise;
    if (who === "slow") {
      await new Promise((done) => setImmediate(done));
      Sentry.captureException(new Error("raised in slow"));
    }
    res.end("ok");
    return;
  }
  // Read to its end: the SDK ends the call's span only then.
  await (await fetch(PROBE_PEER + PROBE_CALL)).text();
  await getDb()
    .query.persons.findFirst({ where: (person, { eq }) => eq(person.name, "probe") })
    .catch(() => {});
  await generateText({
    model,
    prompt: PROBE_PROMPT,
    experimental_telemetry: telemetrySettings(`${PROBE_FUNCTION}-${url.searchParams.get("fn")}`, {
      probeKey: "probe",
    }),
  });
  recordLaneLatency("slot_proposal_to_response", {
    eventAt: new Date(Date.now() - 1234),
    outcomeAt: new Date(),
  });
  res.end("ok");
});
server.listen(0, "127.0.0.1", () => console.log(`PORT=${server.address().port}`));
process.stdin.resume().once("end", async () => {
  await Sentry.flush(10_000);
  await globalThis[Symbol.for(PROBE_FLUSH)]?.();
  await shutdownObservability();
  process.exit(0);
});
