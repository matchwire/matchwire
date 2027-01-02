#!/usr/bin/env node
// Runs the isolated update reader on one Renovate pull request (ADR-0209 rules
// 2 and 3): `node packages/harness/src/update-reader.mjs <pull request> <out
// directory>`, started by `.github/workflows/update-reader.yml`.
//
// This process holds the credential that reads the pull request and the
// model's key, and runs no model. It
// gathers the pull request as data, archives the branch, has
// `runIsolatedReader` (isolated-reader.mjs) run an agent on both in a container
// on a network with no route out, and seals what the
// agent left: it writes `verdict.json` and `fix.patch` itself, from the agent's
// two words (verdict, reason), from the difference in the copy and from the
// three measures `runIsolatedReader` took of the run, and hands the pair out
// only when `readUpdateVerdict` accepts it. A run whose measures could not be
// taken hands out no pair. The agent's container
// is given no host path, no credential and two ways out — the relays in
// ../update-reader/ — so what the agent reads can steer it nowhere else.
//
// Exit status: 0 with the pair in `<out>/pr-<number>-<headSha>/`; 1 when the
// run produced no valid pair; 2 when it refused to start anything.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultRun, runIsolatedReader, strictRunner } from "./isolated-reader.mjs";
import {
  PATCH_FILE,
  readUpdateVerdict,
  serializeUpdateVerdict,
  UPDATE_VERDICT_SCHEMA,
  VERDICT_FILE,
} from "./update-verdict.mjs";

/** The one model the relay forwards for. */
export const MODEL = "claude-opus-5-5";
/**
 * The variable the model's key arrives in. The entry point reads it and takes
 * it out of this process's environment, so the key reaches one child: the
 * docker client that starts the model relay.
 */
export const KEY_VARIABLE = "MW_UPDATE_READER_MODEL_KEY";
const LOG_MAX_BYTES = 200_000;
const DIFF_MAX_BYTES = 1_048_576;

/** Why the pull request is not one this reader takes, or null. */
export function pullRequestRefusal(pr) {
  if (typeof pr.headRefName !== "string" || !pr.headRefName.startsWith("renovate/")) {
    return "its branch does not start with renovate/";
  }
  if (pr.author?.is_bot !== true || pr.author.login !== "app/renovate") {
    return "Renovate is not its author";
  }
  if (pr.isCrossRepository !== false) return "its branch is in another repository";
  if (!/^[0-9a-f]{40}$/.test(pr.headRefOid ?? "")) return "its head is not a commit id";
  return null;
}

/** The pull request as data, in a directory that becomes the read-only `/in`. */
function gather(must, number, pr, dir) {
  const { title, body, headRefName, headRefOid } = pr;
  mkdirSync(join(dir, "checks"));
  writeFileSync(
    join(dir, "pr.json"),
    `${JSON.stringify({ number, title, body, headRefName, headRefOid }, null, 2)}\n`,
  );
  const diff = must("gh", ["pr", "diff", String(number)]).stdout;
  writeFileSync(join(dir, "pr.diff"), diff.subarray(0, DIFF_MAX_BYTES));
  const listed = must(
    "gh",
    ["pr", "checks", String(number), "--json", "name,state,link"],
    [0, 1, 8],
  );
  const checks = JSON.parse(listed.stdout.toString() || "[]");
  for (const check of checks.filter((entry) => entry.state === "FAILURE").slice(0, 10)) {
    const job = /\/job\/(\d+)/.exec(check.link ?? "")?.[1];
    if (!job) continue;
    const log = must("gh", ["run", "view", "--job", job, "--log-failed"], [0, 1]).stdout;
    writeFileSync(join(dir, "checks", `${job}.log`), log.subarray(-LOG_MAX_BYTES));
  }
}

/**
 * @param {string[]} argv `<pull request> <out directory>`
 * @param {{key?: string, run?: typeof defaultRun, env?: NodeJS.ProcessEnv,
 *   log?: (line: string) => void, read?: typeof runIsolatedReader}} [seams]
 *   `key` is the model's key; `env` is what every child is started with, and
 *   does not hold the key; `read` runs the agent.
 * @returns {number} the exit status
 */
export function runUpdateReader(
  argv,
  {
    key = "",
    run = defaultRun,
    env = process.env,
    log = console.error,
    read: readIsolated = runIsolatedReader,
  } = {},
) {
  const [numberText, outArg, ...rest] = argv;
  const number = Number(numberText);
  if (!Number.isSafeInteger(number) || number < 1 || !outArg || rest.length) {
    log("usage: update-reader <pull request> <out directory>");
    return 2;
  }
  if (key.trim() === "") {
    log(`update-reader: ${KEY_VARIABLE} holds no key — nothing was started`);
    return 2;
  }
  const must = strictRunner(run);
  const view = "number,title,body,headRefName,headRefOid,author,isCrossRepository";
  let pr;
  let repository;
  try {
    pr = JSON.parse(must("gh", ["pr", "view", String(number), "--json", view]).stdout);
    const prRefusal = pullRequestRefusal(pr);
    if (prRefusal) {
      log(`update-reader: pull request ${number} is refused: ${prRefusal} — nothing was started`);
      return 2;
    }
    repository = JSON.parse(
      must("gh", ["repo", "view", "--json", "nameWithOwner"]).stdout,
    ).nameWithOwner;
  } catch (error) {
    log(
      `update-reader: the pull request could not be read: ${error.message} — nothing was started`,
    );
    return 1;
  }
  const headSha = pr.headRefOid;
  const outRoot = resolve(outArg);
  const pairName = `pr-${number}-${headSha}`;
  if (existsSync(join(outRoot, pairName))) {
    log(`update-reader: ${join(outRoot, pairName)} already exists — nothing was started`);
    return 2;
  }

  const scratch = mkdtempSync(join(tmpdir(), "mw-update-reader-"));
  let records = "";
  // An interrupt ends the running child, not this process, so the cleanup
  // below still runs.
  const interrupted = () => {};
  process.on("SIGINT", interrupted);
  process.on("SIGTERM", interrupted);
  try {
    mkdirSync(join(scratch, "in"));
    gather(must, number, pr, join(scratch, "in"));
    // A checkout that kept no credential fetches through `gh`, which holds the
    // one that reads; a shallow checkout takes the one commit and stays shallow.
    const shallow =
      must("git", ["rev-parse", "--is-shallow-repository"]).stdout.toString().trim() === "true";
    must("git", [
      "-c",
      "credential.helper=",
      "-c",
      "credential.helper=!gh auth git-credential",
      "fetch",
      "--quiet",
      ...(shallow ? ["--depth=1"] : []),
      "origin",
      headSha,
    ]);
    must("git", ["archive", "--format=tar", "-o", join(scratch, "copy.tar"), headSha]);

    const read = readIsolated(
      {
        name: `mw-update-reader-${number}`,
        materialDir: join(scratch, "in"),
        copyTar: join(scratch, "copy.tar"),
        model: MODEL,
        key,
        upstream: env.MW_UPDATE_READER_UPSTREAM,
      },
      { run, env },
    );
    records = read.records;
    if (!read.ok) throw new Error(read.failure);
    // A pair without its measures would read as a run that installed nothing.
    if (!read.measures) throw new Error("the relays' records could not be read");

    // Sealing. The agent's words are two; every other key of the verdict is
    // written here, from what this process gathered itself.
    const { answer, patch, measures } = read;
    const staging = mkdtempSync(join(scratch, "pair-"));
    const pair = join(staging, pairName);
    mkdirSync(pair);
    if (patch.length > 0) writeFileSync(join(pair, PATCH_FILE), patch);
    writeFileSync(
      join(pair, VERDICT_FILE),
      serializeUpdateVerdict({
        schema: UPDATE_VERDICT_SCHEMA,
        repository,
        pullRequest: number,
        branch: pr.headRefName,
        headSha,
        verdict: answer.verdict,
        reason: answer.reason,
        patch:
          patch.length > 0
            ? {
                file: PATCH_FILE,
                sha256: createHash("sha256").update(patch).digest("hex"),
                bytes: patch.length,
              }
            : null,
        measures,
        producedAt: `${new Date().toISOString().slice(0, 19)}Z`,
      }),
    );
    const sealed = readUpdateVerdict(pair);
    if (!sealed.ok) throw new Error(`the pair is invalid (${sealed.code})`);
    mkdirSync(outRoot, { recursive: true });
    renameSync(pair, join(outRoot, pairName));
    console.log(join(outRoot, pairName));
    return 0;
  } catch (error) {
    log(`update-reader: no pair was handed out: ${String(error.message).split("\n")[0]}`);
    return 1;
  } finally {
    if (records) {
      mkdirSync(outRoot, { recursive: true });
      writeFileSync(join(outRoot, `${pairName}.log`), records);
    }
    rmSync(scratch, { recursive: true, force: true });
    process.off("SIGINT", interrupted);
    process.off("SIGTERM", interrupted);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const key = process.env[KEY_VARIABLE] ?? "";
  delete process.env[KEY_VARIABLE];
  process.exit(runUpdateReader(process.argv.slice(2), { key }));
}
