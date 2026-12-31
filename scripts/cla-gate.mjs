#!/usr/bin/env node
// Does for the CLA gate (ADR-0090) what the pinned CLA action cannot. The
// action lists the comments of a pull request one page of 30 at a time and
// never asks for the next page, so it reads no signing comment and finds no
// prompt of its own after the 30th comment. After the last signature the action
// starts one failed run again, and it picks that run by the name of the head
// branch alone, so it can pick another pull request's run or none. This tool
// reads the commits, the signature record and the comments through the API,
// and nothing from a checkout of the pull request. `cla.yml` runs it from the
// default branch's tree, as four commands.
//
//   head     first and again after the action, given a pull request event:
//            exit 1 unless the commit of the event is the newest commit of
//            the pull request. A run reads the pull request by its number, so
//            it judges the commits that the pull request holds now, and its
//            row lands on the commit of its event. It writes nothing.
//   sign     before the action, given a comment event: add the commenter to
//            the signature record, in the action's shape, when the comment is
//            the signing sentence and they are an unsigned committer of that
//            pull request. It reads the commenter from the event and no list
//            of comments. Any other commenter changes nothing.
//   rerun    before the action, given a comment event: when no committer is
//            left to sign on that pull request, start again every run of this
//            workflow for the pull request's head commit that did not pass.
//            When the head has no run at all or GitHub refuses a start, exit 1
//            and keep one notice on the pull request that says what starts
//            the check.
//   prompts  last, given either event: delete every prompt of the action but
//            the one that was changed last, and that one too when it still
//            asks for a signature and no committer is left to sign. Given a
//            pull request event whose commit is the newest commit of the pull
//            request, it also removes the notice of `rerun`, because that run
//            is the check that the notice asked for.
//
// `head`, `sign` and `rerun` fail closed: a read that fails or is incomplete
// ends the run with exit 1. `prompts` is advice: whatever it cannot read or
// delete, it prints a warning and exits 0.
//
// A committer is the one identity that the pinned action takes for a commit.
// Who that is, and which committers the allowlist passes, are the action's own
// two rules (`src/graphql.ts`, `src/checkAllowList.ts` at the commit that
// `cla.yml` pins). They change here only with that pin. Like the action, the
// tool reads a commit's `author` and `committer` and never its message, so a
// `Co-authored-by` line changes nothing here.
//
// `prompts`, and `sign`, go when the action, a fork of it or its replacement
// reads every page of the comments. `rerun` and its notice go when it picks
// the run to start again by the head commit. `head` goes when it judges the
// commits of the run's own commit, and the comparison in `prompts` goes with
// the notice.
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readPagedEnvelope } from "../packages/harness/src/paged-read.mjs";

/** The comment that signs the CLA, as the action reads it. */
export const SENTENCE = "I have read the CLA Document and I hereby sign the CLA";
/** The first line of the notice that `rerun` keeps while the check cannot be started again. */
export const RERUN_MARKER = "<!-- cla-rerun -->";
/** The account that a workflow job's token comments as. */
export const COMMENTER = "github-actions[bot]";
/** One page of commits and of comments. A longer answer is refused or paged. */
const PAGE = 100;
/** How often `sign` writes before it gives up on a record that keeps moving. */
const WRITES = 3;
/** How long `rerun` waits between two reads of a run that has not ended, and how often. */
const WAIT_MS = 10_000;
const WAITS = 30;
const SHA = /^[0-9a-f]{40}$/;
/** The words by which the pinned action finds its own comment, and then overwrites it. */
const ACTION_WORDS = /CLA Assistant Lite bot/gi;
/**
 * How every comment that the pinned action writes ends, in its asking form and
 * in its "all signed" form. Another comment of the same account can quote the
 * action's words, and only a comment that ends like this is deleted.
 */
const ACTION_ENDING = /<sub>Posted by the \*{2,4}CLA Assistant Lite bot\*{2,4}\.<\/sub>$/;
/** The account id of github-actions, which the pinned action drops before its allowlist. */
const ACTIONS_ID = 41898282;
/**
 * Anything in a text that can be an address: a word that holds `@`, and an
 * angle bracket with what it opens, closed or not.
 */
const ADDRESS = /\S*@\S*|<[^>]*>?|>/g;
const QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      commits(first: ${PAGE}) {
        totalCount
        nodes { commit {
          oid
          author { name user { login databaseId } }
          committer { name user { login databaseId } }
        } }
      }
    }
  }
}`;
const USAGE =
  "usage: GITHUB_EVENT_PATH=<event.json> GITHUB_REPOSITORY=<owner>/<repo> MAINTAINER=<login> CLA_SIGNATURES_PATH=<path> CLA_SIGNATURES_BRANCH=<branch> [CLA_NOTICE=off] [GITHUB_RUN_ID=<a run of the CLA workflow, for rerun>] cla-gate head|sign|rerun|prompts";

const lower = (text) => (typeof text === "string" ? text.trim().toLowerCase() : "");

/**
 * The one identity that the pinned action takes for a commit: the account that
 * GitHub linked to the Git author, else the committer's account, else no
 * account and the Git author's name.
 */
export function committerOf(commit) {
  const user = commit.author?.user ?? commit.committer?.user;
  if (user) return { name: user.login, id: user.databaseId };
  return { name: (commit.author ?? commit.committer)?.name, id: null };
}

/**
 * `pass`, `unknown` or `unsigned` for a commit's identity, as the pinned action
 * judges it. The allowlist reads the login, or the name when there is no
 * account: the maintainer's exactly, and `[bot]` anywhere in it. An identity
 * with no account cannot sign.
 */
export function judgeCommitter(identity, maintainer, signed) {
  const { name, id } = identity;
  if (id === ACTIONS_ID || name === maintainer || String(name).includes("[bot]")) return "pass";
  if (!Number.isSafeInteger(id)) return "unknown";
  return signed.has(id) ? "pass" : "unsigned";
}

/**
 * The account ids of the unsigned committers, and how many identities have no
 * account. Like the action, it takes one identity for each name, the first.
 */
export function committers(commits, maintainer, record) {
  const signed = new Set(record.signedContributors.map((entry) => entry?.id));
  const names = new Set();
  const unsigned = new Set();
  let unknown = 0;
  for (const commit of commits) {
    const identity = committerOf(commit);
    if (names.has(identity.name)) continue;
    names.add(identity.name);
    const verdict = judgeCommitter(identity, maintainer, signed);
    if (verdict === "unsigned") unsigned.add(identity.id);
    if (verdict === "unknown") unknown += 1;
  }
  return { unsigned: [...unsigned], unknown };
}

/** Every commit of the pull request with its author and its committer, or a throw. */
export function readCommits(t, repo, number) {
  const [owner, name] = repo.split("/");
  const commits = t.graphql(QUERY, { owner, name, number })?.data?.repository?.pullRequest?.commits;
  if (!Array.isArray(commits?.nodes)) throw new Error("the commits could not be read");
  if (commits.totalCount !== commits.nodes.length)
    throw new Error(`${commits.nodes.length} of ${commits.totalCount} commits were read`);
  return commits.nodes.map((node) => {
    if (typeof node?.commit?.oid !== "string") throw new Error("a commit could not be read");
    return node.commit;
  });
}

/** The newest commit of the pull request, or a throw. */
function newestCommit(t, repo, number) {
  const sha = t.api(`repos/${repo}/pulls/${number}`)?.head?.sha;
  if (typeof sha !== "string" || !SHA.test(sha))
    throw new Error("the pull request could not be read");
  return sha;
}

/**
 * Whether a run for a pull request event is a run of the pull request's newest
 * commit; returns `red` for the exit status and the line to log. Every other
 * step of the job and the pinned action read the pull request by its number,
 * so they judge the commits that it holds now, while the row of the run lands
 * on the commit of its event. A run of an older commit would therefore put
 * the verdict on the newest commits onto a commit that they may not hold. It
 * is such a run when a push arrived before it started or while it ran, and
 * when it is started again after one. It writes nothing and reads no comment.
 */
export function head(t, cfg, event) {
  const number = event.pull_request?.number;
  const own = event.pull_request?.head?.sha;
  if (!Number.isSafeInteger(number)) throw new Error("the event names no pull request");
  if (typeof own !== "string" || !SHA.test(own)) throw new Error("the event names no commit");
  const newest = newestCommit(t, cfg.repo, number);
  if (own === newest)
    return { red: false, said: `This run is a run of ${own}, the newest commit of #${number}.` };
  return {
    red: true,
    said: `CLA check failed — this run is a run of commit ${own}, and the newest commit of #${number} is ${newest}. A run reads the commits that the pull request holds now, so this run cannot judge the commit that its row belongs to. The newest commit is judged by its own run. When the newest commit has no cla row, close and reopen the pull request, or push a commit to it, to start that run.`,
  };
}

/** The signature record and its blob id. A record that does not exist holds no signer. */
export function readRecord(t, cfg) {
  const file = t.api(
    `repos/${cfg.repo}/contents/${cfg.path}?ref=${encodeURIComponent(cfg.branch)}`,
  );
  if (file === null) return { sha: null, content: { signedContributors: [] } };
  let content = null;
  try {
    content = JSON.parse(Buffer.from(file.content, "base64").toString("utf8"));
  } catch {
    // Judged below with every other shape that is not a record.
  }
  if (typeof file.sha !== "string" || !Array.isArray(content?.signedContributors))
    throw new Error("the signature record could not be parsed");
  return { sha: file.sha, content };
}

/** A control character or one that changes the direction of the text around it. */
function hidden(c) {
  const n = c.codePointAt(0);
  return n < 32 || n === 127 || (n >= 0x202a && n <= 0x202e) || (n >= 0x2066 && n <= 0x2069);
}
/**
 * An answer of GitHub, made safe for a code span and a log line. It holds no
 * address, whatever the shape of the text. It never holds the action's words,
 * so no such text can make the action take the notice of this tool for its
 * own comment.
 */
function plain(text, empty, length) {
  const kept = [...String(text)].filter((c) => c !== "`" && !hidden(c)).join("");
  const named = kept.replace(ADDRESS, " ").replace(/\s+/g, " ");
  return named.replace(ACTION_WORDS, "CLA Assistant Lite-bot").trim().slice(0, length) || empty;
}

/**
 * The comments of the job's account on the pull request, read once through
 * every page: every notice of `rerun`, and every prompt of the pinned action.
 * A prompt is a comment that ends as the action's comments end. A notice is
 * never a prompt.
 */
function ownComments(t, repo, number) {
  const own = { notices: [], prompts: [] };
  for (let page = 1, more = true; more; page += 1) {
    const list = t.api(`repos/${repo}/issues/${number}/comments?per_page=${PAGE}&page=${page}`);
    if (!Array.isArray(list)) throw new Error("the comments could not be read");
    for (const c of list) {
      if (c?.user?.login !== COMMENTER || typeof c.body !== "string") continue;
      if (c.body.startsWith(RERUN_MARKER)) own.notices.push(c);
      else if (ACTION_ENDING.test(c.body.trimEnd())) own.prompts.push(c);
    }
    more = list.length === PAGE;
  }
  return own;
}

/**
 * Ends the notices of `rerun` in a run for a pull request event, when that
 * run is a run of the pull request's newest commit: only such a run is the
 * check that the notice asked for. `own` is the commit of the event. A run of
 * an older commit keeps the notice and says so. So does a run that cannot tell,
 * with a warning. The pull request is read only while a notice stands.
 */
function endNotices(t, cfg, number, own, notices, warn, log) {
  if (notices.length === 0) return;
  let newest = null;
  try {
    if (typeof own !== "string" || !SHA.test(own)) throw new Error("the event names no commit");
    newest = newestCommit(t, cfg.repo, number);
  } catch (error) {
    warn(`::warning::the notice of the CLA re-run was kept: ${error.message}`);
    return;
  }
  if (own === newest) removeNotices(t, cfg, notices, warn);
  else
    log(
      `The notice of the CLA re-run stays: this run is a run of commit ${own}, and the newest commit of #${number} is ${newest}.`,
    );
}

/** Removes the notices of `rerun`. A notice is advice, so a failure only warns. */
function removeNotices(t, cfg, notices, warn) {
  for (const notice of notices) {
    try {
      t.remove(`repos/${cfg.repo}/issues/comments/${notice.id}`);
    } catch (error) {
      warn(`::warning::the notice of the CLA re-run was not removed: ${error.message}`);
    }
  }
}

/** Why the check could not be started again: no run, or the run that GitHub refused and its answer. */
function reasonOf(refusal) {
  if (refusal === null) return "No run of the check exists for the newest commit";
  const said = plain(refusal.said, "no reason given", 200);
  return `GitHub refused to start run ${refusal.run} again and answered \`${said}\``;
}

/**
 * The notice for a pull request on which everyone has signed and the check
 * could not be started again. `refusal` is null when the head has no run. It
 * mentions nobody and holds no address, and what GitHub answered is cleaned,
 * so it never holds the words by which the pinned action finds its own
 * comment.
 */
export function rerunNotice(repo, refusal) {
  return [
    RERUN_MARKER,
    "**CLA: the check was not started again**",
    "",
    `Everyone whom the \`cla\` check asks on this pull request has signed the [CLA](https://github.com/${repo}/blob/main/CLA.md). The check of this pull request could not be started again, so its row can still be red.`,
    "",
    `${reasonOf(refusal)}.`,
    "",
    "To start the check, the author closes and reopens this pull request, or pushes a commit to it. A maintainer can do the same.",
  ].join("\n");
}

/** Keeps one notice on the pull request, edited in place. A failure only warns. */
function keepNotice(t, cfg, number, refusal, warn) {
  if (!cfg.notice) return;
  try {
    const body = rerunNotice(cfg.repo, refusal);
    const [notice] = ownComments(t, cfg.repo, number).notices;
    if (notice === undefined)
      t.write("POST", `repos/${cfg.repo}/issues/${number}/comments`, { body });
    else if (notice.body !== body)
      t.write("PATCH", `repos/${cfg.repo}/issues/comments/${notice.id}`, { body });
  } catch (error) {
    warn(`::warning::the notice of the CLA re-run was not written: ${error.message}`);
  }
}

/** Every run that one list names, read by the repository's one paging rule, or a throw. */
function allRuns(t, list) {
  try {
    return readPagedEnvelope(t.api, list, "workflow_runs");
  } catch (error) {
    if (error.reason === "query") throw error.cause;
    throw new Error(
      error.reason === "partial"
        ? `${error.fetched} of ${error.totalCount} runs were read`
        : "the runs of the CLA workflow could not be read",
    );
  }
}

/**
 * The `pull_request_target` runs of one workflow for the head of a pull
 * request, read through every page. GitHub filters by the head commit and the
 * event, and each run is compared again here. A run does not name its pull
 * request (`pull_requests` follows the branch name and is empty for a fork),
 * so the head commit, the head branch and the head repository select it. A
 * pull request whose head repository was deleted names none, and the commit
 * and the branch then select alone.
 */
function headRuns(t, repo, workflow, head) {
  const runs = allRuns(
    t,
    `repos/${repo}/actions/workflows/${workflow}/runs?event=pull_request_target&head_sha=${head.sha}&`,
  );
  if (!runs.every((run) => Number.isSafeInteger(run?.id)))
    throw new Error("a run of the CLA workflow could not be read");
  return runs.filter(
    (run) =>
      run.event === "pull_request_target" &&
      run.head_sha === head.sha &&
      run.head_branch === head.ref &&
      (head.repo === null || run.head_repository?.id === head.repo),
  );
}

/**
 * Starts the check of the pull request's own head again once no committer is
 * left to sign, and returns what happened: `red` for the exit status, the line to
 * log and the ids of the runs it started. The pinned action picks the run to
 * start again by the name of the head branch alone. This picks every run of
 * this workflow for the head commit, the head branch and the head repository
 * of the pull request, and starts each one that did not pass. `runId` is the
 * run that this step is part of, from which it reads the workflow.
 */
export function rerun(t, cfg, event, runId, warn = console.error) {
  const number = event.issue?.number;
  const idle = (said) => ({ red: false, said: `${said}; nothing started`, started: [] });
  if (!event.issue?.pull_request || !Number.isSafeInteger(number))
    return idle("not a comment on a pull request");
  const pull = t.api(`repos/${cfg.repo}/pulls/${number}`);
  const head = { sha: pull?.head?.sha, ref: pull?.head?.ref, repo: pull?.head?.repo?.id ?? null };
  if (!SHA.test(head.sha) || typeof head.ref !== "string" || typeof pull.state !== "string")
    throw new Error("the pull request could not be read");
  if (pull.state !== "open") return idle(`#${number} is not open`);

  const record = readRecord(t, cfg).content;
  const due = committers(readCommits(t, cfg.repo, number), cfg.maintainer, record);
  if (due.unsigned.length + due.unknown > 0)
    return idle(
      `someone is left to sign on #${number}, or GitHub ties a commit to no account, so the check would fail again`,
    );

  const workflow = t.api(`repos/${cfg.repo}/actions/runs/${runId}`)?.workflow_id;
  if (!Number.isSafeInteger(workflow))
    throw new Error("the workflow of this run could not be read");
  let runs = headRuns(t, cfg.repo, workflow, head);
  // A run that has not ended may have read the record before the signature was written.
  for (let waits = 0; runs.some((run) => run.status !== "completed"); waits += 1) {
    if (waits === WAITS) {
      const open = runs.filter((run) => run.status !== "completed").map((run) => run.id);
      return {
        red: true,
        said: `CLA re-run was not started — run ${open.join(", ")} of the head of #${number} had not ended after ${(WAITS * WAIT_MS) / 60_000} minutes. Post the comment recheck on the pull request once it has ended.`,
        started: [],
      };
    }
    t.wait(WAIT_MS);
    runs = headRuns(t, cfg.repo, workflow, head);
  }

  const started = [];
  let refused = null;
  for (const run of runs.filter((r) => r.conclusion !== "success")) {
    const path = `repos/${cfg.repo}/actions/runs/${run.id}`;
    try {
      t.start(`${path}/rerun`);
      started.push(run.id);
    } catch (error) {
      // It may be running again: another run of this job can have started it, and
      // GitHub's list can still show a run as ended just after it was started.
      let status = null;
      try {
        status = t.api(path)?.status;
      } catch {
        // The refusal stands.
      }
      if (typeof status !== "string" || status === "completed")
        refused ??= { run: run.id, said: error.message };
    }
  }
  if (runs.length === 0 || refused !== null) {
    keepNotice(t, cfg, number, refused, warn);
    return {
      red: true,
      said: `CLA re-run could not start the check of #${number} — ${reasonOf(refused)}. Close and reopen the pull request, or push a commit to it.`,
      started,
    };
  }
  if (cfg.notice) {
    try {
      removeNotices(t, cfg, ownComments(t, cfg.repo, number).notices, warn);
    } catch (error) {
      warn(`::warning::the notice of the CLA re-run was not removed: ${error.message}`);
    }
  }
  const said =
    started.length > 0
      ? `started run ${started.join(", ")} of the head of #${number} again`
      : `no run of the head of #${number} is left to start: each one passed or is running again`;
  return { red: false, said, started };
}

/**
 * Deletes the prompts of the pinned action that it left behind, and returns
 * how many prompts it found and the ids of those it deleted. The action finds
 * its prompt only among the first 30 comments, and posts one more in every run
 * in which it finds none and a committer has not signed. The prompt that was
 * changed last is the current one, and every other one goes. The current one
 * goes too when it still holds the signing sentence and no committer is left
 * unsigned or without an account.
 *
 * `run` is null on a comment event, and on a pull request event it holds the
 * commit of that event. A run of the pull request's newest commit is the
 * check that the notice of `rerun` asked for, so the notice goes as soon as
 * the comments are read, whatever is read after them. A run of an older
 * commit keeps the notice: it can be a run that the action started again by
 * the branch name, while the newest commit still has no run. On a comment
 * event the notice stays, because `rerun` may have written it in this run.
 * Nothing here fails the run.
 */
export function prompts(t, cfg, number, warn = console.error, run = null, log = console.log) {
  const deleted = [];
  let found = 0;
  try {
    const own = ownComments(t, cfg.repo, number);
    if (run !== null && cfg.notice) endNotices(t, cfg, number, run.commit, own.notices, warn, log);
    const stale = own.prompts;
    found = stale.length;
    const changed = (c) => Date.parse(c.updated_at) || 0;
    stale.sort((a, b) => changed(a) - changed(b) || a.id - b.id);
    const current = stale.pop();
    if (current?.body.includes(SENTENCE)) {
      const commits = readCommits(t, cfg.repo, number);
      const due = committers(commits, cfg.maintainer, readRecord(t, cfg).content);
      if (due.unsigned.length + due.unknown === 0) stale.push(current);
    }
    for (const prompt of stale) {
      try {
        t.remove(`repos/${cfg.repo}/issues/comments/${prompt.id}`);
        deleted.push(prompt.id);
      } catch (error) {
        warn(`::warning::a prompt of the CLA action was not deleted: ${error.message}`);
      }
    }
  } catch (error) {
    warn(`::warning::the prompts of the CLA action were not read: ${error.message}`);
  }
  return { found, deleted };
}

/**
 * Records the commenter's signature when they are an unsigned committer of the
 * pull request they commented on; returns the line to log. It takes the commenter from the event and reads no list of comments, so
 * the place of the comment in the conversation does not matter. The entry and
 * the commit message are the action's, and the write names the blob it read.
 */
export function sign(t, cfg, event) {
  const number = event.issue?.number;
  const who = event.comment?.user;
  if (!event.issue?.pull_request || lower(event.comment?.body) !== SENTENCE.toLowerCase())
    return "not a signing comment on a pull request; nothing recorded";
  const entry = {
    name: who?.login,
    id: who?.id,
    comment_id: event.comment.id,
    created_at: event.comment.created_at,
    repoId: event.repository?.id,
    pullRequestNo: number,
  };
  if (typeof entry.name !== "string" || typeof entry.created_at !== "string")
    throw new Error("the event names no commenter");
  if (![entry.id, entry.comment_id, entry.repoId, number].every(Number.isSafeInteger))
    throw new Error("the event is not a comment on a pull request of this repository");
  const commits = readCommits(t, cfg.repo, number);
  for (let attempt = 1; ; attempt += 1) {
    const record = readRecord(t, cfg);
    if (!committers(commits, cfg.maintainer, record.content).unsigned.includes(entry.id))
      return `${entry.name} is not an unsigned committer of #${number}; nothing recorded`;
    const signedContributors = [...record.content.signedContributors, entry];
    const text = JSON.stringify({ ...record.content, signedContributors }, null, 2);
    try {
      t.write("PUT", `repos/${cfg.repo}/contents/${cfg.path}`, {
        message: `@${entry.name} has signed the CLA in ${cfg.repo}#${number}`,
        content: Buffer.from(text).toString("base64"),
        branch: cfg.branch,
        ...(record.sha === null ? {} : { sha: record.sha }),
      });
      return `recorded the signature of ${entry.name} as a committer of #${number}`;
    } catch (error) {
      // 409 and 422 say that the record moved after it was read.
      if (![409, 422].includes(error.status) || attempt === WRITES) throw error;
    }
  }
}

/** The `gh` transport. A read of something that does not exist answers null. */
export function ghTransport() {
  const gh = (args, input) => {
    try {
      // `input` is undefined for a read, which hands the child no stdin.
      return execFileSync("gh", args, {
        encoding: "utf8",
        timeout: 30_000,
        input,
        stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      });
    } catch (error) {
      const said =
        String(error.stderr ?? "")
          .trim()
          .split("\n")[0] || error.message;
      const status = Number(/\(HTTP (\d{3})\)/.exec(said)?.[1]);
      throw Object.assign(new Error(said), { status });
    }
  };
  return {
    api: (path) => {
      try {
        return JSON.parse(gh(["api", path]));
      } catch (error) {
        if (error.status === 404) return null;
        throw error;
      }
    },
    graphql: (query, { owner, name, number }) =>
      JSON.parse(
        gh([
          "api",
          "graphql",
          "-f",
          `query=${query}`,
          "-f",
          `owner=${owner}`,
          "-f",
          `name=${name}`,
          "-F",
          `number=${number}`,
        ]),
      ),
    write: (method, path, body) =>
      JSON.parse(gh(["api", "--method", method, path, "--input", "-"], JSON.stringify(body))),
    // A delete answers with no body.
    remove: (path) => {
      gh(["api", "--method", "DELETE", path]);
    },
    // A request to run again takes no body and answers with an empty one.
    start: (path) => {
      gh(["api", "--method", "POST", path]);
    },
    wait: (ms) => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    },
  };
}

export function main(argv, env, t = ghTransport(), say = console) {
  const mode = argv[0];
  const cfg = {
    repo: env.GITHUB_REPOSITORY,
    maintainer: env.MAINTAINER,
    path: env.CLA_SIGNATURES_PATH,
    branch: env.CLA_SIGNATURES_BRANCH,
    notice: env.CLA_NOTICE !== "off",
  };
  const given = [env.GITHUB_EVENT_PATH, cfg.repo, cfg.maintainer, cfg.path, cfg.branch];
  if (mode === "rerun") given.push(/^\d+$/.test(env.GITHUB_RUN_ID ?? ""));
  if (!["head", "sign", "rerun", "prompts"].includes(mode) || !given.every(Boolean)) {
    say.error(USAGE);
    return 2;
  }
  try {
    const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
    if (mode === "sign") {
      say.log(sign(t, cfg, event));
      return 0;
    }
    if (mode === "head" || mode === "rerun") {
      const result =
        mode === "head" ? head(t, cfg, event) : rerun(t, cfg, event, env.GITHUB_RUN_ID, say.error);
      if (!result.red) say.log(result.said);
      else say.error(`::error::${result.said}`);
      return result.red ? 1 : 0;
    }
    const number = event.pull_request?.number ?? (event.issue?.pull_request && event.issue.number);
    if (!Number.isSafeInteger(number)) throw new Error("the event names no pull request");
    const run = Number.isSafeInteger(event.pull_request?.number)
      ? { commit: event.pull_request.head?.sha }
      : null;
    const { found, deleted } = prompts(t, cfg, number, say.error, run, say.log);
    say.log(`Prompts of the CLA action on #${number}: ${found} found, ${deleted.length} deleted.`);
    return 0;
  } catch (error) {
    if (mode === "prompts") {
      say.error(`::warning::the prompts of the CLA action were not read: ${error.message}`);
      return 0;
    }
    const again = {
      head: "Run the job again.",
      sign: "Post the comment again.",
      rerun: "Post the comment recheck on the pull request.",
    }[mode];
    say.error(`::error::CLA ${mode} could not finish — ${error.message}. ${again}`);
    return 1;
  }
}

// realpath both sides, so a symlinked path and a direct one both run main().
if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  process.exitCode = main(process.argv.slice(2), process.env);
}
