import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const E2E_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const GUARD_FILE = relative(E2E_ROOT, fileURLToPath(import.meta.url));

/**
 * The banned names are the DATABASE table and the Drizzle symbol bound to it — not
 * anything a caller picks. Renaming the table costs a migration, so the ban cannot be
 * walked around from this side; that is why the anchor is here and not on
 * `saveThreadWorkstate`, a name a bypass simply stops typing.
 *
 * Assembled at runtime so a bulk replacement over the table name cannot rewrite the
 * ban into vacuity. That alone is NOT enough to keep this file off its own list: this
 * comment spells `.insert(threadWorkstates)` out in full, and the Drizzle pattern
 * matches it. So the self-exclusion in {@link offendersIn} is load-bearing today, not
 * a precaution for some later day — which is why the walk still reads this file and a
 * separate assertion pins that only the offender check skips it.
 */
const TABLE = "thread_" + "workstates";
const DRIZZLE_TABLE = "thread" + "Workstates";

/**
 * Raw SQL reads let fixtures check the stored row without bypassing the
 * writer. Match writes across line breaks with `\s+` because a template
 * literal can wrap a statement over several lines.
 *
 * `truncate` is on the list because a single-table truncate in a fixture is a bypass;
 * the suite's real reset (`helpers/prepare-db.ts`) interpolates a table LIST, so it
 * carries no literal name here and stays silent. Both halves are pinned below.
 *
 * The pattern reads text, not syntax, so a COMMENT that spells out a write ("never
 * update <table> by hand") trips it. That is deliberate — failing closed on prose is
 * cheaper than parsing — and the offender report carries file:line and the matched
 * text, so the one-line rephrasing it asks for is obvious from the failure alone.
 */
const RAW_SQL_WRITE = new RegExp(
  `\\b(?:insert\\s+into|update|delete\\s+from|merge\\s+into|truncate(?:\\s+table)?|copy)\\s+(?:only\\s+)?(?:"?public"?\\s*\\.\\s*)?"?${TABLE}"?(?![a-z0-9_])`,
  "i",
);

/**
 * The Drizzle query-builder writes onto the same table, which the raw-SQL pattern
 * misses — and this suite is where such a write is cheapest to reach for.
 *
 * Shaped after `packages/db/src/choke-write-coverage.ts`'s detector, including its
 * `(?:schema\.)?` arm: `import * as schema from "./schema"` is a live idiom in this
 * repo, so a namespace-qualified write is a real spelling, not a hypothetical one.
 * Its declared limits are inherited too and pinned as such below — a table reached
 * through a renamed import or a cast slips past both. That is the ADR-0101 boundary
 * this codebase already accepts.
 */
const DRIZZLE_WRITE = new RegExp(
  `\\.(?:insert|update|delete)\\s*\\(\\s*(?:schema\\.)?${DRIZZLE_TABLE}\\s*\\)`,
);

const BANNED = [RAW_SQL_WRITE, DRIZZLE_WRITE];

/**
 * Directories with no suite source in them. Deliberately short — every name here is a
 * hole by construction, so this covers dependencies plus the run outputs big enough to
 * be worth not walking, and NOT every gitignored path (`blob-report`, `.auth` and the
 * rest are simply walked; finding nothing there costs less than another hole).
 */
const SKIP_DIRECTORIES = new Set([
  "node_modules",
  "test-results",
  "playwright-report",
  "dist",
  ".turbo",
]);

/**
 * Which files count as suite source: every module extension node can execute, not only
 * `.ts`. The suite is all TypeScript today, so this reads as over-reach — but the
 * repo's own `scripts/` are `.mjs`, a helper written as one is a plausible next file,
 * and a walk that skipped it would let a bypass land in green. That is the precise
 * failure this guard exists to prevent, so the predicate is pinned directly (nothing
 * in the tree would go red if it silently narrowed back to `.ts`).
 */
function isSuiteSource(name: string): boolean {
  return /\.(?:[cm]?[jt]s|[jt]sx)$/.test(name);
}

/** Every source file under `dir`, recursively, as a path relative to the suite root. */
function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRECTORIES.has(entry.name)) continue;
      files.push(...sourceFiles(full));
    } else if (entry.isFile() && isSuiteSource(entry.name)) {
      files.push(relative(E2E_ROOT, full));
    }
  }
  return files;
}

const SCANNED = sourceFiles(E2E_ROOT);

/**
 * Offending `file:line: matched text` entries — EVERY occurrence, sorted.
 *
 * Every occurrence rather than the first per file: a guard that reports one hit
 * per file would hand a fixer a list that stops early, one re-run at a time.
 * Sorted so a failure message is stable across
 * `readdirSync` order.
 *
 * The shared patterns stay non-global — `assert.match` below runs `test()` on them,
 * and a `g` flag would carry `lastIndex` between those calls — so the sweep clones
 * each one with `g` per use instead.
 */
function offendersIn(files: readonly string[]): string[] {
  const found: { file: string; line: number; text: string }[] = [];
  for (const file of files) {
    if (file === GUARD_FILE) continue;
    const source = readFileSync(join(E2E_ROOT, file), "utf8");
    for (const pattern of BANNED) {
      const sweep = new RegExp(pattern.source, `${pattern.flags.replace("g", "")}g`);
      for (const match of source.matchAll(sweep)) {
        found.push({
          file,
          line: source.slice(0, match.index).split("\n").length,
          text: match[0],
        });
      }
    }
  }
  // By file, then by line NUMERICALLY — sorting the formatted strings would put
  // line 10 ahead of line 2.
  found.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1));
  return found.map(({ file, line, text }) => `${file}:${line}: ${text}`);
}

test("nothing in the e2e suite writes the workstate table except through the seam", () => {
  // Seed it with `seedThreadWorkstate` (helpers/workstate-seed.ts) instead: the writer
  // holds the ADR-0149 thread prologue and the roster check on the assignee, and a
  // fixture that skips them can hold a row the product itself cannot produce.
  assert.deepEqual(offendersIn(SCANNED), []);
});

test("the scan set is pinned by identity — the walk cannot silently shrink", () => {
  for (const file of [
    join("helpers", "vrt-seed.ts"),
    join("tests", "i18n-final.spec.ts"),
    join("tests", "messages-inbox.spec.ts"),
    // Nested-recursion witness: a top-level-only walk still finds all three above.
    join("tests", "vrt", "pages.vrt.spec.ts"),
    // Suite-root witness, and the file that actually calls `seedVrtWorld()` — a walk
    // rooted at `helpers/` + `tests/` loses exactly this.
    "global-setup.vrt.ts",
    // Sibling-directory witness.
    join("scripts", "prepare-db.ts"),
  ]) {
    assert.ok(SCANNED.includes(file), `${file} fell out of the walk`);
  }
  // Losing a whole directory is the other way a walk shrinks, and the pins above would
  // not catch dropping `helpers/` alone.
  for (const directory of ["helpers", "tests", "scripts"]) {
    assert.ok(
      SCANNED.some((file) => file.startsWith(directory + sep)),
      `no file came from ${directory}/`,
    );
  }
  assert.ok(
    SCANNED.some((file) => !file.includes(sep)),
    "no file came from the suite root",
  );
  // The walk reads this file too; only the offender check skips it. Pinning that keeps
  // the exclusion narrow — a walk that skipped every `*.test.ts` would be a quieter,
  // wider hole, and this is the assertion that catches it.
  assert.ok(SCANNED.includes(GUARD_FILE), "the guard must be inside its own walk");

  // The extension set is the one axis the identity pins above cannot defend: every
  // file in the suite is `.ts` today, so narrowing back to `.ts` alone keeps all six
  // pins green while a `.mjs` helper walks straight past the ban.
  for (const accepted of ["h.ts", "h.mts", "h.cts", "h.tsx", "h.js", "h.mjs", "h.cjs", "h.jsx"]) {
    assert.ok(isSuiteSource(accepted), `${accepted} must be walked`);
  }
  for (const rejected of ["shot.png", "fixture.json", "notes.md", "vrt.snap", "old.ts.bak"]) {
    assert.ok(!isSuiteSource(rejected), `${rejected} must not be walked`);
  }
});

test("the walk itself collects every module extension, recursively", () => {
  // Pinning `isSuiteSource` alone would leave the WALK free to narrow on its own:
  // re-adding an `.endsWith(".ts")` beside the predicate keeps every assertion above
  // green while a planted `.mjs` bypass goes unread — measured, so this drives the
  // real `sourceFiles` over a scratch tree rather than trusting the predicate as a
  // proxy for it. `mkdtempSync` gives this run its own directory, so suites running
  // concurrently in sibling worktrees can never read each other's probe files.
  const probe = mkdtempSync(join(tmpdir(), "thread-workstate-walk-"));
  try {
    // Exercise every accepted extension. A walk that silently skips .cjs,
    // for example, would miss a write in that file.
    for (const name of [
      "seed.ts",
      "seed.cts",
      "seed.tsx",
      "seed.js",
      "seed.mjs",
      "seed.cjs",
      "seed.jsx",
      "shot.png",
      "fixture.json",
    ]) {
      writeFileSync(join(probe, name), "");
    }
    mkdirSync(join(probe, "nested"));
    writeFileSync(join(probe, "nested", "deep.mts"), "");
    assert.deepEqual(
      sourceFiles(probe)
        .map((file) => file.split(sep).pop())
        .sort(),
      [
        "deep.mts",
        "seed.cjs",
        "seed.cts",
        "seed.js",
        "seed.jsx",
        "seed.mjs",
        "seed.ts",
        "seed.tsx",
      ],
    );
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
});

test("the matcher fires on the writes it bans and spares its neighbours", () => {
  // Two raw shapes in their wrapped form.
  assert.match(
    `\`INSERT INTO ${TABLE} (organization_id, thread_id, assignee_person_id, status)\n       VALUES ($1, $2, $3, 'open')\``,
    RAW_SQL_WRITE,
  );
  assert.match(
    `\`INSERT INTO ${TABLE} (organization_id, thread_id, assignee_person_id)\n       VALUES ($1, $2, $3)\``,
    RAW_SQL_WRITE,
  );
  // …and the shapes a next bypass would plausibly reach for instead.
  assert.match(`insert into ${TABLE} (thread_id) values ($1)`, RAW_SQL_WRITE);
  assert.match(`INSERT INTO "${TABLE}" (thread_id) VALUES ($1)`, RAW_SQL_WRITE);
  assert.match(`INSERT INTO public.${TABLE} (thread_id) VALUES ($1)`, RAW_SQL_WRITE);
  assert.match(`INSERT INTO ${TABLE} AS tw (thread_id) VALUES ($1)`, RAW_SQL_WRITE);
  assert.match(`WITH t AS (SELECT 1) INSERT INTO ${TABLE} (thread_id) VALUES ($1)`, RAW_SQL_WRITE);
  assert.match(`UPDATE ${TABLE} SET status = 'closed'`, RAW_SQL_WRITE);
  assert.match(`DELETE FROM ${TABLE} WHERE thread_id = $1`, RAW_SQL_WRITE);
  assert.match(`TRUNCATE ${TABLE} RESTART IDENTITY CASCADE`, RAW_SQL_WRITE);
  assert.match(`COPY ${TABLE} FROM STDIN`, RAW_SQL_WRITE);
  // Postgres lets `ONLY` sit between the verb and the table on three of these.
  assert.match(`UPDATE ONLY ${TABLE} SET status = 'closed'`, RAW_SQL_WRITE);
  assert.match(`DELETE FROM ONLY ${TABLE} WHERE thread_id = $1`, RAW_SQL_WRITE);
  assert.match(`TRUNCATE TABLE ONLY ${TABLE}`, RAW_SQL_WRITE);

  // The Drizzle arm: the cheapest bypass available in this suite, since `vrt-seed.ts`
  // already holds a client from `getDb()`.
  assert.match(`await getDb().insert(${DRIZZLE_TABLE}).values({ threadId })`, DRIZZLE_WRITE);
  assert.match(`await db.update(${DRIZZLE_TABLE}).set({ status: "closed" })`, DRIZZLE_WRITE);
  assert.match(`await tx.delete( ${DRIZZLE_TABLE} )`, DRIZZLE_WRITE);
  // Namespace-qualified access, the form `import * as schema` produces.
  assert.match(`await db.insert(schema.${DRIZZLE_TABLE}).values({ threadId })`, DRIZZLE_WRITE);

  // The two spellings this arm KNOWINGLY does not reach, pinned so they read as an
  // inherited boundary rather than an oversight: `choke-write-coverage.ts` matches the
  // exported symbol textually, so a renamed import or a cast between the table and the
  // closing paren is outside what a source sweep can see (ADR-0101). Widening either
  // one is a deliberate change that has to move these two lines.
  assert.doesNotMatch(`await db.insert(tw).values({ threadId })`, DRIZZLE_WRITE);
  assert.doesNotMatch(`await db.insert(${DRIZZLE_TABLE} as never)`, DRIZZLE_WRITE);

  // Neighbours that must NOT fire — one per way this ban could go too wide and take
  // the suite's legitimate SQL with it.
  for (const spared of [
    "`INSERT INTO thread_participants (organization_id, thread_id, person_id, role)`",
    // Reads stay legal.
    `SELECT status FROM ${TABLE} WHERE thread_id = $1`,
    `.select().from(${DRIZZLE_TABLE})`,
    // The suite's real reset interpolates a table LIST, so no literal name follows it.
    "`TRUNCATE ${APP_TABLES.join(', ')} RESTART IDENTITY CASCADE`",
    // Prose and the seam's own camelCase name are not the table.
    "`saveThreadWorkstate` refuses an off-roster assignee",
    // A longer table name that merely starts with this one is a different table.
    `INSERT INTO ${TABLE}_archive (thread_id) VALUES ($1)`,
  ]) {
    for (const pattern of BANNED) assert.doesNotMatch(spared, pattern);
  }

  // The tokens are assembled, so pin that they really are the table and its symbol —
  // spelled here in a form no bulk rename over either name can reach.
  assert.equal(
    TABLE,
    String.fromCharCode(
      116,
      104,
      114,
      101,
      97,
      100,
      95,
      119,
      111,
      114,
      107,
      115,
      116,
      97,
      116,
      101,
      115,
    ),
  );
  assert.equal(
    DRIZZLE_TABLE,
    String.fromCharCode(
      116,
      104,
      114,
      101,
      97,
      100,
      87,
      111,
      114,
      107,
      115,
      116,
      97,
      116,
      101,
      115,
    ),
  );
});
