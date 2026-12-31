// MW_TEST_DB_KEY is minted by the supervisor before this process imports the harness.
import { campaignConfig, checkpoint, initialRecord } from "./quality-stateful-record";
import { runCampaign } from "./quality-stateful";
import fc from "fast-check";

const controller = new AbortController();
process.once("SIGTERM", () => controller.abort());
process.once("SIGINT", () => controller.abort());
process.once(
  "message",
  async (message: {
    request: { config: unknown; executionSha: string; output: string; replay?: unknown };
    cleanup: boolean;
  }) => {
    let code = 1;
    try {
      const { request, cleanup } = message;
      // Only a supervisor-created namespace is accepted; there is no arbitrary-name cleanup argument.
      if (!/^qs[a-f0-9]{12}$/.test(process.env.MW_TEST_DB_KEY ?? "")) throw new Error("namespace");
      const { buildTemplateDatabase, dropTestDatabases } = await import("@matchwire/db/testing");
      if (cleanup) {
        await dropTestDatabases();
        code = 0;
      } else {
        const config = campaignConfig.parse(request.config);
        const started = performance.now();
        const record = initialRecord(config, request.executionSha, fc.__version);
        checkpoint(request.output, record);
        try {
          await buildTemplateDatabase();
          const { createQualityWorld } = await import("./quality-world");
          const elapsed = performance.now() - started;
          if (controller.signal.aborted || elapsed >= config.timeoutMs) {
            record.termination = controller.signal.aborted ? "interrupted" : "budget_exhausted";
            record.elapsedMs = elapsed;
            checkpoint(request.output, record);
          } else {
            await runCampaign(config, {
              executionSha: request.executionSha,
              createWorld: createQualityWorld,
              replay: request.replay,
              signal: controller.signal,
              // Include initialization in the campaign clock, preserving the requested configuration.
              elapsedBeforeMs: elapsed,
              checkpoint: (result) => checkpoint(request.output, result),
            });
          }
          code = 0; // A classified campaign failure is a successful worker delivery.
        } catch {
          record.termination = "environment_error";
          checkpoint(request.output, record);
        }
      }
    } catch {
      /* Raw exceptions never cross IPC or stderr. */
    }
    process.exit(code);
  },
);
