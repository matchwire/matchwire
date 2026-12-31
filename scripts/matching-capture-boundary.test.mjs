// Architecture pin for the matching-capture ledger's independence
// (docs/decisions/0072 exposure-or-fail, applied in reverse): the exposure
// paths — candidate search / matching / ranking (all of packages/rag) and the
// job board — plus the interest/disclosure spine and job-posting must NEVER
// depend on the `interview_confirmations` capture surface (module, the
// drizzle table object, or the raw table name in SQL).
// Capture is a one-way street: those modules produce product facts, they do
// not read the ledger — so no count of anything can ever feed exposure, an
// intent verb, or posting publication. The core reads the ledger for the
// employer report and the job funnel only (packages/db/src/employer-report.ts,
// packages/db/src/analytics.ts), which none of the pinned modules feeds on.
// Counts for billing and usage — the usage tab's figures, the per-job cap's
// pause — live in the EE module (ADR-0037), which the core cannot import at
// all (the biome EE-import boundary), so no name of such a count is pinned
// here: a pin on a name the protected modules cannot reach guards nothing.
//
// Shape mirrors scripts/ee-boundary-lint.test.mjs: the detector must FIRE on
// fixtures with an injected dependency edge and stay SILENT on the real
// sources — a pin that cannot fire is no pin. Known limits (deliberate, the
// choke-write-coverage stance): aliased re-exports and dynamic property
// access evade a lexical detector; those stay on review discipline. The
// protected list is grounded in real paths — a rename fails the existence
// assertion instead of silently unpinning the module.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** The capture surface no protected module may reach (specifier or identifier). */
export const FORBIDDEN_CAPTURE_SURFACE = [
  // Catch both relative imports and package subpaths if the module returns.
  { name: "interview-confirmations module", pattern: /interview-confirmations/ },
  // The table object (covers reads via `from(...)` and any write verb).
  { name: "interviewConfirmations table", pattern: /\binterviewConfirmations\b/ },
  // The raw table name — a hand-written `sql` string reaches the ledger
  // without naming the module or the object.
  { name: "interview_confirmations table (SQL)", pattern: /\binterview_confirmations\b/ },
];

/** Every non-test top-level module of the matching/search engine package. */
function listRagModules() {
  const dir = join(REPO_ROOT, "packages/rag/src");
  return readdirSync(dir)
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
    .filter((name) => statSync(join(dir, name)).isFile())
    .map((name) => `packages/rag/src/${name}`)
    .sort();
}

/**
 * The pinned modules: the whole matching/search/ranking engine, the job
 * board read model (the display-order path), the interest/
 * disclosure spine (ADR-0133 names disclosure paths as billing-blind, and the
 * employer's move inside a match — the `interested` verb — is never metered),
 * and job-posting (ruling 6 — publication is free and unlimited, never gated).
 */
export function listProtectedModules() {
  return [
    ...listRagModules(),
    "packages/db/src/job-board.ts",
    "packages/db/src/interests.ts",
    "packages/db/src/job-posting.ts",
  ];
}

/** Scan one source for forbidden capture-surface references. */
export function findCaptureDependencies(source) {
  const hits = [];
  for (const { name, pattern } of FORBIDDEN_CAPTURE_SURFACE) {
    const match = pattern.exec(source);
    if (match !== null) {
      hits.push({ name, line: source.slice(0, match.index).split("\n").length });
    }
  }
  return hits;
}

test("the protected module list is grounded in real files", () => {
  const modules = listProtectedModules();
  assert.ok(
    modules.includes("packages/rag/src/candidate-similar.ts"),
    "the similarity engine lane must be part of the pinned set",
  );
  assert.ok(
    modules.includes("packages/rag/src/match.ts"),
    "the match engine must be part of the pinned set",
  );
  for (const module of modules) {
    assert.doesNotThrow(
      () => statSync(join(REPO_ROOT, module)),
      `${module} must exist — a rename must update this pin, not evade it`,
    );
  }
});

test("no exposure/intent/job-posting module references the capture surface", () => {
  for (const module of listProtectedModules()) {
    const source = readFileSync(join(REPO_ROOT, module), "utf8");
    assert.deepEqual(
      findCaptureDependencies(source),
      [],
      `${module} must not depend on the matching-capture ledger`,
    );
  }
});

test("an injected relative import of a capture module fires (interests / job-posting shape)", () => {
  for (const module of ["packages/db/src/interests.ts", "packages/db/src/job-posting.ts"]) {
    const real = readFileSync(join(REPO_ROOT, module), "utf8");
    const injected = `import { countConfirmed } from "./interview-confirmations";\n${real}`;
    const hits = findCaptureDependencies(injected);
    assert.ok(hits.length > 0, `${module}: the injected import edge must be detected`);
    assert.ok(hits.some((hit) => hit.line === 1 && hit.name.includes("module")));
  }
});

test("an injected barrel import of the table fires in an engine module (candidate-similar shape)", () => {
  const real = readFileSync(join(REPO_ROOT, "packages/rag/src/candidate-similar.ts"), "utf8");
  // packages/rag imports @matchwire/db by package name — the specifier alone
  // is legitimate, so the IDENTIFIER must be what fires.
  const injected = `import { interviewConfirmations } from "@matchwire/db";\n${real}`;
  const hits = findCaptureDependencies(injected);
  assert.ok(hits.some((h) => h.name.includes("interviewConfirmations table") && h.line === 1));
  assert.ok(!hits.some((h) => h.name.includes("module")));
});

test("an injected raw-SQL read of the table fires (job-posting shape)", () => {
  const real = readFileSync(join(REPO_ROOT, "packages/db/src/job-posting.ts"), "utf8");
  const injected = `${real}\nexport async function usage(db) {\n  return db.execute(sql\`select count(*) from interview_confirmations\`);\n}\n`;
  const hits = findCaptureDependencies(injected);
  assert.ok(hits.some((h) => h.name.includes("interview_confirmations table (SQL)")));
  assert.ok(!hits.some((h) => h.name.includes("interviewConfirmations table")));
});

test("negative control: neighboring interview vocabulary does not fire", () => {
  const clean = [
    'import { confirmInterviewSlot } from "./interview-slots";',
    'import { interviews, interviewSlots } from "./schema";',
    "// a slot's confirmation releases the next confirm",
    "const interviewConfirmed = true;",
    "// the pair became mutual, and the mutual opening is the consumption",
  ].join("\n");
  assert.deepEqual(findCaptureDependencies(clean), []);
});
