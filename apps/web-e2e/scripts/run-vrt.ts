import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertTrackedVrtFontconfig,
  isVrtFontProbeRecordFile,
  VRT_FONT_CONTRACT,
} from "../helpers/vrt-font-contract.ts";
import { runLinuxFontPreflight } from "../helpers/vrt-font-preflight.ts";

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCREENSHOTS_DIR = join(PACKAGE_ROOT, "tests/vrt/__screenshots__");
const EVIDENCE_FILE = join(PACKAGE_ROOT, "test-results/vrt-font-evidence.json");
const PNPM = process.platform === "win32" ? "pnpm.cmd" : "pnpm";

interface ProbeRecord {
  caseIndex: number;
  parallelIndex: number;
  families: string[];
  sha256: string;
}

function spawn(command: string, args: string[], env: NodeJS.ProcessEnv): number {
  const result = spawnSync(command, args, { cwd: PACKAGE_ROOT, env, stdio: "inherit" });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

function mustSpawn(command: string, args: string[], env: NodeJS.ProcessEnv): void {
  const status = spawn(command, args, env);
  if (status !== 0)
    throw new Error(`[vrt] command failed (${status}): ${command} ${args.join(" ")}`);
}

function sha256(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

function baselineManifest() {
  const entries = readdirSync(SCREENSHOTS_DIR)
    .filter((file) => file.endsWith("-linux.png"))
    .sort()
    .map((file) => ({ file, sha256: sha256(readFileSync(join(SCREENSHOTS_DIR, file))) }));
  return {
    entries,
    sha256: sha256(`${entries.map(({ file, sha256 }) => `${sha256}  ${file}`).join("\n")}\n`),
  };
}

function changedBaselines(
  before: ReturnType<typeof baselineManifest>,
  after: ReturnType<typeof baselineManifest>,
): string[] {
  const beforeMap = new Map(before.entries.map(({ file, sha256 }) => [file, sha256]));
  const afterMap = new Map(after.entries.map(({ file, sha256 }) => [file, sha256]));
  return [...new Set([...beforeMap.keys(), ...afterMap.keys()])]
    .filter((file) => beforeMap.get(file) !== afterMap.get(file))
    .sort();
}

function runProbe(cases: number, workers: number, root: string, env: NodeJS.ProcessEnv) {
  const outputDir = join(root, `k-${cases}`);
  mkdirSync(outputDir, { recursive: true });
  mustSpawn(PNPM, ["exec", "playwright", "test", "--config", "playwright.vrt-font.config.ts"], {
    ...env,
    MW_VRT_FONT_PROBE_CASES: String(cases),
    MW_VRT_FONT_PROBE_WORKERS: String(workers),
    MW_VRT_FONT_PROBE_OUTPUT: outputDir,
  });
  const records = readdirSync(outputDir)
    .filter(isVrtFontProbeRecordFile)
    .sort()
    .map((file) => JSON.parse(readFileSync(join(outputDir, file), "utf8")) as ProbeRecord);
  const usedWorkers = [...new Set(records.map(({ parallelIndex }) => parallelIndex))].sort();
  const hashes = [...new Set(records.map(({ sha256 }) => sha256))];
  const families = [...new Set(records.flatMap((record) => record.families))];
  if (
    records.length !== cases ||
    usedWorkers.length !== workers ||
    hashes.length !== 1 ||
    families.length !== 1 ||
    families[0] !== VRT_FONT_CONTRACT.platformFamily
  ) {
    throw new Error(
      `[vrt-font] nondeterministic probe: expected cases=${cases} workers=${workers} family=${VRT_FONT_CONTRACT.platformFamily}; actual=${JSON.stringify({ records: records.length, usedWorkers, hashes, families })}`,
    );
  }
  return { cases, workers: usedWorkers, hashes, families, records };
}

function runFontDeterminism(env: NodeJS.ProcessEnv) {
  const workers = Math.max(2, Math.min(4, availableParallelism()));
  const root = mkdtempSync(join(tmpdir(), "matchwire-vrt-font-"));
  try {
    const k = runProbe(workers, workers, root, env);
    const kPlusTwo = runProbe(workers + 2, workers, root, env);
    if (k.hashes[0] !== kPlusTwo.hashes[0]) {
      throw new Error(`[vrt-font] K/K+2 hashes differ: K=${k.hashes[0]} K+2=${kPlusTwo.hashes[0]}`);
    }
    const evidence = { workerCount: workers, k, kPlusTwo };
    console.log(`[vrt-font] determinism=${JSON.stringify(evidence)}`);
    return evidence;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function main(): void {
  const baseEnv = { ...process.env };
  mustSpawn(
    process.execPath,
    ["--experimental-strip-types", "--test", "tests/vrt/baseline-platform.guard.ts"],
    baseEnv,
  );
  assertTrackedVrtFontconfig();

  let fontEvidence:
    | {
        preflight: ReturnType<typeof runLinuxFontPreflight>;
        determinism: ReturnType<typeof runFontDeterminism>;
      }
    | { skipped: string };
  let vrtEnv = baseEnv;
  if (process.platform === "linux") {
    vrtEnv = { ...baseEnv, FONTCONFIG_FILE: VRT_FONT_CONTRACT.configFile };
    const preflight = runLinuxFontPreflight(vrtEnv);
    const determinism = runFontDeterminism(vrtEnv);
    fontEvidence = { preflight, determinism };
  } else {
    const skipped = `${process.platform} is advisory; the Linux font contract is not applied`;
    console.log(`[vrt-font] ${skipped}`);
    fontEvidence = { skipped };
  }

  const before = baselineManifest();
  const fullVrtExitCode = spawn(
    PNPM,
    ["exec", "playwright", "test", "--config", "playwright.vrt.config.ts"],
    vrtEnv,
  );
  const after = baselineManifest();
  const changed = changedBaselines(before, after);
  const evidence = {
    platform: process.platform,
    font: fontEvidence,
    baselines: { before, after, changed },
    fullVrtExitCode,
  };
  mkdirSync(dirname(EVIDENCE_FILE), { recursive: true });
  writeFileSync(EVIDENCE_FILE, `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(
    `[vrt] baseline before=${before.sha256} after=${after.sha256} files=${after.entries.length} changed=${changed.length} evidence=${relative(PACKAGE_ROOT, EVIDENCE_FILE)}`,
  );
  if (changed.length > 0) {
    throw new Error(`[vrt] full run changed committed baseline inputs: ${changed.join(", ")}`);
  }
  if (fullVrtExitCode !== 0) {
    throw new Error(`[vrt] full visual regression failed (${fullVrtExitCode})`);
  }
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
