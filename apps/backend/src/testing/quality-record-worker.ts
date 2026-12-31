// A bare process that seeds through the core's fire points (`createPartyWorld`
// → `seedPartyFixture` → `publishJobPosting`): their default channel list reads
// the booted edition (`defaultChannels()`), which hard-errors in a
// process that never decided one. Decide it first, the way quality-backend.ts
// does for the server it owns.
import "./edition-setup";
import { buildTemplateDatabase, dropTestDatabases } from "@matchwire/db/testing";
import { createPartyWorld } from "./quality-party-world";
import { readEvidence, evidenceMetadata } from "./quality-admission";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolve, join, isAbsolute } from "node:path";
import { mkdirSync } from "node:fs";
import { replayQualityRecord } from "./quality-record-runtime";

// This process owns the template and replay. The CLI owns its process lifetime
// and sweeps its unique namespace in a separate process after it has exited.
if (!/^qr[a-f0-9]{12}$/.test(process.env.MW_TEST_DB_KEY ?? "")) process.exit(1);
process.once("disconnect", () => process.exit(1));
const abort = new AbortController();
process.once("SIGTERM", () => abort.abort());
if (process.argv[2] === "cleanup") {
  try {
    await dropTestDatabases();
    process.exit(0);
  } catch {
    process.exit(1);
  }
} else {
  if (process.env.MW_QUALITY_REPLAY_TEMP) process.send?.({ ready: "parent-browser-v1" });
  process.once("message", async (input: unknown) => {
    try {
      if (
        !input ||
        typeof input !== "object" ||
        !("record" in input) ||
        !("executionSha" in input) ||
        typeof input.executionSha !== "string"
      )
        throw new Error("invalid worker input");
      const record = readEvidence(input.record);
      const executionSha = input.executionSha;
      await buildTemplateDatabase();
      if (record.schemaVersion !== 2) {
        const temporary = process.env.MW_QUALITY_REPLAY_TEMP;
        if (!temporary || !isAbsolute(temporary)) throw new Error("missing replay directory");
        const budgetMs = "budgetMs" in input ? input.budgetMs : undefined;
        if (
          typeof budgetMs !== "number" ||
          !Number.isInteger(budgetMs) ||
          budgetMs < 1 ||
          budgetMs > 1800000
        )
          throw new Error("invalid replay budget");
        const root = resolve(fileURLToPath(new URL("../../../..", import.meta.url)));
        const entry =
          record.schemaVersion === "ui-1" ? "quality-ui-run.ts" : "quality-mixed-run.ts";
        const runtime = await import(pathToFileURL(join(root, "apps/web-e2e/helpers", entry)).href);
        const metadata = evidenceMetadata(record);
        const store = join(temporary, "store");
        mkdirSync(store, { recursive: true });
        const options = {
          ...metadata,
          trialId: metadata.occurrence,
          seed: metadata.fixture.seed,
          executionSha,
          temporary,
          store,
          deadline: Date.now() + budgetMs,
          signal: abort.signal,
          parentOwnsProcessGroup: true,
          browserEndpoint: (launch: {
            proxy: { server: string; bypass: string };
            timeout: number;
          }) =>
            new Promise<string>((resolve, reject) => {
              const owned = (message: unknown) => {
                if (message && typeof message === "object" && "browserError" in message) {
                  process.removeListener("message", owned);
                  reject(new Error("browser-acquisition-failed"));
                  return;
                }
                if (
                  message &&
                  typeof message === "object" &&
                  "browserEndpoint" in message &&
                  typeof message.browserEndpoint === "string"
                ) {
                  process.removeListener("message", owned);
                  resolve(message.browserEndpoint);
                }
              };
              process.on("message", owned);
              process.send?.({ launchBrowser: launch }, (error) => {
                if (error) {
                  process.removeListener("message", owned);
                  reject(error);
                }
              });
            }),
        };
        const value: unknown =
          record.schemaVersion === "ui-1"
            ? await runtime.replayUiTrial(record, options)
            : await runtime.replayMixedTrial(record, options);
        let result: unknown = value;
        if (record.schemaVersion === "mixed-1") {
          const replayed = readEvidence(value);
          if (replayed.schemaVersion !== "mixed-1") throw new Error("replay-family-mismatch");
          result = { record: replayed, cleanup: replayed.cleanup };
        }
        if (!result || typeof result !== "object" || !("record" in result))
          throw new Error("missing replay record");
        readEvidence(result.record);
        process.send?.({ result }, () => process.exit(0));
        return;
      }
      const result = await replayQualityRecord(record, {
        executionSha,
        checkpoint: (safe) =>
          new Promise<void>((resolve, reject) => {
            const acknowledged = (message: unknown) => {
              process.removeListener("message", acknowledged);
              if (
                message &&
                typeof message === "object" &&
                "saved" in message &&
                message.saved === true
              )
                resolve();
              else reject(new Error("checkpoint unavailable"));
            };
            process.once("message", acknowledged);
            process.send?.({ checkpoint: safe }, (error) => {
              if (error) {
                process.removeListener("message", acknowledged);
                reject(error);
              }
            });
          }),
        createWorld: async (source) => {
          const world = await createPartyWorld({
            sourceSha: source.sourceSha,
            executionSha,
            seed: source.fixture.seed,
            variant: source.fixture.variant,
            signal: abort.signal,
            parentOwnsProcessGroup: true,
          });
          process.send?.({ backendPid: world.owner.diagnostics().pid });
          return world;
        },
      });
      process.send?.({ result }, () => process.exit(0));
    } catch {
      process.exit(1);
    }
  });
}
