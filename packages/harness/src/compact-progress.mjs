#!/usr/bin/env node
// Rotates the untracked loop ledger PROGRESS.md (docs/decisions/0110) into a
// bounded rolling tail — the body of `just progress-compact`. The
// ledger is re-read whole at every rehydrate, so its read cost must stay
// fixed while its write side stays append-only: this script is the one
// sanctioned read-modify-write; the one appender (progress-append.mjs) keeps
// to a single append.
//
// Over the trigger budget, the oldest lines move to PROGRESS-archive.md next
// to the ledger (append-ordered, machine-local, best-effort — durable history
// lives in merged PR bodies + GitHub Issues), the newest lines stay within the keep
// budget, and a single `[ledger]` header line records the rotation. Which
// lines are OPEN is decided by the grammar (progress-ledger.mjs): a `pending`
// whose last mention is not `resolved` is carried forward regardless of age; every
// other line — `done`, `loop-end`, and the untyped prose the ledger
// accumulated before it had a grammar — rotates by age. Under the trigger budget the script is a no-op,
// so callers run it unconditionally.
//
// Concurrency: the rewrite is temp-file + atomic rename, with a change check
// just before the swap and a bounded retry. An append arriving inside the
// remaining swap window is lost from the live tail only — the same failure
// class ADR-0110 accepts for a crash between merge and append, healed the
// same way (self-heal re-records any merged PR whose line is missing).
//
// Test seams: MW_PROGRESS_LEDGER_DIR overrides main-worktree resolution;
// MW_PROGRESS_COMPACT_{MAX_BYTES,KEEP_BYTES,MIN_KEEP_LINES} override budgets.
import {
  appendFileSync,
  existsSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  ARCHIVE_NAME,
  entryKey,
  HEADER_PREFIX,
  LEDGER_NAME,
  LedgerError,
  parseEntry,
  resolveLedgerDir,
} from "./progress-ledger.mjs";

const MAX_RETRIES = 3;

function intEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isInteger(value) || value <= 0) {
    console.error(`${name} must be a positive integer, got: ${raw}`);
    process.exit(2);
  }
  return value;
}

const MAX_BYTES = intEnv("MW_PROGRESS_COMPACT_MAX_BYTES", 32768);
const KEEP_BYTES = intEnv("MW_PROGRESS_COMPACT_KEEP_BYTES", 16384);
const MIN_KEEP_LINES = intEnv("MW_PROGRESS_COMPACT_MIN_KEEP_LINES", 20);

// An open entry is one whose LAST mention has not closed it: the ledger
// records an outage as a `pending <dep>` line later paired with its
// `resolved` line.
function openKeys(entries) {
  const lastVerdict = new Map();
  for (const entry of entries) {
    const key = entryKey(entry);
    if (key !== null) lastVerdict.set(key, !entry.closed);
  }
  return new Set([...lastVerdict.entries()].filter(([, open]) => open).map(([key]) => key));
}

function lineBytes(line) {
  return Buffer.byteLength(line, "utf8") + 1;
}

function plan(text) {
  const lines = text.split("\n").filter((line, i, all) => {
    if (line.startsWith(HEADER_PREFIX)) return false;
    return !(line === "" && i === all.length - 1);
  });
  const entries = lines.filter((line) => line !== "");
  if (entries.length <= MIN_KEEP_LINES) return null;

  let keepCount = 0;
  let kept = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const cost = lineBytes(entries[i]);
    if (keepCount >= MIN_KEEP_LINES && kept + cost > KEEP_BYTES) break;
    kept += cost;
    keepCount++;
  }
  if (keepCount >= entries.length) return null;

  const parsed = entries.map((line) => parseEntry(line));
  const open = openKeys(parsed);
  const cut = entries.length - keepCount;
  const archived = [];
  const carried = [];
  for (const [i, line] of entries.entries()) {
    if (i >= cut) break;
    if (open.has(entryKey(parsed[i]))) carried.push(line);
    else archived.push(line);
  }
  if (archived.length === 0) return null;

  const stamp = new Date().toISOString().slice(0, 10);
  const header = `${HEADER_PREFIX} rolling tail (ADR-0110) — full history: ${ARCHIVE_NAME} on this machine + merged PR bodies; last compacted ${stamp} (${archived.length} lines archived)`;
  return {
    archived,
    liveText: `${[header, ...carried, ...entries.slice(cut)].join("\n")}\n`,
  };
}

let dir;
try {
  dir = resolveLedgerDir();
} catch (error) {
  if (!(error instanceof LedgerError)) throw error;
  console.error(error.message);
  process.exit(2);
}
const ledgerPath = join(dir, LEDGER_NAME);
const archivePath = join(dir, ARCHIVE_NAME);

if (!existsSync(ledgerPath)) {
  console.log(`progress-compact: no ${LEDGER_NAME} in ${dir} — nothing to do`);
  process.exit(0);
}

for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
  const before = statSync(ledgerPath);
  if (before.size <= MAX_BYTES) {
    console.log(`progress-compact: ${before.size}B ≤ ${MAX_BYTES}B budget — no-op`);
    process.exit(0);
  }
  const result = plan(readFileSync(ledgerPath, "utf8"));
  if (result === null) {
    console.log(
      `progress-compact: over budget but nothing archivable (≤${MIN_KEEP_LINES} lines kept as floor) — no-op`,
    );
    process.exit(0);
  }
  const after = statSync(ledgerPath);
  if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) continue;

  appendFileSync(archivePath, `${result.archived.join("\n")}\n`);
  const tempPath = `${ledgerPath}.compact-${process.pid}.tmp`;
  writeFileSync(tempPath, result.liveText);
  renameSync(tempPath, ledgerPath);
  console.log(
    `progress-compact: archived ${result.archived.length} lines to ${ARCHIVE_NAME}; live tail is now ${Buffer.byteLength(result.liveText, "utf8")}B`,
  );
  process.exit(0);
}

console.log(
  `progress-compact: ledger kept changing across ${MAX_RETRIES} attempts — skipped (safe; next rehydrate retries)`,
);
