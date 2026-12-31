import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const store = join(repo, "node_modules/.pnpm");
const readStore = () => [
  ...readdirSync(store),
  ...readdirSync(join(store, "node_modules")).map((entry) => `node_modules/${entry}`),
];

// The limit is one budget per ROW, shared by every launch in it, and the
// row's outer timeout is computed from it. Measured on a machine with an
// always-on file scanner: the first Stryker launch on a fresh
// checkout path opens 1,300+ module files for the first time and took
// 43.7–48.9 s. The slowest row took 82 s, including a second launch at 37 s
// inside the full gate. Warm launches took about 2 s.
// A green row never waits on the budget; only a hung child runs it out.
const ROW_BUDGET_MS = 240_000;
const ROW_CLEANUP_MS = 30_000;
const ROW_TIMEOUT_MS = ROW_BUDGET_MS + ROW_CLEANUP_MS;

type Launched = {
  launch: number;
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
};
const seconds = (ms: number) => (ms / 1000).toFixed(1);
// Every launch leads its own process group, so stopping it reaches `sh`, the
// node under it and Stryker's workers, and nothing outside that group. A
// survivor would write the deleted fixture back.
const groups = new Set<number>();
const stopGroup = (pid: number) => {
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    // Already gone (macOS answers EPERM for a group of exited members).
    if (!["ESRCH", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
};
process.on("exit", () => {
  for (const pid of groups) stopGroup(pid);
});
// A launch is outside the terminal's foreground group, so a signal that ends
// this process has to be passed on by hand.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.once(signal, () => {
    for (const pid of groups) stopGroup(pid);
    process.kill(process.pid, signal);
  });
}
// A row's launcher. A launch the budget stops REJECTS with a sentence that
// says so; a child that ends by itself resolves, whatever its exit code, and
// the row's own assertions judge it (`exited` words that failure). Residue:
// a descendant that leaves the group (`setsid`) is out of the stop's reach;
// nothing Stryker starts does.
const rowBudget = (budgetMs: number) => {
  const deadline = performance.now() + budgetMs;
  let launches = 0;
  return (command: string, options: { cwd: string; env: NodeJS.ProcessEnv }) =>
    new Promise<Launched>((resolve, reject) => {
      const launch = ++launches;
      const launchedAt = performance.now();
      const limitHit = (what: string, tail: string) =>
        reject(
          new assert.AssertionError({
            message: `limit hit: launch ${launch} of this row ${what}, when the row's ${seconds(budgetMs)} s budget ran out. This is a timeout, not an exit status from the child. Output tail:\n${tail}`,
          }),
        );
      if (launchedAt >= deadline) return limitHit("was never started", "");
      const child = spawn("sh", ["-c", command], {
        ...options,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const pid = child.pid;
      if (pid !== undefined) groups.add(pid);
      let stdout = "";
      let stderr = "";
      let stoppedAfterMs: number | undefined;
      child.stdout.setEncoding("utf8").on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.setEncoding("utf8").on("data", (chunk) => {
        stderr += chunk;
      });
      const closePipes = () => {
        child.stdout.destroy();
        child.stderr.destroy();
      };
      const timer = setTimeout(() => {
        stoppedAfterMs = performance.now() - launchedAt;
        if (pid !== undefined) stopGroup(pid);
        // `sh` already gone, its pipes held by something the stop cannot
        // reach: stop waiting for it.
        if (child.exitCode !== null || child.signalCode !== null) closePipes();
      }, deadline - launchedAt);
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("exit", () => {
        if (stoppedAfterMs !== undefined) closePipes();
      });
      child.on("close", (status, signal) => {
        clearTimeout(timer);
        if (pid !== undefined) groups.delete(pid);
        if (stoppedAfterMs === undefined)
          return resolve({ launch, status, signal, stdout, stderr });
        limitHit(
          `was stopped ${seconds(stoppedAfterMs)} s after it started`,
          (stdout + stderr).slice(-2000),
        );
      });
    });
};
const exited = (result: Launched) =>
  `launch ${result.launch} ended by itself with ${result.signal ? `signal ${result.signal}` : `exit code ${result.status}`}, inside the row's budget:\n${result.stdout}${result.stderr}`;

const here = { cwd: tmpdir(), env: process.env };
const gone = async (pid: number) => {
  for (let tries = 0; tries < 40; tries++) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((done) => setTimeout(done, 50));
  }
  return false;
};
test("a launch the row's budget stops says limit hit, and leaves no process behind", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mw-mutation-limit-"));
  try {
    // The package script's shape: `sh` stays the parent of the long child,
    // which is what an `sh`-only stop used to orphan.
    const pidFile = join(dir, "pid");
    const launch = rowBudget(4_000);
    assert.equal((await launch("exit 0", here)).status, 0);
    const startedAt = performance.now();
    const failure = await launch(
      `cd . && sh -c 'echo $$ > "${pidFile}"; echo started; exec sleep 37'`,
      here,
    ).then(
      () => assert.fail("the launch outlived its budget"),
      (error: Error) => error,
    );
    assert.ok(performance.now() - startedAt < 30_000, "the stop waited for the child");
    assert.match(
      failure.message,
      /^limit hit: launch 2 of this row was stopped \d+\.\d s after it started, when the row's 4\.0 s budget ran out\. This is a timeout, not an exit status/,
    );
    assert.match(failure.message, /Output tail:\nstarted/);
    assert.doesNotMatch(failure.message, /exit code/);
    const grandchild = Number(readFileSync(pidFile, "utf8"));
    assert.ok(grandchild > 0);
    assert.ok(await gone(grandchild), `sleep ${grandchild} outlived the stop`);
    // The budget is the row's: a third launch has nothing left.
    await assert.rejects(
      launch("sleep 37", here),
      /limit hit: launch 3 of this row was never started, when the row's 4\.0 s budget ran out/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("a child that fails by itself is not a limit hit, and still fails the row", async () => {
  const failed = await rowBudget(ROW_BUDGET_MS)("echo broke >&2; exit 3", here);
  assert.equal(failed.status, 3);
  assert.throws(
    () => assert.equal(failed.status, 0, exited(failed)),
    (error: Error) =>
      /^launch 1 ended by itself with exit code 3, inside the row's budget:\nbroke/.test(
        error.message,
      ) && !/limit hit/.test(error.message),
  );
});

// These exercise the real installed Stryker and package scripts, with tiny
// synthetic sources instead of the full package populations, for every
// package that carries a Stryker config. Each fixture owns every file it
// observes and never mutates this checkout. The fixture never starts pnpm and
// holds no link into this checkout's virtual store: the package script runs
// through `sh` with the cwd and `.bin` that `pnpm run` would give it, so no
// package manager can install or prune from inside the fixture.
const mutated = readdirSync(join(repo, "packages"))
  .filter((name) => existsSync(join(repo, "packages", name, "stryker.config.json")))
  .sort();
for (const name of mutated) {
  test(`${name}: mutation sandbox resolves the shared floor and measures mutants`, {
    timeout: ROW_TIMEOUT_MS,
  }, async (t) => {
    // The store's entry names, not their count: the pin turns red on a pruned
    // entry and on an added one. The hoisted links one level down
    // (`.pnpm/node_modules`) ride along, since a partial prune lands there.
    const storeEntries = readStore();
    const assertStoreIntact = (stage: string) => {
      const before = new Set(storeEntries);
      const now = new Set(readStore());
      assert.deepEqual(
        {
          removed: storeEntries.filter((entry) => !now.has(entry)),
          added: [...now].filter((entry) => !before.has(entry)),
        },
        { removed: [], added: [] },
        `virtual store changed ${stage}`,
      );
    };
    const root = mkdtempSync(join(tmpdir(), "mw-mutation-sandbox-"));
    const packagePath = `packages/${name}`;
    const pkg = join(root, packagePath);
    const configPath = join(pkg, "stryker.config.json");
    const sourcePath = join(pkg, "src/interest.ts");
    const testPath = join(pkg, "src/interest.test.ts");
    const reportPath = join(pkg, "reports/mutation/mutation.json");
    const launch = rowBudget(ROW_BUDGET_MS);
    const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
    const writeJson = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value));
    try {
      mkdirSync(join(pkg, "src"), { recursive: true });
      for (const file of ["vitest.base.ts", "tsconfig.base.json"])
        copyFileSync(join(repo, file), join(root, file));
      for (const file of ["vitest.config.ts", "tsconfig.json"])
        copyFileSync(join(repo, packagePath, file), join(pkg, file));
      // The real config's wiring (runner, plugins, floor copy, isolation,
      // report paths) over the fixture's own source: a package's `mutate`
      // list names its pure modules, which the fixture does not carry.
      writeJson(configPath, {
        ...json(join(repo, packagePath, "stryker.config.json")),
        mutate: [`${packagePath}/src/**/*.ts`, `!${packagePath}/src/**/*.test.ts`],
      });
      const manifest = json(join(repo, packagePath, "package.json"));
      writeJson(join(pkg, "package.json"), {
        name: manifest.name,
        type: "module",
        scripts: { mutate: manifest.scripts.mutate },
      });
      writeJson(join(root, "package.json"), { private: true, type: "module" });
      // The script starts with the dependency-dist gate, which reads the
      // workspace from its own checkout root; the fixture package declares no
      // workspace dependency, so the gate passes and Stryker starts.
      writeFileSync(join(root, "pnpm-workspace.yaml"), 'packages:\n  - "packages/*"\n');
      mkdirSync(join(root, "scripts"));
      copyFileSync(
        join(repo, "scripts/check-int-preconditions.mjs"),
        join(root, "scripts/check-int-preconditions.mjs"),
      );
      // Stryker links the root `node_modules` into its sandbox; it stays empty,
      // with no `.pnpm` pointing at this checkout's store (identity-pinned).
      mkdirSync(join(root, "node_modules"));
      mkdirSync(join(pkg, "node_modules"));
      for (const entry of readdirSync(join(repo, packagePath, "node_modules"))) {
        symlinkSync(
          join(repo, packagePath, "node_modules", entry),
          join(pkg, "node_modules", entry),
          "dir",
        );
      }
      assert.deepEqual(readdirSync(join(root, "node_modules")), []);
      const source = "export const add = (a: number, b: number) => a + b;\n";
      writeFileSync(sourcePath, source);
      writeFileSync(
        testPath,
        'import { expect, test } from "vitest";\nimport { add } from "./interest";\ntest("sum", () => expect(add(1, 2)).toBe(3));\n',
      );
      // A sibling test must not enter this package's discovery, even when cwd
      // moves to the root. A hidden sentinel must not enter its sandbox either.
      mkdirSync(join(root, "packages/other/src"), { recursive: true });
      writeFileSync(
        join(root, "packages/other/src/wrong.test.ts"),
        'throw new Error("wrong package discovery");',
      );
      writeFileSync(join(pkg, ".env.sentinel"), "synthetic fixture only");
      writeFileSync(join(pkg, "src/.env.sentinel"), "nested synthetic fixture only");
      // One file of every kind a package holds. The selection script
      // (`mutation-affected.mjs`) reads the config's `ignorePatterns` to say
      // which changed files this sandbox receives; the sandbox Stryker really
      // builds below is the judge of that reading.
      for (const file of [
        "top-level-dist.test.ts",
        "README.md",
        "turbo.json",
        "contracts/shape.json",
        "docs/page.md",
        "src/notes.md",
        "src/nested/helper.ts",
        "src/.hidden/fixture.json",
      ]) {
        mkdirSync(dirname(join(pkg, file)), { recursive: true });
        writeFileSync(
          join(pkg, file),
          file.endsWith(".json") ? "{}\n" : "// synthetic fixture only\n",
        );
      }
      const filesUnder = (directory: string) =>
        readdirSync(directory, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => relative(directory, join(entry.parentPath, entry.name)))
          .filter((file) => !file.split("/").includes("node_modules"))
          .sort();
      const fixtureFiles = filesUnder(root);
      const config = json(configPath);
      // The package's `mutate` script as written, with Stryker's arguments
      // appended, from the package directory with its `.bin` ahead on PATH —
      // the cwd and `.bin` that `pnpm run` gives a script, without pnpm (and
      // without its `npm_*` env, which no `mutate` script reads).
      const run = async () => {
        rmSync(reportPath, { force: true });
        const env = { ...process.env, NO_COLOR: "1" };
        delete env.NODE_TEST_CONTEXT;
        const script = json(join(pkg, "package.json")).scripts.mutate;
        const launchedAt = performance.now();
        const result = await launch(
          `${script} --reporters clear-text,json,html --concurrency 1 --cleanTempDir false`,
          // Shims resolve their file symlinks, but not a symlinked parent directory.
          {
            cwd: pkg,
            env: { ...env, PATH: `${realpathSync(join(pkg, "node_modules/.bin"))}:${env.PATH}` },
          },
        );
        // What a slow row was waiting on, readable from a green log too.
        t.diagnostic(
          `${name} launch ${result.launch}: ${seconds(performance.now() - launchedAt)} s`,
        );
        const output = result.stdout + result.stderr;
        assert.doesNotMatch(
          output,
          /Packages: [-+]\d+/,
          "a package manager installed in the fixture",
        );
        assert.doesNotMatch(
          output,
          /Verifying lockfile/,
          "a package manager installed in the fixture",
        );
        assertStoreIntact(`after running ${script}`);
        return result;
      };
      const repaired = await run();
      assert.equal(repaired.status, 0, exited(repaired));
      assert.match(repaired.stdout, /Initial test run succeeded\. Ran 1 tests/);
      const mutants = Object.values(json(reportPath).files).flatMap(
        (file) => (file as { mutants: { status: string }[] }).mutants,
      );
      assert.ok(mutants.length > 0, "a run with no mutants is not a measurement");
      assert.ok(mutants.some((mutant) => mutant.status === "Killed"));
      assert.ok(existsSync(join(pkg, "reports/mutation/mutation.html")));
      assert.equal(readFileSync(sourcePath, "utf8"), source);
      const sandboxFiles = readdirSync(join(root, ".stryker-tmp"), { recursive: true }).map(String);
      assert.ok(sandboxFiles.some((file) => file.endsWith("/vitest.base.ts")));
      const [sandbox, ...others] = readdirSync(join(root, ".stryker-tmp"));
      assert.deepEqual(others, [], "one launch, one sandbox");
      const { sandboxReceives } = await import("./mutation-affected.mjs");
      const receives = sandboxReceives(config.ignorePatterns);
      assert.deepEqual(
        filesUnder(join(root, ".stryker-tmp", sandbox)),
        fixtureFiles.filter((file) => receives(file)),
        "the selection script and Stryker disagree on what this sandbox receives",
      );
      // The reading is not vacuous: both sides hold files, and files stay out.
      assert.ok(fixtureFiles.includes(`${packagePath}/top-level-dist.test.ts`));
      assert.equal(receives(`${packagePath}/top-level-dist.test.ts`), false);
      assert.equal(receives(`${packagePath}/src/nested/helper.ts`), true);
      assert.equal(
        sandboxFiles.some((file) => file.endsWith("/.env.sentinel")),
        false,
      );

      if (name === "prompts") {
        writeFileSync(
          testPath,
          'import { expect, test } from "vitest";\nimport { add } from "./interest";\ntest("weak assertion", () => expect(typeof add(1, 2)).toBe("number"));\n',
        );
        const surviving = await run();
        assert.equal(surviving.status, 1, exited(surviving));
        assert.ok(
          Object.values(json(reportPath).files).some((file) =>
            (file as { mutants: { status: string }[] }).mutants.some(
              (mutant) => mutant.status === "Survived",
            ),
          ),
        );
        rmSync(testPath);
        const noTests = await run();
        assert.equal(noTests.status, 1, exited(noTests));
        assert.match(noTests.stdout + noTests.stderr, /No tests were executed/);
        assert.equal(existsSync(reportPath), false);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
      assertStoreIntact("by the end of the fixture");
    }
  });
}
