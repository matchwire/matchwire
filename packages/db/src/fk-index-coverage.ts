import { is } from "drizzle-orm";
import { getTableConfig, IndexedColumn, PgTable } from "drizzle-orm/pg-core";
import * as schema from "./schema";
import { listSchemaTables, qualifiedTableName } from "./schema-tables";

const EXPRESSION_COLUMN = "<expression>";

/**
 * DB-free index coverage — the two mechanical halves of the FK-index
 * convention in `schema.ts`'s header (ADR-0092's coverage-gate pattern, run
 * under `pnpm test` with no database):
 *
 * - {@link findDeletePathFkIndexGaps}: every FK column to `persons` / `jobs`
 *   on a table in {@link DELETE_PATH_GROWTH_TABLES} is led by a NON-partial
 *   index, so a person's erasure and a job's deletion CASCADE through the
 *   table without a sequential scan — a partial index holds only the rows its
 *   predicate admits, so it leads nothing for the rows outside it. The FK
 *   columns are enumerated by the walk, never listed.
 * - {@link findStrictPrefixIndexes}: no single-column btree index is a strict
 *   prefix of a non-partial wider index on the same table; the test holds the
 *   result to the declared residue.
 *
 * What stays a judgement: WHICH tables grow person × job. The set is declared,
 * the walk only reads it — a person × organization table (bounded by staff
 * operations) or an attribution column (`decided_by`, `released_by`) is served
 * by its organization-led composite and is not here on purpose.
 */

/**
 * Tables whose row count grows as person × job (× a third axis): the ones a
 * person's erasure (`erasePerson`, FK ON DELETE CASCADE to `persons`) or a
 * job's deletion walks by the FK column. Every member's `persons` / `jobs`
 * FK columns carry a leading non-partial index.
 */
export const DELETE_PATH_GROWTH_TABLES = [
  "match_rankings",
  "candidate_job_assessments",
  "job_fit_reports",
  "evaluation_requests",
  "evaluation_request_items",
  "candidacy_decision_records",
  "sms_spend_ledger",
  "sms_code_sends",
] as const;

/** The parents whose deletion paths the convention protects. */
const DELETE_PATH_PARENTS = ["persons", "jobs"] as const;

/** One index-like structure (index, UNIQUE constraint or primary key) of a table. */
interface IndexShape {
  name: string;
  /** Ordered column names; an expression column reads as `<expression>`. */
  columns: string[];
  unique: boolean;
  /** Carries a WHERE predicate (a partial index). */
  partial: boolean;
  method: string;
}

/** One table's index-relevant shape, as the walks see it. */
export interface TableShape {
  table: string;
  /** Declared `index(...)` / `uniqueIndex(...)` entries. */
  indexes: IndexShape[];
  /** Every structure Postgres backs with a btree: indexes, UNIQUE constraints and the primary key. */
  allShapes: IndexShape[];
  /** `column -> parent table` for every FK column, one row per column. */
  foreignKeyColumns: Array<{ column: string; parent: string }>;
}

/** A column's SQL name; a column drizzle has not named is a schema bug, refused loudly. */
function columnName(column: { name?: string }): string {
  if (column.name === undefined) throw new Error("index column without a name");
  return column.name;
}

export function tableShape(table: PgTable): TableShape {
  const config = getTableConfig(table);
  const indexes: IndexShape[] = config.indexes.map((index) => ({
    name: index.config.name ?? "<unnamed>",
    columns: index.config.columns.map((column) =>
      is(column, IndexedColumn) ? columnName(column) : EXPRESSION_COLUMN,
    ),
    unique: index.config.unique,
    partial: index.config.where !== undefined,
    method: index.config.method ?? "btree",
  }));
  const constraints: IndexShape[] = [
    ...config.uniqueConstraints.map((constraint) => ({
      name: constraint.getName() ?? "<unnamed>",
      columns: constraint.columns.map(columnName),
      unique: true,
      partial: false,
      method: "btree",
    })),
    ...config.primaryKeys.map((key) => ({
      name: key.getName(),
      columns: key.columns.map(columnName),
      unique: true,
      partial: false,
      method: "btree",
    })),
  ];
  const foreignKeyColumns = config.foreignKeys.flatMap((foreignKey) => {
    const reference = foreignKey.reference();
    const parentConfig = getTableConfig(reference.foreignTable);
    const parent = qualifiedTableName(parentConfig.name, parentConfig.schema);
    return reference.columns.map((column) => ({ column: columnName(column), parent }));
  });
  return {
    table: qualifiedTableName(config.name, config.schema),
    indexes,
    allShapes: [...indexes, ...constraints],
    foreignKeyColumns,
  };
}

/** Every table exported from `src/schema.ts`, in walk order. */
export function listSchemaTableShapes(): TableShape[] {
  const shapes: TableShape[] = [];
  for (const value of Object.values(schema)) {
    if (is(value, PgTable)) shapes.push(tableShape(value));
  }
  return shapes.sort((a, b) => a.table.localeCompare(b.table));
}

/** Members of the growth set that name no table in `src/schema.ts` (a spelling pin). */
export function findUnknownGrowthTables(
  growthTables: readonly string[] = DELETE_PATH_GROWTH_TABLES,
  schemaTables: readonly string[] = listSchemaTables(),
): string[] {
  const known = new Set(schemaTables);
  return growthTables.filter((table) => !known.has(table));
}

/**
 * The `persons` / `jobs` FK columns of the growth set, as `table.column`
 * — the walk's enumeration, exposed so a test can pin the set it covered.
 */
export function listDeletePathFkColumns(
  growthTables: readonly string[] = DELETE_PATH_GROWTH_TABLES,
  shapes: readonly TableShape[] = listSchemaTableShapes(),
): string[] {
  const growth = new Set(growthTables);
  const parents = new Set<string>(DELETE_PATH_PARENTS);
  return shapes
    .filter((shape) => growth.has(shape.table))
    .flatMap((shape) =>
      shape.foreignKeyColumns
        .filter(({ parent }) => parents.has(parent))
        .map(({ column }) => `${shape.table}.${column}`),
    )
    .sort();
}

/**
 * Growth-set FK columns to `persons` / `jobs` that no NON-partial index-like
 * structure leads with. A partial index does not count: the CASCADE walks every
 * row of the child table, and the rows the predicate excludes are not in it.
 */
export function findDeletePathFkIndexGaps(
  growthTables: readonly string[] = DELETE_PATH_GROWTH_TABLES,
  shapes: readonly TableShape[] = listSchemaTableShapes(),
): string[] {
  const byTable = new Map(shapes.map((shape) => [shape.table, shape]));
  return listDeletePathFkColumns(growthTables, shapes).filter((key) => {
    const dot = key.lastIndexOf(".");
    const shape = byTable.get(key.slice(0, dot));
    const column = key.slice(dot + 1);
    return !shape?.allShapes.some((index) => !index.partial && index.columns[0] === column);
  });
}

/**
 * Single-column, non-unique, non-partial btree indexes whose column leads a
 * wider NON-partial btree structure on the same table — the strict-prefix
 * class the convention does not carry. A single-column index whose every
 * wider sibling is partial is not in the class (the partial holds only the
 * rows its predicate admits).
 */
export function findStrictPrefixIndexes(
  shapes: readonly TableShape[] = listSchemaTableShapes(),
): string[] {
  const names: string[] = [];
  for (const shape of shapes) {
    for (const index of shape.indexes) {
      if (index.columns.length !== 1 || index.unique || index.partial || index.method !== "btree") {
        continue;
      }
      const [column] = index.columns;
      if (column === EXPRESSION_COLUMN) continue;
      const wider = shape.allShapes.filter(
        (other) =>
          other.columns.length > 1 && other.method === "btree" && other.columns[0] === column,
      );
      if (wider.length > 0 && wider.some((other) => !other.partial)) names.push(index.name);
    }
  }
  return names.sort();
}
