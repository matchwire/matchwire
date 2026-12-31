#!/usr/bin/env node
// Names the unit of a GitHub issue and reserves it for one driver.
//
// A label alone cannot stop two drivers from taking the same issue: both can
// read `todo` before either writes. The reservation is a commit on the unit's
// branch at origin, which accepts only one first push (docs/decisions/0239).
// `github-unit.ts` holds that protocol. This file adds what a procedure needs
// around it: the key read from the issue URL, and the record of the
// reservation, which has to survive a lost answer and the end of a session.
//
// Anyone can open an issue in a public repository, and a loop acts on its text
// with the maintainer's credentials. So --reserve first asks GitHub whether
// the author can write to the repository. A failed read counts as no.
//
// The record lives in the repository's common Git directory, so every worktree
// of the checkout sees it and nothing commits it. It has the shape that
// `mw-worktree-create --owned` reads. `expected` is null until GitHub has
// confirmed the reservation once. After that, a branch missing from origin was
// merged or deleted, and no run publishes the old reservation again.
//
// Usage:
//   pnpm exec mw-unit-claim <issue-url> [--reserve|--resume]
//   Without an option it reads only, and prints the key and the branch.
//   --reserve makes the first reservation. It never adopts an existing one:
//     another run on this machine may hold the record.
//   --resume continues the reservation recorded here. Use it for a unit that
//     this run owns, for a reservation whose answer was lost, or for a held
//     draft whose issue is back in `todo`.
// Exit 0 when the unit is reserved, 1 when it is not, 2 on bad usage.
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  githubUnit,
  prepareGitHubReservation,
  publishGitHubReservation,
  reservationIO,
  resumeGitHubReservation,
} from "./github-unit.ts";

const USAGE = "usage: mw-unit-claim <issue-url> [--reserve|--resume]\n";
const ISSUE_URL = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/([1-9][0-9]*)$/;

const run = (command, args) => {
  const result = reservationIO(command, args);
  if (!result.ok || result.stdout === undefined)
    throw new Error(`\`${[command, ...args].join(" ")}\` failed`);
  return result.stdout.trim();
};

/** The canonical key of the issue at `url`, from GitHub's own numeric ids. */
function keyOf(url) {
  const [, repository, number] = ISSUE_URL.exec(url);
  const id = (path) => run("gh", ["api", path, "--jq", ".id"]);
  return `github:${id(`repos/${repository}`)}:${id(`repos/${repository}/issues/${number}`)}:${number}`;
}

/** Refuse an issue whose author cannot write to its repository. */
function requireTrustedAuthor(url) {
  const [, repository, number] = ISSUE_URL.exec(url);
  const login = run("gh", ["api", `repos/${repository}/issues/${number}`, "--jq", ".user.login"]);
  const path = `repos/${repository}/collaborators/${encodeURIComponent(login)}/permission`;
  const { ok, stdout } = reservationIO("gh", ["api", path, "--jq", ".permission"]);
  if (!ok || !["admin", "write"].includes(stdout?.trim()))
    throw new Error(
      `GitHub does not confirm that the author, ${login}, can write to ${repository}; a maintainer restates the report in an issue of their own`,
    );
}

function recordFile(stem) {
  const common = run("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return join(common, "matchwire", "claims", `${stem}.json`);
}

const save = (file, record, flag) =>
  writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, { flag, mode: 0o600 });

const read = (file) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
};

/** Publish a prepared reservation. The record is saved first, so a lost answer can be resumed. */
function publish(file, attempt) {
  const { status } = publishGitHubReservation(attempt);
  if (status === "confirmed") {
    save(file, { attempt, expected: attempt.sha });
    return attempt.sha;
  }
  if (status === "conflict") {
    rmSync(file);
    throw new Error("another driver reserved this unit first");
  }
  throw new Error(`GitHub did not confirm the reservation (${status}); retry with --resume`);
}

async function reserve(file, key, url) {
  if (read(file))
    throw new Error(
      `this machine already holds a reservation of this unit in ${file}; continue it with --resume only if this run owns it or its issue is back in todo`,
    );
  requireTrustedAuthor(url);
  const attempt = await prepareGitHubReservation(key, url);
  mkdirSync(dirname(file), { recursive: true });
  save(file, { attempt, expected: null }, "wx");
  return publish(file, attempt);
}

function resume(file, key, url) {
  const record = read(file);
  if (!record) throw new Error("this machine holds no reservation of this unit");
  const { attempt, expected } = record;
  if (attempt?.key !== key || attempt.issueUrl !== url)
    throw new Error(`${file} belongs to another issue`);
  if (!expected) return publish(file, attempt);
  const { tip } = resumeGitHubReservation(attempt);
  save(file, { attempt, expected: tip });
  return tip;
}

export async function claimUnit([url, mode, ...extra]) {
  if (
    !url ||
    !ISSUE_URL.test(url) ||
    extra.length ||
    ![undefined, "--reserve", "--resume"].includes(mode)
  )
    return { code: 2, error: USAGE };
  try {
    const key = keyOf(url);
    const { stem } = githubUnit(key);
    const lines = [`unit ${key}`, `branch feature/${stem}`];
    if (mode) {
      const file = recordFile(stem);
      const tip = mode === "--reserve" ? await reserve(file, key, url) : resume(file, key, url);
      lines.push(`tip ${tip}`, `record ${file}`);
    }
    return { code: 0, output: `${lines.join("\n")}\n` };
  } catch (error) {
    return { code: 1, error: `unit-claim: ${error.message}\n` };
  }
}

// Realpath both sides: through the pnpm shim an unrealpathed compare exited 0, doing nothing.
if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  const claimed = await claimUnit(process.argv.slice(2));
  if (claimed.error) process.stderr.write(claimed.error);
  if (claimed.output) process.stdout.write(claimed.output);
  process.exitCode = claimed.code;
}
