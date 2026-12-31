// Guard over the read-back the publish workflow runs after `pnpm -r publish`
// (ADR-0041): the instrument is `scripts/release-publish-readback.mjs`. The
// loop is driven with a planted summary, read, pause and clock — a name that
// answers only on its second read turns green with a notice, a name that never
// answers is read four times and turns red with what its last read returned, a
// name that answers with another integrity or that the summary does not list
// turns red after one read, a read past its ceiling and a read that throws are
// both re-read, and nothing is read past the limit on the whole run. The last
// tests cross the process boundary: a stand-in `pnpm` at the head of `PATH`
// shows that the default read carries the exit status and stderr through to the
// log, that its ceiling cuts a read that hangs, and that a summary that cannot
// be read stops the run before any read.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DEADLINE_MS,
  MAX_ATTEMPTS,
  oneLine,
  pnpmView,
  RETRY_DELAY_MS,
  readBack,
  sentAt,
} from "./release-publish-readback.mjs";
import { PUBLISHED_PACKAGES } from "./release-publish-version.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(REPO_ROOT, "scripts", "release-publish-readback.mjs");
const VERSION = "1.2.3";
const SLOW = "@matchwire/edition";

/** The integrity a package is sent with: one value for each name. */
const integrityOf = (name) => `sha512-${Buffer.from(name).toString("base64")}`;
/** The summary pnpm writes when it sent `names`. */
const summaryOf = (names, version = VERSION) => ({
  publishedPackages: names.map((name) => ({ name, version, integrity: integrityOf(name) })),
});
const SENT = sentAt(VERSION, JSON.stringify(summaryOf(PUBLISHED_PACKAGES)));

/** What `pnpm view … version dist.integrity --json` prints for these fields. */
const answerWith = (fields) => ({
  status: 0,
  signal: null,
  stdout: `${JSON.stringify(fields, null, 2)}\n`,
  stderr: "",
  timedOut: false,
});
const answer = (name) => answerWith({ version: VERSION, "dist.integrity": integrityOf(name) });
const refusal = (stderr) => ({ status: 1, signal: null, stdout: "", stderr, timedOut: false });

/**
 * A run of `readBack` over planted parts: `reply(name, nth)` is what the
 * `nth` read of `name` returns (or throws), the pause moves the planted clock
 * and waits for nothing, and every line, read and pause is kept.
 */
async function run(reply, { tick = 0, sent = SENT, ...options } = {}) {
  const lines = [];
  const reads = [];
  const pauses = [];
  let clock = 0;
  const result = await readBack(VERSION, sent, {
    read: (name, version) => {
      reads.push(name);
      clock += tick;
      assert.equal(version, VERSION);
      return reply(name, reads.filter((seen) => seen === name).length);
    },
    sleep: async (ms) => {
      pauses.push(ms);
      clock += ms;
    },
    now: () => clock,
    log: (line) => lines.push(line),
    secrets: [],
    ...options,
  });
  const marked = (mark) => lines.filter((line) => line.startsWith(mark));
  const readsOf = (name) => reads.filter((seen) => seen === name).length;
  return { ...result, lines, reads, pauses, marked, readsOf };
}

test("all seventeen sent and served as sent on the first read is green with no pause and no annotation, and the log names each integrity", async () => {
  const out = await run(answer);
  assert.equal(out.exitCode, 0);
  assert.deepEqual(out.reads, PUBLISHED_PACKAGES);
  assert.deepEqual(out.pauses, []);
  assert.deepEqual(out.marked("::"), []);
  assert.deepEqual(
    out.lines,
    PUBLISHED_PACKAGES.map(
      (name) =>
        `release-publish-readback: ${name}@${VERSION} is on the registry as this run sent it (read 1) ${integrityOf(name)}`,
    ),
  );
});

test("a name the registry serves with another integrity is red after one read, and the error carries both values", async () => {
  const other = integrityOf("another tarball");
  const out = await run((name) =>
    name === SLOW ? answerWith({ version: VERSION, "dist.integrity": other }) : answer(name),
  );
  assert.equal(out.exitCode, 1);
  assert.deepEqual(out.reads, PUBLISHED_PACKAGES);
  assert.deepEqual(out.pauses, []);
  assert.deepEqual(out.refused, [SLOW]);
  assert.deepEqual(out.marked("::"), [
    `::error::${SLOW}@${VERSION}: the registry does not serve what this run sent: sent ${integrityOf(SLOW)}, the registry has ${other}`,
  ]);
});

test("a name the summary does not list at the tag's version is red after one read, and the error says the registry held it before the run", async () => {
  const others = PUBLISHED_PACKAGES.filter((name) => name !== SLOW);
  const summaries = [
    summaryOf(others),
    {
      publishedPackages: [
        ...summaryOf(others).publishedPackages,
        ...summaryOf([SLOW], "1.2.2").publishedPackages,
      ],
    },
  ];
  for (const summary of summaries) {
    const out = await run(answer, { sent: sentAt(VERSION, JSON.stringify(summary)) });
    assert.equal(out.exitCode, 1);
    assert.deepEqual(out.reads, PUBLISHED_PACKAGES);
    assert.deepEqual(out.refused, [SLOW]);
    assert.deepEqual(out.marked("::"), [
      `::error::${SLOW}@${VERSION}: this run did not send it: the registry held the version before this run, with ${integrityOf(SLOW)}`,
    ]);
  }
});

test("a name that answers on its second read is the only one re-read, and the notice says what the first read returned", async () => {
  const out = await run((name, nth) =>
    name === SLOW && nth === 1
      ? refusal("ERR_PNPM_FETCH_502 Bad Gateway\n  at registry")
      : answer(name),
  );
  assert.equal(out.exitCode, 0);
  assert.equal(out.reads.length, 18);
  assert.deepEqual(out.reads.slice(17), [SLOW]);
  assert.deepEqual(out.pauses, [RETRY_DELAY_MS]);
  assert.deepEqual(out.marked("::error::"), []);
  assert.deepEqual(out.marked("::notice::"), [
    `::notice::${SLOW}@${VERSION} answered on read 2, not on the first — read 1: exit 1: ERR_PNPM_FETCH_502 Bad Gateway at registry`,
  ]);
  assert.ok(
    out.lines.includes(
      `release-publish-readback: ${SLOW}@${VERSION} read 1 of ${MAX_ATTEMPTS} returned no version with an integrity — exit 1: ERR_PNPM_FETCH_502 Bad Gateway at registry`,
    ),
  );
});

test("a name that never answers is read four times, the others once, and the error carries its last read", async () => {
  const out = await run((name, nth) =>
    name === SLOW ? refusal(`E404 on read ${nth}`) : answer(name),
  );
  assert.equal(out.exitCode, 1);
  assert.equal(out.readsOf(SLOW), 4);
  for (const name of PUBLISHED_PACKAGES.filter((each) => each !== SLOW)) {
    assert.equal(out.readsOf(name), 1, name);
  }
  assert.deepEqual(out.pauses, [RETRY_DELAY_MS, RETRY_DELAY_MS, RETRY_DELAY_MS]);
  assert.deepEqual(out.marked("::notice::"), []);
  assert.deepEqual(out.marked("::error::"), [
    `::error::${SLOW}@${VERSION} is not on the registry after 4 reads — last read: exit 1: E404 on read 4`,
  ]);
});

test("a read past its ceiling, a read that throws and a read that returns another version or no integrity are each recorded and re-read", async () => {
  const other = "@matchwire/web";
  const third = "@matchwire/agent";
  const fourth = "@matchwire/cache";
  const out = await run((name, nth) => {
    if (nth > 1) return answer(name);
    if (name === SLOW)
      return { ...refusal(""), status: null, signal: "SIGKILL", timedOut: true, timeoutMs: 30000 };
    if (name === other) throw new Error("spawn pnpm ENOENT");
    if (name === third)
      return answerWith({ version: "1.2.2", "dist.integrity": integrityOf(name) });
    // `pnpm view --json` leaves a field out when the registry reports none.
    if (name === fourth) return answerWith({ version: VERSION });
    return answer(name);
  });
  assert.equal(out.exitCode, 0);
  assert.deepEqual(out.reads.slice(17), [third, fourth, SLOW, other]);
  assert.deepEqual(out.marked("::notice::"), [
    `::notice::${third}@${VERSION} answered on read 2, not on the first — read 1: exit 0: { "version": "1.2.2", "dist.integrity": "${integrityOf(third)}" }`,
    `::notice::${fourth}@${VERSION} answered on read 2, not on the first — read 1: exit 0: { "version": "${VERSION}" }`,
    `::notice::${SLOW}@${VERSION} answered on read 2, not on the first — read 1: no answer within 30000 ms`,
    `::notice::${other}@${VERSION} answered on read 2, not on the first — read 1: the read threw: spawn pnpm ENOENT`,
  ]);
});

test("past the limit on the whole run no new read starts, and the names still unanswered are the error", async () => {
  // Each read costs 100 s of the planted clock: the fourth read starts 300 s
  // in — at the limit, not past it — and the fifth is never made.
  const out = await run(() => refusal("ETIMEDOUT"), { tick: 100_000 });
  assert.equal(out.exitCode, 1);
  assert.equal(out.reads.length, 4);
  assert.deepEqual(out.pauses, []);
  const errors = out.marked("::error::");
  assert.equal(errors.length, 17);
  assert.equal(
    errors[0],
    `::error::${PUBLISHED_PACKAGES[0]}@${VERSION} is not on the registry after 1 read (stopped ${DEADLINE_MS} ms after the start) — last read: exit 1: ETIMEDOUT`,
  );
  assert.equal(
    errors[16],
    `::error::${PUBLISHED_PACKAGES[16]}@${VERSION} is not on the registry after 0 reads (stopped ${DEADLINE_MS} ms after the start) — never read`,
  );
});

test("the limit also stops a re-read that would start after it", async () => {
  // 17 reads at 10 s, then a 20 s pause: 190 s. The second round's read costs
  // 200 s, so the third round would start past 300 s and is not made.
  let round = 10_000;
  const pauses = [];
  const lines = [];
  let clock = 0;
  const result = await readBack(VERSION, SENT, {
    read: (name) => {
      clock += round;
      return name === SLOW ? refusal("E404") : answer(name);
    },
    sleep: async (ms) => {
      pauses.push(ms);
      clock += ms;
      round = 200_000;
    },
    now: () => clock,
    log: (line) => lines.push(line),
    secrets: [],
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.reads, 18);
  assert.deepEqual(pauses, [RETRY_DELAY_MS], "no pause is spent once the limit has passed");
  assert.deepEqual(
    lines.filter((line) => line.startsWith("::error::")),
    [
      `::error::${SLOW}@${VERSION} is not on the registry after 2 reads (stopped ${DEADLINE_MS} ms after the start) — last read: exit 1: E404`,
    ],
  );
});

test("a log line is one line, cut, with the token struck", () => {
  assert.equal(oneLine("a\r\n  b\n::error::c"), "a b ::error::c");
  assert.equal(oneLine("x".repeat(400)).length, 301);
  assert.equal(
    oneLine("401 for Bearer s3cr3t", { secrets: [undefined, "", "s3cr3t"] }),
    "401 for Bearer ***",
  );
});

test("a percent sign is escaped in the annotation, where the runner decodes it, and left alone in the log line", async () => {
  const out = await run(
    (name) => (name === SLOW ? refusal("GET /@matchwire%2Fedition 404") : answer(name)),
    {
      maxAttempts: 1,
    },
  );
  assert.deepEqual(out.marked("::error::"), [
    `::error::${SLOW}@${VERSION} is not on the registry after 1 read — last read: exit 1: GET /@matchwire%252Fedition 404`,
  ]);
  assert.ok(
    out.lines.includes(
      `release-publish-readback: ${SLOW}@${VERSION} read 1 of 1 returned no version with an integrity — exit 1: GET /@matchwire%2Fedition 404`,
    ),
  );
});

/**
 * A directory this test owns holding a stand-in `pnpm`: an `sh` script whose
 * lines `body(dir)` returns. Returns the environment that puts it first.
 */
function standInPnpm(t, body) {
  const dir = mkdtempSync(join(tmpdir(), "release-publish-readback-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pnpm = join(dir, "pnpm");
  writeFileSync(pnpm, `#!/bin/sh\n${body(dir).join("\n")}\n`);
  chmodSync(pnpm, 0o755);
  return { dir, env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}` } };
}

/** The summary file of a run that sent `names`, in a directory the test owns. */
function summaryFile(dir, names) {
  const path = join(dir, "pnpm-publish-summary.json");
  writeFileSync(path, JSON.stringify(summaryOf(names)));
  return path;
}

test("the default read carries pnpm's exit status and stderr: a stand-in pnpm that refuses one name once ends green with the word in the log", (t) => {
  const { dir, env } = standInPnpm(t, (own) => [
    '[ "$1 $3 $4 $5" = "view version dist.integrity --json" ] || { echo "unexpected arguments: $*" >&2; exit 64; }',
    'case "$2" in',
    `  ${SLOW}@*)`,
    `    if [ ! -e "${own}/seen" ]; then`,
    `      : > "${own}/seen"`,
    '      echo "ERR_STAND_IN_GATEWAY the registry said 502 to $NODE_AUTH_TOKEN" >&2',
    "      exit 7",
    "    fi ;;",
    "esac",
    'case "$2" in',
    ...PUBLISHED_PACKAGES.map(
      (name) => `  ${name}@${VERSION}) echo '${answer(name).stdout.replace(/\s+/g, " ")}' ;;`,
    ),
    "esac",
  ]);
  // The CLI's own `main`, in a child, with only the pause shortened.
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const { main } = await import(${JSON.stringify(pathToFileURL(SCRIPT).href)});
process.exitCode = await main(process.argv.slice(1), { retryDelayMs: 5 });`,
      `v${VERSION}`,
      summaryFile(dir, PUBLISHED_PACKAGES),
    ],
    { cwd: dir, env: { ...env, NODE_AUTH_TOKEN: "stand-in-token-value" }, encoding: "utf8" },
  );
  assert.equal(child.status, 0, child.stderr);
  assert.ok(!child.stdout.includes("stand-in-token-value"), "the token's value reached the log");
  const lines = child.stdout.trimEnd().split("\n");
  assert.ok(
    lines.includes(
      `release-publish-readback: ${SLOW}@${VERSION} read 1 of ${MAX_ATTEMPTS} returned no version with an integrity — exit 7: ERR_STAND_IN_GATEWAY the registry said 502 to ***`,
    ),
    child.stdout,
  );
  assert.deepEqual(
    lines.filter((line) => line.startsWith("::")),
    [
      `::notice::${SLOW}@${VERSION} answered on read 2, not on the first — read 1: exit 7: ERR_STAND_IN_GATEWAY the registry said 502 to ***`,
    ],
  );
  assert.equal(
    lines.filter((line) => line.includes("is on the registry as this run sent it (read")).length,
    17,
  );
});

test("the default read's ceiling cuts a pnpm that hangs and reports it as no answer", (t) => {
  const { env } = standInPnpm(t, () => ["exec sleep 20"]);
  const started = Date.now();
  const outcome = pnpmView(SLOW, VERSION, { timeoutMs: 300, env });
  assert.equal(outcome.timedOut, true);
  assert.equal(outcome.timeoutMs, 300);
  assert.equal(outcome.status, null);
  assert.ok(Date.now() - started < 10_000);
});

test("a tag that is not v<semver>, a summary that cannot be read, or another number of arguments exits 2 before any read", (t) => {
  const { dir, env } = standInPnpm(t, (own) => [`: > "${own}/called"`, "echo 1.2.3"]);
  const summary = summaryFile(dir, PUBLISHED_PACKAGES);
  const planted = (name, text) => {
    const path = join(dir, name);
    writeFileSync(path, text);
    return path;
  };
  const row = { name: SLOW, version: VERSION };
  for (const args of [
    [],
    ["v1.2.3"],
    ["1.2.3", summary],
    ["v1.2", summary],
    ["latest", summary],
    ["v1.2.3", summary, "v1.2.4"],
    ["v1.2.3", join(dir, "missing.json")],
    ["v1.2.3", planted("empty.json", "")],
    ["v1.2.3", planted("text.json", "not JSON")],
    ["v1.2.3", planted("null.json", "null")],
    ["v1.2.3", planted("no-list.json", "{}")],
    ["v1.2.3", planted("not-a-list.json", '{"publishedPackages":{}}')],
    ["v1.2.3", planted("no-integrity.json", JSON.stringify({ publishedPackages: [row] }))],
  ]) {
    const child = spawnSync(process.execPath, [SCRIPT, ...args], {
      cwd: dir,
      env,
      encoding: "utf8",
    });
    assert.equal(child.status, 2, `${JSON.stringify(args)}: ${child.stderr}`);
    assert.equal(child.stdout, "");
    assert.match(child.stderr, /usage: node scripts\/release-publish-readback\.mjs/);
  }
  assert.equal(existsSync(join(dir, "called")), false, "the stand-in pnpm was run");
});
