import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  findSecurityDefinerViolations,
  type SqlFile,
  UNRESOLVED_FUNCTION_NAME,
} from "./security-definer-lint";

/**
 * The DB-free SECURITY DEFINER lint makes a
 * non-conforming definer function (no same-statement search_path pin, or no
 * same-file `REVOKE … FROM PUBLIC`) unmergeable. Runs under `pnpm test` —
 * the PR gate — with no database (ADR-0073 convention, ADR-0101 pattern).
 */

const dbPackageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Generated/vendored trees never worth descending into. */
const SKIPPED_DIRS = new Set(["node_modules", "dist", ".turbo"]);

function walk(dir: string, paths: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) walk(join(dir, entry.name), paths);
    } else if (entry.isFile() && entry.name.endsWith(".sql")) {
      paths.push(join(dir, entry.name));
    }
  }
  return paths;
}

function readSqlFiles(root: string): SqlFile[] {
  return walk(root)
    .sort()
    .map((file) => ({
      path: relative(root, file).split(sep).join("/"),
      content: readFileSync(file, "utf8"),
    }));
}

// Read during collection so filesystem latency stays outside each test's timeout.
const REAL_SQL_FILES = readSqlFiles(dbPackageRoot);
const REAL_SQL_PATHS = REAL_SQL_FILES.map((file) => file.path);

// A conforming definer function in the exact shape of migration 0007.
const CONFORMING_FUNCTION = `
CREATE FUNCTION "resolve_thing"("p_key" text)
RETURNS TABLE ("tenant_id" uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT t.tenant_id FROM public.things t WHERE t.key = p_key
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "resolve_thing"(text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "resolve_thing"(text) TO "matchwire_app";
`;

describe("lint over the real migration tree (the PR gate)", () => {
  it("checks every SQL file, including the entire journal and the BM25 index", () => {
    const { entries } = JSON.parse(
      readFileSync(join(dbPackageRoot, "drizzle", "meta", "_journal.json"), "utf8"),
    ) as { entries: { tag: string }[] };
    expect(entries.length).toBeGreaterThan(0);
    expect(REAL_SQL_PATHS).toEqual(
      [...entries.map(({ tag }) => `drizzle/${tag}.sql`), "paradedb/0001_bm25_index.sql"].sort(),
    );
    expect(findSecurityDefinerViolations(REAL_SQL_FILES)).toEqual([]);
    expect(REAL_SQL_PATHS).toContain("drizzle/0000_initial_schema.sql");
  });

  it("finds a forbidden function in a tree with just one migration", () => {
    const root = mkdtempSync(join(tmpdir(), "definer-"));
    try {
      mkdirSync(join(root, "drizzle"));
      const file = "drizzle/0000_initial.sql";
      writeFileSync(
        join(root, file),
        "CREATE FUNCTION unpinned() RETURNS void LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1 $$;",
      );
      expect(findSecurityDefinerViolations(readSqlFiles(root))).toEqual([
        { file, functionName: "unpinned", missing: "revoke_public" },
        { file, functionName: "unpinned", missing: "search_path" },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("findSecurityDefinerViolations (fixture-injected)", () => {
  it("reports a SECURITY DEFINER statement without a search_path pin", () => {
    const files: SqlFile[] = [
      {
        path: "drizzle/9999_rogue.sql",
        content: `
CREATE FUNCTION "rogue_resolver"("p_key" text) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER
AS $$ SELECT id FROM public.things $$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "rogue_resolver"(text) FROM PUBLIC;
`,
      },
    ];
    expect(findSecurityDefinerViolations(files)).toEqual([
      { file: "drizzle/9999_rogue.sql", functionName: "rogue_resolver", missing: "search_path" },
    ]);
  });

  it("reports a pinned function whose file lacks REVOKE … FROM PUBLIC", () => {
    const files: SqlFile[] = [
      {
        path: "drizzle/9999_rogue.sql",
        content: `
CREATE FUNCTION "rogue_resolver"("p_key" text) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = ''
AS $$ SELECT id FROM public.things $$;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "rogue_resolver"(text) TO "matchwire_app";
`,
      },
    ];
    expect(findSecurityDefinerViolations(files)).toEqual([
      { file: "drizzle/9999_rogue.sql", functionName: "rogue_resolver", missing: "revoke_public" },
    ]);
  });

  it("reports both violations for a fully non-conforming function", () => {
    const files: SqlFile[] = [
      {
        path: "drizzle/9999_rogue.sql",
        content: `CREATE FUNCTION naked_definer() RETURNS void
LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1 $$;`,
      },
    ];
    expect(findSecurityDefinerViolations(files)).toEqual([
      { file: "drizzle/9999_rogue.sql", functionName: "naked_definer", missing: "revoke_public" },
      { file: "drizzle/9999_rogue.sql", functionName: "naked_definer", missing: "search_path" },
    ]);
  });

  it("accepts a conforming function (the 0007 shape)", () => {
    expect(
      findSecurityDefinerViolations([
        { path: "drizzle/9999_ok.sql", content: CONFORMING_FUNCTION },
      ]),
    ).toEqual([]);
  });

  it("a REVOKE in a DIFFERENT file does not satisfy the same-file rule", () => {
    const files: SqlFile[] = [
      {
        path: "drizzle/9998_function.sql",
        content: `CREATE FUNCTION split_definer() RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$ SELECT 1 $$;`,
      },
      {
        path: "drizzle/9999_revoke.sql",
        content: `REVOKE ALL ON FUNCTION split_definer() FROM PUBLIC;`,
      },
    ];
    expect(findSecurityDefinerViolations(files)).toEqual([
      {
        file: "drizzle/9998_function.sql",
        functionName: "split_definer",
        missing: "revoke_public",
      },
    ]);
  });

  it("ignores plain (non-definer) functions — the 0002/0008 trigger shape", () => {
    const files: SqlFile[] = [
      {
        path: "drizzle/9999_trigger.sql",
        content: `
CREATE FUNCTION "forbid_mutation"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'append-only';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "t" BEFORE UPDATE ON "things" FOR EACH ROW EXECUTE FUNCTION "forbid_mutation"();
`,
      },
    ];
    expect(findSecurityDefinerViolations(files)).toEqual([]);
  });

  it("detects lowercase 'security definer' (case-insensitive)", () => {
    const files: SqlFile[] = [
      {
        path: "drizzle/9999_lower.sql",
        content: `create function sneaky() returns void
language sql security definer as $$ select 1 $$;`,
      },
    ];
    expect(findSecurityDefinerViolations(files)).toEqual([
      { file: "drizzle/9999_lower.sql", functionName: "sneaky", missing: "revoke_public" },
      { file: "drizzle/9999_lower.sql", functionName: "sneaky", missing: "search_path" },
    ]);
  });

  it("does not report SECURITY DEFINER inside a line comment (the 0007 line-28 shape)", () => {
    const files: SqlFile[] = [
      {
        path: "drizzle/9999_comment.sql",
        content: `
-- This bypass uses SECURITY DEFINER on purpose (see ADR-0073).
CREATE TABLE "things" ("id" uuid PRIMARY KEY);
`,
      },
    ];
    expect(findSecurityDefinerViolations(files)).toEqual([]);
  });

  it("matches REVOKE across quoting and schema-qualification differences", () => {
    const files: SqlFile[] = [
      {
        path: "drizzle/9999_quoted.sql",
        content: `
CREATE OR REPLACE FUNCTION public.mixed_style(text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = 'public' AS $$ SELECT 1 $$;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION "public"."mixed_style"(text) FROM PUBLIC;
`,
      },
    ];
    expect(findSecurityDefinerViolations(files)).toEqual([]);
  });

  it("fails closed on a definer statement whose function name cannot be extracted", () => {
    const files: SqlFile[] = [
      {
        path: "drizzle/9999_odd.sql",
        content: `DO $$ BEGIN EXECUTE 'CREATE ROLE x'; END $$; SECURITY DEFINER`,
      },
    ];
    expect(findSecurityDefinerViolations(files)).toEqual([
      {
        file: "drizzle/9999_odd.sql",
        functionName: UNRESOLVED_FUNCTION_NAME,
        missing: "revoke_public",
      },
      {
        file: "drizzle/9999_odd.sql",
        functionName: UNRESOLVED_FUNCTION_NAME,
        missing: "search_path",
      },
    ]);
  });
});
