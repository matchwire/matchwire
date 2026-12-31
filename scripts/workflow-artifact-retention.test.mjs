import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// An upload without `retention-days` keeps the repository default (90 days) and
// nothing turns red until the month's included Actions storage runs out — then
// every PR's upload step does, the Claude review receipt with it, and nothing
// merges. That fails silently green, which is ADR-0220's negative-pin
// exception. Read through the YAML parser, by `uses:`
// only — never by step name, order or line.
const MAX_RETENTION_DAYS = 14;

// The only files allowed past the cap, each with the reader that needs it.
// A row whose file is gone, or that no longer uploads past the cap, is stale.
const RETENTION_EXCEPTIONS = {
  ".github/workflows/claude-review.yml": {
    maxDays: 90,
    reason:
      "A carried review needs the original PASS receipt. If the receipt expires while the PR is open, the reviewer must run the full review again.",
  },
  ".github/workflows/harness-tests.yml": {
    maxDays: 30,
    reason:
      "ADR-0223: the local quality sweep resumes from summary/checkpoint artifacts retained for 30 days",
  },
};

function uploadSteps() {
  const files = [];
  const workflows = join(REPO_ROOT, ".github", "workflows");
  for (const name of readdirSync(workflows)) {
    if (/\.ya?ml$/.test(name)) files.push(`.github/workflows/${name}`);
  }
  const actions = join(REPO_ROOT, ".github", "actions");
  for (const name of readdirSync(actions)) {
    for (const file of ["action.yml", "action.yaml"]) {
      if (existsSync(join(actions, name, file))) files.push(`.github/actions/${name}/${file}`);
    }
  }
  const found = [];
  for (const file of files) {
    const doc = parseYaml(readFileSync(join(REPO_ROOT, file), "utf8"));
    const stepLists = [
      ...Object.values(doc?.jobs ?? {}).map((job) => job?.steps ?? []),
      doc?.runs?.steps ?? [],
    ];
    for (const steps of stepLists) {
      for (const step of steps) {
        if (typeof step?.uses === "string" && step.uses.startsWith("actions/upload-artifact@")) {
          found.push({ file, label: step.name ?? step.with?.name ?? "(unnamed)", step });
        }
      }
    }
  }
  return found;
}

const uploads = uploadSteps();

test("the sweep sees the repository's uploads", () => {
  assert.ok(uploads.length > 0, "no actions/upload-artifact step found");
});

test("every upload-artifact step sets a literal retention-days within the cap or its file's exception", () => {
  const offenders = [];
  for (const { file, label, step } of uploads) {
    const days = step.with?.["retention-days"];
    const cap = RETENTION_EXCEPTIONS[file]?.maxDays ?? MAX_RETENTION_DAYS;
    if (!Number.isInteger(days) || days < 1 || days > cap) {
      offenders.push(`${file}: "${label}" retention-days=${JSON.stringify(days)} (cap ${cap})`);
    }
  }
  assert.deepEqual(offenders, []);
});

test("every retention exception names a file that still uploads past the cap", () => {
  for (const [file, { maxDays, reason }] of Object.entries(RETENTION_EXCEPTIONS)) {
    assert.ok(reason, `${file}: exception without a reason`);
    assert.ok(maxDays > MAX_RETENTION_DAYS, `${file}: exception not above the cap`);
    assert.ok(
      uploads.some((u) => u.file === file && u.step.with?.["retention-days"] > MAX_RETENTION_DAYS),
      `${file}: stale exception — no upload there exceeds ${MAX_RETENTION_DAYS} days`,
    );
  }
});
