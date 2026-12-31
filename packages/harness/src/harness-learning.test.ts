// `mw-harness-learning` as a consumer runs it: the six request shapes
// reach the helper, a request of no known shape starts no program, the
// repository's `learning` values arrive from `harness.config.mjs` under
// MW_REPO_ROOT, and the config's `launcher` is never started. The suites in
// `learning/` hold the helper's own behaviour; this suite holds the entry.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import process from "node:process";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_POLICY, digest } from "./harness-learning-core.ts";
import { learningPolicy, requestRoot } from "./harness-learning.ts";

const ENTRY = fileURLToPath(new URL("./harness-learning.ts", import.meta.url));

/** An empty repository root, a marker path, and a PATH whose git, find, tofu and pnpm leave the marker. */
function stage(t: TestContext, config?: string) {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "harness-learning-")));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = join(parent, "repo");
  const bin = join(parent, "bin");
  const marker = join(parent, "started");
  mkdirSync(root);
  mkdirSync(bin);
  for (const name of ["git", "find", "tofu", "pnpm", "launcher"]) {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${marker}"\nexit 0\n`);
    chmodSync(join(bin, name), 0o755);
  }
  if (config !== undefined) writeFileSync(join(root, "harness.config.mjs"), config);
  const send = (request: unknown, raw?: string) => {
    const run = spawnSync(process.execPath, [ENTRY], {
      cwd: parent,
      input: raw ?? JSON.stringify(request),
      encoding: "utf8",
      timeout: 30000,
      env: {
        ...process.env,
        MW_REPO_ROOT: root,
        PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      },
    });
    assert.equal(run.error, undefined);
    const lines = run.stdout.split("\n").filter(Boolean);
    assert.equal(lines.length, 1, `one result line, got ${JSON.stringify(run.stdout)}`);
    return { status: run.status, stderr: run.stderr, result: JSON.parse(lines[0] as string) };
  };
  return { parent, root, bin, marker, send };
}
const exporting = (value: unknown) => `export default ${JSON.stringify(value, null, 2)};\n`;
const input = (root: string, parent: string) => ({
  repo: root,
  cache: join(parent, "component"),
  python: "/usr/bin/python3",
  material: digest("verified repair"),
  priorMs: 0,
  known: [] as string[],
  flags: ["mode:non-interactive", "depth:lightweight"],
});
const expired = (root: string, parent: string) => ({
  repo: root,
  cache: join(parent, "component"),
  python: "/usr/bin/python3",
  material: digest("verified repair"),
  started: 0,
  priorMs: 0,
  deadline: 1,
  before: {},
  ownedConfig: false,
  runtime: "Python 3.13.3",
});

test("A1: a request of no known shape answers invalid-request at exit 1 and starts nothing", (t) => {
  const s = stage(t);
  for (const [name, raw] of [
    ["empty input", ""],
    ["no JSON", "{"],
    ["null", "null"],
    ["an unknown action", JSON.stringify({ action: "apply" })],
    ["prepare without its input", JSON.stringify({ action: "prepare" })],
    [
      "retire with a malformed receipt",
      JSON.stringify({ action: "retire", repo: s.root, receipt: {} }),
    ],
    [
      "local-read with an unknown field",
      JSON.stringify({ action: "local-read", input: { ...input(s.root, s.parent), extra: 1 } }),
    ],
  ] as const) {
    const run = s.send(undefined, raw);
    assert.deepEqual(run.result, { status: "incomplete", reason: "invalid-request" }, name);
    assert.equal(run.status, 1, name);
    assert.match(run.stderr, /^mw-harness-learning: the request ended incomplete/, name);
  }
  assert.equal(existsSync(s.marker), false, "a refused request started a program");
  assert.equal(existsSync(join(s.parent, "component")), false);
  assert.equal(existsSync(join(s.root, "artifacts")), false);
});

test("A1: a request above 8 MiB is refused unparsed", (t) => {
  const s = stage(t);
  const run = s.send(undefined, "x".repeat(8 * 1024 * 1024 + 1));
  assert.deepEqual(run.result, { status: "incomplete", reason: "request-too-large" });
  assert.equal(run.status, 1);
  assert.equal(existsSync(s.marker), false);
});

test("A1: each of the six actions reaches the helper — none is an invalid request", (t) => {
  const s = stage(t);
  const base = input(s.root, s.parent);
  const cases: [string, unknown, Record<string, unknown>, number][] = [
    [
      "prepare",
      { action: "prepare", input: { ...base, material: null } },
      { status: "skipped", reason: "no-material" },
      0,
    ],
    [
      "local-read",
      {
        action: "local-read",
        input: {
          repo: s.root,
          cache: base.cache,
          python: base.python,
          bash: "/bin/bash",
          roots: [s.parent],
          files: [join(s.parent, "session.jsonl")],
          worktrees: [s.root],
          sessions: ["session-1"],
          platform: "claude",
          target: "AGENTS.md",
          since: "2026-11-01T00:00:00.000Z",
          until: "2026-11-02T00:00:00.000Z",
          priorMs: null,
        },
      },
      { status: "incomplete", reason: "unknown-prior-time", coverage: "this-terminal-only" },
      1,
    ],
    [
      "finish",
      {
        action: "finish",
        run: expired(s.root, s.parent),
        result: { status: "skipped", reason: "routine" },
      },
      { status: "incomplete", reason: "deadline" },
      1,
    ],
    [
      "abort",
      { action: "abort", run: expired(s.root, s.parent) },
      { status: "incomplete", reason: "aborted" },
      1,
    ],
    [
      "retire",
      { action: "retire", repo: s.root, receipt: null },
      { status: "skipped", reason: "retention-protected", deletedBytes: 0 },
      0,
    ],
    [
      "release-cache",
      { action: "release-cache", cache: base.cache, joined: true, references: 0 },
      { status: "skipped", reason: "already-absent" },
      0,
    ],
  ];
  for (const [name, request, expected, status] of cases) {
    const run = s.send(request);
    for (const [key, value] of Object.entries(expected))
      assert.deepEqual(run.result[key], value, `${name}.${key}: ${JSON.stringify(run.result)}`);
    assert.equal(run.status, status, name);
    assert.equal(run.stderr === "", status === 0, `${name}: ${run.stderr}`);
  }
  // None of the six, as sent here, reaches a program: each answer is the helper's own.
  assert.equal(existsSync(s.marker), false);
});

test("the repository's `learning` values reach the helper, and no file means the public behaviour", async (t) => {
  // A material that is no digest, with flags the helper refuses later: the
  // first refusal names which policy the run was held to, before any program.
  const request = (s: ReturnType<typeof stage>) => ({
    action: "prepare",
    input: { ...input(s.root, s.parent), material: "a verified repair", flags: [] },
  });
  const bare = stage(t);
  assert.equal(bare.send(request(bare)).result.reason, "invalid-flags");
  assert.deepEqual(await learningPolicy(bare.root), DEFAULT_POLICY);

  const defaults = stage(t, exporting({ learning: DEFAULT_POLICY }));
  assert.equal(defaults.send(request(defaults)).result.reason, "invalid-flags");

  const learning = {
    artifactNaming: "material",
    storeBytes: 64 * 1024 * 1024,
    targets: { allow: ["AGENTS.md", "agents/"], denyNameWords: ["secret"] },
  };
  const tightened = stage(t, exporting({ learning }));
  assert.equal(tightened.send(request(tightened)).result.reason, "invalid-material");
  assert.deepEqual(await learningPolicy(tightened.root), {
    artifactNaming: "material",
    storeBytes: 67_108_864,
    targets: {
      allow: ["AGENTS.md", "agents/"],
      denySegments: [],
      denySegmentPrefixes: [],
      denyNamePatterns: [],
      denyNameWords: ["secret"],
    },
  });
  for (const s of [bare, defaults, tightened]) assert.equal(existsSync(s.marker), false);
});

test("a request is held to the config of the repository it names, not to where the command was started", (t) => {
  // The protected tree: its own config narrows the record's name. The command
  // starts with MW_REPO_ROOT at ANOTHER root that has no config at all — the
  // defaults must not be what the named repository is judged by.
  const elsewhere = stage(t);
  const named = stage(t, exporting({ learning: { artifactNaming: "material" } }));
  const request = (root: string, parent: string) => ({
    action: "prepare",
    input: { ...input(root, parent), material: "a verified repair", flags: [] },
  });
  assert.equal(elsewhere.send(request(named.root, named.parent)).result.reason, "invalid-material");
  // And the other way round: a tree with no config is not held to the starting root's.
  assert.equal(
    named.send(request(elsewhere.root, elsewhere.parent)).result.reason,
    "invalid-flags",
  );
  // finish and abort carry the repository in `run`, retire at the top level.
  const broken = stage(t, exporting({ learning: { naming: "material" } }));
  for (const sent of [
    { action: "abort", run: expired(broken.root, broken.parent) },
    {
      action: "finish",
      run: expired(broken.root, broken.parent),
      result: { status: "skipped", reason: "routine" },
    },
    { action: "retire", repo: broken.root, receipt: null },
  ]) {
    const run = elsewhere.send(sent);
    assert.deepEqual(run.result, { status: "incomplete", reason: "invalid-harness-config" });
    assert.match(run.stderr, /harness\.config\.mjs: unknown key learning\.naming/);
  }
  // A request that names no repository reads the starting root.
  assert.deepEqual(
    broken.send({
      action: "release-cache",
      cache: join(broken.parent, "c"),
      joined: true,
      references: 0,
    }).result,
    { status: "incomplete", reason: "invalid-harness-config" },
  );
  const fallback = () => "/fallback";
  assert.equal(requestRoot("{", fallback), "/fallback");
  assert.equal(requestRoot("null", fallback), "/fallback");
  assert.equal(requestRoot(JSON.stringify({ action: "retire", repo: 7 }), fallback), "/fallback");
  assert.equal(
    requestRoot(JSON.stringify({ action: "retire", repo: join(named.parent, "absent") }), fallback),
    "/fallback",
  );
  assert.equal(
    requestRoot(JSON.stringify({ action: "prepare", input: { repo: named.root } }), fallback),
    named.root,
  );
  assert.equal(
    requestRoot(JSON.stringify({ action: "finish", run: { repo: named.root } }), fallback),
    named.root,
  );
  for (const s of [elsewhere, named, broken]) assert.equal(existsSync(s.marker), false);
});

test("A8: the config's launcher is never started, whatever the request", (t) => {
  const s = stage(t, exporting({ launcher: "launcher --" }));
  const base = input(s.root, s.parent);
  for (const request of [
    { action: "prepare", input: { ...base, flags: [] } },
    { action: "retire", repo: s.root, receipt: null },
    { action: "release-cache", cache: base.cache, joined: true, references: 0 },
    { action: "abort", run: expired(s.root, s.parent) },
  ])
    s.send(request);
  assert.equal(existsSync(s.marker), false, "the launcher, an install or a repository tool ran");
});

test("A10: an unreadable `learning` stops the command with the file and the key, before the request is read", (t) => {
  for (const [config, pattern] of [
    [
      exporting({ learning: { naming: "material" } }),
      /harness\.config\.mjs: unknown key learning\.naming/,
    ],
    ["export default {", /harness\.config\.mjs: /],
  ] as const) {
    const s = stage(t, config);
    const run = s.send({ action: "retire", repo: s.root, receipt: null });
    assert.deepEqual(run.result, { status: "incomplete", reason: "invalid-harness-config" });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /^mw-harness-learning: /);
    assert.match(run.stderr, pattern);
    assert.equal(existsSync(s.marker), false);
  }
});
