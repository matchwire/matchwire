import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

// mutation.yml's placement (docs/decisions/0045): one job, every package with
// a Stryker config, and on a PR only the packages the diff reaches. The
// change set is `scripts/mutation-affected.mjs` and the propagation is
// turbo's — `run mutate` with the script's filter per reached package under
// the repository's own turbo.json — so what this file runs is (1) the
// measuring step's own shell body and the `mutate` calls it makes, (2) the selection
// semantics the wiring relies on, exercised with the script and the real turbo binary over a
// fixture workspace that owns every file it observes, and (3) the script's
// reading of every package's sandbox over this checkout's tracked files.

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const turbo = join(repo, "node_modules/.bin/turbo");
const affectedScript = join(repo, "scripts/mutation-affected.mjs");

/** Packages carrying a Stryker config — the population the workflow measures. */
const mutated = readdirSync(join(repo, "packages"))
  .filter((name) => existsSync(join(repo, "packages", name, "stryker.config.json")))
  .sort();

// The measuring step's own body, run under bash in a repository shaped like
// the PR checkout: a merge commit whose first parent is the base tip, the
// real selection script behind `node scripts/mutation-affected.mjs`, and a
// `pnpm` that records its arguments. Every path exits 0 — a step that
// measures nothing is green — so what is observed is the `mutate` it asks for.
test("mutation.yml's measuring step, run: a PR measures what the merge commit changed against its first parent, and a dispatch measures every package", {
  timeout: 60_000,
}, () => {
  const workflow = parse(readFileSync(join(repo, ".github/workflows/mutation.yml"), "utf8"));
  const measure = Object.values(workflow.jobs as Record<string, { steps?: { run?: string }[] }>)
    .flatMap((job) => job.steps ?? [])
    .find((step) => step.run?.includes("scripts/mutation-affected.mjs"))?.run;
  assert.ok(measure, "a step runs the selection script");
  const scratch = mkdtempSync(join(tmpdir(), "mw-mutation-step-"));
  try {
    const root = join(scratch, "checkout");
    const bin = join(scratch, "bin");
    const calls = join(scratch, "calls");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "pnpm"),
      '#!/usr/bin/env bash\nprintf \'%s\\n\' "$*" >> "$PNPM_CALLS"\n',
    );
    chmodSync(join(bin, "pnpm"), 0o755);
    const step = join(scratch, "step.sh");
    writeFileSync(step, measure);
    for (const name of ["a", "b"]) {
      mkdirSync(join(root, "packages", name, "src"), { recursive: true });
      writeFileSync(join(root, "packages", name, "src/index.ts"), "export {};\n");
      writeFileSync(
        join(root, "packages", name, "package.json"),
        JSON.stringify({ name, scripts: { mutate: `echo ${name}` } }),
      );
    }
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "fixture", private: true }));
    writeFileSync(join(root, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
    writeFileSync(
      join(root, "pnpm-lock.yaml"),
      "lockfileVersion: '9.0'\nimporters:\n  .: {}\n  packages/a: {}\n  packages/b: {}\n",
    );
    copyFileSync(join(repo, "turbo.json"), join(root, "turbo.json"));
    // The checkout's own copy of the script hands the real one this tree.
    mkdirSync(join(root, "scripts"));
    writeFileSync(
      join(root, "scripts/mutation-affected.mjs"),
      [
        'import { spawnSync } from "node:child_process";',
        `const { status } = spawnSync(process.execPath, [${JSON.stringify(affectedScript)}, ...process.argv.slice(2)], { stdio: "inherit", env: { ...process.env, MW_MUTATION_AFFECTED_ROOT: process.cwd() } });`,
        "process.exit(status ?? 1);",
        "",
      ].join("\n"),
    );
    // `main` gains a change to `b` while the PR changes `a`; the merge
    // commit's first parent is `main`'s tip, so only `a` is the PR's.
    const { git } = workspaceTools(root);
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    git("switch", "-q", "-c", "pr");
    writeFileSync(join(root, "packages/a/src/index.ts"), "export const a = 1;\n");
    git("commit", "-q", "-am", "pr");
    git("switch", "-q", "main");
    writeFileSync(join(root, "packages/b/src/index.ts"), "export const b = 1;\n");
    git("commit", "-q", "-am", "main moves");
    git("merge", "-q", "--no-ff", "-m", "merge", "pr");

    const mutateCalls = (onPullRequest: boolean): string[] => {
      writeFileSync(calls, "");
      // The shell GitHub gives a `run:` step.
      const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", step], {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: [bin, dirname(process.execPath), process.env.PATH].join(delimiter),
          ON_PULL_REQUEST: String(onPullRequest),
          PNPM_CALLS: calls,
        },
      });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      return readFileSync(calls, "utf8").split("\n").filter(Boolean);
    };
    assert.deepEqual(mutateCalls(true), ["exec turbo run mutate --concurrency=1 --filter=...a"]);
    assert.deepEqual(mutateCalls(false), ["exec turbo run mutate --concurrency=1"]);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

function assertMutateScriptRunsStryker() {
  for (const name of mutated) {
    const manifest = JSON.parse(readFileSync(join(repo, "packages", name, "package.json"), "utf8"));
    assert.match(
      manifest.scripts.mutate,
      new RegExp(`stryker\\.js run packages/${name}/stryker\\.config\\.json$`),
      `${name}: mutate script`,
    );
  }
}

test("a package is in the population exactly when it has both a Stryker config and the mutate script", () => {
  assert.ok(mutated.length > 0, "no package carries a Stryker config");
  const packages = readdirSync(join(repo, "packages")).filter((name) =>
    existsSync(join(repo, "packages", name, "package.json")),
  );
  const scripted = packages.filter((name) => {
    const manifest = JSON.parse(readFileSync(join(repo, "packages", name, "package.json"), "utf8"));
    return typeof manifest.scripts?.mutate === "string";
  });
  // turbo puts the `mutate` task on the packages with the script; a config
  // without the script is never measured, a script without a config runs nothing.
  assert.deepEqual(scripted.sort(), mutated);
  assertMutateScriptRunsStryker();
});

/**
 * The instruments over a fixture workspace at `root`: git, the script's
 * filters for HEAD → working tree, and what the real turbo would run with them.
 */
function workspaceTools(root: string) {
  const git = (...args: string[]) => {
    const result = spawnSync("git", ["-c", "commit.gpgsign=false", ...args], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      },
    });
    assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  };
  /** The working tree as the diff's head: staged into the index so git can show it as a ref. */
  const headRef = (): string => {
    git("add", "-A");
    const tree = spawnSync("git", ["write-tree"], { cwd: root, encoding: "utf8" });
    assert.equal(tree.status, 0, tree.stderr);
    return tree.stdout.trim();
  };
  /** The script's filters for HEAD → working tree (the shell's word-split, as the workflow runs it). */
  const filters = (): string[] => {
    const result = spawnSync(
      process.execPath,
      [affectedScript, "--base", "HEAD", "--head", headRef(), "--filters"],
      { cwd: root, encoding: "utf8", env: { ...process.env, MW_MUTATION_AFFECTED_ROOT: root } },
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout.trim().split(/\s+/).filter(Boolean);
  };
  /** Packages whose `mutate` task the workflow's `turbo run mutate $FILTERS` would run, sorted. */
  const selected = (args = filters()): string[] => {
    if (args.length === 0) return [];
    const result = spawnSync(turbo, ["run", "mutate", "--dry-run=json", ...args], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, TURBO_TELEMETRY_DISABLED: "1" },
      maxBuffer: 16 * 1024 * 1024,
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const plan = JSON.parse(result.stdout) as { tasks: { taskId: string }[] };
    return plan.tasks
      .map((task) => task.taskId)
      .filter((id) => id.endsWith("#mutate"))
      .map((id) => id.replace(/#mutate$/, ""))
      .sort();
  };
  const withChange = (file: string, body: string, check: () => void) => {
    const path = join(root, file);
    const existed = existsSync(path);
    writeFileSync(path, body);
    try {
      check();
    } finally {
      git("reset", "-q");
      if (existed) git("checkout", "--", file);
      else rmSync(path);
    }
  };
  return { git, headRef, filters, selected, withChange };
}

test("the script's change set plus turbo's filters select the packages a diff reaches and their dependents (real turbo, fixture workspace)", {
  timeout: 120_000,
}, () => {
  const root = mkdtempSync(join(tmpdir(), "mw-mutation-affected-"));
  try {
    // Three packages under the repository's own turbo.json: `b` depends on
    // `a`; `c` stands apart.
    const manifest = (name: string, dependencies?: Record<string, string>) =>
      JSON.stringify({ name, scripts: { mutate: `echo ${name}` }, dependencies });
    for (const name of ["a", "b", "c"]) {
      mkdirSync(join(root, "packages", name, "src"), { recursive: true });
      writeFileSync(join(root, "packages", name, "src/index.ts"), "export {};\n");
    }
    writeFileSync(join(root, "packages/a/package.json"), manifest("a"));
    writeFileSync(join(root, "packages/b/package.json"), manifest("b", { a: "workspace:*" }));
    writeFileSync(join(root, "packages/c/package.json"), manifest("c", { zod: "^4.0.0" }));
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ name: "fixture", private: true, packageManager: "pnpm@10.0.0" }),
    );
    const workspaceYaml = "packages:\n  - packages/*\noverrides:\n  x: 1.0.0\n";
    writeFileSync(join(root, "pnpm-workspace.yaml"), workspaceYaml);
    const lockfile = [
      "lockfileVersion: '9.0'",
      "overrides:",
      "  x: 1.0.0",
      "importers:",
      "  .: {}",
      "  packages/a: {}",
      "  packages/b:",
      "    dependencies:",
      "      a:",
      "        specifier: workspace:*",
      "        version: link:../a",
      "  packages/c:",
      "    dependencies:",
      "      zod:",
      "        specifier: ^4.0.0",
      "        version: 4.0.0",
      "packages:",
      "  zod@4.0.0:",
      "    resolution: {integrity: sha512-x}",
      "snapshots:",
      "  zod@4.0.0: {}",
      "",
    ].join("\n");
    writeFileSync(join(root, "pnpm-lock.yaml"), lockfile);
    copyFileSync(join(repo, "turbo.json"), join(root, "turbo.json"));
    // The root files turbo.json declares as globalDependencies.
    writeFileSync(join(root, "vitest.base.ts"), "export const unitLaneDefaults = {};\n");
    writeFileSync(join(root, "tsconfig.base.json"), "{}\n");

    const { git, headRef, selected, withChange } = workspaceTools(root);
    git("init", "-q");
    git("add", "-A");
    git("commit", "-q", "-m", "fixture");

    // No diff: nothing is measured.
    assert.deepEqual(selected(), []);
    // A package's own file selects it and, through the dependency edge, its
    // dependents — never a package that stands apart.
    withChange("packages/a/src/index.ts", "export const a = 1;\n", () => {
      assert.deepEqual(selected(), ["a", "b"]);
    });
    // The package's own configuration is an input.
    withChange("packages/c/stryker.config.json", "{}\n", () => {
      assert.deepEqual(selected(), ["c"]);
    });
    // The root turbo.json reaches every package exactly when its `mutate`
    // task definition moves — the run itself changes — and reaches nothing
    // when only another task or a comment moves.
    const turboJson = readFileSync(join(root, "turbo.json"), "utf8");
    const mutateTask = '"mutate": {\n      "dependsOn": ["^build"],';
    assert.ok(turboJson.includes(mutateTask), "the fixture copies the repository's mutate task");
    withChange(
      "turbo.json",
      turboJson.replace(mutateTask, `${mutateTask}\n      "env": ["X"],`),
      () => {
        assert.deepEqual(selected(), ["a", "b", "c"]);
      },
    );
    withChange("turbo.json", `// a comment\n${turboJson}`, () => {
      assert.deepEqual(selected(), []);
    });
    // A dependent's change does not flow upstream.
    withChange("packages/b/src/index.ts", "export const b = 1;\n", () => {
      assert.deepEqual(selected(), ["b"]);
    });
    // The root files the sandbox copies reach every package (globalDependencies).
    for (const file of ["vitest.base.ts", "tsconfig.base.json"]) {
      withChange(file, "// moved\n", () => {
        assert.deepEqual(selected(), ["a", "b", "c"], file);
      });
    }
    // A root file outside the graph reaches nothing.
    withChange("README.md", "# fixture\n", () => {
      assert.deepEqual(selected(), []);
    });
    // Root workspace configuration reaches nothing by itself: a script line
    // in the root manifest, an `overrides` line in the workspace file, and a
    // lockfile edit outside every importer — the overrides block turbo's
    // own `--affected` attributes to every package.
    withChange(
      "package.json",
      JSON.stringify({
        name: "fixture",
        private: true,
        packageManager: "pnpm@10.0.0",
        scripts: { x: "echo" },
      }),
      () => {
        assert.deepEqual(selected(), []);
      },
    );
    withChange("pnpm-workspace.yaml", `${workspaceYaml}  y: 2.0.0\n`, () => {
      assert.deepEqual(selected(), []);
    });
    withChange(
      "pnpm-lock.yaml",
      lockfile.replace("  x: 1.0.0\n", "  x: 1.0.0\n  y: 2.0.0\n"),
      () => {
        assert.deepEqual(selected(), []);
      },
    );
    // A lockfile change inside one importer — a resolved version moved —
    // reaches that package (and its dependents), nobody else.
    withChange("pnpm-lock.yaml", lockfile.replace(/4\.0\.0/g, "4.0.1"), () => {
      assert.deepEqual(selected(), ["c"]);
    });
    withChange(
      "pnpm-lock.yaml",
      lockfile.replace(
        "  packages/a: {}\n",
        "  packages/a:\n    dependencies:\n      zod:\n        specifier: ^4.0.0\n        version: 4.0.0\n",
      ),
      () => {
        assert.deepEqual(selected(), ["a", "b"]);
      },
    );
    // A transitive change only — zod's snapshot gains a dependency, no
    // importer line moves — reaches the importers whose closure holds it.
    withChange(
      "pnpm-lock.yaml",
      lockfile
        .replace("packages:\n", "packages:\n  foo@1.0.0:\n    resolution: {integrity: sha512-f}\n")
        .replace(
          "snapshots:\n  zod@4.0.0: {}\n",
          "snapshots:\n  foo@1.0.0: {}\n  zod@4.0.0:\n    dependencies:\n      foo: 1.0.0\n",
        ),
      () => {
        assert.deepEqual(selected(), ["c"]);
      },
    );
    // The same through an alias: `z: npm:zod` is keyed by the aliased
    // package's snapshot, and a transitive change under it still reaches c.
    const aliased = lockfile.replace(
      "      zod:\n        specifier: ^4.0.0\n        version: 4.0.0\n",
      "      z:\n        specifier: npm:zod@^4.0.0\n        version: zod@4.0.0\n",
    );
    withChange("pnpm-lock.yaml", aliased, () => {
      assert.deepEqual(selected(), ["c"], "the alias itself is a change to c's importer");
      git("add", "-A");
      git("commit", "-q", "-m", "aliased");
      withChange(
        "pnpm-lock.yaml",
        aliased
          .replace(
            "packages:\n",
            "packages:\n  foo@1.0.0:\n    resolution: {integrity: sha512-f}\n",
          )
          .replace(
            "snapshots:\n  zod@4.0.0: {}\n",
            "snapshots:\n  foo@1.0.0: {}\n  zod@4.0.0:\n    dependencies:\n      foo: 1.0.0\n",
          ),
        () => {
          assert.deepEqual(selected(), ["c"]);
        },
      );
      git("reset", "-q", "--hard", "HEAD~1");
    });
    // A head whose lockfile names no importer is refused, not read as "nothing reached".
    withChange("pnpm-lock.yaml", "lockfileVersion: '9.0'\n", () => {
      const result = spawnSync(
        process.execPath,
        [affectedScript, "--base", "HEAD", "--head", headRef()],
        { cwd: root, encoding: "utf8", env: { ...process.env, MW_MUTATION_AFFECTED_ROOT: root } },
      );
      assert.equal(result.status, 1);
      assert.match(
        result.stderr,
        /names no workspace importer — the package set is unknown, not empty/,
      );
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a base lockfile that repeats a key is read and reaches what resolves through it, whichever copy the head keeps; a head that repeats one is refused", () => {
  const root = mkdtempSync(join(tmpdir(), "mw-mutation-duplicate-"));
  try {
    // `c` resolves zod, `a` another package and `b` nothing; the two copies of
    // zod's snapshot differ.
    for (const name of ["a", "b", "c"]) {
      mkdirSync(join(root, "packages", name), { recursive: true });
      writeFileSync(join(root, "packages", name, "package.json"), JSON.stringify({ name }));
    }
    const lockfile = (...snapshots: string[]) =>
      [
        "lockfileVersion: '9.0'",
        "importers:",
        "  packages/a:",
        "    dependencies:",
        "      foo:",
        "        specifier: ^1.0.0",
        "        version: 1.0.0",
        "  packages/b: {}",
        "  packages/c:",
        "    dependencies:",
        "      zod:",
        "        specifier: ^4.0.0",
        "        version: 4.0.0",
        "packages:",
        "  foo@1.0.0:",
        "    resolution: {integrity: sha512-f}",
        "  zod@4.0.0:",
        "    resolution: {integrity: sha512-x}",
        "snapshots:",
        "  foo@1.0.0: {}",
        ...snapshots,
        "",
      ].join("\n");
    const plain = "  zod@4.0.0: {}";
    const optional = "  zod@4.0.0:\n    optional: true";
    const broken = lockfile(plain, optional);
    const { git, headRef, filters, withChange } = workspaceTools(root);
    git("init", "-q");
    const commitBase = (body: string) => {
      writeFileSync(join(root, "pnpm-lock.yaml"), body);
      git("add", "-A");
      git("commit", "-q", "-m", "base");
    };

    commitBase(broken);
    for (const kept of [plain, optional]) {
      withChange("pnpm-lock.yaml", lockfile(kept), () => {
        assert.deepEqual(filters(), ["--filter=...c"], kept);
      });
    }

    // The whole section repeated: what each importer resolved is unknown, the
    // one whose head resolves nothing included.
    commitBase(lockfile(plain).replace("importers:\n", "importers: {}\nimporters:\n"));
    withChange("pnpm-lock.yaml", lockfile(plain), () => {
      assert.deepEqual(filters(), ["--filter=...a", "--filter=...b", "--filter=...c"]);
    });

    const refused = (head: string, error: RegExp) =>
      withChange("pnpm-lock.yaml", head, () => {
        const result = spawnSync(
          process.execPath,
          [affectedScript, "--base", "HEAD", "--head", headRef(), "--filters"],
          { cwd: root, encoding: "utf8", env: { ...process.env, MW_MUTATION_AFFECTED_ROOT: root } },
        );
        assert.notEqual(result.status, 0);
        assert.equal(result.stdout, "");
        assert.match(result.stderr, error);
      });
    commitBase(lockfile(plain));
    refused(broken, /Map keys must be unique/);
    // Only the repeated key is forgiven, and only in the base.
    commitBase(lockfile(plain, "  bar@1.0.0: {"));
    refused(lockfile(plain), /YAMLParseError/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a changed file reaches a package only as an input of its mutate task", async () => {
  const { DEFAULT_MUTATE_INPUTS, isTaskInput, mutateInputs, reachedSelections } = await import(
    "./mutation-affected.mjs"
  );
  const reach = (file: string, inputs = DEFAULT_MUTATE_INPUTS) =>
    isTaskInput(inputs, "packages/x", file);
  for (const file of [
    "packages/x/src/foo.ts",
    "packages/x/src/foo.test.ts",
    "packages/x/package.json",
    "packages/x/stryker.config.json",
    "packages/x/tsconfig.json",
    "packages/x/vitest.config.ts",
    "packages/x/src/guide.mdx",
    "packages/x/src/vendor/README.md",
    "packages/x/src/CHANGELOG.txt",
  ]) {
    assert.equal(reach(file), true, file);
  }
  for (const file of [
    "packages/x/README.md",
    "packages/x/README",
    "packages/x/CHANGELOG",
    "packages/x/guide.mdx",
    "packages/x/docs/anything.ts",
    "packages/xy/src/foo.ts",
    "README.md",
  ]) {
    assert.equal(reach(file), false, file);
  }
  // Declared inputs are read as turbo reads them, negations and the root prefix included.
  const declared = ["src/**", "!src/**/*.test.ts", "$TURBO_ROOT$/shared/*.json"];
  assert.equal(reach("packages/x/src/foo.ts", declared), true);
  assert.equal(reach("packages/x/src/foo.test.ts", declared), false);
  assert.equal(reach("packages/x/package.json", declared), false);
  assert.equal(reach("shared/floor.json", declared), true);
  // A package's declaration replaces the root's, or extends it by name.
  assert.deepEqual(mutateInputs(undefined, undefined), DEFAULT_MUTATE_INPUTS);
  assert.deepEqual(mutateInputs(undefined, ["src/**"]), ["src/**"]);
  assert.deepEqual(mutateInputs(["lib/**"], ["src/**"]), ["lib/**"]);
  assert.deepEqual(mutateInputs(["$TURBO_EXTENDS$", "lib/**"], ["src/**"]), ["src/**", "lib/**"]);
  // The package's own declaration wins over the default, and a moved mutate
  // task reaches every importer.
  const lock = { importers: { ".": {}, "packages/x": {}, "packages/y": {} } };
  const base = {
    changedFiles: ["packages/x/README.md"],
    head: lock,
    base: lock,
    globalDependencies: [],
  };
  const reachedPaths = (options: Parameters<typeof reachedSelections>[0]) =>
    [...reachedSelections(options).keys()].sort();
  assert.deepEqual(reachedPaths(base), []);
  assert.deepEqual(reachedPaths({ ...base, inputsOf: () => ["$TURBO_DEFAULT$"] }), ["packages/x"]);
  // Files that #5496's merge commit changed (the docs repayment's six package
  // READMEs among them, the lockfile moved only outside every importer,
  // turbo.json only in comments) reach no package.
  const pr5496 = [
    ".github/workflows/mutation.yml",
    "docs/decisions/0045-testing-ai-generated-code.md",
    "docs/development/README.md",
    "lefthook.yml",
    "package.json",
    ...["ee", "observability", "prompts", "rag", "schema", "vc"].map(
      (name) => `packages/${name}/README.md`,
    ),
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "scripts/check-ee-not-pinned.mjs",
    "scripts/mutation-affected.mjs",
    "turbo.json",
  ];
  const mutatedLock = {
    importers: Object.fromEntries(
      [
        ".",
        ...["ee", "observability", "prompts", "rag", "schema", "vc"].map(
          (name) => `packages/${name}`,
        ),
      ].map((path) => [path, {}]),
    ),
  };
  assert.deepEqual(
    reachedPaths({
      changedFiles: pr5496,
      head: mutatedLock,
      base: mutatedLock,
      globalDependencies: ["vitest.base.ts", "tsconfig.base.json"],
    }),
    [],
  );
  assert.deepEqual(reachedPaths({ ...base, mutateTaskChanged: true }), [
    "packages/x",
    "packages/y",
  ]);
  // An input a package declares from outside itself measures the package,
  // whatever its sandbox rules say about that path.
  const declaredOutside = {
    ...base,
    changedFiles: ["shared/floor.json"],
    inputsOf: () => ["$TURBO_DEFAULT$", "$TURBO_ROOT$/shared/*.json"],
    sandboxOf: () => () => false,
  };
  assert.deepEqual(
    [...reachedSelections(declaredOutside)],
    [
      ["packages/x", true],
      ["packages/y", true],
    ],
  );
  assert.deepEqual(
    [...reachedSelections({ ...declaredOutside, changedFiles: ["packages/x/top.test.ts"] })],
    [["packages/x", false]],
  );
});

/** A Stryker config's sandbox rules in the shape every package here writes them. */
const sandboxRules = (path: string, extra: string[] = []) => [
  "**",
  "!vitest.base.ts",
  "!tsconfig.base.json",
  `!${path}/package.json`,
  `!${path}/*.config.*`,
  `!${path}/tsconfig.json`,
  `!${path}/src/**`,
  ...extra,
  "**/.env*",
];

// Every row asserts the filters the script prints. One row per distinct filter
// string also hands them to the real turbo. The test starts about 85 git, script
// and turbo processes, 10–30 s on a laptop, so the limit leaves room for a loaded
// gate.
test("a changed input the package's sandbox never receives measures its dependents and not the package (real turbo, fixture workspace)", {
  timeout: 300_000,
}, () => {
  const root = mkdtempSync(join(tmpdir(), "mw-mutation-sandbox-reach-"));
  try {
    // `s` carries a Stryker config in the repository's shape, with one extra
    // directory taken back; `t` depends on it. `u` (a config without
    // patterns), `v` (patterns that do not open with `**`) and `n` (no config)
    // stand apart.
    const write = (file: string, body: string) => {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), body);
    };
    const manifest = (name: string, dependencies?: Record<string, string>) =>
      JSON.stringify({ name, scripts: { mutate: `echo measured-${name}` }, dependencies });
    for (const name of ["s", "t", "u", "v", "n"]) {
      write(
        `packages/${name}/package.json`,
        manifest(name, name === "t" ? { s: "workspace:*" } : undefined),
      );
      write(`packages/${name}/src/guard.ts`, "export const guard = true;\n");
    }
    const config = (path: string, ignorePatterns?: string[]) =>
      JSON.stringify({ mutate: [`${path}/src/guard.ts`], ignorePatterns });
    write(
      "packages/s/stryker.config.json",
      config("packages/s", sandboxRules("packages/s", ["!packages/s/contracts/**"])),
    );
    write("packages/t/stryker.config.json", config("packages/t", sandboxRules("packages/t")));
    write("packages/u/stryker.config.json", config("packages/u"));
    write("packages/v/stryker.config.json", config("packages/v", ["packages/v/README.md"]));
    const testOnly =
      '{ "extends": ["//"], "tasks": { "test": { "inputs": ["$TURBO_DEFAULT$"] } } }\n';
    write("packages/s/turbo.json", testOnly);
    write(
      "package.json",
      JSON.stringify({
        name: "fixture",
        private: true,
        // The checkout's own pnpm: turbo starts each task through it.
        packageManager: JSON.parse(readFileSync(join(repo, "package.json"), "utf8")).packageManager,
      }),
    );
    // turbo starts a task as `pnpm run`, and pnpm may first check the
    // install against the lockfile (`verifyDepsBeforeRun`, on in CI): the
    // fixture switches the check off, and its lockfile says exactly what its
    // manifests say — workspace links only, nothing to fetch — so a check
    // that runs anyway has nothing to repair, and what it links stays out
    // of the diff.
    write(".gitignore", "node_modules\n.turbo\n");
    write("pnpm-workspace.yaml", "packages:\n  - packages/*\nverifyDepsBeforeRun: false\n");
    const lockfile = [
      "lockfileVersion: '9.0'",
      "importers:",
      "  .: {}",
      "  packages/n: {}",
      "  packages/s: {}",
      "  packages/t:",
      "    dependencies:",
      "      s:",
      "        specifier: workspace:*",
      "        version: link:../s",
      "  packages/u: {}",
      "  packages/v: {}",
      "",
    ].join("\n");
    /** The lockfile after `s` gains an external dependency: its importer's closure moves. */
    const lockfileWithDependency = [
      lockfile.replace(
        "  packages/s: {}\n",
        "  packages/s:\n    dependencies:\n      zod:\n        specifier: ^4.0.0\n        version: 4.0.0\n",
      ),
      "packages:",
      "  zod@4.0.0:",
      "    resolution: {integrity: sha512-x}",
      "snapshots:",
      "  zod@4.0.0: {}",
      "",
    ].join("\n");
    write("pnpm-lock.yaml", lockfile);
    copyFileSync(join(repo, "turbo.json"), join(root, "turbo.json"));
    write("vitest.base.ts", "export const unitLaneDefaults = {};\n");
    write("tsconfig.base.json", "{}\n");
    for (const directory of [
      "packages/s/src/.hidden",
      "packages/s/contracts",
      "packages/t/contracts",
    ])
      mkdirSync(join(root, directory));
    const { git, filters, headRef, selected, withChange } = workspaceTools(root);
    git("init", "-q");
    git("add", "-A");
    git("commit", "-q", "-m", "fixture");
    /** The `mutate` scripts the workflow's own command line starts, by what they print. */
    const measured = (args: string[]): string[] => {
      const result = spawnSync(turbo, ["run", "mutate", "--concurrency=1", ...args], {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, TURBO_TELEMETRY_DISABLED: "1" },
      });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      // The script's own output line, never the `> echo …` line above it:
      // behind turbo's `<task>: ` prefix, or bare inside the log groups turbo
      // writes on GitHub Actions.
      return [
        ...new Set([...result.stdout.matchAll(/(?:^|: )measured-(\w+)$/gm)].map((m) => m[1])),
      ].sort();
    };

    // A test at the package's top level never enters the sandbox: the package
    // keeps the score `main` carries, its dependent is measured.
    withChange("packages/s/top.test.ts", "// reads dist\n", () => {
      const args = filters();
      assert.deepEqual(args, ["--filter=...^s"]);
      assert.deepEqual(measured(args), ["t"]);
      // The plain listing still names the package the diff reached.
      const names = spawnSync(
        process.execPath,
        [affectedScript, "--base", "HEAD", "--head", headRef()],
        {
          cwd: root,
          encoding: "utf8",
          env: { ...process.env, MW_MUTATION_AFFECTED_ROOT: root },
        },
      );
      assert.equal(names.stdout, "s\n", names.stderr);
    });
    // With no dependent there is nothing to measure, and turbo ends green.
    withChange("packages/t/top.test.ts", "// reads dist\n", () => {
      const args = filters();
      assert.deepEqual(args, ["--filter=...^t"]);
      assert.deepEqual(measured(args), []);
    });
    // A file the sandbox receives measures the package itself, and so does
    // the Stryker config, whatever its own patterns say about it. Which files
    // a sandbox receives is `sandboxReceives`, read against the sandbox
    // Stryker really builds in `mutation-sandbox.test.ts`.
    for (const file of ["packages/s/src/guard.ts", "packages/s/stryker.config.json"]) {
      const body = file.endsWith("stryker.config.json")
        ? config("packages/s", ["**", "!packages/s/src/**"])
        : "// moved\n";
      withChange(file, body, () => {
        assert.deepEqual(filters(), ["--filter=...s"], file);
      });
    }
    // One received file is enough: a diff that also moves a top-level test
    // still measures the package.
    withChange("packages/s/src/guard.ts", "export const guard = false;\n", () => {
      writeFileSync(join(root, "packages/s/top.test.ts"), "// reads dist\n");
      try {
        const args = filters();
        assert.deepEqual(args, ["--filter=...s"]);
        assert.deepEqual(selected(args), ["s", "t"]);
      } finally {
        rmSync(join(root, "packages/s/top.test.ts"));
      }
    });
    // A file that leaves the sandbox — deleted, or renamed to the top level —
    // is listed by the path it left.
    const leaves = (after: () => void) => {
      after();
      try {
        assert.deepEqual(filters(), ["--filter=...s"]);
      } finally {
        git("reset", "-q", "--hard", "HEAD");
        git("clean", "-q", "-f");
      }
    };
    leaves(() => rmSync(join(root, "packages/s/src/guard.ts")));
    leaves(() =>
      renameSync(
        join(root, "packages/s/src/guard.ts"),
        join(root, "packages/s/guard-dist.test.ts"),
      ),
    );
    // A config that runs in place has no sandbox to stay out of.
    withChange(
      "packages/s/stryker.config.json",
      JSON.stringify({ inPlace: true, ignorePatterns: sandboxRules("packages/s") }),
      () => {
        git("add", "-A");
        git("commit", "-q", "-m", "in place");
        try {
          withChange("packages/s/top.test.ts", "// reads dist\n", () => {
            assert.deepEqual(filters(), ["--filter=...s"]);
          });
        } finally {
          git("reset", "-q", "--hard", "HEAD~1");
        }
      },
    );
    // The same directory under a package whose patterns do not take it back
    // is outside that sandbox.
    withChange("packages/t/contracts/shape.json", "{}\n", () => {
      assert.deepEqual(filters(), ["--filter=...^t"]);
    });
    // The package's own turbo.json is not copied either: a `test` task edit
    // measures the dependents, a `mutate` task edit changes the package's run.
    withChange("packages/s/turbo.json", testOnly.replace('"$TURBO_DEFAULT$"', '"src/**"'), () => {
      assert.deepEqual(filters(), ["--filter=...^s"]);
    });
    withChange(
      "packages/s/turbo.json",
      testOnly.replace('"tasks": {', '"tasks": { "mutate": { "env": ["X"] },'),
      () => {
        assert.deepEqual(filters(), ["--filter=...s"]);
      },
    );
    // A reach through the lockfile measures the package, whatever else moved.
    withChange("pnpm-lock.yaml", lockfileWithDependency, () => {
      writeFileSync(join(root, "packages/s/top.test.ts"), "// reads dist\n");
      try {
        assert.deepEqual(filters(), ["--filter=...s"]);
      } finally {
        rmSync(join(root, "packages/s/top.test.ts"));
      }
    });
    // A sandbox this script does not read — no patterns, patterns that do not
    // open with `**` — and a package with no Stryker config are measured on
    // any input, as before.
    for (const name of ["u", "v", "n"]) {
      withChange(`packages/${name}/top.test.ts`, "// reads dist\n", () => {
        const args = filters();
        assert.deepEqual(args, [`--filter=...${name}`]);
        assert.deepEqual(selected(args), [name]);
      });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** This checkout's tracked files, as repository paths. */
const trackedFiles = (): string[] => {
  const result = spawnSync("git", ["ls-files"], {
    cwd: repo,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.split("\n").filter(Boolean);
};
const strykerRules = (name: string): unknown =>
  JSON.parse(readFileSync(join(repo, "packages", name, "stryker.config.json"), "utf8"))
    .ignorePatterns;
/** The packages whose `mutate` task turbo would run in this checkout under `filter`, sorted. */
const planned = (filter: string): string[] => {
  const result = spawnSync(turbo, ["run", "mutate", "--dry-run=json", `--filter=${filter}`], {
    cwd: repo,
    encoding: "utf8",
    env: { ...process.env, TURBO_TELEMETRY_DISABLED: "1" },
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr);
  const plan = JSON.parse(result.stdout) as { tasks: { taskId: string; command: string }[] };
  return plan.tasks
    .filter((task) => task.taskId.endsWith("#mutate") && task.command !== "<NONEXISTENT>")
    .map((task) => task.taskId.replace(/#mutate$/, ""))
    .sort();
};

test("every tracked input a package's sandbox never receives measures its dependents and not the package", {
  timeout: 120_000,
}, async () => {
  const { DEFAULT_MUTATE_INPUTS, isTaskInput, reachedSelections, sandboxReceives, turboFilters } =
    await import("./mutation-affected.mjs");
  const files = trackedFiles();
  let walked = 0;
  for (const name of mutated) {
    const path = `packages/${name}`;
    const manifestName: string = JSON.parse(
      readFileSync(join(repo, path, "package.json"), "utf8"),
    ).name;
    const receives = sandboxReceives(strykerRules(name));
    const lock = { importers: { ".": {}, [path]: {} } };
    const filterFor = (file: string) => {
      const selections = reachedSelections({
        changedFiles: [file],
        head: lock,
        base: lock,
        globalDependencies: [],
        sandboxOf: () => receives,
      });
      assert.deepEqual([...selections.keys()], [path], file);
      return turboFilters([{ name: manifestName, measured: selections.get(path) }])[0];
    };
    // The sweep fires on this package's rules: a planted top-level test is
    // outside the sandbox, a planted source file inside it.
    assert.equal(filterFor(`${path}/planted-dist.test.ts`), `--filter=...^${manifestName}`);
    assert.equal(filterFor(`${path}/src/planted.ts`), `--filter=...${manifestName}`);
    const outside = files.filter(
      (file) => isTaskInput(DEFAULT_MUTATE_INPUTS, path, file) && !receives(file),
    );
    if (outside.length === 0) continue;
    for (const file of outside) {
      assert.equal(filterFor(file), `--filter=...^${manifestName}`, file);
    }
    // In this checkout's own graph the two filters differ by the package alone.
    const withPackage = planned(`...${manifestName}`);
    assert.ok(withPackage.includes(manifestName), name);
    assert.deepEqual(
      planned(`...^${manifestName}`),
      withPackage.filter((other) => other !== manifestName),
      name,
    );
    walked += outside.length;
  }
  assert.ok(walked > 0, "no tracked input stands outside a sandbox: the walk covered nothing");
});

test("a sandbox copies nothing from outside its package except turbo's global dependencies", async () => {
  const { parseJsonc, sandboxedOutsidePackage } = await import("./mutation-affected.mjs");
  const globalDependencies: string[] = parseJsonc(
    readFileSync(join(repo, "turbo.json"), "utf8"),
  ).globalDependencies;
  const files = trackedFiles();
  for (const name of mutated) {
    const path = `packages/${name}`;
    const rules = strykerRules(name) as string[];
    const copied = sandboxedOutsidePackage(rules, path, files);
    assert.ok(copied.length > 0, `${name}: the sandbox copies the shared floor`);
    assert.deepEqual(
      copied.filter((file) => !globalDependencies.includes(file)),
      [],
      `${name}: a file the sandbox copies from outside the package reaches it only as a global dependency`,
    );
    // A rule that takes back one more outside file is seen, and so is a list
    // this script does not read: there every outside file counts as copied.
    const planted = "scripts/mutation-affected.mjs";
    assert.ok(files.includes(planted) && !globalDependencies.includes(planted));
    assert.ok(
      sandboxedOutsidePackage([...rules, `!${planted}`], path, files).includes(planted),
      name,
    );
    assert.equal(
      sandboxedOutsidePackage(rules.slice(1), path, files).length,
      files.filter((file) => !file.startsWith(`${path}/`)).length,
      name,
    );
  }
});

test("a sandbox whose rules do not open with `**` is not read: every file counts as received", async () => {
  const { sandboxReceives } = await import("./mutation-affected.mjs");
  const files = ["packages/x/README.md", "packages/x/top.test.ts", "packages/x/src/a.ts", "x.ts"];
  for (const rules of [undefined, null, [], "**", ["packages/x/README.md"], ["!**", "**"]]) {
    const receives = sandboxReceives(rules);
    for (const file of files)
      assert.equal(receives(file), true, `${JSON.stringify(rules)} ${file}`);
  }
  // The shape that is read: later rules override earlier ones, in order.
  const receives = sandboxReceives(sandboxRules("packages/x"));
  assert.deepEqual(
    files.filter((file) => receives(file)),
    ["packages/x/src/a.ts"],
  );
  assert.equal(receives("packages/x/src/.env.local"), false);
  assert.equal(receives("packages/x/src/.hidden/a.ts"), true);
  assert.equal(receives("packages/xy/src/a.ts"), false);
  assert.equal(receives("vitest.base.ts"), true);
});

test("the root's minimatch is the one every package's Stryker resolves", () => {
  // `sandboxReceives` is Stryker's walk with the root's matcher: a bump on
  // either side alone could split the two readings.
  const root = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")).devDependencies
    .minimatch;
  const versionFrom = (manifest: string): string =>
    JSON.parse(readFileSync(createRequire(manifest).resolve("minimatch/package.json"), "utf8"))
      .version;
  assert.equal(versionFrom(join(repo, "package.json")), root, "the root pin is exact");
  for (const name of mutated) {
    const stryker = realpathSync(
      join(repo, "packages", name, "node_modules/@stryker-mutator/core/package.json"),
    );
    assert.equal(versionFrom(stryker), root, `${name}: Stryker's minimatch`);
  }
});
