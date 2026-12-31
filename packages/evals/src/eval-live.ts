import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renameProviderErrors } from "./promptfoo-provider-errors";

/**
 * The nightly's entrance to Promptfoo (ADR-0019). Promptfoo prints the whole
 * response body of every call a provider refuses, and writes the provider's
 * wording into its results. So this entrance keeps Promptfoo's own output out
 * of the job log, has it write its results where only this entrance looks,
 * and puts the renamed results at the path the workflow uploads. The raw
 * results never exist at that path, whichever way this ends.
 */

/** The variable the `eval:ci` script reads its `--output` path from. */
export const PROMPTFOO_OUTPUT_ENV = "MW_PROMPTFOO_OUTPUT";

export interface EvalLiveOptions {
  /** The Promptfoo launch, as argv. It must write its results to `$MW_PROMPTFOO_OUTPUT`. */
  command: readonly string[];
  cwd: string;
  /** Where the renamed results land — the path the workflow uploads. */
  outputPath: string;
  /** Parent of the directory the raw results live in while this runs. */
  tmpRoot?: string;
  env?: NodeJS.ProcessEnv;
  /** How long the launch's output streams may stay open after the launch has exited. */
  lingerMs?: number;
  print: (line: string) => void;
}

const LINGER_MS = 5_000;

interface PromptfooExit {
  code: number;
  started: boolean;
  withheldLines: number;
}

function countLines(chunks: readonly Buffer[]): number {
  const text = Buffer.concat(chunks).toString("utf8");
  if (text.length === 0) return 0;
  const breaks = text.split("\n").length - 1;
  return text.endsWith("\n") ? breaks : breaks + 1;
}

function runWithheld(
  command: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  lingerMs: number,
): Promise<PromptfooExit> {
  const [file, ...args] = command;
  if (file === undefined) return Promise.resolve({ code: 1, started: false, withheldLines: 0 });
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    const child = spawn(file, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => chunks.push(chunk));
    // A signal leaves no exit code; that is a failure, never a 0.
    const done = (code: number | null) =>
      resolve({ code: code ?? 1, started: true, withheldLines: countLines(chunks) });
    child.on("error", () => resolve({ code: 1, started: false, withheldLines: 0 }));
    child.on("close", done);
    // A process the launch left behind can hold the pipes open long after the
    // launch itself has ended; the results are already written by then.
    child.on("exit", (code) => {
      setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        done(code);
      }, lingerMs).unref();
    });
  });
}

function statsLine(results: unknown): string {
  const stats = (results as { results?: { stats?: Record<string, unknown> } } | null)?.results
    ?.stats;
  const count = (name: string) => (typeof stats?.[name] === "number" ? stats[name] : "?");
  return `eval:live — cases: ${count("successes")} passed, ${count("failures")} failed, ${count("errors")} errored.`;
}

/** Resolves to the exit code the step should end with. */
export async function runEvalLive(options: EvalLiveOptions): Promise<number> {
  const { command, cwd, outputPath, print } = options;
  // A results file from an earlier run must not be judged or uploaded as this run's.
  rmSync(outputPath, { force: true });
  const workDir = mkdtempSync(join(options.tmpRoot ?? tmpdir(), "mw-eval-live-"));
  try {
    const rawPath = join(workDir, "raw-results.json");
    const exit = await runWithheld(
      command,
      cwd,
      { ...(options.env ?? process.env), [PROMPTFOO_OUTPUT_ENV]: rawPath },
      options.lingerMs ?? LINGER_MS,
    );
    print(
      exit.started
        ? `eval:live — Promptfoo exited ${exit.code}; ${exit.withheldLines} lines of its output are withheld from this log (ADR-0019).`
        : "eval:live — Promptfoo could not be started.",
    );

    let renamed: ReturnType<typeof renameProviderErrors>;
    try {
      renamed = renameProviderErrors(JSON.parse(readFileSync(rawPath, "utf8")));
      writeFileSync(outputPath, JSON.stringify(renamed.results));
    } catch {
      rmSync(outputPath, { force: true });
      print(
        "::error::eval:live — Promptfoo left no readable results, so promptfoo-results.json was not written. Run `pnpm eval:ci` locally to read Promptfoo's own output.",
      );
      return exit.code === 0 ? 1 : exit.code;
    }

    print(statsLine(renamed.results));
    const words = Object.entries(renamed.counts).sort(([a], [b]) => a.localeCompare(b));
    print(
      words.length === 0
        ? "eval:live — provider failures renamed: none."
        : `eval:live — provider failures renamed: ${words.map(([word, count]) => `${word}: ${count}`).join(", ")}.`,
    );
    return exit.code;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}
