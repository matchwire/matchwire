import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runEvalLive } from "./eval-live";

/**
 * The entrance, driven by a stand-in for Promptfoo: a script that prints a
 * marker on both streams and writes marker-bearing raw results where the
 * entrance told it to. Nothing here starts Promptfoo or calls a provider.
 */
const MARK = "MWMARK";
const REFUSED = `API call error: ${MARK} refused, status 401, type authentication_error`;

const STAND_IN = `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
console.log(${JSON.stringify(`call error: 401 {"message":"${MARK} body"}`)});
console.error(${JSON.stringify(`${MARK} on stderr`)});
const mode = process.env.STAND_IN_MODE;
writeFileSync("told-to-write-at.txt", process.env.MW_PROMPTFOO_OUTPUT);
if (mode === "results") {
  const row = { vars: { task: "rewrite" }, success: false, failureReason: 2, error: ${JSON.stringify(REFUSED)}, response: { error: ${JSON.stringify(REFUSED)} } };
  writeFileSync(process.env.MW_PROMPTFOO_OUTPUT, JSON.stringify({ results: { results: [row, row, row], stats: { successes: 0, failures: 0, errors: 3 } } }));
}
if (mode === "not-json") writeFileSync(process.env.MW_PROMPTFOO_OUTPUT, ${JSON.stringify(`${MARK} not json{`)});
if (process.env.STAND_IN_LEAVES_BEHIND) {
  // A process that outlives the launch and keeps its output streams.
  spawn(process.execPath, ["-e", "setTimeout(() => {}, 4000)"], { stdio: "inherit", detached: true }).unref();
}
process.exit(Number(process.env.STAND_IN_EXIT ?? 0));
`;

let root: string;
let tmpRoot: string;
let outputPath: string;
let printed: string[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mw-eval-live-test-"));
  tmpRoot = join(root, "tmp");
  mkdirSync(tmpRoot);
  outputPath = join(root, "promptfoo-results.json");
  writeFileSync(join(root, "stand-in.mjs"), STAND_IN);
  printed = [];
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function run(env: Record<string, string>, command?: readonly string[]): Promise<number> {
  return runEvalLive({
    command: command ?? [process.execPath, join(root, "stand-in.mjs")],
    cwd: root,
    outputPath,
    tmpRoot,
    env: { ...process.env, ...env },
    lingerMs: 200,
    print: (line) => printed.push(line),
  });
}

describe("runEvalLive", () => {
  it("withholds the launch's output, lands renamed results, and ends with the launch's exit code", async () => {
    expect(await run({ STAND_IN_MODE: "results" })).toBe(0);
    expect(printed).toEqual([
      "eval:live — Promptfoo exited 0; 2 lines of its output are withheld from this log (ADR-0019).",
      "eval:live — cases: 0 passed, 0 failed, 3 errored.",
      "eval:live — provider failures renamed: provider_401: 3.",
    ]);
    const landed = readFileSync(outputPath, "utf8");
    expect(landed).not.toContain(MARK);
    expect(JSON.parse(landed).results.results[0].error).toBe("provider call failed (provider_401)");
    expect(readdirSync(tmpRoot)).toEqual([]);
    // The raw results were never at the path the workflow uploads.
    expect(readFileSync(join(root, "told-to-write-at.txt"), "utf8").startsWith(tmpRoot)).toBe(true);
  });

  it("a launch that writes results and ends non-zero lands them and keeps its exit code", async () => {
    expect(await run({ STAND_IN_MODE: "results", STAND_IN_EXIT: "3" })).toBe(3);
    expect(readFileSync(outputPath, "utf8")).not.toContain(MARK);
  });

  it("does not wait on a process the launch left holding its output streams", async () => {
    const started = Date.now();
    expect(
      await run({ STAND_IN_MODE: "results", STAND_IN_EXIT: "3", STAND_IN_LEAVES_BEHIND: "1" }),
    ).toBe(3);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(readFileSync(outputPath, "utf8")).not.toContain(MARK);
  });

  it("a launch that writes no results leaves no results file and keeps its exit code", async () => {
    writeFileSync(outputPath, "a results file from an earlier run");
    expect(await run({ STAND_IN_MODE: "none", STAND_IN_EXIT: "7" })).toBe(7);
    expect(existsSync(outputPath)).toBe(false);
    expect(printed.join("\n")).not.toContain(MARK);
    expect(printed.at(-1)).toMatch(/^::error::eval:live — Promptfoo left no readable results/);
    expect(readdirSync(tmpRoot)).toEqual([]);
  });

  it("results that are not JSON leave no results file and end non-zero", async () => {
    expect(await run({ STAND_IN_MODE: "not-json" })).toBe(1);
    expect(existsSync(outputPath)).toBe(false);
    expect(printed.join("\n")).not.toContain(MARK);
    expect(readdirSync(tmpRoot)).toEqual([]);
  });

  it("a launch that cannot start ends non-zero with no results file", async () => {
    expect(await run({}, [join(root, "no-such-binary")])).toBe(1);
    expect(existsSync(outputPath)).toBe(false);
    expect(printed[0]).toBe("eval:live — Promptfoo could not be started.");
    expect(readdirSync(tmpRoot)).toEqual([]);
  });
});
