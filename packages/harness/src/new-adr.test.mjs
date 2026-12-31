// Acceptance tests for new-adr.mjs, each against a mkdtemp tree with its own
// docs/decisions/ — the script reads its root through repoRoot() (the cwd), so
// the REAL script spawned with the tree as cwd writes there and the
// repository's decisions directory is never touched. Numbering counts slug-less
// `NNNN.md` files too, and a title with no ASCII letters or digits is written as
// `NNNN.md` instead of `NNNN-.md`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SOURCE = fileURLToPath(new URL("./new-adr.mjs", import.meta.url));

const README = `# Architecture Decision Records

| ADR  | Title                  |
| ---- | ---------------------- |
| 0001 | A                      |
| 0002 | Bee                    |

Trailing prose stays below the table.
`;

const BODY = (next, title) =>
  new RegExp(
    `^# ${next} — ${title}\n\nStatus: Accepted \\(\\d{4}-\\d{2}-\\d{2}\\)\n\n## Context\n\n` +
      "The issue motivating this decision, and any context that constrains it.\n\n## Decision\n\n" +
      "The change we are making, and why.\n\n## Alternatives considered\n\n- Option — why it was not chosen.\n\n" +
      "## Consequences\n\nWhat becomes easier or harder, plus any risks or follow-ups.\n$",
  );

function makeTree(t, files = ["0001-a.md", "0002-bee.md"]) {
  const root = mkdtempSync(join(tmpdir(), "new-adr-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const decisions = join(root, "docs", "decisions");
  mkdirSync(decisions, { recursive: true });
  writeFileSync(join(decisions, "README.md"), README);
  for (const file of files) writeFileSync(join(decisions, file), `# ${file}\n`);
  const run = (...title) =>
    spawnSync(process.execPath, [SOURCE, ...title], {
      cwd: root,
      encoding: "utf8",
    });
  const readme = () => readFileSync(join(decisions, "README.md"), "utf8");
  return { root, decisions, run, readme };
}

const rowFor = (title) => `| 0003 |${` ${title} `.padEnd(" Bee                    ".length)}|`;

test("an English title is written as NNNN-slug.md with an aligned index row and the template body", (t) => {
  const tree = makeTree(t);
  const result = tree.run("Example decision");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Created docs\/decisions\/0003-example-decision\.md/);
  assert.doesNotMatch(result.stdout, /pnpm/);
  const body = readFileSync(join(tree.decisions, "0003-example-decision.md"), "utf8");
  assert.match(body, BODY("0003", "Example decision"));
  const lines = tree.readme().split("\n");
  const row = rowFor("Example decision");
  assert.equal(row, "| 0003 | Example decision       |");
  assert.equal(lines[lines.indexOf("| 0002 | Bee                    |") + 1], row);
  assert.equal(lines.filter((line) => line.startsWith("| 0003 |")).length, 1);
});

test("a title with no ASCII letters or digits is written as NNNN.md, never NNNN-.md, with the same row", (t) => {
  const tree = makeTree(t);
  const title = "日本語だけの題";
  const result = tree.run(title);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(existsSync(join(tree.decisions, "0003.md")));
  assert.ok(!existsSync(join(tree.decisions, "0003-.md")));
  assert.match(readFileSync(join(tree.decisions, "0003.md"), "utf8"), BODY("0003", title));
  const lines = tree.readme().split("\n");
  assert.equal(lines[lines.indexOf("| 0002 | Bee                    |") + 1], rowFor(title));
});

test("the first ADR is the index's first row, and an index with no table is said to have none", (t) => {
  const tree = makeTree(t, []);
  const index = join(tree.decisions, "README.md");
  writeFileSync(index, README.replace(/^\| \d{4} .*\n/gm, ""));
  assert.match(tree.run("First").stdout, /0001-first\.md and added its index row\./);
  assert.equal(tree.readme(), README.replace(/^\| 0002 .*\n/m, "").replace("| A    ", "| First"));
  // A line that looks like a header and has no separator below it is no table.
  const prose = "| ADR | Title |\nNo table.\n";
  writeFileSync(index, prose);
  assert.match(
    tree.run("Second").stdout,
    /has no index table, so add its row by hand: \| 0002 \| Second \|/,
  );
  assert.equal(tree.readme(), prose);
});

test("numbering counts a slug-less NNNN.md, so the next number never collides with it", (t) => {
  const tree = makeTree(t, ["0001-a.md", "0002.md"]);
  const result = tree.run("Third");
  assert.equal(result.status, 0, result.stderr);
  assert.ok(existsSync(join(tree.decisions, "0003-third.md")));
  assert.ok(!existsSync(join(tree.decisions, "0002-third.md")));
});

test("a failed exclusive create exits non-zero and leaves the index untouched", (t) => {
  // The scanner counts every NNNN(-*).md, so an exact-name collision is only
  // reachable by a race; a directory the script cannot write into fails the
  // same `wx` create and pins the ordering: the file first, the row only after.
  if (process.getuid?.() === 0) return t.skip("root ignores directory modes");
  const tree = makeTree(t);
  chmodSync(tree.decisions, 0o555);
  try {
    const result = tree.run("Unwritable");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /EACCES|EPERM/);
    assert.ok(!existsSync(join(tree.decisions, "0003-unwritable.md")));
    assert.equal(tree.readme(), README);
  } finally {
    chmodSync(tree.decisions, 0o755);
  }
});

test("an empty title is usage, exit 1, nothing written", (t) => {
  const tree = makeTree(t);
  const result = tree.run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Usage: mw-new-adr/);
  assert.equal(tree.readme(), README);
});
