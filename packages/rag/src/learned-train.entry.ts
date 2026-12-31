import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { closeDb, getDb } from "@matchwire/db";
import { ARTIFACT_ID_PATTERN, MATCH_ATTRIBUTION_WINDOW_DAYS } from "./learned";
import { buildTrainingDataset, readCaptureWindow, trainLearnedArtifact } from "./learned-train";

/**
 * Operator CLI: `pnpm --filter @matchwire/rag match:train` — reads the
 * capture layer over `DATABASE_URL` (SELECT only), trains the registry-v1
 * logistic ranker, and emits the artifact JSON plus aggregate counts. No
 * DisclosureContext viewer exists here (platform-scope offline job,
 * ADR-0129); the output is aggregates and weights only — never per-person
 * rows. Point `MW_MATCH_LEARNED_ARTIFACT` at the written file and restart
 * to serve it.
 */

const USAGE =
  "usage: pnpm --filter @matchwire/rag match:train -- " +
  "[--from <ISO>] [--to <ISO>] [--window-days <n>] [--estimator ips|snips] " +
  "[--artifact-id <id>] [--trained-at <ISO>] [--out <file>]";

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LOOKBACK_DAYS = 90;

function parseDate(value: string | undefined, fallback: Date): Date {
  if (value === undefined) return fallback;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new RangeError(`not an ISO date-time: ${value}`);
  }
  return parsed;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2).filter((arg, index) => !(index === 0 && arg === "--"));
  const { values } = parseArgs({
    args,
    options: {
      from: { type: "string" },
      to: { type: "string" },
      "window-days": { type: "string" },
      estimator: { type: "string" },
      "artifact-id": { type: "string" },
      "trained-at": { type: "string" },
      out: { type: "string" },
    },
  });
  const trainedAt = parseDate(values["trained-at"], new Date());
  const to = parseDate(values.to, trainedAt);
  const from = parseDate(values.from, new Date(to.getTime() - DEFAULT_LOOKBACK_DAYS * DAY_MS));
  const windowDays =
    values["window-days"] === undefined
      ? MATCH_ATTRIBUTION_WINDOW_DAYS
      : Number(values["window-days"]);
  const estimator = values.estimator ?? "snips";
  const artifactId =
    values["artifact-id"] ?? `w${trainedAt.toISOString().slice(0, 10).replaceAll("-", "")}`;
  if (
    (estimator !== "ips" && estimator !== "snips") ||
    !Number.isFinite(windowDays) ||
    windowDays <= 0 ||
    !ARTIFACT_ID_PATTERN.test(artifactId)
  ) {
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }

  const db = getDb();
  try {
    const { exposures, signals } = await readCaptureWindow(db, { from, to }, windowDays);
    const dataset = buildTrainingDataset(exposures, signals, windowDays);
    const artifact = trainLearnedArtifact(dataset, {
      estimator,
      artifactId,
      trainedAt,
      trainingWindow: { from, to },
    });
    const positives = dataset.events.filter((event) => event.label === 1).length;
    console.error(
      `trained ${artifactId} (${estimator}) on ${dataset.events.length} events ` +
        `(${positives} positive, ${dataset.groups} ranked lists, ${dataset.skipped} rows ` +
        "skipped without v2 explanations)",
    );
    console.error(
      `holdout (snips): trained ${artifact.holdout.trainedPolicyValue.toFixed(4)} vs ` +
        `logging ${artifact.holdout.loggingPolicyValue.toFixed(4)} over ` +
        `${artifact.holdout.events} events`,
    );
    const json = `${JSON.stringify(artifact, null, 2)}\n`;
    if (values.out === undefined) {
      console.log(json);
    } else {
      writeFileSync(values.out, json);
      console.error(`wrote ${values.out}`);
    }
  } finally {
    await closeDb();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
