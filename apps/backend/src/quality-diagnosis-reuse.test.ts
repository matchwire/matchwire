import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it } from "vitest";
import { contractPaths, relevantPaths } from "./testing/quality-diagnosis";

// These are paths inside an owned git fixture, not reads of repository specs.
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("rechecks execution, migration, build and unknown inputs while reusing documentation-only changes", () => {
  const repo = mkdtempSync(join(tmpdir(), "quality-reuse-"));
  dirs.push(repo);
  const git = (args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
  git(["init"]);
  git(["config", "user.name", "Quality"]);
  git(["config", "user.email", "quality@example.invalid"]);
  const inputs = [
    "docs/product-canon.md",
    "docs/domain-conventions.md",
    "apps/backend/src/app.ts",
    "packages/db/drizzle/0000_probe.sql",
    "packages/mcp/tsconfig.json",
    "packages/mcp/tsup.config.ts",
    "packages/mcp/src/job-posting-tools.ts",
    "tsconfig.base.json",
    "turbo.json",
    "pnpm-lock.yaml",
    "future-runtime/nested/input.json",
  ];
  const documentation = [
    "docs/probe.md",
    "specs/archive/probe.md",
    "packages/mcp/README.md",
    "README.md",
    "CHANGELOG.md",
  ];
  for (const path of [...inputs, ...documentation]) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), "baseline");
  }
  git(["add", "."]);
  git(["-c", "core.hooksPath=/dev/null", "commit", "--no-gpg-sign", "-m", "Baseline"]);
  for (const path of [...inputs, ...documentation]) {
    writeFileSync(join(repo, path), "changed");
    const changed = [contractPaths, relevantPaths].some(
      (paths) =>
        spawnSync("git", ["-C", repo, "diff", "--quiet", "HEAD", "--", ...paths]).status !== 0,
    );
    expect(changed, path).toBe(inputs.includes(path));
    // The diagnosis compares two revisions by their trees alone, and answers the same.
    git(["-c", "core.hooksPath=/dev/null", "commit", "--no-gpg-sign", "-am", "Changed"]);
    const trees = [contractPaths, relevantPaths].map(
      (paths) =>
        spawnSync("git", [
          "-C",
          repo,
          "diff-tree",
          "--quiet",
          "-r",
          "HEAD~1",
          "HEAD",
          "--",
          ...paths,
        ]).status,
    );
    expect(trees.includes(1), path).toBe(changed);
    expect(
      trees.every((status) => status === 0 || status === 1),
      path,
    ).toBe(true);
    git(["reset", "--hard", "HEAD~1"]);
  }
});
