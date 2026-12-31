#!/usr/bin/env node
// How long a release newer than this repository's harness pin has existed
// (ADR-0250). A consumer pins one release in three places and only two of
// them are moved by Renovate, so a bump waits for a hand; nothing a person or
// a loop reads says that the hand has not come. This member is that reading:
// the pin from the repository's `package.json`, the publish instants from the
// registry the repository's own install reads, and a red once the first
// release after the pin is more than `LIMIT_DAYS` old.
//
// Days, not versions: the public line tags several times a day, so a count of
// releases says nothing about how long a bump has been waiting. And the first
// release after the pin, not the newest: the newest is hours old on most days
// and would keep a pin a month behind green.
//
// The registry is asked through the package manager the repository installs
// with, from the repository's root, so the scope's registry and its
// credential are the ones the install itself used. No host is spelled here.
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { repoRoot } from "./repo-root.mjs";

/** The package whose pin is judged — the one this file ships in. */
export const PACKAGE = "@matchwire/harness";

/** Days a release newer than the pin may exist. At the limit exactly, green. */
export const LIMIT_DAYS = 7;

/** 2 is "the instrument refuses to judge", 1 is "the judgement is red". */
export const EXIT = Object.freeze({ green: 0, red: 1, refused: 2 });

export const REGISTRY_READ = Object.freeze({
  command: "pnpm",
  args: Object.freeze(["view", PACKAGE, "time", "--json"]),
});

const DAY_MS = 24 * 60 * 60 * 1000;
const EXACT = /^(\d+)\.(\d+)\.(\d+)$/;
/** A version key of the registry's answer: `X.Y.Z`, with or without a prerelease or build tail. */
const VERSION_KEY = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/;
/** The two keys a registry adds beside the versions; read by nobody here. */
const REGISTRY_KEYS = ["created", "modified"];
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const DEPENDENCY_FIELDS = ["dependencies", "peerDependencies", "optionalDependencies"];

/** A refusal: the instrument says why it will not judge, and exits 2. */
export class Refusal extends Error {}
const refuse = (message: string) => new Refusal(`harness-pin-age: ${message}`);

export type Times = Record<string, string>;
export type Verdict = { code: number; report: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

type Triple = readonly [number, number, number];
type Release = { version: string; parts: Triple; at: number; published: string };

const triple = (version: string): Triple | null => {
  const match = EXACT.exec(version);
  return match === null ? null : [Number(match[1]), Number(match[2]), Number(match[3])];
};

const compare = (a: Triple, b: Triple) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/**
 * The pin: `devDependencies[PACKAGE]` of the `package.json` at `root`, one
 * exact `X.Y.Z`. `null` when the repository does not depend on the package at
 * all — it is not a consumer and there is nothing to judge. A range, a
 * protocol or a tag is refused: an age is only meaningful against one release.
 */
export function readPin(root: string): string | null {
  const path = join(root, "package.json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw refuse(`cannot read ${path} — ${(error as Error).message}`);
  }
  if (!isRecord(parsed)) throw refuse(`${path} is not a JSON object`);
  const manifest = parsed;
  const dev = manifest.devDependencies;
  const pin = isRecord(dev) ? dev[PACKAGE] : undefined;
  if (pin === undefined) {
    // A consumer pins the harness as a development dependency (ADR-0250). The
    // package under another field is a pin this instrument would not see, and
    // saying "not a consumer" of it would be a green nobody measured.
    const elsewhere = DEPENDENCY_FIELDS.filter((field) => {
      const map = manifest[field];
      return isRecord(map) && PACKAGE in map;
    });
    if (elsewhere.length > 0) {
      throw refuse(
        `${path} names ${PACKAGE} under ${elsewhere.join(", ")}, not devDependencies — the pin is read from devDependencies alone`,
      );
    }
    return null;
  }
  if (typeof pin !== "string" || !EXACT.test(pin)) {
    throw refuse(
      `${path} pins ${PACKAGE} to ${JSON.stringify(pin)}, which is not one exact X.Y.Z release — a range has no publish instant to measure from`,
    );
  }
  return pin;
}

/**
 * The registry's answer as a map of version to publish instant. Every key is
 * a version (the registry's own `created` and `modified` aside) and every
 * value an ISO instant in UTC, or the answer is refused whole: a shape this
 * cannot map is not read as "no newer release".
 */
export function parseTimes(raw: string): Times {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw refuse(`the registry's answer is not JSON — ${(error as Error).message}`);
  }
  if (!isRecord(parsed)) {
    throw refuse("the registry's answer is not a map of version to publish instant");
  }
  const times: Times = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (REGISTRY_KEYS.includes(key)) continue;
    if (!VERSION_KEY.test(key)) {
      throw refuse(
        `the registry's answer has the key ${JSON.stringify(key)}, which is not a version — not a map of version to publish instant`,
      );
    }
    if (typeof value !== "string" || !INSTANT.test(value) || Number.isNaN(Date.parse(value))) {
      throw refuse(
        `the registry's answer gives ${key} the publish time ${JSON.stringify(value)}, which is not an ISO instant — not a map of version to publish instant`,
      );
    }
    times[key] = value;
  }
  return times;
}

const PLACES =
  "  A bump moves three places to one release: the development dependency (package.json and the lockfile); the `ref:` lines of apm.yml, with what `apm install` then writes (apm.lock.yaml and the placed skills and hooks); and the `uses:` pins of the workflows that call the public repository's. Renovate moves the first and the third and does not read the second (ADR-0250).";

/**
 * The verdict. Pure: `now` is injected so both sides of the limit are
 * testable, and `main` is the only caller that reads a clock.
 */
export function judgePinAge({
  pin,
  times,
  now,
}: {
  pin: string;
  times: Times;
  now: Date;
}): Verdict {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw refuse("judgePinAge() needs a valid `now` Date");
  }
  const pinned = triple(pin);
  if (pinned === null) throw refuse(`the pin ${JSON.stringify(pin)} is not one exact X.Y.Z`);
  if (!(pin in times)) {
    throw refuse(
      `the registry's answer does not list the pinned ${PACKAGE} ${pin} — refusing rather than measuring from a release the registry does not know`,
    );
  }
  // Plain releases only: a prerelease key has no `X.Y.Z` reading and is not a
  // release a consumer is asked to move to.
  // The registry retains releases from before the version reset (ADR-0250).
  const reset = Date.parse(times["0.1.0"] ?? "");
  const legacyMajor = 30;
  const split = pinned[0] < legacyMajor || "0.1.0" in times;
  if (split && (!Number.isFinite(reset) || reset > now.getTime() || pinned[0] >= legacyMajor)) {
    throw refuse("missing or invalid 0.1.0 boundary or a legacy pin after the reset");
  }
  const newer: Release[] = [];
  for (const [version, published] of Object.entries(times)) {
    const parts = triple(version);
    if (parts === null) continue;
    if (split) {
      const at = Date.parse(published);
      const legacy = parts[0] >= legacyMajor;
      const predatesReset = at < reset;
      if (!Number.isFinite(at) || at > now.getTime() || legacy !== predatesReset) {
        throw refuse(`the release series and publication time disagree for ${version}`);
      }
      if (legacy) continue;
    }
    if (compare(parts, pinned) > 0) {
      newer.push({ version, parts, at: Date.parse(published), published });
    }
  }
  if (newer.length === 0) {
    return {
      code: EXIT.green,
      report: `harness-pin-age: ${PACKAGE} is pinned to ${pin} and the registry lists no newer release (limit ${LIMIT_DAYS} days).`,
    };
  }
  // By publish instant, not by the map's order and not by version: a patch on
  // an older line published late is still a release after the pin's, and the
  // wait is counted from the first one that existed.
  const first = newer.reduce((a, b) =>
    b.at < a.at || (b.at === a.at && compare(b.parts, a.parts) < 0) ? b : a,
  );
  const newest = newer.reduce((a, b) => (compare(b.parts, a.parts) > 0 ? b : a));
  const days = (now.getTime() - first.at) / DAY_MS;
  // A publish instant in the future is an impossible reading; calling it
  // "0 days behind" would be the one fail-open path here.
  if (days < 0) {
    throw refuse(
      `the registry says ${PACKAGE} ${first.version} was published at ${first.published}, which is after now (${now.toISOString()}) — refusing rather than reading a future instant as fresh`,
    );
  }
  const numbers = `${PACKAGE} is pinned to ${pin}; ${first.version}, the first release after it, was published at ${first.published} — ${days.toFixed(1)} days ago`;
  if (days > LIMIT_DAYS) {
    return {
      code: EXIT.red,
      report: [
        `harness-pin-age: ${numbers}, past the ${LIMIT_DAYS}-day limit. The newest release is ${newest.version}.`,
        PLACES,
      ].join("\n"),
    };
  }
  return {
    code: EXIT.green,
    report: `harness-pin-age: ${numbers} (limit ${LIMIT_DAYS}). The newest release is ${newest.version}.`,
  };
}

/**
 * The registry's raw answer, read from `root` so the repository's own
 * registry configuration applies. What comes back on a failure is the exit
 * status and the error codes alone — never the tool's free text, which this
 * instrument has not read and will not vouch for in a public log.
 */
export function readRegistry(root: string): string {
  const { command, args } = REGISTRY_READ;
  const run = spawnSync(command, [...args], {
    cwd: root,
    encoding: "utf8",
    timeout: 60_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const line = `\`${command} ${args.join(" ")}\``;
  if (run.error !== undefined) {
    const code = (run.error as NodeJS.ErrnoException).code ?? "an error without a code";
    throw refuse(`the registry read failed — ${line} did not run (${code})`);
  }
  if (run.status !== 0) {
    const codes = [...new Set(`${run.stdout}\n${run.stderr}`.match(/\bE[A-Z0-9_]{3,}\b/g) ?? [])];
    const how = run.status === null ? `was ended by ${run.signal}` : `exited ${run.status}`;
    throw refuse(
      `the registry read failed — ${line} ${how}${codes.length > 0 ? ` (${codes.join(", ")})` : ""}. The read needs the registry line and the read:packages credential the repository's install uses`,
    );
  }
  return run.stdout;
}

const USAGE = [
  "usage: pnpm exec mw-harness-pin-age",
  "  takes no argument and reads no stdin: the pin is the repository's package.json, the publish times are the registry's, and the clock is read here",
].join("\n");

export function main(
  argv: string[] = process.argv.slice(2),
  {
    root = repoRoot(),
    read = readRegistry,
  }: { root?: string; read?: (root: string) => string } = {},
): number {
  if (argv.length > 0) {
    process.stderr.write(
      `harness-pin-age: unknown argument(s) ${JSON.stringify(argv)}\n${USAGE}\n`,
    );
    return EXIT.refused;
  }
  try {
    const pin = readPin(root);
    if (pin === null) {
      process.stdout.write(
        `harness-pin-age: ${join(root, "package.json")} has no ${PACKAGE} development dependency — this repository is not a consumer, nothing to judge.\n`,
      );
      return EXIT.green;
    }
    const { code, report } = judgePinAge({ pin, times: parseTimes(read(root)), now: new Date() });
    process.stdout.write(`${report}\n`);
    return code;
  } catch (error) {
    // A throw nobody tagged is a refusal too: left to Node it would exit 1,
    // which here means red.
    const message = (error as Error)?.message ?? String(error);
    process.stderr.write(
      error instanceof Refusal ? `${message}\n` : `harness-pin-age: ${message}\n`,
    );
    return EXIT.refused;
  }
}

// realpath both sides: the bin shim's symlinked argv[1] and a direct path both
// run main(); an import by name does not.
if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  process.exitCode = main();
}
