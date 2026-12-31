import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  formatPgError,
  type JournalEntry,
  latestAppliedTag,
  locateStatement,
  pendingEntries,
  readJournal,
} from "./migrate";

/**
 * DB-free contract of the migrate script: the pure decisions its report is
 * built from, and the wiring that keeps it the deploy path's migrator — the
 * package script points at it, it imports nothing that needs a workspace
 * build, and drizzle-kit's generator writes the journal it reads.
 */

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(here, "..", "..");

function entry(tag: string, when: number, statements: string[]): JournalEntry {
  return { tag, when, hash: `hash-${tag}`, statements };
}

const journal = [
  entry("0001_first", 1_000, ["CREATE TABLE a (id int)"]),
  entry("0002_second", 2_000, ["CREATE TABLE b (id int)", "\nALTER TABLE b ADD COLUMN x int"]),
  entry("0003_third", 3_000, ["SELECT 1"]),
];

describe("pendingEntries", () => {
  it("applies the whole journal to a database with no bookkeeping row", () => {
    expect(pendingEntries(journal, undefined).map((e) => e.tag)).toEqual([
      "0001_first",
      "0002_second",
      "0003_third",
    ]);
  });

  it("selects by the migrator's predicate: `when` strictly past the latest created_at", () => {
    const latest = { hash: "hash-0001_first", created_at: "1000" };
    expect(pendingEntries(journal, latest).map((e) => e.tag)).toEqual([
      "0002_second",
      "0003_third",
    ]);
  });

  it("is empty when the latest row is the journal's last entry", () => {
    expect(pendingEntries(journal, { hash: "hash-0003_third", created_at: 3_000 })).toEqual([]);
  });
});

describe("latestAppliedTag", () => {
  it("is (none) before the first migration", () => {
    expect(latestAppliedTag(undefined, journal)).toBe("(none)");
  });

  it("names the entry whose file hash the row stores", () => {
    expect(latestAppliedTag({ hash: "hash-0002_second", created_at: "2000" }, journal)).toBe(
      "0002_second",
    );
  });

  it("names the entry whose `when` the row's created_at is when the file changed after it was applied", () => {
    expect(
      latestAppliedTag({ hash: "0123456789abcdef0123456789abcdef", created_at: "2000" }, journal),
    ).toBe("0002_second (file changed since it was applied)");
  });

  it("says when neither the row's hash nor its created_at is in the journal, with the row's own facts", () => {
    const described = latestAppliedTag(
      { hash: "0123456789abcdef0123456789abcdef", created_at: "2500" },
      journal,
    );
    expect(described).toContain("hash not in journal");
    expect(described).toContain("created_at=2500");
    expect(described).toContain("hash=0123456789ab");
  });
});

describe("locateStatement", () => {
  it("returns the tag and the 1-based position out of the entry's statement count", () => {
    expect(locateStatement("\nALTER TABLE b ADD COLUMN x int", journal)).toEqual({
      tag: "0002_second",
      index: 2,
      count: 2,
    });
  });

  it("matches byte for byte — a trimmed copy of a statement is not it", () => {
    expect(locateStatement("ALTER TABLE b ADD COLUMN x int", journal)).toBeUndefined();
  });

  it("is undefined for the migrator's own statements", () => {
    expect(
      locateStatement(
        'insert into "drizzle"."__drizzle_migrations" ("hash", "created_at") values($1, $2)',
        journal,
      ),
    ).toBeUndefined();
  });
});

describe("formatPgError", () => {
  it("lists the fields a DatabaseError carries and omits the empty ones", () => {
    const cause = Object.assign(new Error('relation "nope" does not exist'), {
      code: "42P01",
      detail: undefined,
      hint: "",
      position: "13",
      where: null,
      schema: undefined,
      table: undefined,
      column: undefined,
      constraint: undefined,
    });
    expect(formatPgError(cause)).toEqual([
      "code=42P01",
      'message=relation "nope" does not exist',
      "position=13",
    ]);
  });

  it("describes a cause that carries none of the fields instead of printing nothing", () => {
    expect(formatPgError(new TypeError("socket hang up"))).toEqual(["message=socket hang up"]);
    expect(formatPgError("plain")).toEqual(["cause=plain"]);
  });
});

it("names each shipped migration with a four-digit prefix and a description free of issue numbers", () => {
  for (const { tag } of readJournal(join(packageRoot, "drizzle"))) {
    expect(tag).toMatch(/^\d{4}_[a-z][a-z0-9]*(?:[_-][a-z0-9]+)*$/i);
    expect(tag).not.toMatch(/mw[-_]?\d/i);
  }
});

describe("readJournal", () => {
  let folder: string;
  beforeAll(() => {
    folder = mkdtempSync(join(tmpdir(), "mw-migrate-journal-"));
    mkdirSync(join(folder, "meta"));
    writeFileSync(
      join(folder, "meta", "_journal.json"),
      JSON.stringify({
        version: "7",
        dialect: "postgresql",
        entries: [
          { idx: 0, version: "7", when: 10, tag: "0000_a", breakpoints: true },
          { idx: 1, version: "7", when: 20, tag: "0001_b", breakpoints: true },
        ],
      }),
    );
    writeFileSync(join(folder, "0000_a.sql"), "CREATE TABLE a (id int);");
    writeFileSync(
      join(folder, "0001_b.sql"),
      "CREATE TABLE b (id int);\n--> statement-breakpoint\nALTER TABLE b ADD COLUMN x int;\n",
    );
  });
  afterAll(() => {
    rmSync(folder, { recursive: true, force: true });
  });

  it("reads tags in journal order, hashes each whole file and splits on the breakpoint", () => {
    const entries = readJournal(folder);
    expect(entries.map((e) => [e.tag, e.when])).toEqual([
      ["0000_a", 10],
      ["0001_b", 20],
    ]);
    const text = readFileSync(join(folder, "0001_b.sql"), "utf8");
    expect(entries[1]?.hash).toBe(createHash("sha256").update(text).digest("hex"));
    expect(entries[1]?.statements).toEqual([
      "CREATE TABLE b (id int);\n",
      "\nALTER TABLE b ADD COLUMN x int;\n",
    ]);
  });
});

describe("the deploy path's migrator is this script", () => {
  it("is what the package's db:migrate runs, through tsx like its siblings", () => {
    const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(manifest.scripts["db:migrate"]).toBe(
      "tsx --env-file-if-exists=../../.env src/scripts/migrate.ts",
    );
  });

  it("can run with its local helper before any workspace build", () => {
    function imports(path: string): string[] {
      const source = ts.createSourceFile(
        path,
        readFileSync(path, "utf8"),
        ts.ScriptTarget.Latest,
        true,
      );
      return source.statements
        .filter(ts.isImportDeclaration)
        .map((declaration) => (declaration.moduleSpecifier as ts.StringLiteral).text);
    }
    const helper = "../migration-compatibility";
    const specifiers = imports(join(here, "migrate.ts"));
    expect(specifiers).toContain(helper);
    expect(specifiers).toContain("pg");
    expect(specifiers).toContain("drizzle-orm/node-postgres/migrator");
    const outside = [
      ...specifiers.filter((name) => name !== helper),
      ...imports(join(here, `${helper}.ts`)),
    ].filter(
      (specifier) =>
        !specifier.startsWith("node:") &&
        specifier !== "drizzle-orm" &&
        !specifier.startsWith("drizzle-orm/") &&
        specifier !== "zod" &&
        specifier !== "pg",
    );
    expect(outside).toEqual([]);
  });

  it("shares the journal folder and the default bookkeeping with drizzle-kit generate", () => {
    const path = join(packageRoot, "drizzle.config.ts");
    const source = ts.createSourceFile(
      path,
      readFileSync(path, "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    const properties = new Map<string, string>();
    const visit = (node: ts.Node): void => {
      if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name)) {
        properties.set(node.name.text, node.initializer.getText(source));
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(properties.get("out")).toBe('"./drizzle"');
    expect(properties.has("migrations")).toBe(false);
  });
});
