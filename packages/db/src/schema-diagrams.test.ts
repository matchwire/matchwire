import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { qualifiedTableName } from "./schema-tables";
import { listViewpoints, OVERVIEW } from "./tbls-viewpoints";

/**
 * DB-free checks of the diagrams in `docs/db` (ADR-0166). The templates in
 * `packages/db/tbls` decide what a diagram shows, and a mistake there still
 * renders. The comparison with a fresh render runs in CI's db-int job.
 */

interface Table {
  name: string;
  columns: { name: string; type: string }[];
  constraints?: { type: string; columns: string[]; referenced_table?: string }[];
}

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (...path: string[]) => readFileSync(join(repoRoot, ...path), "utf8");
const { tables } = JSON.parse(read("docs", "db", "schema.json")) as { tables: Table[] };
const templates = ["schema", "table"].map((name) =>
  read("packages", "db", "tbls", `${name}.mermaid.tmpl`),
);

const foreignKeys = (table: Table) =>
  (table.constraints ?? []).filter((constraint) => constraint.type === "FOREIGN KEY");

/** Every copy of the lines from `start` through `end`. */
function copies(start: string, end: string): string[] {
  return templates.flatMap((text) =>
    text
      .split(start)
      .slice(1)
      .map((rest) => rest.slice(0, rest.indexOf(end))),
  );
}

/** What the templates write in place of one table when another column of the row decides it. */
const NOT_ONE_TABLE = ["jobs_or_persons", "jobs_or_agreements", "by_subject_kind"];

/** Columns that hold a UUID and name no other table in their box. */
const NOT_A_REFERENCE: Record<string, string> = {
  "job_external_publication_changes.credential_id":
    "the API credential or the OAuth access token that made the change",
  "persons.subject_token": "the person's own token, which the other tables refer to",
};

const bare = (name: string) => qualifiedTableName(name.replaceAll('"', ""));
const tableNames = new Set(tables.map((table) => bare(table.name)));

/** Every rendered diagram: the tables it is about, its boxes and its lines. */
const diagrams = [
  ...listViewpoints(read(".tbls.yml")).map(({ id, tables: seated }) => ({
    page: `viewpoint-${id}`,
    seated,
  })),
  ...tables.map((table) => ({ page: table.name, seated: [bare(table.name)] })),
].map(({ page, seated }) => {
  const source = read("docs", "db", `${page}.md`).match(/```mermaid\n(.*?)```/s)?.[1] ?? "";
  const boxes = new Map(
    [...source.matchAll(/^"([^"]+)" \{\n(.*?)^\}/gms)].map((match) => [
      match[1] as string,
      (match[2] as string)
        .split("\n")
        .filter(Boolean)
        .map((row) => row.trim().split(" ")),
    ]),
  );
  const lines = (stroke: string) =>
    [...source.matchAll(/^"([^"]+)" \S\S(--|\.\.)\S\S "([^"]+)"/gm)]
      .filter((match) => match[2] === stroke)
      .map((match) => [match[1], match[3]].sort().join(" "))
      .sort();
  return { page, seated, boxes, solid: lines("--"), dotted: lines("..") };
});

describe("the diagram templates", () => {
  it("repeat the same definitions, which tbls cannot share", () => {
    for (const [start, end, count] of [
      ['{{- define "name" }}', "{{ end -}}", 2],
      ['{{- define "box" }}', "}{{ end -}}", 2],
      ['{{- $fk := "" }}', "{{- if eq $to $t.Name }}", 3],
    ] as const) {
      const found = copies(start, end);
      expect(found, start).toHaveLength(count);
      expect(new Set(found).size, start).toBe(1);
    }
  });

  it("name only tables that exist", () => {
    const unknown = templates
      .flatMap((text) => [...text.matchAll(/"((?:public|restricted)\.[a-z_]+)"/g)])
      .map((match) => bare(match[1] as string))
      .filter((name) => !tableNames.has(name) && !NOT_ONE_TABLE.includes(name));
    expect(unknown).toEqual([]);
  });
});

describe("the rendered diagrams", () => {
  it("have a box for every table they are about", () => {
    for (const { page, seated, boxes } of diagrams) {
      expect([...boxes.keys()], page).toEqual(expect.arrayContaining(seated));
    }
  });

  it("name the target of every foreign key in the box of its table", () => {
    const missing = diagrams.flatMap(({ page, boxes }) =>
      tables.flatMap((table) => {
        const rows = boxes.get(bare(table.name));
        if (!rows) return [];
        return foreignKeys(table)
          .filter(
            (key) =>
              !rows.some(
                (row) =>
                  key.columns.includes(row[0] ?? "") &&
                  row[1] === bare(key.referenced_table ?? "") &&
                  row.at(-1) === "FK",
              ),
          )
          .map((key) => `${page}: ${table.name} (${key.columns.join(", ")})`);
      }),
    );
    expect(missing).toEqual([]);
  });

  it("name the target of every other UUID column, unless it is listed as no reference", () => {
    const unnamed = tables.flatMap((table) => {
      const rows = diagrams.find(({ page }) => page === table.name)?.boxes.get(bare(table.name));
      const enforced = new Set(foreignKeys(table).flatMap((key) => key.columns));
      return table.columns
        .filter(({ name, type }) => type === "uuid" && name !== "id" && !enforced.has(name))
        .filter(({ name }) => {
          const target = rows?.find((row) => row[0] === name)?.[1] ?? "";
          return !tableNames.has(target) && !NOT_ONE_TABLE.includes(target);
        })
        .map(({ name }) => `${bare(table.name)}.${name}`);
    });
    expect(unnamed.sort()).toEqual(Object.keys(NOT_A_REFERENCE).sort());
  });

  it("draw a solid line for every foreign key between two of their tables, and no other", () => {
    for (const { page, seated, solid } of diagrams) {
      const ends = tables.flatMap((table) =>
        foreignKeys(table).map((key) => [bare(table.name), bare(key.referenced_table ?? "")]),
      );
      // A table's own page also draws the tables around it.
      const within = page.startsWith("viewpoint-")
        ? ends.filter((pair) => pair.every((name) => seated.includes(name)))
        : ends.filter((pair) => pair.some((name) => seated.includes(name)));
      expect(solid, page).toEqual(within.map((pair) => pair.sort().join(" ")).sort());
    }
  });

  it("draw a dotted line for every other reference between two tables of a subject", () => {
    for (const { page, boxes, dotted } of diagrams) {
      if (!page.startsWith("viewpoint-") || page === `viewpoint-${OVERVIEW}`) continue;
      const references = [...boxes].flatMap(([name, rows]) =>
        rows
          .filter((row) => row.at(-1) !== "FK")
          .flatMap((row) => (row[1] === "jobs_or_persons" ? ["jobs", "persons"] : [row[1] ?? ""]))
          .filter((target) => boxes.has(target))
          .map((target) => [name, target].sort().join(" ")),
      );
      expect(dotted, page).toEqual(references.sort());
    }
  });
});
