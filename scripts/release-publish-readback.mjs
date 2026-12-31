// The read-back the publish workflow runs after `pnpm -r publish` (ADR-0041):
// the job goes green, and the smoke job installs the release, only when this
// run sent every one of the seventeen published packages at the tag's version
// and the registry serves each of them as it was sent.
//
// What the run sent is `pnpm-publish-summary.json`, which
// `pnpm -r publish --report-summary` writes in the same job: one row per package
// that pnpm sent, with the SHA-512 of the tarball as `integrity`. pnpm skips a
// version that the registry already holds and writes no row for it, so a package
// without a row was on the registry before this run.
//
// One read is `pnpm view "<name>@<version>" version dist.integrity --json`,
// through the same user-level `.npmrc` and `NODE_AUTH_TOKEN` the publish step
// used. A read that does not return both is never thrown away: what came back —
// the exit status and the head of stderr — is printed where it happened, and only
// the names that did not answer are read again, after a pause. A name that answers
// on a later read leaves a `::notice::` saying what the earlier reads returned;
// a name that never answers leaves an `::error::` with its last read. A name that
// answers is not read again, because a published version does not change: it
// leaves an `::error::` when its integrity is not the one that was sent, or when
// this run did not send it. The names and the tag's shape come from
// `release-publish-version.mjs`; this file holds no copy of either.
//
//   node scripts/release-publish-readback.mjs <tag> <summary.json>
//
// Exit 0: this run sent all seventeen and the registry serves them as sent.
// Exit 1: at least one never answered, differs or was not sent. Exit 2: the
// arguments are not one `v<semver>` tag and one summary that can be read, and
// nothing was read from the registry.
//
// The read, the pause and the clock are arguments of `readBack`, which is how
// the test beside this file drives it. There is deliberately no environment
// seam for the registry: nothing here can point the token somewhere else.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import process from "node:process";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { PUBLISHED_PACKAGES, versionOfTag } from "./release-publish-version.mjs";

/** Reads of one name at most: the first and three more. */
export const MAX_ATTEMPTS = 4;
/** The pause before the names that did not answer are read again. */
export const RETRY_DELAY_MS = 20_000;
/** The ceiling on one read; past it the read counts as one that did not answer. */
export const READ_TIMEOUT_MS = 30_000;
/** Past this long after the start no new read begins. */
export const DEADLINE_MS = 5 * 60_000;
/** How much of a read's output one log line carries. */
export const DETAIL_LIMIT = 300;

/**
 * What the run sent at `version`: name → integrity, from the text of pnpm's
 * publish summary. Throws on a text that is not such a summary, because a row
 * that cannot be read is not a package that was skipped.
 */
export function sentAt(version, summaryText) {
  const rows = JSON.parse(summaryText)?.publishedPackages;
  if (!Array.isArray(rows)) throw new Error("it has no publishedPackages list");
  const sent = new Map();
  for (const row of rows) {
    for (const field of ["name", "version", "integrity"]) {
      if (typeof row?.[field] !== "string" || row[field] === "") {
        throw new Error(`a row of publishedPackages has no ${field}: ${JSON.stringify(row)}`);
      }
    }
    if (row.version === version) sent.set(row.name, row.integrity);
  }
  return sent;
}

/**
 * One `pnpm view` of `<name>@<version>`, with nothing discarded: the exit
 * status, the signal, both streams, and whether the ceiling cut it short.
 */
export function pnpmView(name, version, { timeoutMs = READ_TIMEOUT_MS, env = process.env } = {}) {
  const result = spawnSync(
    "pnpm",
    ["view", `${name}@${version}`, "version", "dist.integrity", "--json"],
    {
      encoding: "utf8",
      env,
      timeout: timeoutMs,
      killSignal: "SIGKILL",
    },
  );
  const timedOut = result.error?.code === "ETIMEDOUT";
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    timedOut,
    timeoutMs,
    error: result.error && !timedOut ? result.error.message : undefined,
  };
}

/**
 * Fold a stream to one line and cut it: no line break survives to start a
 * second log line, and the token's value is struck if the output ever
 * carried it.
 */
export function oneLine(text, { secrets = [], limit = DETAIL_LIMIT } = {}) {
  let line = String(text ?? "");
  for (const secret of secrets) {
    if (secret) line = line.split(secret).join("***");
  }
  line = line.replace(/\s+/g, " ").trim();
  return line.length > limit ? `${line.slice(0, limit)}…` : line;
}

/** A workflow command's message: the runner decodes `%XX`, so `%` is escaped. */
const annotation = (kind, message) => `::${kind}::${message.replaceAll("%", "%25")}`;

/** The integrity one read returned beside `version`, or `null` when it did not answer. */
function integrityOf(outcome, version) {
  if (outcome.thrown !== undefined || outcome.timedOut || outcome.error) return null;
  let answer;
  try {
    answer = JSON.parse(outcome.stdout);
  } catch {
    return null;
  }
  const integrity = answer?.version === version ? answer["dist.integrity"] : null;
  return typeof integrity === "string" && integrity !== "" ? integrity : null;
}

/** What one read that did not answer came back with, in one line. */
export function describeRead(outcome, options) {
  if (outcome.thrown !== undefined) return `the read threw: ${oneLine(outcome.thrown, options)}`;
  if (outcome.timedOut) return `no answer within ${outcome.timeoutMs} ms`;
  if (outcome.error) return `pnpm did not run: ${oneLine(outcome.error, options)}`;
  const how = outcome.status === null ? `signal ${outcome.signal}` : `exit ${outcome.status}`;
  const said = oneLine(outcome.stderr, options) || oneLine(outcome.stdout, options);
  return `${how}: ${said || "(no output)"}`;
}

/**
 * Read every name at `version`, re-reading only the ones that did not answer,
 * and compare each answer with `sent`, the map `sentAt` returns. Prints one line
 * per read through `log` and the closing annotations, and returns the exit code
 * with the counts the test asserts over.
 */
export async function readBack(
  version,
  sent,
  {
    names = PUBLISHED_PACKAGES,
    read = pnpmView,
    sleep = pause,
    now = Date.now,
    log = (line) => process.stdout.write(`${line}\n`),
    secrets = [process.env.NODE_AUTH_TOKEN],
    maxAttempts = MAX_ATTEMPTS,
    retryDelayMs = RETRY_DELAY_MS,
    readTimeoutMs = READ_TIMEOUT_MS,
    deadlineMs = DEADLINE_MS,
  } = {},
) {
  const startedAt = now();
  const pastDeadline = () => now() - startedAt > deadlineMs;
  /** name → what each read that did not answer came back with. */
  const failed = new Map(names.map((name) => [name, []]));
  const answeredAt = new Map();
  /** One line for each name whose answer is not what this run sent. */
  const refused = new Map();
  let pending = [...names];
  let reads = 0;
  let stoppedAtDeadline = false;

  for (let attempt = 1; attempt <= maxAttempts && pending.length > 0; attempt += 1) {
    if (attempt > 1) {
      if (pastDeadline()) {
        stoppedAtDeadline = true;
        break;
      }
      log(
        `release-publish-readback: ${pending.length} without an answer, reading again in ${retryDelayMs} ms`,
      );
      await sleep(retryDelayMs);
    }
    const unanswered = [];
    for (const [index, name] of pending.entries()) {
      if (pastDeadline()) {
        stoppedAtDeadline = true;
        unanswered.push(...pending.slice(index));
        break;
      }
      let outcome;
      try {
        outcome = await read(name, version, { timeoutMs: readTimeoutMs });
      } catch (error) {
        outcome = { thrown: error instanceof Error ? error.message : String(error) };
      }
      reads += 1;
      const integrity = integrityOf(outcome, version);
      if (integrity !== null) {
        answeredAt.set(name, attempt);
        const held = oneLine(integrity, { secrets });
        if (!sent.has(name)) {
          refused.set(
            name,
            `this run did not send it: the registry held the version before this run, with ${held}`,
          );
        } else if (sent.get(name) !== integrity) {
          refused.set(
            name,
            `the registry does not serve what this run sent: sent ${oneLine(sent.get(name), { secrets })}, the registry has ${held}`,
          );
        }
        const verdict = refused.has(name) ? "but not as this run sent it" : "as this run sent it";
        log(
          `release-publish-readback: ${name}@${version} is on the registry ${verdict} (read ${attempt}) ${held}`,
        );
      } else {
        const said = describeRead(outcome, { secrets });
        failed.get(name).push(said);
        log(
          `release-publish-readback: ${name}@${version} read ${attempt} of ${maxAttempts} returned no version with an integrity — ${said}`,
        );
        unanswered.push(name);
      }
    }
    pending = unanswered;
    if (stoppedAtDeadline) break;
  }

  const recovered = names.filter((name) => answeredAt.has(name) && failed.get(name).length > 0);
  for (const name of recovered) {
    const earlier = failed
      .get(name)
      .map((said, index) => `read ${index + 1}: ${said}`)
      .join("; ");
    log(
      annotation(
        "notice",
        `${name}@${version} answered on read ${answeredAt.get(name)}, not on the first — ${earlier}`,
      ),
    );
  }
  for (const [name, why] of refused) log(annotation("error", `${name}@${version}: ${why}`));
  for (const name of pending) {
    const history = failed.get(name);
    const count = `${history.length} read${history.length === 1 ? "" : "s"}`;
    const limit = stoppedAtDeadline ? ` (stopped ${deadlineMs} ms after the start)` : "";
    const last = history.length > 0 ? `last read: ${history.at(-1)}` : "never read";
    log(
      annotation(
        "error",
        `${name}@${version} is not on the registry after ${count}${limit} — ${last}`,
      ),
    );
  }
  return {
    exitCode: pending.length === 0 && refused.size === 0 ? 0 : 1,
    reads,
    recovered,
    missing: pending,
    refused: [...refused.keys()],
  };
}

function usage() {
  process.stderr.write(
    "usage: node scripts/release-publish-readback.mjs <v-tag> <pnpm-publish-summary.json>\n  reads each published package at the tag's version from the registry, re-reads the ones that do not answer, and exits 1 naming those that never do, those that the summary does not list and those whose integrity is not the one in the summary\n",
  );
  return 2;
}

/** The CLI: `options` reaches `readBack` and exists for the test's short pause. */
export async function main(argv, options = {}) {
  if (argv.length !== 2) return usage();
  const version = versionOfTag(argv[0]);
  if (version === null) {
    process.stderr.write(
      `release-publish-readback: ${JSON.stringify(argv[0])} is not a v<semver> tag\n`,
    );
    return usage();
  }
  let sent;
  try {
    sent = sentAt(version, readFileSync(argv[1], "utf8"));
  } catch (error) {
    process.stderr.write(
      `release-publish-readback: ${JSON.stringify(argv[1])} is not a publish summary: ${oneLine(error.message)}\n`,
    );
    return usage();
  }
  const { exitCode } = await readBack(version, sent, options);
  return exitCode;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
