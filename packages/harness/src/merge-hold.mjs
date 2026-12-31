#!/usr/bin/env node
// The merge hold as checks a ruleset can require (ADR-0007, ADR-0004).
// `merge-hold.yml` runs it from the default branch's definition on a pull
// request event and never checks out the pull request: it reads the labels,
// the base change, the commit authors and a release's diff through the API, and
// nothing else.
//
//   hold      the `do-not-merge` check: red while a hold label is on the pull
//             request, green otherwise.
//   approval  the `claude-approved` status on the head the event names, for the
//             three cases the review does not judge: a base change, which voids
//             the approval taken on the old base (red), a Renovate update
//             that only Renovate wrote, which the review never reviews and
//             Renovate merges itself (green, ADR-0209), and a release pull
//             request that only the release App wrote and that moves only the
//             version (green, ADR-0041). An update on which someone else turned
//             GitHub's auto-merge on gets no green, and a head that the release
//             App pushed to its own pull request and that is anything else ends
//             the run red. Any other event decides nothing. The tool writes no
//             status: it hands the one it decides on as the step's output, and
//             the job that holds the review approval App's token writes it
//             (ADR-0004).
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  APPROVED_LABEL,
  OPT_OUT_LABEL,
  PULL_COMMITS_PAGE,
  pullCommitsPath,
  recordStatus,
} from "./approval-convention.mjs";

/** The login GitHub gives the Renovate app's pull requests and commits. */
export const RENOVATE_LOGIN = "renovate[bot]";

/**
 * The login of the GitHub App that release-please runs as. It is a constant and
 * no input of the workflow, so a caller cannot widen who is approved.
 */
export const RELEASE_LOGIN = "matchwire-release[bot]";

const USAGE =
  "usage: GITHUB_EVENT_PATH=<event.json> GITHUB_REPOSITORY=<owner>/<repo> GITHUB_RUN_ID=<id> mw-merge-hold hold|approval";

/** The hold label on the pull request, or null. */
export function holdLabel(pull) {
  const names = (pull?.labels ?? []).map((label) => label?.name);
  return names.find((name) => typeof name === "string" && OPT_OUT_LABEL.test(name)) ?? null;
}

/** Red while a hold label is on the pull request as it reads now, not as the event saw it. */
export function hold(t, repo, number) {
  const label = holdLabel(t.api(`repos/${repo}/pulls/${number}`));
  return label === null
    ? { held: false, line: `no hold label on #${number}` }
    : { held: true, line: `#${number} carries the hold label "${label}"; remove it to merge` };
}

// Only Renovate opened it, only Renovate moved it, and every commit on the
// head the event names is Renovate's. The sender is the account that acted,
// which a commit's author email cannot claim; a person who pushes is the
// sender of that push, and the review judges the pull request from then on.
// A commit's author login IS read off its email, so a person with push access
// could author one as Renovate. Two things narrow that: GitHub commits and
// signs what Renovate writes through its API (committer `web-flow`, verified,
// measured on #7582), and only a head Renovate itself pushed is approved
// (`opened`, `synchronize`), where Renovate's force-push leaves its own
// commits alone on the branch. A later Renovate event on a head a person
// added to writes nothing.
const HEAD_ACTIONS = new Set(["opened", "synchronize"]);
const GITHUB_COMMITTER = "web-flow";
const acted = (event, login) =>
  event.pull_request?.user?.login === login && event.sender?.login === login;
/** The pull request as it reads now when that holds, else null. */
function renovateOnly(t, repo, event) {
  const pull = event.pull_request;
  if (!acted(event, RENOVATE_LOGIN)) return null;
  // The pull request is read last, so its head and auto-merge are the newest
  // reading the green rests on.
  const commits = t.api(pullCommitsPath(repo, pull.number));
  const now = t.api(`repos/${repo}/pulls/${pull.number}`);
  return now?.head?.sha === pull.head?.sha && renovateWroteEvery(commits) ? now : null;
}

/**
 * True when the one page of a pull request's commits holds only commits that
 * Renovate wrote through GitHub's API: author Renovate, committer `web-flow`,
 * signature verified. This is the one reading of "only Renovate wrote this
 * head"; the step that applies an update reader's verdict calls it too
 * (`update-apply.mjs`, ADR-0209).
 */
export function renovateWroteEvery(commits) {
  return wroteEvery(commits, RENOVATE_LOGIN);
}

function wroteEvery(commits, login) {
  if (!Array.isArray(commits) || commits.length === 0 || commits.length >= PULL_COMMITS_PAGE)
    return false;
  return commits.every(
    (commit) =>
      commit?.author?.login === login &&
      commit?.committer?.login === GITHUB_COMMITTER &&
      commit?.commit?.verification?.verified === true,
  );
}

const MANIFEST = ".release-please-manifest.json";
const CHANGELOG = "CHANGELOG.md";
const NUMBER = "(?:0|[1-9][0-9]*)";
const MANIFEST_LINE = new RegExp(`^ {2}"\\.": "(${NUMBER}\\.${NUMBER}\\.${NUMBER})",?$`);
/** The three versions a release can move to; release-please bumps one number by one. */
function nextVersions(version) {
  const [major, minor, patch] = version.split(".").map(Number);
  return [`${major + 1}.0.0`, `${major}.${minor + 1}.0`, `${major}.${minor}.${patch + 1}`];
}
/** The mark release-please needs on a line of an extra file to move the version there. */
const VERSION_MARK = "x-release-please-version";
/** GitHub lists at most this many files of a comparison, and says nothing of the rest. */
const COMPARE_FILES_PAGE = 300;

/**
 * The runs of neighbouring changed lines in a file's patch, or null when the
 * patch is absent or holds fewer changes than GitHub counts for the file.
 */
function changedRuns(file) {
  if (typeof file?.patch !== "string") return null;
  const runs = [];
  const count = { "-": 0, "+": 0 };
  let last = " ";
  for (const line of file.patch.split("\n")) {
    const sign = line[0];
    if (sign === "\\") continue; // "\ No newline at end of file"
    if (sign === "-" || sign === "+") {
      if (last !== sign && last !== "-") runs.push({ "-": [], "+": [] });
      runs.at(-1)[sign].push(line.slice(1));
      count[sign] += 1;
    }
    last = sign;
  }
  const whole = count["-"] === file.deletions && count["+"] === file.additions;
  return whole && runs.length > 0 ? runs : null;
}

/** A file's name for the log: it is the pull request's text, so only a plain one is repeated. */
const named = (file) =>
  /^[\w./-]{1,200}$/.test(file?.filename) ? file.filename : "a file with an unusual name";

/**
 * Why the files of a comparison are more than one step of the project's version,
 * or null when they are that alone. The manifest says which version moves, and it
 * moves to one of the three that can follow it, so nobody picks the number. Every
 * other file but the changelog may change that version only on a line that
 * release-please writes: a `"version"` key indented by two spaces, as at the top
 * level of a JSON file, or a line that already carries release-please's mark. The
 * same digits on any other line belong to something else, such as a dependency
 * that happens to share them.
 */
export function beyondTheVersion(files) {
  if (!Array.isArray(files) || files.length === 0 || files.length >= COMPARE_FILES_PAGE)
    return "its list of files is empty, full or unreadable";
  const read = files.map((file) => ({ file, runs: changedRuns(file) }));
  for (const { file, runs } of read) {
    if (file?.status !== "modified") return `${named(file)} is not a plain modification`;
    if (runs === null) return `the patch of ${named(file)} is absent or cut short`;
  }
  const [move, ...more] = read.find(({ file }) => file.filename === MANIFEST)?.runs ?? [];
  const [from, to] = [move?.["-"], move?.["+"]].map((lines) =>
    lines?.length === 1 ? MANIFEST_LINE.exec(lines[0])?.[1] : undefined,
  );
  if (more.length > 0 || !from || !to || !nextVersions(from).includes(to))
    return `${MANIFEST} does not move one version to the next`;
  const versionLine = (line) =>
    line === `  "version": "${from}"` ||
    line === `  "version": "${from}",` ||
    line.includes(VERSION_MARK);
  for (const { file, runs } of read) {
    if (file.filename === MANIFEST) continue;
    if (file.filename === CHANGELOG) {
      if (file.deletions !== 0) return `${CHANGELOG} loses lines`;
      continue;
    }
    const moved = runs.every(
      ({ "-": before, "+": after }) =>
        before.length === after.length &&
        before.every((line, i) => versionLine(line) && line.replaceAll(from, to) === after[i]),
    );
    if (!moved) return `${named(file)} changes more than the project's version`;
  }
  return null;
}

/**
 * The status for a head that the release App pushed to its own pull request, or
 * null when the head has moved on. Anything that is not a plain release throws,
 * so the run is red and says why the release waits.
 *
 * The identity alone would let whoever holds the release App's key merge any
 * change, so the content is judged too. Commits and files come from one
 * comparison of the default branch with the event's own commit: the pull
 * request's lists follow its branch, which can move away and back between reads.
 */
function releaseStatus(t, repo, event) {
  const { number, base, head } = event.pull_request;
  const refuse = (reason) => {
    throw new Error(`release pull request #${number} is not approved: ${reason}`);
  };
  const main = event.repository?.default_branch;
  const offMain = "its base is not the default branch";
  if (typeof main !== "string" || base?.ref !== main) refuse(offMain);
  if (!/^[0-9a-f]{40}$/.test(head.sha)) refuse("its head is not a commit");
  const diff = t.api(
    `repos/${repo}/compare/${encodeURIComponent(main)}...${head.sha}?per_page=${PULL_COMMITS_PAGE}`,
  );
  if (!wroteEvery(diff?.commits, RELEASE_LOGIN) || diff.total_commits !== diff.commits.length)
    refuse("not every commit is the release App's own, committed and signed by GitHub");
  const beyond = beyondTheVersion(diff.files);
  if (beyond !== null) refuse(beyond);
  // Read last, so the base and the head are the newest reading the green rests on.
  const now = t.api(`repos/${repo}/pulls/${number}`);
  if (now?.base?.ref !== main) refuse(offMain);
  if (now.head?.sha !== head.sha) return null;
  return { state: "success", description: "Release: the App moved only the version" };
}

/**
 * The `claude-approved` status this event calls for, or null. A Renovate-only
 * update comes first: the review never judges it, so its base is nothing the
 * review read.
 */
export function approval(t, repo, event) {
  const pull = event.pull_request;
  if (!pull || typeof pull.head?.sha !== "string")
    throw new Error("the event names no pull request head");
  if (HEAD_ACTIONS.has(event.action) && acted(event, RELEASE_LOGIN))
    return releaseStatus(t, repo, event);
  const renovates = HEAD_ACTIONS.has(event.action) ? renovateOnly(t, repo, event) : null;
  if (renovates !== null) {
    // An auto-merge that Renovate did not turn on was turned on for a head a
    // person pushed, and Renovate has since rebuilt the branch. This green would
    // land an update nobody decided on (ADR-0209).
    const { auto_merge: on } = renovates;
    if (on !== null && on?.enabled_by?.login !== RENOVATE_LOGIN) return null;
    return { state: "success", description: "Renovate update: not subject to Claude review" };
  }
  if (event.action !== "edited" || !event.changes?.base) return null;
  // Renovate's own retarget of a head only Renovate wrote: no review ever
  // judged it, so there is none on the old base to withdraw.
  if (renovateOnly(t, repo, event) !== null) return null;
  return {
    state: "failure",
    description: "Base changed: a Claude review on the new base is required",
  };
}

/**
 * Hands on the status `approval` decided for the event's head; returns the line
 * to log. The status is appended to `output`, the step's `GITHUB_OUTPUT`, for
 * the job that writes it as the review approval App (ADR-0004). Nothing here
 * writes it to GitHub.
 */
export function publishApproval(t, repo, event, run, output = undefined) {
  const decided = approval(t, repo, event);
  const head = event.pull_request.head.sha;
  if (decided === null) return `no ${APPROVED_LABEL} status for this event on ${head}`;
  const fields = {
    state: decided.state,
    context: APPROVED_LABEL,
    description: decided.description,
    target_url: `https://github.com/${repo}/actions/runs/${run}`,
  };
  recordStatus(output, head, fields);
  return `${APPROVED_LABEL} ${decided.state} on ${head}: ${decided.description}`;
}

/** The `gh` transport the workflow runs with: it only reads, with the job's `GITHUB_TOKEN`. */
export function ghTransport() {
  const gh = (args) =>
    execFileSync("gh", args, {
      encoding: "utf8",
      timeout: 30_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
  return {
    api: (path) => JSON.parse(gh(["api", path])),
  };
}

export function main(argv, env, t = ghTransport()) {
  const mode = argv[0];
  if (!["hold", "approval"].includes(mode) || !env.GITHUB_EVENT_PATH || !env.GITHUB_REPOSITORY) {
    console.error(USAGE);
    return 2;
  }
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  const number = event.pull_request?.number;
  if (!Number.isSafeInteger(number)) throw new Error("the event names no pull request");
  if (mode === "hold") {
    const result = hold(t, env.GITHUB_REPOSITORY, number);
    if (result.held) {
      console.error(`::error::${result.line}`);
      return 1;
    }
    console.log(result.line);
    return 0;
  }
  const run = Number(env.GITHUB_RUN_ID);
  if (!Number.isSafeInteger(run) || run <= 0) throw new Error("GITHUB_RUN_ID is not a run");
  console.log(publishApproval(t, env.GITHUB_REPOSITORY, event, run, env.GITHUB_OUTPUT));
  return 0;
}

// realpath both sides: the bin shim's symlinked argv[1] and a direct path both
// run main(); an import by name does not.
if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  try {
    process.exitCode = main(process.argv.slice(2), process.env);
  } catch (error) {
    console.error(`::error::merge-hold: ${error.message}`);
    process.exitCode = 1;
  }
}
