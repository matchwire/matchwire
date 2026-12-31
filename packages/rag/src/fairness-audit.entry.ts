import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { closeDb, getDb } from "@matchwire/db";
import { fairnessPolicySchema } from "./fairness";
import {
  type AuditMapping,
  buildAuditReport,
  foldServedLists,
  readAuditWindow,
} from "./fairness-audit";

/**
 * Operator CLI: `pnpm --filter @matchwire/rag match:fairness-audit` — folds
 * the impressions window into served ranked lists, segments by
 * `ranker_version × surface`, and reports exposure concentration always plus
 * Skew@k / NDKL when a bucket mapping (a fairness policy file) is supplied.
 * SELECT only; aggregate JSON out; no per-viewer rows (ADR-0107 / ADR-0129).
 */

const USAGE =
  "usage: pnpm --filter @matchwire/rag match:fairness-audit -- " +
  "[--from <ISO>] [--to <ISO>] [--policy <file>] [--k <n>] [--out <file>]";

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LOOKBACK_DAYS = 30;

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
      policy: { type: "string" },
      k: { type: "string" },
      out: { type: "string" },
    },
  });
  const to = parseDate(values.to, new Date());
  const from = parseDate(values.from, new Date(to.getTime() - DEFAULT_LOOKBACK_DAYS * DAY_MS));
  let auditPolicy: { policyId: string; mapping: AuditMapping } | undefined;
  if (values.policy !== undefined) {
    const policy = fairnessPolicySchema.parse(JSON.parse(readFileSync(values.policy, "utf8")));
    const k = values.k === undefined ? policy.k : Number(values.k);
    if (!Number.isInteger(k) || k <= 0) {
      console.error(USAGE);
      process.exitCode = 1;
      return;
    }
    auditPolicy = {
      policyId: policy.policyId,
      mapping: {
        buckets: new Map(Object.entries(policy.buckets)),
        targets: new Map(Object.entries(policy.targets)),
        k,
      },
    };
  }

  const db = getDb();
  try {
    const rows = await readAuditWindow(db, { from, to });
    const lists = foldServedLists(rows);
    const report = buildAuditReport(lists, { from, to }, auditPolicy);
    console.error(
      `audited ${lists.length} served lists (${rows.length} impressions) across ` +
        `${report.segments.length} ranker×surface segments`,
    );
    const json = `${JSON.stringify(report, null, 2)}\n`;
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
