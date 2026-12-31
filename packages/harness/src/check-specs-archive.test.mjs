// Acceptance tests for check-specs-archive.mjs: terminal-status detection
// (comment-tolerant),
// the missing-frontmatter evasion guard, the status-vocabulary allowlist,
// root/archive duplicate detection, archive/README/_template exclusion,
// and the CLI's exit-code / ::error::
// contract (driven end-to-end via the MW_SPECS_CHECK_ROOT fixture seam).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./check-specs-archive.mjs", import.meta.url));
const { checkSpecsArchive, parseSpecStatus } = await import("./check-specs-archive.mjs");

/** Build a fixture repo root: a specs/ dir with an archive/, given specs files. */
function fixtureRoot({ specs = {}, archive = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), "specs-archive-"));
  mkdirSync(join(root, "specs/archive"), { recursive: true });
  for (const [name, body] of Object.entries(specs)) {
    writeFileSync(join(root, "specs", name), body);
  }
  for (const [name, body] of Object.entries(archive)) {
    writeFileSync(join(root, "specs/archive", name), body);
  }
  return root;
}

const spec = (status) =>
  `---\nissue: TEST-1\nstatus: ${status}\nbranch: feature/test-1\n---\n\n# x\n`;

// --- frontmatter parsing -----------------------------------------------------

test("parseSpecStatus: plain value, trailing comment ignored, missing forms are null", () => {
  assert.equal(parseSpecStatus(spec("shipped")), "shipped");
  assert.equal(
    parseSpecStatus(spec("shipped # draft → ready → implementing → shipped")),
    "shipped",
  );
  assert.equal(parseSpecStatus(spec("implementing # approved at Gate 1")), "implementing");
  assert.equal(parseSpecStatus("# no frontmatter at all\n"), null);
  assert.equal(parseSpecStatus("---\nissue: TEST-1\n---\n"), null, "no status key");
  assert.equal(parseSpecStatus(spec("# comment only")), null, "empty value after comment strip");
});

// --- the status-vocabulary allowlist -----------------------------------------

test("a status outside the known vocabulary fails as unknown-status", () => {
  const root = fixtureRoot({
    specs: {
      // The real escape observed on main: `in progress` is neither terminal nor
      // known, so pre-allowlist it slipped every rule.
      "test-20-in-progress.md": spec("in progress # draft → ready → implementing → shipped"),
      "test-21-typo.md": spec("shiped"),
    },
  });
  const { violations } = checkSpecsArchive(root);
  assert.deepEqual(
    violations.map((v) => [v.file, v.rule]),
    [
      ["test-20-in-progress.md", "unknown-status"],
      ["test-21-typo.md", "unknown-status"],
    ],
  );
  rmSync(root, { recursive: true, force: true });
});

test("every known status keeps its pre-allowlist verdict (case-insensitively)", () => {
  const root = fixtureRoot({
    specs: {
      "test-22-draft.md": spec("draft"),
      "test-23-ready.md": spec("ready"),
      "test-24-implementing.md": spec("implementing"),
      "test-25-shipped.md": spec("Shipped"),
      "test-26-done.md": spec("DONE"),
    },
  });
  const { violations } = checkSpecsArchive(root);
  assert.deepEqual(
    violations.map((v) => [v.file, v.rule]),
    [
      ["test-25-shipped.md", "terminal-status"],
      ["test-26-done.md", "terminal-status"],
    ],
    "terminal words stay terminal-status; the other known words stay clean",
  );
  rmSync(root, { recursive: true, force: true });
});

// --- root/archive duplicate detection ----------------------------------------

test("a root spec whose filename also exists in specs/archive/ fails even when non-terminal", () => {
  const root = fixtureRoot({
    specs: { "test-27-dup.md": spec("implementing") },
    archive: { "test-27-dup.md": spec("shipped") },
  });
  const { violations } = checkSpecsArchive(root);
  assert.equal(violations.length, 1);
  assert.equal(violations[0].file, "test-27-dup.md");
  assert.equal(violations[0].rule, "duplicate-of-archive");
  rmSync(root, { recursive: true, force: true });
});

// --- scope exclusions --------------------------------------------------------

test("specs/archive/ contents are out of scope", () => {
  const root = fixtureRoot({ archive: { "test-9-old.md": spec("shipped") } });
  const { violations, checked } = checkSpecsArchive(root);
  assert.equal(checked, 0);
  assert.deepEqual(violations, []);
  rmSync(root, { recursive: true, force: true });
});

test("README.md and _template.md are out of scope", () => {
  const root = fixtureRoot({
    specs: { "README.md": "# specs\n", "_template.md": spec("draft # draft → ready") },
  });
  const { violations, checked } = checkSpecsArchive(root);
  assert.equal(checked, 0);
  assert.deepEqual(violations, []);
  rmSync(root, { recursive: true, force: true });
});

// --- the frontmatter-evasion guard -------------------------------------------

test("a root spec without interpretable status fails distinctly", () => {
  const root = fixtureRoot({ specs: { "test-10-naked.md": "# just a heading\n\nprose.\n" } });
  const { violations } = checkSpecsArchive(root);
  assert.equal(violations.length, 1);
  assert.equal(violations[0].rule, "missing-status");
  assert.notEqual(violations[0].message, "", "carries its own message class");
  rmSync(root, { recursive: true, force: true });
});

// --- CLI contract (exit codes, ::error::, usage) -----------------------------

function runCli(root, args = [], env = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    env: { ...process.env, MW_SPECS_CHECK_ROOT: root, GITHUB_ACTIONS: "", ...env },
  });
}

test("CLI: violation → exit 1 with the file listed; GITHUB_ACTIONS adds ::error::", () => {
  const root = fixtureRoot({ specs: { "test-18-cli.md": spec("shipped") } });
  const plain = runCli(root);
  assert.equal(plain.status, 1);
  assert.match(plain.stderr, /specs\/test-18-cli\.md/);
  assert.doesNotMatch(plain.stderr, /::error::/);
  const ci = runCli(root, [], { GITHUB_ACTIONS: "true" });
  assert.equal(ci.status, 1);
  assert.match(ci.stderr, /::error::specs\/test-18-cli\.md/);
  rmSync(root, { recursive: true, force: true });
});

test("CLI: clean tree → exit 0 reporting the checked count", () => {
  const root = fixtureRoot({ specs: { "test-19-ok.md": spec("draft") } });
  const result = runCli(root);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /checked 1 spec/);
  rmSync(root, { recursive: true, force: true });
});

test("CLI: invalid arguments → exit 2 + usage on stderr", () => {
  const root = fixtureRoot();
  for (const args of [["--bogus"], ["extra", "args"]]) {
    const result = runCli(root, args);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /usage: mw-check-specs-archive/);
  }
  rmSync(root, { recursive: true, force: true });
});
