// The loop ledger's grammar (docs/decisions/0110): what a line of the
// untracked PROGRESS.md may say, in one module shared by its one writer
// (progress-append.mjs), its reader (progress-tail.mjs) and its rotation
// (compact-progress.mjs). The ledger is a typed record of RESULTS — three
// kinds, each with a fixed spelling, and no kind whose meaning is an
// instruction (a free-text field can still carry any sentence; what the
// grammar closes is the KIND a reader may act on). Run parameters — a seeded
// loop's project included (ADR-0218) — live in the loop input, and permanent
// rules in the repository. `pending` records a write that an outage kept from
// GitHub, closed by `resolved` once the write is made. A wait is not a
// result: an issue that waits for an event, or for the maintainer, says so on
// the issue (its labels, a comment), and no line here repeats it.
//
// A line outside the grammar (the prose the ledger accumulated before it had
// one, and the retired `seed` kind) parses to `kind: null`, and a rotation
// reading this module carries it nowhere — it is archived by age like any
// closed entry.
import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { githubIssueUrl, githubPrUrl, githubUnit } from "./github-unit.ts";

export const LEDGER_NAME = "PROGRESS.md";
export const ARCHIVE_NAME = "PROGRESS-archive.md";
export const HEADER_PREFIX = "[ledger]";

/** The only kinds a line may carry, in the order the usage text lists them. */
export const KINDS = Object.freeze(["done", "pending", "loop-end"]);

/** A typed line: `- <YYYY-MM-DD>: <kind> <body>`. */
const ENTRY = /^- (\d{4}-\d{2}-\d{2}): (\S+)(?: (.*))?$/;
const DONE_BODY = /^(github:\S+) (\S+) (\S+) — (.*)$/;
const DONE_TAIL = /^(.*?)(?: \/ newly-unblocked: (.*?))?(?: \/ learning: (.*?))?$/;
const PENDING_OPEN = /^(\S+) — (.*)$/;
// The writer uses `resolved`. `解消` ("resolved") is the marker closed lines
// carry in earlier ledgers; the ledger is untracked, so those
// lines cannot be migrated and the reader keeps accepting them.
const PENDING_CLOSE = /^(\S+) (?:resolved|解消)(?: — (.*))?$/;
const LOOP_END_BODY = /^— (.*)$/;

const DEP = /^[A-Za-z0-9_-]+$/;

function validDep(dep) {
  try {
    return DEP.test(dep) || Boolean(githubUnit(dep));
  } catch {
    return false;
  }
}

/**
 * Throw unless the key and the issue URL name one issue, and the PR is in the
 * repository of that issue or in one that `pullRequestRepositories` names
 * (`ledger.pullRequestRepositories` of the harness config): a repository's
 * issues may track a change that lands in a sibling repository.
 */
function assertDone(issue, issueUrl, pr, pullRequestRepositories = []) {
  const repository = githubIssueUrl(issueUrl, githubUnit(issue));
  const changed = githubPrUrl(pr).repository;
  if (changed !== repository && !pullRequestRepositories.includes(changed))
    throw new TypeError(
      `GitHub PR repository mismatch: ${changed} is neither ${repository}, the repository of the issue, nor named in ledger.pullRequestRepositories of harness.config.mjs`,
    );
}

export class LedgerError extends Error {}

const untyped = (line) => ({ kind: null, raw: line });

/**
 * Read one ledger line. Typed lines come back with their fields; anything
 * else — old prose, a header, a typed kind with a body off its spelling —
 * comes back as `{ kind: null, raw }`, which no rotation carries forward.
 * `pullRequestRepositories` is the writer's list of sibling repositories.
 * A reader that passes none does not type a `done` line whose PR is in one.
 * The rotation passes none, because it decides from `pending` lines alone.
 */
export function parseEntry(line, { pullRequestRepositories } = {}) {
  const m = ENTRY.exec(line);
  if (!m) return untyped(line);
  const [, date, kind, body = ""] = m;
  switch (kind) {
    case "done": {
      const d = DONE_BODY.exec(body);
      if (!d) return untyped(line);
      const [, issue, issueUrl, pr, rest] = d;
      try {
        assertDone(issue, issueUrl, pr, pullRequestRepositories);
      } catch {
        return untyped(line);
      }
      const [, summary, unblocked, learning] = DONE_TAIL.exec(rest);
      return { kind, date, issue, issueUrl, pr, summary, unblocked, learning };
    }
    case "pending": {
      const close = PENDING_CLOSE.exec(body);
      if (close && validDep(close[1]))
        return { kind, date, dep: close[1], closed: true, note: close[2] };
      const open = PENDING_OPEN.exec(body);
      if (!open || !validDep(open[1])) return untyped(line);
      return { kind, date, dep: open[1], closed: false, what: open[2] };
    }
    case "loop-end": {
      const e = LOOP_END_BODY.exec(body);
      if (!e) return untyped(line);
      return { kind, date, reason: e[1] };
    }
    default:
      return untyped(line);
  }
}

/** The key an open entry closes on: the same dep. */
export function entryKey(entry) {
  if (entry.kind === "pending") return `pending ${entry.dep}`;
  return null;
}

function text(name, value) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new LedgerError(`${name} is required`);
  }
  if (/[\r\n]/.test(value)) throw new LedgerError(`${name} must not contain a newline`);
  return value;
}

function optionalText(name, value) {
  return value === undefined || value === "" ? undefined : text(name, value);
}

/**
 * Build one ledger line for `kind` from `fields`. The date is the script's own
 * (UTC) — a caller cannot backdate a line. Throws LedgerError on a field off
 * its spelling, and on a line that would not read back as the fields it was
 * built from (a summary carrying ` / learning: ` would otherwise be re-read as
 * a learning); the CLI turns both into exit 2 and writes nothing.
 * `pullRequestRepositories` lists the repositories, other than that of the
 * issue, that the PR of a `done` line may be in; without it, none.
 */
export function formatEntry(kind, fields = {}, { pullRequestRepositories } = {}) {
  if (!KINDS.includes(kind)) throw new LedgerError(`unknown kind: ${JSON.stringify(kind)}`);
  const { body, expected } = bodyFor(kind, fields, pullRequestRepositories);
  const date = new Date().toISOString().slice(0, 10);
  const line = `- ${date}: ${kind} ${body}`;
  if (
    !isDeepStrictEqual(parseEntry(line, { pullRequestRepositories }), { kind, date, ...expected })
  ) {
    throw new LedgerError(`line does not read back as its fields: ${line}`);
  }
  return line;
}

function bodyFor(kind, fields, pullRequestRepositories) {
  switch (kind) {
    case "done": {
      const issue = text("issue", fields.issue);
      const issueUrl = text("issue-url", fields.issueUrl);
      const pr = text("pr", fields.pr);
      try {
        assertDone(issue, issueUrl, pr, pullRequestRepositories);
      } catch (error) {
        throw new LedgerError(error.message);
      }
      const summary = text("summary", fields.summary);
      const unblocked = optionalText("unblocked", fields.unblocked);
      const learning = optionalText("learning", fields.learning);
      return {
        body:
          `${issue} ${issueUrl} ${pr} — ${summary}` +
          (unblocked ? ` / newly-unblocked: ${unblocked}` : "") +
          (learning ? ` / learning: ${learning}` : ""),
        expected: { issue, issueUrl, pr, summary, unblocked, learning },
      };
    }
    case "pending": {
      const dep = text("dep", fields.dep);
      if (!validDep(dep)) throw new LedgerError(`invalid dependency key: ${dep}`);
      if (fields.closed) {
        const note = optionalText("note", fields.note);
        return {
          body: `${dep} resolved${note ? ` — ${note}` : ""}`,
          expected: { dep, closed: true, note },
        };
      }
      const what = text("what", fields.what);
      return { body: `${dep} — ${what}`, expected: { dep, closed: false, what } };
    }
    case "loop-end": {
      const reason = text("reason", fields.reason);
      return { body: `— ${reason}`, expected: { reason } };
    }
    default:
      throw new LedgerError(`unknown kind: ${kind}`);
  }
}

/**
 * Where the ledger lives: MW_PROGRESS_LEDGER_DIR (a test seam), else the main
 * worktree — the first entry of `git worktree list` (ADR-0110).
 */
export function resolveLedgerDir() {
  const override = process.env.MW_PROGRESS_LEDGER_DIR;
  if (override) return override;
  let out;
  try {
    out = execFileSync("git", ["worktree", "list", "--porcelain"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    // A cwd that is no repository: one line naming the seam, never a stack.
    throw new LedgerError(
      "could not resolve the main worktree (`git worktree list` failed) — run it from inside the repo, or set MW_PROGRESS_LEDGER_DIR",
    );
  }
  const first = out.split("\n").find((line) => line.startsWith("worktree "));
  if (!first) throw new LedgerError("could not resolve the main worktree from `git worktree list`");
  return first.slice("worktree ".length);
}
