import { join } from "node:path";
import { is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import * as schema from "../schema";
import { qualifiedTableName } from "../schema-tables";
import {
  collectSchemaComments,
  commentSql,
  extractSchemaComments,
  type SchemaComment,
} from "./schema-comments";

/**
 * DB-free coverage of what the schema module's prose becomes (ADR-0166): which
 * comment belongs to which declaration, and the SQL that carries it. Applying
 * it needs a real Postgres and runs in CI's db-int job, not here — but
 * the last suite below cross-checks the names this reader produces against the
 * tables drizzle actually builds, so a rename cannot quietly orphan a comment
 * and wait for that slower lane to notice.
 */

const MODULE = `
const timestamps = {
  /** When the row was written. */
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
};

const captureColumns = {
  ...timestamps,
  /** How the event entered the system. */
  provenance: text("provenance").notNull(),
};

export const restrictedSchema = pgSchema("restricted");

// ---------------------------------------------------------------------------
// Section banner: titles the region of the file, not the table under it.
// ---------------------------------------------------------------------------

/**
 * An employer organization.
 *
 * A second paragraph, wrapped
 * across two source lines.
 */
export const organizations = pgTable(
  "organizations",
  {
    id: uuid("id").primaryKey(), // a trailing note about the line it sits on
    name: text("name").notNull(),
    // Organization policy: staff sign-ins must have TOTP
    // registered before company surfaces open.
    requireStaffTwoFactor: boolean("require_staff_two_factor").notNull().default("open"),
    /** \`open\` | \`closed\` — Zod-gated at the choke points. */
    status: text("status").notNull(),
    /**
     * A column documented in two paragraphs.
     *
     * The break is the author's, so it survives.
     */
    note: text("note"),
    // biome-ignore lint/suspicious/noExplicitAny: a directive, not documentation
    slug: text("slug"),
    ...captureColumns,
    /** Redeclared after the spread — this prose wins. */
    provenance: text("provenance").notNull(),
  },
  (table) => [unique("organizations_name_unique").on(table.name)],
);

// ---------------------------------------------------------------------------
// Protected-attribute compartment.
// ---------------------------------------------------------------------------

export const protectedAttributes = restrictedSchema.table("protected_attributes", {
  id: uuid("id").primaryKey(),
});
`;

const comments = collectSchemaComments(MODULE);

function textOf(table: string, column?: string): string | undefined {
  return comments.find((comment) => comment.table === table && comment.column === column)?.text;
}

describe("collectSchemaComments", () => {
  it("takes the table's TSDoc, keeping its paragraphs and unwrapping the source's line width", () => {
    expect(textOf("organizations")).toBe(
      "An employer organization.\n\nA second paragraph, wrapped across two source lines.",
    );
  });

  it("takes a column's line comments too — the module documents in both styles", () => {
    expect(textOf("organizations", "require_staff_two_factor")).toBe(
      "Organization policy: staff sign-ins must have TOTP registered before company surfaces open.",
    );
  });

  it("reads the column's SQL name from the builder, not from a chained `.default()`", () => {
    expect(comments.map((comment) => comment.column)).toContain("require_staff_two_factor");
    expect(comments.map((comment) => comment.column)).not.toContain("open");
  });

  it("leaves a section banner on the file, not on the declaration below it", () => {
    expect(textOf("protected_attributes")).toBeUndefined();
    expect(textOf("organizations")).not.toContain("Section banner");
  });

  it("does not read a trailing comment as documentation of the next column", () => {
    expect(textOf("organizations", "name")).toBeUndefined();
  });

  it("drops tool directives, which are addressed to a linter", () => {
    expect(textOf("organizations", "slug")).toBeUndefined();
  });

  it("documents spread-in columns on every table that takes them, however nested", () => {
    expect(textOf("organizations", "created_at")).toBe("When the row was written.");
  });

  it("lets a column redeclared after a spread win with its own prose", () => {
    expect(textOf("organizations", "provenance")).toBe(
      "Redeclared after the spread — this prose wins.",
    );
  });

  it("addresses a table declared on a pgSchema through that schema, not public", () => {
    const compartment = collectSchemaComments(
      `export const restrictedSchema = pgSchema("restricted");\n\n/** Protected attributes. */\nexport const protectedAttributes = restrictedSchema.table("protected_attributes", {\n  /** The person it describes. */\n  personId: uuid("person_id").notNull(),\n});`,
    );
    expect(compartment).toEqual([
      { schema: "restricted", table: "protected_attributes", text: "Protected attributes." },
      {
        schema: "restricted",
        table: "protected_attributes",
        column: "person_id",
        text: "The person it describes.",
      },
    ]);
  });

  it("keeps a column's paragraph break — tbls renders it as `<br />` inside the cell", () => {
    expect(textOf("organizations", "note")).toBe(
      "A column documented in two paragraphs.\n\nThe break is the author's, so it survives.",
    );
  });

  it("replaces the pipes tbls would read as cell boundaries in its table index", () => {
    expect(textOf("organizations", "status")).toBe(
      "`open` / `closed` — Zod-gated at the choke points.",
    );
  });

  it("refuses to drop documentation it cannot address", () => {
    expect(() =>
      collectSchemaComments(
        `export const t = pgTable("t", {\n  /** Documented. */\n  mystery: someHelper(),\n});`,
      ),
    ).toThrow(/cannot read the SQL name of documented column `mystery`/);
  });
});

describe("commentSql", () => {
  const target: SchemaComment = { schema: "public", table: "persons", text: "A person's row." };

  it("quotes the identifiers and the prose, apostrophes and all", () => {
    expect(commentSql(target)).toBe(`COMMENT ON TABLE "public"."persons" IS 'A person''s row.'`);
  });

  it("addresses a column through its own table", () => {
    expect(commentSql({ ...target, column: "subject_token", text: "The handle." })).toBe(
      `COMMENT ON COLUMN "public"."persons"."subject_token" IS 'The handle.'`,
    );
  });
});

describe("the schema module this package owns", () => {
  const declared = new Map<string, Set<string>>();
  for (const value of Object.values(schema)) {
    if (!is(value, PgTable)) continue;
    const config = getTableConfig(value);
    const name = qualifiedTableName(config.name, config.schema);
    declared.set(name, new Set(config.columns.map((column) => column.name)));
  }
  const found = extractSchemaComments(join(import.meta.dirname, "..", "schema.ts"));

  it("names only tables and columns drizzle builds, so no comment outlives its column", () => {
    for (const comment of found) {
      const columns = declared.get(qualifiedTableName(comment.table, comment.schema));
      expect(columns, `no such table: ${comment.table}`).toBeDefined();
      if (comment.column !== undefined) {
        expect(columns?.has(comment.column), `no such column: ${commentSql(comment)}`).toBe(true);
      }
    }
  });

  it("documents every table it builds — the set of table comments IS the set of declared tables", () => {
    // Identity, not a ratio: a new table without a TSDoc fails here by name,
    // the way the erasure and capture classification gates fail. Columns keep
    // their looser posture — prose where it earns its place.
    const documented = found
      .filter((comment) => comment.column === undefined)
      .map((comment) => qualifiedTableName(comment.table, comment.schema));
    expect(new Set(documented)).toEqual(new Set(declared.keys()));
  });
});
