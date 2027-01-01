#!/usr/bin/env node
// The loop ledger's one writer (docs/decisions/0110): `just progress-append
// <kind> …` builds one typed line (progress-ledger.mjs) and appends it
// to the main worktree's PROGRESS.md in a single append — no read-modify-write,
// so parallel loops may append concurrently. Anything off the grammar exits 2
// before the file is touched; the written line goes to stdout so the caller
// can carry it into a report verbatim. A `done` line's pull request may be
// outside the repository of its issue only in a repository that
// `ledger.pullRequestRepositories` names in the `harness.config.mjs` of the
// ledger's directory: the main worktree, so the list is that checkout's and a
// unit's branch does not change it by editing its own config.
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { loadHarnessConfig } from "./harness-config.mjs";
import {
  formatEntry,
  KINDS,
  LEDGER_NAME,
  LedgerError,
  resolveLedgerDir,
} from "./progress-ledger.mjs";

const USAGE = `usage: just progress-append <kind> …   (kinds: ${KINDS.join(" | ")})
  done     github:<repositoryId>:<issueId>:<number> <pr-url> '<summary>' --issue-url <issue-url> [--unblocked '<…>'] [--learning '<…>']
           — the PR is in the repository of the issue, or in one that
             ledger.pullRequestRepositories of harness.config.mjs names
  pending  <dep> '<what>'            — an update that could not be written
  pending  <dep> resolved ['<note>']  — closes it
  loop-end '<reason>'                — a run's exit
The date is the script's own (UTC). No kind holds an instruction: run
parameters live in the loop input, permanent rules in the repository.`;

function fail(message) {
  console.error(message);
  console.error(USAGE);
  process.exit(2);
}

function fieldsFor(kind, args) {
  switch (kind) {
    case "done": {
      const [issue, pr, summary, ...rest] = args;
      const fields = { issue, pr, summary };
      for (let i = 0; i < rest.length; i += 2) {
        const flag = rest[i];
        const value = rest[i + 1];
        if (flag === "--unblocked") fields.unblocked = value;
        else if (flag === "--learning") fields.learning = value;
        else if (flag === "--issue-url") fields.issueUrl = value;
        else fail(`unexpected argument: ${flag}`);
        if (value === undefined || value.trim() === "") fail(`${flag} needs a value`);
      }
      return fields;
    }
    case "pending": {
      const [dep, second, note, ...rest] = args;
      if (rest.length > 0) fail(`unexpected argument: ${rest[0]}`);
      // Accept the earlier spelling `解消` ("resolved") and always write `resolved`.
      if (second === "resolved" || second === "解消") return { dep, closed: true, note };
      if (note !== undefined) fail(`unexpected argument: ${note}`);
      return { dep, closed: false, what: second };
    }
    case "loop-end": {
      const [reason, ...rest] = args;
      if (rest.length > 0) fail(`unexpected argument: ${rest[0]}`);
      return { reason };
    }
    default:
      return fail(`unknown kind: ${JSON.stringify(kind)}`);
  }
}

/** The sibling repositories that the config beside the ledger names. */
async function ledgerOptions(ledgerDir) {
  try {
    return (await loadHarnessConfig(ledgerDir)).ledger;
  } catch (error) {
    throw new LedgerError(error.message);
  }
}

const [kind, ...args] = process.argv.slice(2);
if (kind === undefined || !KINDS.includes(kind))
  fail(`unknown kind: ${JSON.stringify(kind ?? "")}`);

let line;
let ledgerPath;
try {
  const fields = fieldsFor(kind, args);
  const ledgerDir = resolveLedgerDir();
  // Only a `done` line reads the config, so a broken file cannot keep a run
  // from recording its exit or a write that an outage prevented.
  const options = kind === "done" ? await ledgerOptions(ledgerDir) : {};
  line = formatEntry(kind, fields, options);
  ledgerPath = join(ledgerDir, LEDGER_NAME);
} catch (error) {
  if (error instanceof LedgerError) fail(error.message);
  throw error;
}

appendFileSync(ledgerPath, `${line}\n`);
console.log(line);
