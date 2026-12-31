#!/usr/bin/env node
// `mw-harness-learning` — the repair-learning helper as a consumer runs it
// (ADR-0250): one JSON request on standard input, one JSON line on standard
// output, exit 1 when the result is `incomplete`. The request shapes are
// harness-learning-core.ts's (`prepare`, `local-read`, `finish`, `abort`,
// `retire`, `release-cache`); this entry adds only what the core, which takes
// its policy from the caller, does not read — the `learning` values of
// `harness.config.mjs`.
//
// Whose config: the repository the request is about. A request that names a
// `repo` is held to THAT tree's `harness.config.mjs`, wherever the command was
// started from — a run started in a subdirectory, or with MW_REPO_ROOT pointing
// elsewhere, must not judge a repository by another tree's values or by the
// defaults. Only a request that names no `repo` that is a directory
// (`release-cache`, one of no known shape) reads `repoRoot()` (the cwd or
// MW_REPO_ROOT). Never this file's own location under `node_modules/`.
//
// It starts no program of the repository: not the config's `launcher`, not an
// install, not a check. What runs is the core's own — `git`, `find` and the
// Python and Bash a request names by absolute path.
import { existsSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { loadHarnessConfig } from "./harness-config.mjs";
import { main, policySchema, type Policy } from "./harness-learning-core.ts";
import { repoRoot } from "./repo-root.mjs";

const NAME = "mw-harness-learning";

/** The repository's `learning` values as the helper's policy; an unreadable config is an error. */
export async function learningPolicy(root: string = repoRoot()): Promise<Policy> {
  const config = await loadHarnessConfig(root);
  return policySchema.parse(config.learning);
}

/**
 * The tree whose config holds a request: the `repo` it names (`input.repo` of
 * prepare and local-read, `run.repo` of finish and abort, `repo` of retire)
 * when that is a directory, else `repoRoot()`. A `repo` that is no directory
 * is the helper's to refuse; it changes nothing here.
 */
export function requestRoot(source: string, fallback: () => string = repoRoot): string {
  let request: unknown;
  try {
    request = JSON.parse(source);
  } catch {
    return fallback();
  }
  const field = (value: unknown, key: string) =>
    value !== null && typeof value === "object"
      ? (value as Record<string, unknown>)[key]
      : undefined;
  for (const repo of [
    field(field(request, "input"), "repo"),
    field(field(request, "run"), "repo"),
    field(request, "repo"),
  ]) {
    if (typeof repo !== "string" || repo.length === 0) continue;
    const path = resolve(repo);
    if (existsSync(path) && statSync(path).isDirectory()) return realpathSync(path);
  }
  return fallback();
}

/** Hand standard input to the helper, held to the policy of the request's own repository. */
export async function run() {
  await main(async (source) => {
    try {
      return await learningPolicy(requestRoot(source));
    } catch (error) {
      // The config's own message names the file and the key; the result line carries the word.
      process.stderr.write(`${NAME}: ${error instanceof Error ? error.message : String(error)}\n`);
      throw new Error("invalid-harness-config");
    }
  });
  if (process.exitCode === 1)
    process.stderr.write(
      `${NAME}: the request ended incomplete — the reason is on the result line\n`,
    );
}

// realpath both sides: the bin shim's symlinked argv[1] and a direct path both
// name this file.
if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  await run();
}
