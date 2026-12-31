import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  auditReadmes,
  changedPaths,
  parseWorkspaceDirs,
  readmeImpact,
  workspaceDirs,
} from "./readmes.mts";

const SCRIPT = fileURLToPath(new URL("./readmes.mts", import.meta.url));
const GUIDES = [
  "README.md",
  "apps/README.md",
  "packages/README.md",
  "docs/README.md",
  "docs/development/README.md",
  "docker/README.md",
];

function write(root: string, path: string, text: string): void {
  mkdirSync(dirname(resolve(root, path)), { recursive: true });
  writeFileSync(resolve(root, path), text);
}

function fixture(t: TestContext): string {
  const root = mkdtempSync(resolve(tmpdir(), "mw-readmes-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const path of GUIDES) write(root, path, "# Guide\n");
  write(root, "package.json", JSON.stringify({ name: "fixture", private: true }));
  write(
    root,
    "pnpm-workspace.yaml",
    "packages:\n  - apps/**\n  - packages/*\n  - '!apps/excluded'\n",
  );
  write(root, "packages/one/package.json", JSON.stringify({ name: "one", private: true }));
  write(root, "packages/one/README.md", "# One\n");
  return root;
}

test("new and nested pnpm workspaces need a README, excluded workspaces do not", (t) => {
  const root = fixture(t);
  for (const path of ["apps/nested/two", "apps/excluded"])
    write(root, `${path}/package.json`, JSON.stringify({ name: path }));
  const dirs = workspaceDirs(root);
  assert.deepEqual(dirs, ["apps/nested/two", "packages/one"]);
  assert.deepEqual(auditReadmes(root, dirs).errors, ["apps/nested/two/README.md: missing README"]);
  write(root, "apps/nested/two/README.md", "# Two\n");
  assert.deepEqual(auditReadmes(root, dirs).errors, []);
});

test("workspace inventory refuses absent/malformed entries and locations outside the repository", (t) => {
  const root = fixture(t);
  for (const value of [null, [], {}, [null], [{ path: 1 }]])
    assert.throws(() => parseWorkspaceDirs(root, value));
  const sibling = mkdtempSync(resolve(tmpdir(), "mw-readmes-outside-"));
  t.after(() => rmSync(sibling, { recursive: true, force: true }));
  assert.throws(() => parseWorkspaceDirs(root, [{ path: sibling }]), /outside the repository/);
  assert.throws(() => parseWorkspaceDirs(root, [{ path: resolve(root, "missing") }]));
});

test("Markdown references, HTML images, URL escaping and directory links are checked; code examples are not links", (t) => {
  const root = fixture(t);
  write(root, "packages/one/src/a file.ts", "export {};\n");
  write(root, "packages/one/picture.png", "fixture");
  write(
    root,
    "packages/one/README.md",
    `# One
[API][api]
[directory](src/)
<img src="picture.png">
[external](https://example.com/missing)

[api]: src/a%20file.ts

\`\`\`md
[example](not-a-real-path)
\`\`\`
`,
  );
  assert.deepEqual(auditReadmes(root, ["packages/one"]).errors, []);
  renameSync(resolve(root, "packages/one/src/a file.ts"), resolve(root, "packages/one/src/new.ts"));
  rmSync(resolve(root, "packages/one/picture.png"));
  const errors = auditReadmes(root, ["packages/one"]).errors;
  assert.equal(errors.length, 2);
  assert.ok(errors.some((error) => error.includes("src/a%20file.ts")));
  assert.ok(errors.some((error) => error.includes("picture.png")));
});

test("missing title, escaped local paths and an emptied README remain visible failures", (t) => {
  const root = fixture(t);
  write(root, "packages/one/README.md", "[bad](../../../outside.md)\n");
  assert.deepEqual(auditReadmes(root, ["packages/one"]).errors, [
    "packages/one/README.md: reference leaves repository: ../../../outside.md",
    "packages/one/README.md: missing level-one heading",
  ]);
  write(root, "packages/one/README.md", "");
  assert.deepEqual(auditReadmes(root, ["packages/one"]).errors, [
    "packages/one/README.md: missing level-one heading",
  ]);
});

test("unreadable README shapes and invalid local URLs fail; documented exclusions do not claim validation", (t) => {
  const root = fixture(t);
  rmSync(resolve(root, "packages/one/README.md"));
  mkdirSync(resolve(root, "packages/one/README.md"));
  assert.deepEqual(auditReadmes(root, ["packages/one"]).errors, [
    "packages/one/README.md: missing README",
  ]);
  rmSync(resolve(root, "packages/one/README.md"), { recursive: true });
  write(
    root,
    "packages/one/README.md",
    '# One\n<a href="file://remote-host/path">invalid local URL</a>\n',
  );
  assert.throws(() => auditReadmes(root, ["packages/one"]));
  write(
    root,
    "packages/one/README.md",
    '# One\n[section](#not-checked)\n[route](/not-checked)\n<picture><source srcset="not-checked.png"></picture>\n',
  );
  assert.deepEqual(auditReadmes(root, ["packages/one"]).errors, []);
});

test("impact includes owners, source references, shared guides and the root README without demanding an edit", () => {
  const readmes = [
    { path: "packages/one/README.md", references: ["README.md"] },
    { path: "packages/two/README.md", references: ["packages/one/src/shared.ts"] },
    { path: "packages/three/README.md", references: ["README.md"] },
  ];
  const impact = readmeImpact(
    readmes,
    ["packages/one", "packages/two", "packages/three"],
    ["packages/one/src/shared.ts"],
  );
  const paths = impact.map((entry) => entry.readme);
  for (const path of [
    "README.md",
    "packages/README.md",
    "packages/one/README.md",
    "packages/two/README.md",
  ])
    assert.ok(paths.includes(path), path);
  assert.ok(
    !paths.includes("packages/three/README.md"),
    "navigation backlink must not select all packages",
  );
  assert.ok(impact.every((entry) => !entry.changed));
  const config = readmeImpact([], [], ["scripts/dev.ts"]).map((entry) => entry.readme);
  assert.ok(config.includes("docker/README.md"));
  assert.ok(config.includes("docs/development/README.md"));
  assert.deepEqual(readmeImpact(readmes, [], []), []);
  assert.ok(
    readmeImpact([], [], ["packages/deleted/package.json"]).some(
      (entry) => entry.readme === "packages/README.md",
    ),
  );
});

test("git impact includes committed, staged, unstaged, untracked, deleted and both renamed paths", (t) => {
  const root = fixture(t);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "-q");
  git("config", "user.email", "fixture@example.com");
  git("config", "user.name", "Fixture");
  write(root, "packages/one/src/old.ts", "export const x = 1;\n");
  git("add", ".");
  git("-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-qm", "fixture");
  const base = git("rev-parse", "HEAD").trim();
  write(root, "packages/one/README.md", "# One\nChanged description\n");
  git("add", ".");
  git("-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-qm", "docs");
  git("mv", "packages/one/src/old.ts", "packages/one/src/renamed.ts");
  write(root, "README.md", "# Updated overview\n");
  write(root, "packages/one/src/untracked.ts", "export {};\n");
  rmSync(resolve(root, "docker/README.md"));
  assert.deepEqual(changedPaths(root, base), [
    "README.md",
    "docker/README.md",
    "packages/one/README.md",
    "packages/one/src/old.ts",
    "packages/one/src/renamed.ts",
    "packages/one/src/untracked.ts",
  ]);
  assert.throws(() => changedPaths(root, "missing-base"));
});

test("CLI exits nonzero on structural failure and invalid invocation", (t) => {
  const root = fixture(t);
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [SCRIPT, ...args], {
      encoding: "utf8",
      env: { ...process.env, MW_READMES_ROOT: root },
    });
  assert.equal(run("check").status, 0);
  rmSync(resolve(root, "README.md"));
  const bad = run("check");
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /README.md: missing README/);
  assert.equal(run("check", "--base", "HEAD").status, 1);
  assert.equal(run("impact", "--base", "--help").status, 1);
  assert.equal(run("unknown").status, 1);
});

test("impact retains missing source references so a deletion cannot erase its own evidence", (t) => {
  const root = fixture(t);
  const path = "packages/one/README.md";
  write(root, path, "# One\n[Public API](src/removed.ts)\n");
  const audit = auditReadmes(root, ["packages/one"]);
  assert.equal(audit.errors.length, 1);
  assert.ok(
    readmeImpact(audit.readmes, ["packages/one"], ["packages/one/src/removed.ts"]).some(
      (entry) => entry.readme === path,
    ),
  );
});
