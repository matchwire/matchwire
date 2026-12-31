// The public surfaces around the EE connection, read as they are in this
// checkout: `.env.example` and the development README (the two module lines
// and nothing commercial), lefthook's `ee-pin` hook (the index-reading half of
// ADR-0248's gate) and the ignore rule that keeps the packed tarball and the
// marker out of `git add -A`. Each test reads tracked content as its subject,
// so the file sits in the PR lane (ADR-0220); the behaviour of ee-dev.mjs
// itself is ee-dev.test.mjs's.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { EE_DEV_DIR, ENV_VARIABLES, STATE_NAME, TARBALL_NAME } from "./ee-dev.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// --- the public configuration documents ----------------------------------------

test("the public .env.example explains only the two EE module lines; the billing variables live in the private tree", () => {
  const envExample = readFileSync(join(REPO_ROOT, ".env.example"), "utf8");
  // apps/docs's self-hosting page points at the section by this name.
  assert.match(envExample, /^# --- Edition: Enterprise Edition module/m);
  for (const name of ENV_VARIABLES) {
    assert.ok(envExample.includes(`# ${name}=`), `${name} keeps its example line`);
  }
  assert.ok(envExample.includes("just ee-dev"), "the value's entrance is `just ee-dev`");
  for (const word of ["stripe", "billing", "credit", "cutover", "campaign"]) {
    assert.ok(!envExample.toLowerCase().includes(word), `.env.example names "${word}"`);
  }
  assert.ok(!envExample.includes("packages/ee"), ".env.example points at packages/ee");
  const readme = readFileSync(join(REPO_ROOT, "docs/development/README.md"), "utf8");
  for (const prefix of ["MW_STRIPE", "MW_BILLING"]) {
    assert.ok(!readme.includes(prefix), `docs/development/README.md names ${prefix}`);
  }
  // Prose that explains the keys without naming them is the same leak.
  assert.ok(!/stripe/i.test(readme), "docs/development/README.md explains Stripe");
});

// --- the operator surfaces ----------------------------------------------------

test("lefthook's ee-pin hook reads the index with check-ee-not-pinned.mjs --staged over the connection files", () => {
  const lefthook = parseYaml(readFileSync(join(REPO_ROOT, "lefthook.yml"), "utf8"));
  const hook = lefthook["pre-commit"].commands["ee-pin"];
  assert.equal(hook.run, "node scripts/check-ee-not-pinned.mjs --staged {staged_files}");
  for (const file of [
    "apps/*/package.json",
    "packages/*/package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
  ]) {
    assert.ok(hook.glob.includes(file), `ee-pin glob covers ${file}`);
  }
});

test("this checkout's .gitignore ignores the tarball and the marker ee-dev writes", () => {
  for (const name of [TARBALL_NAME, STATE_NAME]) {
    const path = `${EE_DEV_DIR}/${name}`;
    // `-v` names the rule's source, so a machine-wide exclude cannot stand in
    // for the committed line.
    const run = spawnSync("git", ["check-ignore", "-v", "--no-index", path], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    assert.equal(run.status, 0, `git check-ignore ${path}`);
    assert.match(
      run.stdout,
      /^\.gitignore:\d+:/,
      `${path} is ignored by the repository's .gitignore`,
    );
  }
});
