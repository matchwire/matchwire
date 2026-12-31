// A second `--import` for production-exit.integration.test.ts, loaded after
// `./instrument.server.mjs` and ahead of `server.ts`: the real server has no
// request that ends an LLM span without a model behind it, so the test ends
// one from outside. On SIGUSR2 this ends one span on the tracer every AI SDK
// call uses — named by PROBE_SPAN_NAME — and then says so on stdout, the line
// the test waits for before it does anything that depends on the span.
//
// A plain .mjs file: the child resolves `@matchwire/observability` from this
// directory, the copy `instrument.server.mjs` started.
import { telemetrySettings } from "@matchwire/observability";

const { PROBE_SPAN_NAME } = process.env;
process.on("SIGUSR2", () => {
  telemetrySettings("probe").tracer.startSpan(PROBE_SPAN_NAME).end();
  console.log("[probe] span ended");
});
