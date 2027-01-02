// Byte budgets: every operating doc stays under one red line (ADR-0212).
// AGENTS.md keeps its own gate (checkInstructionBudget, ADR-0003); this file
// holds DELIVERY.md, ISSUES.md, QUOTA.md, CODEX.md, REPLAY.md, the skills and the surface rule
// files to two thirds of that number — the line the second compression left them under, never to be
// raised. The rule files are under it because a budget on some documents moves
// their growth into the documents that have none. Each file is measured alone;
// nothing sums files. And the two modules
// the hooks share with the package: the apm package cannot reach outside
// `harness/` and the npm package cannot reach outside `src/`, so each tree
// holds a copy, and the copies are the same bytes (ADR-0250).
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { AGENTS_MD_BYTE_BUDGET } from "./agent-views.mjs";
import { repoRoot } from "./repo-root.mjs";

// The lanes run from the repository root.
const ROOT = repoRoot();
const read = (path) => readFileSync(join(ROOT, path), "utf8");

export const OPERATING_DOC_BYTE_BUDGET = (AGENTS_MD_BYTE_BUDGET * 2) / 3; // 16 KiB

const SKILLS = "harness/.apm/skills";
const OPERATING_DOCS = [
  ".agents/skills/ship-issue/references/DELIVERY.md",
  ".claude/skills/ship-issue/references/DELIVERY.md",
  `${SKILLS}/ship-issue/references/DELIVERY.md`,
  ".agents/skills/ship-issue/references/ISSUES.md",
  ".claude/skills/ship-issue/references/ISSUES.md",
  `${SKILLS}/ship-issue/references/ISSUES.md`,
  ".agents/skills/agent-runtime/references/QUOTA.md",
  ".claude/skills/agent-runtime/references/QUOTA.md",
  `${SKILLS}/agent-runtime/references/QUOTA.md`,
  ".agents/skills/agent-runtime/references/CODEX.md",
  ".claude/skills/agent-runtime/references/CODEX.md",
  `${SKILLS}/agent-runtime/references/CODEX.md`,
  ".agents/skills/sweep-quality-issues/references/REPLAY.md",
  ".claude/skills/sweep-quality-issues/references/REPLAY.md",
  `${SKILLS}/sweep-quality-issues/references/REPLAY.md`,
  ...readdirSync(join(ROOT, SKILLS))
    .sort()
    .map((dir) => `${SKILLS}/${dir}/SKILL.md`)
    .filter((path) => existsSync(join(ROOT, path))),
];

const RULES = "docs/rules";
const RULE_FILES = existsSync(join(ROOT, RULES))
  ? readdirSync(join(ROOT, RULES))
      .filter((name) => name.endsWith(".md"))
      .sort()
      .map((name) => `${RULES}/${name}`)
  : [];

const REMEDY =
  "Move evidence and history into the corresponding ADR, or retire a rule. " +
  "Never move the rule itself into an ADR: an ADR is not a place to move a rule to. " +
  "A rule that leaves goes by the order in docs/README.md §Document kinds: a check whose " +
  "error message names the fix, else the rule file of the one surface it binds, and " +
  "AGENTS.md only when it binds every unit. Split a rule file at the budget by surface. " +
  "Never raise the budget.";

const assertFits = (doc) => {
  const bytes = Buffer.byteLength(read(doc), "utf8");
  assert.ok(
    bytes < OPERATING_DOC_BYTE_BUDGET,
    `${doc} is ${bytes} bytes — at or over the ${OPERATING_DOC_BYTE_BUDGET}-byte budget. ${REMEDY}`,
  );
};

test("every operating doc fits the byte budget (ADR-0212)", () => {
  assert.ok(OPERATING_DOCS.length > 1, `${SKILLS} holds no skill — the walk measured nothing`);
  for (const doc of OPERATING_DOCS) assertFits(doc);
});

test("every surface rule file fits the same byte budget (ADR-0212)", () => {
  assert.ok(RULE_FILES.length > 0, `${RULES} holds no rule file — the walk measured nothing`);
  for (const doc of RULE_FILES) assertFits(doc);
});

test("the hooks' copies of deps-marker.mjs and harness-config.mjs are the package's bytes", () => {
  for (const name of ["deps-marker.mjs", "harness-config.mjs"]) {
    assert.equal(
      read(`harness/.apm/hooks/scripts/${name}`),
      read(`packages/harness/src/${name}`),
      `harness/.apm/hooks/scripts/${name} differs from packages/harness/src/${name} — copy the package's file over it`,
    );
  }
});
