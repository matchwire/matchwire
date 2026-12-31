#!/usr/bin/env node
// The loop ledger's reader (docs/decisions/0110): `just progress-tail` prints
// the main worktree's PROGRESS.md as it is — typed lines and older prose
// alike, resolved through the same module the writer uses, so a reader never
// guesses which checkout holds the ledger. The archive beside it is never read
// here: history beyond the tail lives in merged PR bodies and GitHub Issues.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { LEDGER_NAME, LedgerError, resolveLedgerDir } from "./progress-ledger.mjs";

let dir;
try {
  dir = resolveLedgerDir();
} catch (error) {
  if (!(error instanceof LedgerError)) throw error;
  console.error(error.message);
  process.exit(2);
}

const ledgerPath = join(dir, LEDGER_NAME);
if (!existsSync(ledgerPath)) {
  console.log(
    `progress-tail: no ${LEDGER_NAME} in ${dir} — rebuild the recent log from merged PR bodies`,
  );
  process.exit(0);
}
process.stdout.write(readFileSync(ledgerPath, "utf8"));
