import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { loadJson } from "@matchwire/evals/quality-storage";
import { ghDownload, sourceSchema } from "@matchwire/evals/quality-artifacts";
import { admitCollected, admitLocal } from "./quality-admission";
import { loadDiagnosis } from "./quality-diagnosis";
import { diagnoseRevisions } from "./quality-revisions";
const { values } = parseArgs({
  options: {
    record: { type: "string" },
    receipt: { type: "string" },
    store: { type: "string" },
    existing: { type: "string" },
    "budget-ms": { type: "string" },
  },
});
if (!values.store || Number(!!values.record) + Number(!!values.receipt) !== 1)
  throw new Error(
    "quality:diagnose --record <v2 JSON> | --receipt <producer receipt> --store <owned directory> [--existing <diagnosis>] [--budget-ms <1..1800000>]",
  );
const directory = resolve(values.store);
const abort = new AbortController();
const stop = () => abort.abort();
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
try {
  const admission = values.record
    ? admitLocal(resolve(values.record))
    : admitCollected(
        (endpoint) =>
          JSON.parse(
            execFileSync("gh", ["api", "--method", "GET", endpoint], {
              timeout: 30_000,
              maxBuffer: 8 * 1024 * 1024,
            }).toString(),
          ),
        ghDownload,
        z
          .strictObject({
            id: z.number().int().positive().safe(),
            digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
            source: sourceSchema,
            kind: z.literal("quality-evidence"),
          })
          .parse(loadJson(resolve(values.receipt ?? ""))),
        directory,
      );
  const result = await diagnoseRevisions(admission, {
    directory,
    repository: fileURLToPath(new URL("../../../../", import.meta.url)),
    databaseUrl: process.env.DATABASE_URL ?? "",
    signal: abort.signal,
    budgetMs: Number(values["budget-ms"] ?? 1_800_000),
    existing: values.existing ? loadDiagnosis(resolve(values.existing)) : undefined,
  });
  console.log(JSON.stringify(result));
  process.exitCode = result.diagnosis.pending === "none" ? 0 : 1;
} catch {
  console.log(JSON.stringify({ classification: "invalid_input" }));
  process.exitCode = 1;
} finally {
  process.removeListener("SIGTERM", stop);
  process.removeListener("SIGINT", stop);
}
