import { CapacityError, limitsSchema } from "./quality-storage";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { ghDownload, type ArtifactReceipt } from "./quality-artifacts";
import { collectAndSave, CollectionUnavailable, loadJson } from "./quality-collection";
import type { Receipt } from "./quality-incremental";
import type { Get } from "./quality-snapshot";
export {
  collectRun,
  runSchema,
  MEASUREMENTS,
  type Get,
} from "./quality-snapshot";

export function ghGet(endpoint: string): unknown {
  return JSON.parse(
    execFileSync("gh", ["api", "--method", "GET", endpoint], {
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
}

function parseArgs(args: string[], allowed: string[], values: Map<string, string>) {
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i];
    const value = args[i + 1];
    if (!key || !allowed.includes(key) || !value || values.has(key)) throw new Error("usage");
    values.set(key, value);
  }
}

export function cli(args: string[], get: Get = ghGet): { code: number; output: unknown } {
  try {
    const values = new Map<string, string>();
    const allowed = [
      "--repo",
      "--run",
      "--output",
      "--checkpoint",
      "--restore",
      "--evidence",
      "--receipts",
      "--directory",
      "--max-document-bytes",
      "--max-store-bytes",
    ];
    parseArgs(args, allowed, values);
    const limits = limitsSchema.parse({
      maxDocumentBytes: values.has("--max-document-bytes")
        ? Number(values.get("--max-document-bytes"))
        : undefined,
      maxStoreBytes: values.has("--max-store-bytes")
        ? Number(values.get("--max-store-bytes"))
        : undefined,
    });
    const repo = z
      .string()
      .regex(/^[\w.-]+\/[\w.-]+$/)
      .parse(values.get("--repo") ?? "matchwire/matchwire");
    const runId = values.has("--run")
      ? z
          .number()
          .int()
          .positive()
          .safe()
          .parse(Number(values.get("--run")))
      : undefined;
    const { default_branch: branch } = z
      .object({ default_branch: z.string().min(1) })
      .parse(get(`repos/${repo}`));
    const read = (key: string) => {
      const path = values.get(key);
      return path ? loadJson(path, limits.maxDocumentBytes) : undefined;
    };
    let checkpoint: unknown;
    try {
      const loaded = read("--checkpoint") as { checkpoint?: unknown } | undefined;
      checkpoint = loaded?.checkpoint ?? loaded;
    } catch (error) {
      if (error instanceof CapacityError) throw error;
      checkpoint = undefined;
    }
    return collectAndSave(get, ghDownload, {
      repo,
      branch,
      limits,
      checkpoint,
      runId,
      output: resolve(values.get("--output") ?? "quality-summary.json"),
      directory: resolve(values.get("--directory") ?? "quality-artifacts"),
      restore: read("--restore") as ArtifactReceipt | undefined,
      evidence: read("--evidence") as ArtifactReceipt[] | undefined,
      receipts: read("--receipts") as Receipt[] | undefined,
    });
  } catch (error) {
    if (error instanceof CapacityError || error instanceof CollectionUnavailable)
      return { code: 1, output: { error: error.message, incomplete: true } };
    return {
      code: 2,
      output: {
        error: "invalid-input-or-unavailable",
        usage:
          "pnpm --filter @matchwire/evals exec tsx src/quality-signals.ts [--repo owner/name] [--run ID] [--output path] [--checkpoint path] [--restore receipt.json] [--evidence receipts.json] [--receipts writer-receipts.json] [--directory path] [--max-document-bytes 8388608] [--max-store-bytes 67108864]",
      },
    };
  }
}
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  const result = cli(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify(result.output, null, 2)}\n`);
  process.exitCode = result.code;
}
