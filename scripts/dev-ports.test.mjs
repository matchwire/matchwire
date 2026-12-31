import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "dev-ports.mjs");

// A caller's GIT_DIR / GIT_WORK_TREE (a hook, a nested `git` invocation) would
// point every `git rev-parse` below at the caller's repository, not the scratch
// one the test made; the colour knobs are stripped for the colour cases.
function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of ["FORCE_COLOR", "NO_COLOR", "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) {
    delete env[key];
  }
  return { ...env, ...extra };
}

function run(role, colourEnv, cwd) {
  return execFileSync(process.execPath, [SCRIPT, role], {
    encoding: "utf8",
    env: cleanEnv(colourEnv),
    ...(cwd ? { cwd } : {}),
  });
}

function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: cleanEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function portsIn(cwd) {
  return { web: Number(run("web", {}, cwd)), backend: Number(run("backend", {}, cwd)) };
}

function docsPortIn(cwd) {
  return Number(run("docs", {}, cwd));
}

// The docs port is stated against the web port the same checkout prints, and
// against its band, so the pair's formula below stays this file's only copy of
// the script's hash.
function assertDerivedDocs(cwd) {
  const docs = docsPortIn(cwd);
  assert.equal(docs, portsIn(cwd).web + 5000, "docs is web + 5000");
  assert.ok(docs >= 20000 && docs <= 24998, `docs in band: ${docs}`);
}

// The script's formula, verbatim: 31-hash over the code points of the
// toplevel, even web port in 15000–19998, backend one above.
function formula(top) {
  let hash = 0;
  for (const char of top) hash = (hash * 31 + char.codePointAt(0)) >>> 0;
  const web = 15000 + (hash % 2500) * 2;
  return { web, backend: web + 1 };
}

function assertDerived(ports, top) {
  assert.ok(Number.isInteger(ports.web), `web is an integer: ${ports.web}`);
  assert.ok(ports.web >= 15000 && ports.web <= 19998, `web in band: ${ports.web}`);
  assert.equal(ports.web % 2, 0, "web is even");
  assert.equal(ports.backend, ports.web + 1, "backend is web + 1");
  assert.deepEqual(ports, formula(top), "matches the formula over --show-toplevel");
}

function initRepo(dir) {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(
    dir,
    "-c",
    "user.email=t@example.com",
    "-c",
    "user.name=t",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "init",
  );
  return dir;
}

let scratch;
before(() => {
  scratch = mkdtempSync(join(tmpdir(), "mw-dev-ports-"));
});
after(() => {
  rmSync(scratch, { recursive: true, force: true });
});

test("a plain repository named core-checkout derives its pair from the toplevel", () => {
  const dir = initRepo(join(scratch, "ee-worktree", "core-checkout"));
  assertDerived(portsIn(dir), git(dir, "rev-parse", "--show-toplevel"));
  assertDerivedDocs(dir);
});

test("a plain repository under any other name keeps the canonical defaults", () => {
  const dir = initRepo(join(scratch, "matchwire"));
  assert.equal(
    git(dir, "worktree", "list").split("\n").length,
    1,
    "it is the head of its own list",
  );
  assert.deepEqual(portsIn(dir), { web: 5173, backend: 8080 });
  assert.equal(docsPortIn(dir), 3000);
});

test("a linked worktree derives its pair from its own toplevel (the pre-existing rule)", () => {
  const main = initRepo(join(scratch, "linked-main"));
  const linked = join(scratch, "linked-wt");
  git(main, "worktree", "add", "-q", linked);
  assert.match(git(linked, "rev-parse", "--git-dir"), /\/worktrees\//);
  // Two paths hash into 2500 buckets, so "different from the core-checkout
  // pair" is asserted through the formula over each path, never by inequality
  // (a 1-in-2500 collision would be a flake, not a finding).
  assertDerived(portsIn(linked), git(linked, "rev-parse", "--show-toplevel"));
  assertDerivedDocs(linked);
  assert.deepEqual(
    portsIn(main),
    { web: 5173, backend: 8080 },
    "its main checkout keeps the defaults",
  );
  assert.equal(docsPortIn(main), 3000, "and the docs default");
});

test("a directory that merely contains the word (core-checkout-old) keeps the defaults", () => {
  const dir = initRepo(join(scratch, "core-checkout-old"));
  assert.deepEqual(portsIn(dir), { web: 5173, backend: 8080 });
  assert.equal(docsPortIn(dir), 3000);
});

// A name every object answers to (`toString`) is no role either.
for (const role of ["mcp", "toString", ""]) {
  test(`an unknown role (${JSON.stringify(role)}) exits 2 with a usage line naming the three roles`, () => {
    const result = spawnSync(process.execPath, [SCRIPT, role], {
      encoding: "utf8",
      env: cleanEnv(),
    });
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "usage: dev-ports.mjs <web|backend|docs>\n");
  });
}

for (const role of ["web", "backend", "docs"]) {
  test(`${role}: the output is the same under every colour setting`, () => {
    const plain = run(role, {});
    assert.match(plain, /^\d+\n?$/);
    for (const colourEnv of [
      { FORCE_COLOR: "1" },
      { FORCE_COLOR: "3" },
      { NO_COLOR: "1" },
      { FORCE_COLOR: "0" },
    ]) {
      assert.equal(run(role, colourEnv), plain, JSON.stringify(colourEnv));
    }
  });
}
