// The harness pin's age (ADR-0250): the pure verdict
// on both sides of the limit, the order it reads the registry's answer in,
// every refusal with its own sentence, the entry run through a planted
// package manager (no network, the real clock), and the one step of the
// called workflow that runs it — read with YAML's own parser.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import {
  EXIT,
  judgePinAge,
  LIMIT_DAYS,
  main,
  PACKAGE,
  parseTimes,
  REGISTRY_READ,
  readPin,
  Refusal,
} from "./harness-pin-age.ts";
import { repoRoot } from "./repo-root.mjs";

const SELF = fileURLToPath(new URL("./harness-pin-age.ts", import.meta.url));
// From the repository the suite runs in (the cwd), as the sibling suites read it.
const WORKFLOW = join(repoRoot(), ".github/workflows/renovate-liveness.yml");
const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-11-18T06:00:00Z");
const ago = (days: number, from: Date = NOW) =>
  new Date(from.getTime() - days * DAY_MS).toISOString().replace(/\.\d{3}Z$/, "Z");

// ---------------------------------------------------------------------------
// The verdict on both sides of the limit
// ---------------------------------------------------------------------------

test("a pin with no newer release is not behind", () => {
  const verdict = judgePinAge({
    pin: "30.219.1",
    times: { "30.219.0": ago(40), "30.219.1": ago(30) },
    now: NOW,
  });
  assert.equal(verdict.code, EXIT.green);
  assert.match(verdict.report, /pinned to 30\.219\.1 and the registry lists no newer release/);
  assert.doesNotMatch(verdict.report, /\n/);
});

test("6.9 days is green, 7.1 days is red, and the limit itself is green", () => {
  assert.equal(LIMIT_DAYS, 7);
  const at = (days: number) =>
    judgePinAge({
      pin: "30.199.7",
      times: { "30.199.7": ago(20), "30.199.8": ago(days), "30.219.1": ago(0.5) },
      now: NOW,
    });

  const green = at(6.9);
  assert.equal(green.code, EXIT.green);
  assert.doesNotMatch(green.report, /\n/, "green is one line");
  for (const part of ["30.199.7", "30.199.8", ago(6.9), "6.9 days ago", "limit 7", "30.219.1"]) {
    assert.ok(green.report.includes(part), `green does not name ${part}: ${green.report}`);
  }

  assert.equal(at(LIMIT_DAYS).code, EXIT.green);

  const red = at(7.1);
  assert.equal(red.code, EXIT.red);
  for (const part of [
    `${PACKAGE} is pinned to 30.199.7`,
    "30.199.8, the first release after it, was published at",
    ago(7.1),
    "7.1 days ago",
    "past the 7-day limit",
    "The newest release is 30.219.1",
    "update PR",
    "review its diff",
    "Renovate configuration",
    "same release",
    "package.json",
    "package manager's lockfile",
    `${PACKAGE} development dependency`,
    "`ref:`",
    "apm.yml",
    "`apm install`",
    "apm.lock.yaml",
    "skills and hooks",
    "`uses:`",
    "commit SHA",
    "release tag",
  ]) {
    assert.ok(red.report.includes(part), `red does not name ${part}: ${red.report}`);
  }
});

// ---------------------------------------------------------------------------
// Order is the publish instant among releases after the pin
// ---------------------------------------------------------------------------

test("the first release after the pin is the earliest published, whatever the map's order", () => {
  const verdict = judgePinAge({
    pin: "30.199.7",
    // The newest first and the earliest-published last.
    times: {
      "30.219.1": ago(1),
      "30.210.0": ago(4),
      "30.199.7": ago(20),
      "30.199.8": ago(14),
    },
    now: NOW,
  });
  assert.equal(verdict.code, EXIT.red);
  assert.match(verdict.report, /30\.199\.8, the first release after it/);
  assert.match(verdict.report, /14\.0 days ago/);
  assert.match(verdict.report, /The newest release is 30\.219\.1/);
});

test("a later version published before an earlier one counts from its own instant", () => {
  // 30.201.0 went out before the 30.200.1 patch: the wait began with it.
  const verdict = judgePinAge({
    pin: "30.200.0",
    times: { "30.200.0": ago(12), "30.200.1": ago(2), "30.201.0": ago(9) },
    now: NOW,
  });
  assert.equal(verdict.code, EXIT.red);
  assert.match(verdict.report, /30\.201\.0, the first release after it/);
});

test("a prerelease after the pin and a release before it do not count", () => {
  const verdict = judgePinAge({
    pin: "30.219.1",
    times: {
      "30.219.1": ago(30),
      "30.220.0-rc.1": ago(25),
      "31.0.0-next.3": ago(20),
      // Published after the pin, but a lower version: not a release to move to.
      "30.198.9": ago(10),
    },
    now: NOW,
  });
  assert.equal(verdict.code, EXIT.green);
  assert.match(verdict.report, /no newer release/);
});

test("versions compare as numbers, not as text", () => {
  const verdict = judgePinAge({
    pin: "30.99.9",
    times: { "30.99.9": ago(30), "30.100.0": ago(10) },
    now: NOW,
  });
  assert.equal(verdict.code, EXIT.red);
});

// ---------------------------------------------------------------------------
// Refusals, each with its own sentence
// ---------------------------------------------------------------------------

const refusal = (run: () => unknown, sentence: RegExp) =>
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof Refusal, `not a refusal: ${error}`);
    assert.match(error.message, sentence);
    return true;
  });

function plantRoot(manifest: unknown) {
  const root = mkdtempSync(join(tmpdir(), "mw-pin-age-root-"));
  if (manifest !== undefined) {
    writeFileSync(
      join(root, "package.json"),
      typeof manifest === "string" ? manifest : JSON.stringify(manifest),
    );
  }
  return root;
}

test("the reset keeps the seven-day limit within the new release series", () => {
  const times = { "30.185.0": ago(40), "71.1.2": ago(20), "0.1.0": ago(16) };
  const check = (extra: Record<string, string>, pin = "0.1.0") =>
    judgePinAge({ pin, times: { ...times, ...extra }, now: NOW });
  assert.equal(check({}).code, EXIT.green);
  assert.equal(check({ "0.1.1": ago(7) }).code, EXIT.green);
  const overdue = check({ "0.1.1": ago(10), "1.0.0": ago(1) });
  assert.equal(overdue.code, EXIT.red);
  assert.match(overdue.report, /0\.1\.1, the first release/);
  assert.match(overdue.report, /newest release is 1\.0\.0/);
  refusal(() => check({}, "71.1.2"), /legacy pin/);
  refusal(() => check({ "0.1.0": ago(-1) }), /boundary/);
  refusal(() => check({ "71.1.3": ago(16) }), /disagree/);
  refusal(() => check({ "71.1.3": ago(15) }), /disagree/);
  refusal(() => check({ "0.2.0": ago(17) }), /disagree/);
  refusal(() => judgePinAge({ pin: "0.2.0", times: { "0.2.0": ago(1) }, now: NOW }), /boundary/);
});

test("the pin is one exact release, or the read is refused", (t) => {
  const roots: string[] = [];
  t.after(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });
  const pinOf = (manifest: unknown) => {
    const root = plantRoot(manifest);
    roots.push(root);
    return readPin(root);
  };
  assert.equal(pinOf({ devDependencies: { [PACKAGE]: "30.219.1" } }), "30.219.1");
  for (const range of ["^30.1.0", "~30.1.0", ">=30", "30.x", "latest", "workspace:*", "30.1", ""]) {
    refusal(
      () => pinOf({ devDependencies: { [PACKAGE]: range } }),
      /not one exact X\.Y\.Z release/,
    );
  }
  refusal(() => pinOf({ devDependencies: { [PACKAGE]: 30 } }), /not one exact X\.Y\.Z release/);
  refusal(() => pinOf(undefined), /cannot read .*package\.json/);
  refusal(() => pinOf("{ not json"), /cannot read .*package\.json/);
  refusal(() => pinOf([]), /is not a JSON object/);
  // Not a consumer: no pin anywhere.
  assert.equal(pinOf({ name: "x" }), null);
  assert.equal(pinOf({ devDependencies: { yaml: "2.0.0" } }), null);
  // The package under another field is a pin this cannot see — never "not a consumer".
  refusal(
    () => pinOf({ dependencies: { [PACKAGE]: "30.219.1" } }),
    /under dependencies, not devDependencies/,
  );
});

test("the registry's answer is a map of version to ISO instant, or it is refused whole", () => {
  assert.deepEqual(
    parseTimes(
      JSON.stringify({
        created: ago(90),
        modified: ago(1),
        "30.219.1": ago(1),
        "30.220.0-rc.1": ago(0.5),
      }),
    ),
    { "30.219.1": ago(1), "30.220.0-rc.1": ago(0.5) },
  );
  const NOT_A_MAP = /not a map of version to publish instant/;
  refusal(() => parseTimes(""), /is not JSON/);
  refusal(() => parseTimes("<html>"), /is not JSON/);
  refusal(() => parseTimes("null"), NOT_A_MAP);
  refusal(() => parseTimes("[]"), NOT_A_MAP);
  refusal(() => parseTimes('"2026-11-17T11:20:34Z"'), NOT_A_MAP);
  refusal(() => parseTimes(JSON.stringify({ error: "unauthorized" })), NOT_A_MAP);
  refusal(() => parseTimes(JSON.stringify({ "30.219.1": 1763378434 })), NOT_A_MAP);
  refusal(() => parseTimes(JSON.stringify({ "30.219.1": "yesterday" })), NOT_A_MAP);
  refusal(() => parseTimes(JSON.stringify({ "30.219.1": "2026-11-17" })), NOT_A_MAP);
  refusal(() => parseTimes(JSON.stringify({ "30.219.1": "2026-13-45T99:99:99Z" })), NOT_A_MAP);
  refusal(() => parseTimes(JSON.stringify({ "30.219.1": null })), NOT_A_MAP);
});

test("a pin the registry does not list, a future instant and a bad clock are refused", () => {
  refusal(
    () => judgePinAge({ pin: "30.219.1", times: { "30.219.0": ago(3) }, now: NOW }),
    /does not list the pinned .* 30\.219\.1/,
  );
  refusal(() => judgePinAge({ pin: "30.219.1", times: {}, now: NOW }), /does not list the pinned/);
  refusal(
    () =>
      judgePinAge({
        pin: "30.219.1",
        times: { "30.219.1": ago(3), "30.219.2": ago(-1) },
        now: NOW,
      }),
    /which is after now .* refusing rather than reading a future instant as fresh/,
  );
  refusal(
    () => judgePinAge({ pin: "30.219.1", times: { "30.219.1": ago(3) }, now: new Date(NaN) }),
    /needs a valid `now` Date/,
  );
  refusal(
    () => judgePinAge({ pin: "^30.219.1", times: { "^30.219.1": ago(3) }, now: NOW }),
    /is not one exact X\.Y\.Z/,
  );
});

// ---------------------------------------------------------------------------
// The entry, through a planted package manager: no network, the real clock
// ---------------------------------------------------------------------------

/**
 * A directory holding one `pnpm` that records where and how each call was made,
 * prints `FAKE_OUT`'s file and `FAKE_STDERR`, and exits `FAKE_STATUS`.
 */
function plantPnpm() {
  const dir = mkdtempSync(join(tmpdir(), "mw-pin-age-bin-"));
  const script = [
    "#!/bin/sh",
    'printf \'%s\\n%s\\n\' "$PWD" "$*" >> "$FAKE_LOG"',
    'if [ -n "${FAKE_STDERR:-}" ]; then printf \'%s\\n\' "$FAKE_STDERR" >&2; fi',
    'if [ -n "${FAKE_OUT:-}" ]; then cat "$FAKE_OUT"; fi',
    'exit "${FAKE_STATUS:-0}"',
    "",
  ].join("\n");
  writeFileSync(join(dir, REGISTRY_READ.command), script);
  chmodSync(join(dir, REGISTRY_READ.command), 0o755);
  return dir;
}

type Scene = {
  manifest?: unknown;
  times?: unknown;
  status?: number;
  stderr?: string;
  args?: string[];
  input?: string;
  noPnpm?: boolean;
};

function runEntry(t: { after: (fn: () => void) => void }, scene: Scene) {
  const root = plantRoot(scene.manifest);
  const bin = scene.noPnpm ? mkdtempSync(join(tmpdir(), "mw-pin-age-nobin-")) : plantPnpm();
  const work = mkdtempSync(join(tmpdir(), "mw-pin-age-work-"));
  t.after(() => {
    for (const dir of [root, bin, work]) rmSync(dir, { recursive: true, force: true });
  });
  const out = join(work, "answer.json");
  if (scene.times !== undefined) {
    writeFileSync(out, typeof scene.times === "string" ? scene.times : JSON.stringify(scene.times));
  }
  const log = join(work, "call.log");
  const run = spawnSync(process.execPath, [SELF, ...(scene.args ?? [])], {
    cwd: work,
    encoding: "utf8",
    input: scene.input ?? "",
    timeout: 150_000,
    env: {
      // The planted directory alone, plus the system's `sh` and `cat`.
      PATH: `${bin}:/usr/bin:/bin`,
      HOME: work,
      MW_REPO_ROOT: root,
      FAKE_LOG: log,
      FAKE_OUT: scene.times === undefined ? "" : out,
      FAKE_STATUS: String(scene.status ?? 0),
      FAKE_STDERR: scene.stderr ?? "",
    },
  });
  assert.equal(run.error, undefined, run.error?.message);
  const call = existsSync(log) ? readFileSync(log, "utf8").trimEnd().split("\n") : null;
  return { ...run, root, call };
}

const consumer = (pin: string) => ({ name: "consumer", devDependencies: { [PACKAGE]: pin } });

test("the entry asks the registry once, from the repository root, and is green inside the limit", (t) => {
  const now = new Date();
  const run = runEntry(t, {
    manifest: consumer("30.219.1"),
    times: { "30.219.2": ago(3, now), "30.219.1": ago(9, now) },
  });
  assert.equal(run.status, EXIT.green, run.stderr);
  assert.match(run.stdout, /^harness-pin-age: .* pinned to 30\.219\.1; 30\.219\.2, .*\(limit 7\)/);
  assert.equal(run.stdout.trimEnd().split("\n").length, 1, "green is one line");
  assert.equal(run.stderr, "");
  assert.ok(run.call, "the package manager was never called");
  // Two lines for each call: every call is a read of the registry.
  assert.equal(run.call.length, 2, "the registry was read more than once");
  assert.equal(realpathSync(run.call[0] ?? ""), realpathSync(run.root));
  assert.equal(run.call[1], `view ${PACKAGE} time --json`);
  assert.deepEqual([...REGISTRY_READ.args], ["view", PACKAGE, "time", "--json"]);
});

test("the entry is red on a pin whose next release is past the limit, on the real clock", (t) => {
  const now = new Date();
  const run = runEntry(t, {
    manifest: consumer("30.199.7"),
    times: { "30.219.1": ago(1, now), "30.199.8": ago(13, now), "30.199.7": ago(14, now) },
  });
  assert.equal(run.status, EXIT.red, run.stderr);
  assert.match(run.stdout, /pinned to 30\.199\.7; 30\.199\.8, .* 13\.0 days ago, past the 7-day/);
  assert.match(run.stdout, /The newest release is 30\.219\.1/);
  assert.equal(run.stderr, "");
});

test("a repository without the dependency is not a consumer: exit 0, said, registry unread", (t) => {
  const run = runEntry(t, { manifest: { name: "not-a-consumer" } });
  assert.equal(run.status, EXIT.green);
  assert.match(run.stdout, /is not a consumer, nothing to judge/);
  assert.equal(run.call, null, "the registry was read for a repository with no pin");
});

test("the entry's refusals exit 2, each with its own sentence on stderr", (t) => {
  const refused = (scene: Scene, sentence: RegExp) => {
    const run = runEntry(t, scene);
    assert.equal(run.status, EXIT.refused, `${run.stdout}${run.stderr}`);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, sentence);
    return run;
  };
  const ranged = refused({ manifest: consumer("^30.1.0") }, /not one exact X\.Y\.Z release/);
  assert.equal(ranged.call, null, "the registry was read for a pin that cannot be judged");
  refused(
    { manifest: consumer("30.219.1"), status: 1, stderr: "ERR_PNPM_FETCH_401 GET … Unauthorized" },
    /the registry read failed — `pnpm view .* time --json` exited 1 \(ERR_PNPM_FETCH_401\)/,
  );
  refused(
    { manifest: consumer("30.219.1"), noPnpm: true },
    /the registry read failed — .* did not run \(ENOENT\)/,
  );
});

test("a failed registry read repeats the tool's codes and none of its free text", (t) => {
  const run = runEntry(t, {
    manifest: consumer("30.219.1"),
    status: 1,
    stderr: "ERR_PNPM_FETCH_403 GET https://example.invalid/x: Forbidden - token abc123",
  });
  assert.equal(run.status, EXIT.refused);
  assert.match(run.stderr, /ERR_PNPM_FETCH_403/);
  assert.doesNotMatch(run.stderr, /example\.invalid|abc123|Forbidden/);
});

test("a throw nobody tagged is a refusal, never the red of an uncaught error", (t) => {
  const root = plantRoot(consumer("30.219.1"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const code = main([], {
    root,
    read: () => {
      throw new TypeError("an untagged failure");
    },
  });
  assert.equal(code, EXIT.refused);
});

// ---------------------------------------------------------------------------
// No clock, no input and no registry host from outside
// ---------------------------------------------------------------------------

test("any argument is refused before anything is read", (t) => {
  for (const args of [["--now", "2026-01-01T00:00:00Z"], ["30.219.1"], ["--help"], [""]]) {
    const run = runEntry(t, {
      manifest: consumer("30.219.1"),
      times: { "30.219.1": ago(1) },
      args,
    });
    assert.equal(run.status, EXIT.refused, JSON.stringify(args));
    assert.match(run.stderr, /unknown argument\(s\)/);
    assert.match(run.stderr, /^usage: pnpm exec mw-harness-pin-age$/m);
    assert.equal(run.call, null, "the registry was read under a refused argument");
  }
});

test("stdin is not read: a verdict offered on it changes nothing", (t) => {
  const now = new Date();
  const scene = {
    manifest: consumer("30.199.7"),
    times: { "30.199.8": ago(13, now), "30.199.7": ago(14, now) },
  };
  const offered = runEntry(t, {
    ...scene,
    input: JSON.stringify({ now: ago(13, now), pin: "30.199.8", times: {} }),
  });
  assert.equal(offered.status, EXIT.red);
  assert.equal(offered.status, runEntry(t, scene).status);
});

test("the source spells no registry host, reads no environment, and gives the child no stdin", () => {
  // A standing read of the whole file, comments included — not of a diff.
  const source = readFileSync(SELF, "utf8");
  assert.ok(source.length > 2000, `the source read as ${source.length} bytes — vacuous`);
  assert.doesNotMatch(source, /:\/\//, "a URL is spelled");
  assert.doesNotMatch(source, /\b[a-z0-9-]+\.(com|org|io|dev|net)\b/i, "a host is spelled");
  assert.doesNotMatch(source, /registry\s*=|_authToken|NODE_AUTH_TOKEN|process\.env/);
  assert.match(source, /stdio: \["ignore", "pipe", "pipe"\]/);
});

// ---------------------------------------------------------------------------
// The called workflow's one step
// ---------------------------------------------------------------------------

type Step = { name?: string; if?: string; env?: Record<string, string>; run?: string };

test("the called workflow runs the member in exactly one step, after the dashboard judgement", () => {
  const doc = parse(readFileSync(WORKFLOW, "utf8"));
  const steps: Step[] = doc.jobs.probe.steps;
  const mine = steps.filter((step) => JSON.stringify(step).includes("harness-pin-age"));
  assert.equal(mine.length, 1, "expected exactly one step naming the member");
  const [step] = mine;
  assert.ok(step);
  // Whatever the dashboard judgement returned, only in a caller's tree, and
  // only when the step that links the harness's sources succeeded.
  assert.equal(
    step.if,
    "${{ !cancelled() && inputs.caller-tree && steps.source.outcome == 'success' }}",
  );
  assert.deepEqual(step.env, { NODE_AUTH_TOKEN: "${{ secrets.registry-token }}" });
  assert.equal((step as Record<string, unknown>)["continue-on-error"], undefined);

  const judgement = steps.findIndex((s) => s.run?.includes("renovate-liveness.mjs"));
  assert.ok(judgement >= 0, "the dashboard judgement step is gone — the order check is vacuous");
  assert.ok(steps.indexOf(step) > judgement, "the member runs before the dashboard judgement");

  // The contract a caller sees is what it was: one input and one optional
  // secret (the job's read grants are the renovate-liveness suite's to hold).
  // A caller file changes nothing to take the step.
  assert.deepEqual(Object.keys(doc.on.workflow_call).sort(), ["inputs", "secrets"]);
  assert.deepEqual(Object.keys(doc.on.workflow_call.inputs), ["caller-tree"]);
  const input = doc.on.workflow_call.inputs["caller-tree"];
  assert.deepEqual(
    { type: input.type, default: input.default, keys: Object.keys(input).sort() },
    { type: "boolean", default: true, keys: ["default", "description", "type"] },
  );
  assert.deepEqual(Object.keys(doc.on.workflow_call.secrets), ["registry-token"]);
  assert.equal(doc.on.workflow_call.secrets["registry-token"].required, false);
  // No key on the job that could turn either step's red into a green run.
  for (const key of ["continue-on-error", "if"]) assert.equal(doc.jobs.probe[key], undefined, key);
});
