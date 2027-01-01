// Files the failures on `main` that no issue names yet, without a model
// (docs/decisions/0262). `main-reds.yml` runs it once a day with the workflow's
// own token. It takes the four readings of `main-reds.mjs` and opens one issue
// per key, `<workflow file>#<job name>`.
//
// An issue names a key with a line of its own in the body:
//
//   - Key: `ci.yml#vrt`
//
// Only issues with the label `main-red` count, and only if the workflow's token
// wrote them or their author can write to the repository: anyone can open an
// issue that names a key, and it must not keep a failure from being filed. An
// open issue answers every failure of its key. A closed one answers the
// failures that started before it was closed. A person who finds that one issue
// covers a second failure adds that failure's line to the body.
//
// Job and step names come from outside this program, and a run can build a job
// name from a pull request. Every value is put inside a code span with its
// backticks and line breaks gone, so it can neither mention anyone nor add a
// line, and a key's other characters are percent-encoded, so that two names
// never become one key.
//
// Without `--write` it prints what it would file and writes nothing. `node:`
// built-ins, siblings and `gh` only, because the job installs nothing.
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { loadHarnessConfig } from "./harness-config.mjs";
import {
  ghApi,
  NO_JOB,
  parseWindow,
  readingsOf,
  repositoryOf,
  scheduleWindow,
  Unread,
} from "./main-reds.mjs";
import { repoRoot } from "./repo-root.mjs";

export const LABEL = "main-red";
/** The most issues one run opens. What is left over is filed by the next run. */
export const MAX_ISSUES = 10;
const TYPE = "Bug";
const STATUS = "Todo";
const WORKFLOW_BOT = "github-actions[bot]";
const PAGE = 100;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const RUN_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+(?:\/job\/\d+)?$/;
const KEY_PART_MAX = 100;

const USAGE =
  "usage: [REPO=<owner>/<repo>] node packages/harness/src/main-reds-file.mjs <hours> [--write]\n" +
  "  without --write it prints what it would file and writes nothing\n" +
  "  exit 0: every failure has an issue or was left out, 2: usage, 3: a reading or a filing is missing";

/** One side of a key: the plain characters as they are, every other byte as `%XX`. */
function keyPart(text) {
  const encoded = text.replace(/[^A-Za-z0-9 ._/()<>:,+=-]/gu, (character) =>
    [...Buffer.from(character)]
      .map((byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`)
      .join(""),
  );
  if (encoded.length <= KEY_PART_MAX) return encoded;
  const digest = createHash("sha256").update(text).digest("hex").slice(0, 16);
  return `${encoded.slice(0, KEY_PART_MAX - 17)}%${digest}`;
}

/** The key an issue names: exactly one `#`, between the file and the job. */
export const keyOf = ({ file, name }) => `${keyPart(file)}#${keyPart(name)}`;

const keyLine = (key) => `- Key: \`${key}\``;

/** Free text as the content of a one-line code span. */
const spanText = (text) =>
  [...text.replace(/[\p{C}\p{Z}`]+/gu, " ").trim()].slice(0, 200).join("") || "(no name)";

/** The title and body of the issue for one failure. */
export function issueOf(red) {
  const file = keyPart(red.file);
  const job = keyPart(red.name);
  const none = red.name === NO_JOB;
  // A title has no code span, so the brackets of a tag's placeholder go.
  const plain = (text) => text.replace(/[<>]/g, "");
  return {
    title: plain(none ? `${file} failed without a failed job` : `The ${job} job of ${file} failed`),
    body: [
      none
        ? `A run of \`${file}\` failed, and none of its jobs did.`
        : `The job \`${job}\` of \`${file}\` failed.`,
      "No pull request waits for this run, so this issue reports the failure.",
      "",
      keyLine(keyOf(red)),
      `- Failed step: \`${spanText(red.step)}\``,
      `- Latest failure: ${red.at}`,
      `- Run: ${RUN_URL.test(red.url) ? red.url : "unknown"}`,
      `- Failed runs: ${red.redRuns}`,
      "",
      "A workflow without a model wrote this issue from the GitHub Actions API.",
      "It read no log, so the cause is unknown.",
      "A later failure of the same job gets no new issue while this one is open.",
      "",
    ].join("\n"),
  };
}

/** The failures of every reading, one row per key with its newest failure, oldest first. */
function merged(reds) {
  const rows = new Map();
  for (const red of reds) {
    const key = keyOf(red);
    const held = rows.get(key);
    const newest = held === undefined || red.at > held.at ? red : held;
    rows.set(key, { ...newest, key, redRuns: red.redRuns + (held?.redRuns ?? 0) });
  }
  return [...rows.values()].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}

const isIssue = (row) =>
  Number.isSafeInteger(row?.number) &&
  (row.state === "open" || row.state === "closed") &&
  (typeof row.body === "string" || row.body === null) &&
  Array.isArray(row.labels);

/** Every issue one list holds, page by page, or `Unread`. */
function issuesOf(api, repo, query) {
  const issues = [];
  for (let page = 1; ; page += 1) {
    const what = `the issues labelled ${LABEL}`;
    let rows;
    try {
      rows = api(
        `repos/${repo}/issues?labels=${LABEL}&${query}&sort=created&direction=asc&per_page=${PAGE}&page=${page}`,
      );
    } catch (error) {
      throw new Unread(`${what}: ${error.message}`);
    }
    if (!Array.isArray(rows) || !rows.every(isIssue)) throw new Unread(`${what}: not issues`);
    issues.push(...rows.filter((row) => row.labels.some((label) => label?.name === LABEL)));
    if (rows.length < PAGE) return issues;
  }
}

/** Whether an issue's author may answer for a failure; one read per person, or `Unread`. */
function trustedBy(api, repo) {
  const known = new Map();
  return ({ user }) => {
    if (user?.login === WORKFLOW_BOT && user.type === "Bot") return true;
    if (typeof user?.login !== "string") return false;
    if (!known.has(user.login)) {
      let permission;
      try {
        permission = api(
          `repos/${repo}/collaborators/${encodeURIComponent(user.login)}/permission`,
        )?.permission;
      } catch (error) {
        if (!/HTTP 404/.test(error.message)) {
          throw new Unread(`whether ${user.login} can write: ${error.message}`);
        }
      }
      known.set(user.login, permission === "admin" || permission === "write");
    }
    return known.get(user.login);
  };
}

const names = (issue, key) =>
  (issue.body ?? "").split(/\r?\n/).some((line) => line.trimEnd() === keyLine(key));

/**
 * @param {string[]} argv
 * @param {{api?: (path: string, body?: object) => unknown, now?: number,
 *   env?: Record<string, string | undefined>, root?: string,
 *   out?: (line: string) => void, err?: (line: string) => void}} [seams]
 * @returns {Promise<number>} The exit code.
 */
export async function main(argv, seams = {}) {
  const {
    api = ghApi,
    now = Date.now(),
    env = process.env,
    root = repoRoot(),
    out = (line) => console.log(line),
    err = (line) => console.error(line),
  } = seams;
  const write = argv.at(-1) === "--write";
  const window = parseWindow(write ? argv.slice(0, -1) : argv, now);
  if (window === null) {
    err(USAGE);
    return 2;
  }
  const config = await loadHarnessConfig(root);
  const repo = repositoryOf(env, config);
  let status = 0;
  const missing = (what) => {
    err(`main-reds-file: ${what}`);
    status = 3;
  };

  const reds = [];
  const leftOut = new Map();
  for (const reading of readingsOf(api, repo, window)) {
    try {
      const read = reading();
      out(read.count);
      for (const red of read.reds) {
        if (config.mainReds.unfiledWorkflows.includes(red.file)) {
          leftOut.set(red.file, (leftOut.get(red.file) ?? 0) + 1);
        } else if (INSTANT.test(red.at)) reds.push(red);
        else missing(`unread — a failure of ${keyOf(red)} has no time`);
      }
    } catch (error) {
      if (!(error instanceof Unread)) throw error;
      missing(`unread — ${error.message}`);
    }
  }
  // The names and steps of these stay out of the log, which is as public as the issues.
  for (const [file, count] of leftOut) {
    out(
      `main-reds-file: left out ${count} failed jobs of ${file}: mainReds.unfiledWorkflows keeps them out of the issues`,
    );
  }

  let issues;
  try {
    // A closed issue answers a failure only if it was closed after it, and so
    // was updated inside the longest reading's window.
    const { since } = scheduleWindow(window.until);
    issues = [
      ...issuesOf(api, repo, "state=open"),
      ...issuesOf(api, repo, `state=closed&since=${since}`),
    ];
  } catch (error) {
    if (!(error instanceof Unread)) throw error;
    missing(`unread — ${error.message}; nothing is filed without them`);
    return status;
  }

  const isTrusted = trustedBy(api, repo);
  let filed = 0;
  for (const red of merged(reds)) {
    const { key } = red;
    try {
      const naming = issues.filter((issue) => names(issue, key) && isTrusted(issue));
      const answer =
        naming.find((issue) => issue.state === "open") ??
        naming.find((issue) => issue.closed_at > red.at);
      if (answer !== undefined) {
        out(`main-reds-file: ${key}: #${answer.number} (${answer.state}) names it`);
        continue;
      }
    } catch (error) {
      if (!(error instanceof Unread)) throw error;
      missing(`${key}: not filed — ${error.message}`);
      continue;
    }
    if (filed === MAX_ISSUES) {
      missing(
        `${key}: not filed — this run has opened ${MAX_ISSUES} issues; the next run files it`,
      );
      continue;
    }
    filed += 1;
    const issue = issueOf(red);
    if (!write) {
      out(`main-reds-file: ${key}: would file "${issue.title}"\n${issue.body}`);
      continue;
    }
    try {
      const made = api(`repos/${repo}/issues`, {
        ...issue,
        labels: [LABEL],
        type: TYPE,
        status: STATUS,
      });
      out(`main-reds-file: ${key}: filed #${made?.number}`);
      // GitHub drops a field that the token may not set, without an error.
      const unset = [
        made?.labels?.some((label) => label?.name === LABEL) ? null : `the label ${LABEL}`,
        made?.type?.name === TYPE ? null : `the type ${TYPE}`,
        made?.status?.name === STATUS ? null : `the status ${STATUS}`,
      ].filter(Boolean);
      if (unset.length > 0) missing(`${key}: #${made?.number} is without ${unset.join(", ")}`);
    } catch (error) {
      missing(`${key}: not filed — ${error.message}`);
    }
  }
  return status;
}

// Run only as a command: an import by a suite runs nothing.
if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  process.exitCode = await main(process.argv.slice(2));
}
