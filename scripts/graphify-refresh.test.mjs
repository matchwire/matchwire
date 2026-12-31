import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

// The hook sources live in the apm package; this suite stays in scripts/,
// because a file under harness/ moves the package's locked content hash.
const SCRIPTS_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "harness",
  ".apm",
  "hooks",
  "scripts",
);
const SCRIPT = join(SCRIPTS_DIR, "graphify-refresh.mjs");

// A parent THIS run created: sibling worktrees run this lane concurrently, so
// no assertion here may range over the shared temp root.
const FIXTURES = mkdtempSync(join(tmpdir(), "graphify-refresh-fixtures-"));
after(() => rmSync(FIXTURES, { recursive: true, force: true }));

function git(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env: gitEnv() });
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

// Isolated from the developer's real git config: no global hooks, templates,
// or hooksPath may leak into the fixture repositories.
function gitEnv() {
  return {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@t",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@t",
  };
}

let fixtureSeq = 0;
// A main checkout, its linked worktree, and a private fake graphify in a folder
// shaped like a Python environment. The log of its updates lives in the same
// directory — one call, one owner. A test writes shell lines to `during` to act
// while an update runs.
function makeFixture({ withGraph }) {
  const dir = join(FIXTURES, `fixture-${fixtureSeq}`);
  fixtureSeq += 1;
  const main = join(dir, "repo");
  const worktree = join(dir, "repo-wt");
  const bin = join(dir, "env", "bin", "graphify");
  const packages = join(dir, "env", "lib", "python3.12", "site-packages");
  const during = join(dir, "during.sh");
  const log = join(dir, "fake-invocations.log");
  mkdirSync(main, { recursive: true });
  mkdirSync(dirname(bin), { recursive: true });
  mkdirSync(join(packages, "tree_sitter-0.25.2.dist-info"), { recursive: true });
  writeFileSync(during, "");
  writeFileSync(
    bin,
    `#!/bin/sh
if [ "$1" = --version ]; then echo "graphify 0.9.27"; exit 0; fi
echo "$PWD $1" >> "${log}"
echo "{}" > graphify-out/graph.json
echo '{"a.ts":{}}' > graphify-out/manifest.json
. "${during}"
`,
  );
  chmodSync(bin, 0o755);
  git(main, "init", "-q");
  writeFileSync(join(main, ".gitignore"), "/graphify-out/\n/dist/\n/.claude/\n");
  writeFileSync(join(main, "a.ts"), "export const a = 1;\n");
  git(main, "add", ".");
  git(main, "commit", "-q", "-m", "init");
  git(main, "worktree", "add", "-q", worktree, "-b", "wt");
  if (withGraph) {
    mkdirSync(join(main, "graphify-out", "cache"), { recursive: true });
    writeFileSync(join(main, "graphify-out", "graph.json"), "{}\n");
    writeFileSync(join(main, "graphify-out", "cache", "entry"), "cached\n");
  }
  const fixture = {
    main,
    worktree,
    bin,
    log,
    packages,
    during,
    record: join(main, "graphify-out", ".mw-graphify-refresh.json"),
    invocations() {
      try {
        return readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
      } catch (error) {
        // "the binary never fired" is the ONLY reading of an absent log. Any
        // other read failure is an instrument that stopped working, and
        // swallowing it would make every `deepEqual(…, [])` here pass for the
        // wrong reason.
        if (error?.code !== "ENOENT") throw error;
        return [];
      }
    },
    run(cwd, env) {
      return spawnSync(process.execPath, [SCRIPT], {
        cwd,
        encoding: "utf8",
        input: "{}",
        timeout: 150_000,
        env: childEnv(fixture, cwd, env),
      });
    },
  };
  return fixture;
}

// The env every child gets. `CI` is cleared so the suite exercises the refresh
// paths when it is itself run under CI — the CI case opts back in explicitly.
// A GRAPHIFY_* variable of the developer would stop every skip.
function childEnv(fixture, cwd, env = {}) {
  const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith("GRAPHIFY_"));
  return {
    ...Object.fromEntries(inherited),
    ...gitEnv(),
    CLAUDE_PROJECT_DIR: cwd,
    MW_GRAPHIFY_BIN: fixture.bin,
    MW_GRAPHIFY_SYNC: "1",
    CI: "",
    ...env,
  };
}

test("without the graphify CLI: silent no-op, nothing created", () => {
  const fx = makeFixture({ withGraph: true });
  const result = fx.run(fx.worktree, { MW_GRAPHIFY_BIN: "" });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "");
  assert.ok(!existsSync(join(fx.worktree, "graphify-out")));
  assert.deepEqual(fx.invocations(), []);
});

test("no graph anywhere: never auto-builds", () => {
  const fx = makeFixture({ withGraph: false });
  const result = fx.run(fx.worktree);
  assert.equal(result.status, 0);
  assert.deepEqual(fx.invocations(), []);
  assert.ok(!existsSync(join(fx.worktree, "graphify-out")));
});

test("under CI: no seed, no refresh — the review job owns its own graph", () => {
  const fx = makeFixture({ withGraph: true });
  const result = fx.run(fx.worktree, { CI: "true" });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "");
  assert.ok(!existsSync(join(fx.worktree, "graphify-out")));
  assert.deepEqual(fx.invocations(), []);
});

test("linked worktree: seeds graph and cache from main, refreshes, releases lock", () => {
  const fx = makeFixture({ withGraph: true });
  const result = fx.run(fx.worktree);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /seeded .*graphify-out from the main checkout/);
  assert.equal(readFileSync(join(fx.worktree, "graphify-out", "graph.json"), "utf8"), "{}\n");
  assert.equal(
    readFileSync(join(fx.worktree, "graphify-out", "cache", "entry"), "utf8"),
    "cached\n",
  );
  const calls = fx.invocations();
  assert.equal(calls.length, 1);
  // endsWith, not a RegExp built from the path: a temp root carrying a regex
  // metacharacter would quietly change what the assertion means.
  assert.ok(calls[0].endsWith(`${fx.worktree} update`), calls[0]);
  assert.ok(!existsSync(join(fx.worktree, "graphify-out", ".mw-graphify-refresh.lock")));
});

test("main checkout with a graph: refreshes in place without seeding", () => {
  const fx = makeFixture({ withGraph: true });
  const result = fx.run(fx.main);
  assert.equal(result.status, 0);
  assert.doesNotMatch(result.stdout, /seeded/);
  assert.equal(fx.invocations().length, 1);
});

test("exits promptly when stdin never closes (lefthook keeps job stdin open)", {
  // A HANG guard, not a speed assertion — the same call this repo already
  // makes in automerge-stack.test.mjs. The claim under test is "the child
  // exits without waiting for stdin EOF", which has no duration in it, and
  // bounding the wait with a 5s budget let a loaded machine — not a
  // regression — decide the verdict.
  timeout: 180_000,
}, async (t) => {
  const fx = makeFixture({ withGraph: true });
  const child = spawn(process.execPath, [SCRIPT], {
    cwd: fx.main,
    stdio: ["pipe", "ignore", "ignore"],
    env: childEnv(fx, fx.main),
  });
  // Reap the child even when the hang guard fires: node:test times a test out
  // but never kills what it spawned, so without this the runner itself never
  // exits and the lane HANGS instead of going red.
  t.after(() => child.kill("SIGKILL"));
  const [code, signal] = await once(child, "exit");
  assert.equal(child.stdin.writableEnded, false, "the child's stdin must never have been closed");
  assert.equal(signal, null, "must not block waiting for stdin EOF");
  assert.equal(code, 0, "must not block waiting for stdin EOF");
  // The child did real work rather than short-circuiting: without the cleared
  // CI this is 0 on a CI runner and the exit proves nothing.
  assert.equal(fx.invocations().length, 1);
});

test("live lock: refresh is skipped; stale lock: broken and refreshed", () => {
  const fx = makeFixture({ withGraph: true });
  const lock = join(fx.main, "graphify-out", ".mw-graphify-refresh.lock");
  mkdirSync(lock, { recursive: true });
  assert.equal(fx.run(fx.main).status, 0);
  assert.deepEqual(fx.invocations(), []);

  const stale = new Date(Date.now() - 31 * 60 * 1000);
  utimesSync(lock, stale, stale);
  assert.equal(fx.run(fx.main).status, 0);
  assert.equal(fx.invocations().length, 1);
  assert.ok(!existsSync(lock));
});

// What the hook starts in the background, with the lock that its parent took.
function runDetached(fx, env = {}) {
  mkdirSync(join(fx.main, "graphify-out", ".mw-graphify-refresh.lock"));
  return spawnSync(process.execPath, [SCRIPT, "--run-update"], {
    cwd: fx.main,
    encoding: "utf8",
    env: childEnv(fx, fx.main, env),
  });
}

test("--run-update: the detached child updates, then releases the lock the parent took", () => {
  const fx = makeFixture({ withGraph: true });
  const result = runDetached(fx);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /update done \(exit 0\)/);
  assert.equal(fx.invocations().length, 1);
  assert.ok(!existsSync(join(fx.main, "graphify-out", ".mw-graphify-refresh.lock")));
});

for (const [entry, run] of [
  ["the foreground run", (fx, env) => fx.run(fx.main, env)],
  ["the detached child", runDetached],
]) {
  test(`unchanged inputs: ${entry} starts no second update and releases the lock`, () => {
    const fx = makeFixture({ withGraph: true });
    assert.equal(run(fx).status, 0);
    // What a query, the hook's log and a backup of graphify leave behind.
    for (const path of ["cache/last_query_stamp", "refresh.log", "2026-01-01/graph.json"]) {
      write(fx, `graphify-out/${path}`, "written since\n");
    }
    // Another worktree inside this checkout is no input either.
    git(fx.main, "init", "-q", ".claude/worktrees/one");
    const second = run(fx);
    assert.equal(second.status, 0);
    assert.match(second.stdout, /^\[graphify-refresh \S+Z\] update skipped: inputs unchanged$/m);
    assert.equal(fx.invocations().length, 1);
    assert.ok(!existsSync(join(fx.main, "graphify-out", ".mw-graphify-refresh.lock")));
  });
}

test("a commit of edits that the last update already read starts no update", () => {
  const fx = makeFixture({ withGraph: true });
  writeFileSync(join(fx.main, "b.ts"), "export const b = 1;\n");
  runDetached(fx);
  git(fx.main, "add", ".");
  git(fx.main, "commit", "-q", "-m", "b");
  runDetached(fx);
  assert.equal(fx.invocations().length, 1);
});

// A `git` in PATH that records its arguments, then runs `lines`.
function wrapGit(fx, lines) {
  const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  const dir = join(fx.packages, "..", "git-bin");
  const calls = join(dir, "calls.log");
  mkdirSync(dir);
  writeFileSync(join(dir, "git"), `#!/bin/sh\necho "$*" >> "${calls}"\n${lines(real)}\n`);
  chmodSync(join(dir, "git"), 0o755);
  return { env: { PATH: `${dir}:${process.env.PATH}` }, calls };
}

test("the comparison takes no optional lock of git", () => {
  const fx = makeFixture({ withGraph: true });
  const { env, calls } = wrapGit(fx, (real) => `exec "${real}" "$@"`);
  runDetached(fx, env);
  runDetached(fx, env);
  const lines = readFileSync(calls, "utf8").trim().split("\n");
  assert.ok(lines.some((line) => line.includes("ls-files")));
  assert.deepEqual(
    lines.filter((line) => !line.startsWith("--no-optional-locks ")),
    [],
  );
});

const write = (fx, path, text) => {
  mkdirSync(dirname(join(fx.main, path)), { recursive: true });
  writeFileSync(join(fx.main, path), text);
};

// Each case changes one input after a clean update and names the values that the
// hook must no longer trust. `prepare` runs before that update, and `change` can
// return variables for the second run.
const CHANGES = [
  {
    name: "a committed change",
    values: "files",
    change(fx) {
      write(fx, "a.ts", "export const a = 2;\n");
      git(fx.main, "commit", "-q", "-a", "-m", "change");
    },
  },
  {
    name: "an uncommitted edit",
    values: "files",
    change: (fx) => write(fx, "a.ts", "export const a = 2;\n"),
  },
  {
    name: "an edit of a file with the assume-unchanged bit",
    values: "files",
    prepare: (fx) => git(fx.main, "update-index", "--assume-unchanged", "a.ts"),
    change: (fx) => write(fx, "a.ts", "export const a = 2;\n"),
  },
  {
    name: "a new untracked code file",
    values: "files",
    change: (fx) => write(fx, "b.ts", "export const b = 1;\n"),
  },
  {
    name: "a new file that only git's global excludes file hides",
    values: "files",
    change(fx) {
      write(fx, "b.ts", "export const b = 1;\n");
      write(fx, "graphify-out/2026-01-01/excludes", "b.ts\n");
      const config = join(fx.main, "graphify-out", "2026-01-01", "config");
      git(fx.main, "config", "-f", config, "core.excludesFile", join(dirname(config), "excludes"));
      return { GIT_CONFIG_GLOBAL: config };
    },
  },
  {
    name: "a changed .git/info/exclude",
    values: "files",
    change: (fx) => write(fx, ".git/info/exclude", "a.ts\n"),
  },
  {
    name: "a new tsconfig.json above the checkout",
    values: "files",
    change: (fx) => write(fx, "../tsconfig.json", "{}"),
  },
  {
    name: "a new git-ignored file",
    values: "ignored",
    change: (fx) => write(fx, "dist/a.js", ""),
  },
  {
    name: "a changed git-ignored .json file",
    values: "ignored",
    prepare: (fx) => write(fx, "dist/tsconfig.json", "{}"),
    change: (fx) => write(fx, "dist/tsconfig.json", '{"files":[]}'),
  },
  {
    name: "another release of graphify",
    values: "tool",
    change: (fx) => writeFileSync(fx.bin, readFileSync(fx.bin, "utf8").replace("0.9.27", "0.9.28")),
  },
  {
    name: "another parser package",
    values: "tool",
    change: (fx) => mkdirSync(join(fx.packages, "tree_sitter_sql-0.3.12.dist-info")),
  },
  {
    name: "a set GRAPHIFY_* variable",
    values: "tool",
    change: () => ({ GRAPHIFY_FORCE: "1" }),
  },
  {
    name: "a changed graph.json",
    values: "out",
    change: (fx) => write(fx, "graphify-out/graph.json", '{"nodes":[]}'),
  },
  {
    name: "a changed file in cache/",
    values: "out",
    change: (fx) => write(fx, "graphify-out/cache/entry", "changed\n"),
  },
  {
    name: "no record",
    values: "files, ignored, out, tool",
    change: (fx) => rmSync(fx.record),
  },
  {
    name: "a record that does not parse",
    values: "files, ignored, out, tool",
    change: (fx) => writeFileSync(fx.record, "{"),
  },
  {
    name: "a git call that fails",
    values: "files, ignored",
    change: (fx) => wrapGit(fx, () => "exit 1").env,
  },
  {
    name: "a git call that warns, because its list can be incomplete",
    values: "files, ignored",
    change: (fx) => wrapGit(fx, (real) => `echo warning >&2; exec "${real}" "$@"`).env,
  },
  {
    name: "an update that could not see into a git-ignored repository",
    values: "files, ignored, out, tool",
    prepare: (fx) => git(fx.main, "init", "-q", "dist/nested"),
    change: () => {},
  },
];

test("a note that the last update read starts no second update", () => {
  const fx = makeFixture({ withGraph: true });
  write(fx, "graphify-out/memory/n.md", "note\n");
  writeFileSync(
    fx.during,
    `echo '{"a.ts":{},"graphify-out/memory/n.md":{}}' > graphify-out/manifest.json\n`,
  );
  runDetached(fx);
  runDetached(fx);
  assert.equal(fx.invocations().length, 1);
});

for (const { name, values, prepare, change } of CHANGES) {
  test(`an update starts after ${name}`, () => {
    const fx = makeFixture({ withGraph: true });
    prepare?.(fx);
    runDetached(fx);
    const result = runDetached(fx, change(fx) ?? {});
    assert.match(result.stdout, new RegExp(`inputs changed or not computable: ${values}\n`));
    assert.equal(fx.invocations().length, 2);
  });
}

for (const [name, during] of [
  ["fails", "exit 3"],
  ["is killed with the hook", 'kill -9 "$PPID"'],
  ["runs while a file changes", "echo changed >> a.ts"],
  ["runs while a file changes and changes back", 'cp a.ts "$0.copy"; cp "$0.copy" a.ts'],
  ["runs while a git-ignored file appears", "touch dist/b.js"],
  ["runs while a git-ignored file goes and returns", "rm dist/a.js; touch dist/a.js"],
  ["runs while a new folder appears and goes", "mkdir locales/fr; rmdir locales/fr"],
  [
    "runs while a note for graphify is saved",
    "mkdir -p graphify-out/memory; echo n > graphify-out/memory/n.md",
  ],
  ["reads a file that the record misses", `echo '{"dist/a.ts":{}}' > graphify-out/manifest.json`],
]) {
  test(`no record is left by an update that ${name}`, () => {
    const fx = makeFixture({ withGraph: true });
    write(fx, "dist/a.js", "");
    write(fx, "locales/en/a.ts", "");
    runDetached(fx);
    assert.ok(existsSync(fx.record), "a clean update leaves a record");
    write(fx, "b.ts", "export const b = 1;\n");
    writeFileSync(fx.during, `${during}\n`);
    runDetached(fx);
    assert.equal(fx.invocations().length, 2);
    assert.ok(!existsSync(fx.record));
  });
}

test("a new worktree gets the index without the backups and the log", () => {
  const fx = makeFixture({ withGraph: true });
  const copied = ["graph.json", "manifest.json", "cache/2026-01-01", "memory-2026/note.md"];
  for (const path of copied) write(fx, `graphify-out/${path}`, `{"of":"${path}"}`);
  write(fx, "graphify-out/2026-01-01/graph.json", "{}");
  write(fx, "graphify-out/refresh.log", "a line of the main checkout\n");
  // An update that changes nothing, so that the bytes are those of the copy.
  writeFileSync(fx.bin, "#!/bin/sh\nexit 0\n");
  fx.run(fx.worktree);
  const out = join(fx.worktree, "graphify-out");
  for (const path of copied) {
    assert.equal(readFileSync(join(out, path), "utf8"), `{"of":"${path}"}`);
  }
  assert.deepEqual(readdirSync(out).sort(), [
    "cache",
    "graph.json",
    "manifest.json",
    "memory-2026",
  ]);
});

test("the main checkout's record skips no update in a new worktree", () => {
  const fx = makeFixture({ withGraph: true });
  fx.run(fx.main);
  assert.ok(existsSync(fx.record));
  fx.run(fx.worktree);
  assert.ok(fx.invocations()[1]?.endsWith(`${fx.worktree} update`), fx.invocations().join("\n"));
});
