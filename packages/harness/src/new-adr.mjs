#!/usr/bin/env node
// Scaffold a new ADR — the repo-native helper behind the add-adr skill.
// See docs/decisions/README.md for the local numbering procedure.
// Creates the next zero-padded MADR file in docs/decisions/ of the repository
// `repoRoot()` names (the cwd, or MW_REPO_ROOT — never this file's parent,
// which in the published harness package is no repository) and inserts its row
// into the index table (aligned, since Biome does not format Markdown).
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import process from "node:process";
import { repoRoot } from "./repo-root.mjs";

const root = repoRoot();
const adrDir = join(root, "docs/decisions");

const title = process.argv.slice(2).join(" ").trim();
if (!title) {
  process.stderr.write(
    'Usage: mw-new-adr "Decision title" (see docs/decisions/README.md for the local command)\n',
  );
  process.exit(1);
}
if (!existsSync(adrDir)) {
  process.stderr.write(
    `mw-new-adr: no docs/decisions under ${root} — run from the repository root, or name it in MW_REPO_ROOT\n`,
  );
  process.exit(1);
}

const numbers = readdirSync(adrDir)
  .map((f) => /^(\d{4})(?:-.*)?\.md$/.exec(f)?.[1])
  .filter((n) => n !== undefined)
  .map(Number);
const next = `${Math.max(0, ...numbers) + 1}`.padStart(4, "0");

const slug = title
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, "-")
  .replace(/^-+|-+$/g, "");
const date = new Date().toISOString().slice(0, 10);
const file = join(adrDir, slug ? `${next}-${slug}.md` : `${next}.md`);

writeFileSync(
  file,
  `# ${next} — ${title}

Status: Accepted (${date})

## Context

The issue motivating this decision, and any context that constrains it.

## Decision

The change we are making, and why.

## Alternatives considered

- Option — why it was not chosen.

## Consequences

What becomes easier or harder, plus any risks or follow-ups.
`,
  { flag: "wx" },
);

// Insert an aligned row right after the last existing "| NNNN |" row, or, in an
// index without a row yet, under the line below the table's header.
const readmePath = join(adrDir, "README.md");
const lines = readFileSync(readmePath, "utf8").split("\n");
let lastRow = -1;
for (const [i, line] of lines.entries()) {
  if (/^\| \d{4} \|/.test(line)) lastRow = i;
}
if (lastRow === -1) {
  const header = lines.findIndex(
    (line, i) => /^\| *ADR *\|/.test(line) && /^\|[ :-]+\|[ :-]+\|$/.test(lines[i + 1] ?? ""),
  );
  if (header !== -1) lastRow = header + 1;
}
let row = `| ${next} | ${title} |`;
if (lastRow !== -1) {
  const cells = lines[lastRow].split("|"); // ["", " NNNN ", " Title…   ", ""]
  row = `| ${next} |${` ${title} `.padEnd(cells[2].length)}|`;
  lines.splice(lastRow + 1, 0, row);
  writeFileSync(readmePath, lines.join("\n"));
}

process.stdout.write(
  (lastRow === -1
    ? `Created ${relative(root, file)}. ${relative(root, readmePath)} has no index table, so add its row by hand: ${row}\n`
    : `Created ${relative(root, file)} and added its index row.\n`) +
    "Explain the decision and alternatives in the record. Write any resulting rule in the document that governs the task. " +
    "Follow local instructions to regenerate outputs only if you changed their inputs.\n",
);
