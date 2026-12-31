#!/usr/bin/env node
// Turns GitHub's own auto-merge on for one pull request the review passed
// (ADR-0007). `claude-review.yml` runs it from the default branch after the
// review and before the review approval App writes its `claude-approved`: it
// reads the pull request through the API and never its files. A caller's run of
// that workflow runs this same source, from the workflow file's own commit.
//
//   usage: GITHUB_REPOSITORY=<owner>/<repo> GH_TOKEN=<merge-token>
//          GATE_TOKEN=<github-token> pnpm exec mw-automerge-enable <number> <head> <base>
//
// <head> and <base> are the commit and the branch the review judged. Reads run
// on GATE_TOKEN and only the two writes on GH_TOKEN, so an empty or refused merge
// token, or its spent quota, withholds an approval only when an earlier
// auto-merge must be turned off first.
//
// GitHub keeps auto-merge on across a push, so one that was turned on for an
// earlier head can outlive the reason it was right. Two things follow.
//   - A pull request that must wait for a person (an update reader's patch, or
//     commits nobody could read) or that left the default branch has its
//     auto-merge turned off here.
//   - The step output `approval=allowed` says that no earlier auto-merge can
//     land this head wrongly. The job that writes the App's approval waits for
//     it, because that approval is what would complete the merge.
//
// Exit 0: enabled, already on, or a pull request auto-merge is not for.
// Exit 1: something could not be read, confirmed or enabled.
// Node built-ins and this package's dependency-free modules only: the job that
// holds the merge token installs nothing.
import { execFileSync } from "node:child_process";
import { appendFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  pullCommitsPath,
  READER_PATCH_REASON,
  readerPatchRefusal,
} from "./approval-convention.mjs";
import { headOpenPullsPath, stackMembership } from "./stack-hold.mjs";

const USAGE =
  "usage: GITHUB_REPOSITORY=<owner>/<repo> GH_TOKEN=<merge-token> GATE_TOKEN=<github-token> pnpm exec mw-automerge-enable <number> <head> <base>";

/** The step output `approval-app` reads; the job's own result cannot carry it. */
export const APPROVAL_OUTPUT = "approval=allowed";

/** Why the commits keep every automatic merge away, or null; a failed read is a reason. */
function commitsRefusal(t, repo, number) {
  let commits;
  try {
    commits = t.api(pullCommitsPath(repo, number));
  } catch {
    commits = undefined;
  }
  return readerPatchRefusal(commits);
}

/** The pull request as it reads now; an answer without these two fields decides nothing. */
function readPull(t, repo, number) {
  const pull = t.api(`repos/${repo}/pulls/${number}`);
  if (typeof pull?.head?.sha !== "string" || pull.auto_merge === undefined)
    throw new Error(`#${number} is unreadable`);
  return pull;
}

/**
 * Enables auto-merge on the reviewed head, or says why not. `allow` is called
 * once it is known that no earlier auto-merge can land this head wrongly.
 *
 * @param {{ head: string, base: string }} reviewed What the review judged.
 * @returns {string} The line to log.
 */
export function enable(t, repo, number, { head, base }, allow) {
  const merge = (...flags) => t.gh(["pr", "merge", String(number), "-R", repo, ...flags]);
  const pull = readPull(t, repo, number);
  const on = pull.auto_merge !== null;
  const turnOff = (reason) => {
    merge("--disable-auto");
    // The command exits 0 whether or not it turned anything off.
    if (readPull(t, repo, number).auto_merge !== null)
      throw new Error(`#${number} still has auto-merge on, and ${reason}`);
    allow();
  };
  // A base change voids the approval (ADR-0004), and this run's would restore it.
  if (pull.base?.ref !== base)
    return `#${number} targets ${pull.base?.ref} and was reviewed on ${base}: rerun the review run, or push`;
  if (!on) allow();
  if (pull.state !== "open") return `#${number} is ${pull.state}: nothing to enable`;
  if (pull.head.sha !== head)
    return `#${number} moved from ${head} to ${pull.head.sha}: its own review decides`;

  const refusal = commitsRefusal(t, repo, number);
  if (refusal !== null) {
    if (on) turnOff(refusal);
    if (refusal !== READER_PATCH_REASON) throw new Error(`#${number}: ${refusal}`);
    return `#${number} is not enabled: ${refusal}`;
  }
  // Off the default branch no ruleset holds a merge, and GitHub merges at once.
  const main = pull.base.repo?.default_branch;
  if (typeof main !== "string" || base !== main) {
    const reason = `it targets ${base}, not the default branch`;
    if (on) turnOff(reason);
    return `#${number} is not enabled: ${reason}`;
  }
  allow();

  if (on) return `#${number} already has auto-merge on`;
  if (pull.draft !== false) return `#${number} is a draft: nothing to enable`;
  const path = headOpenPullsPath(pull.head.label);
  const membership = stackMembership(path === null ? null : t.api(`repos/${repo}/${path}`), number);
  if (membership.state === "unreadable") throw new Error(`#${number}: ${membership.reason}`);
  if (membership.state === "stacked")
    return `#${number} is a layer of stack ${membership.stack.number}: a stack lands whole`;

  merge("--auto", "--squash", "--match-head-commit", head);
  return `#${number} merges on ${head} when its required checks pass`;
}

/** The `gh` transport: a read on GATE_TOKEN, tried three times; a write on GH_TOKEN, once. */
export function ghTransport(env, wait = 5_000) {
  const gh = (args, token = env.GH_TOKEN) =>
    execFileSync("gh", args, {
      encoding: "utf8",
      env: { ...env, GH_TOKEN: token },
      timeout: 30_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
  return {
    gh,
    api: (path) => {
      for (let attempt = 1; ; attempt += 1) {
        try {
          return JSON.parse(gh(["api", path], env.GATE_TOKEN));
        } catch (error) {
          if (attempt === 3) throw error;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
        }
      }
    },
  };
}

export function main(argv, env, t = ghTransport(env)) {
  const [number, head, base] = argv;
  if (
    !/^[1-9]\d*$/.test(number ?? "") ||
    !/^[0-9a-f]{40}$/.test(head ?? "") ||
    !base ||
    !env.GITHUB_REPOSITORY ||
    !env.GATE_TOKEN
  ) {
    console.error(USAGE);
    return 2;
  }
  let allowed = false;
  const allow = () => {
    if (allowed) return;
    allowed = true;
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${APPROVAL_OUTPUT}\n`);
  };
  console.log(enable(t, env.GITHUB_REPOSITORY, Number(number), { head, base }, allow));
  return 0;
}

// realpath both sides: a symlinked argv[1] and a direct path both run main();
// an import by name does not.
if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  try {
    process.exitCode = main(process.argv.slice(2), process.env);
  } catch (error) {
    console.error(`::error::automerge-enable: ${error.message}`);
    process.exitCode = 1;
  }
}
