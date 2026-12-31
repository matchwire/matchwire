import { is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import * as schema from "./schema";

/**
 * Schema-table inventory + SQL identifier matching, shared by the DB-free
 * coverage sweeps (erasure, choke-write, capture-partition): every sweep
 * derives its table universe from `src/schema.ts` instead of hand-kept lists.
 */

/**
 * The ONE table-name form every registry in this package keys on (ADR-0225):
 * a `public` table is its bare name, any other schema is `schema.table`.
 * Accepts every spelling the callers hold — a bare name, a name with its
 * schema alongside, or an already-qualified `schema.table` — and folds them
 * onto the same string, so a registry key is well-formed exactly when
 * `qualifiedTableName(key) === key`. A qualified name whose schema
 * contradicts the `schema` argument is a caller bug, refused rather than
 * silently resolved one way.
 */
export function qualifiedTableName(name: string, schema?: string): string {
  const dot = name.indexOf(".");
  const isBareName = dot === -1;
  const schemaName = isBareName ? schema : name.slice(0, dot);
  const tableName = isBareName ? name : name.slice(dot + 1);
  const hasContradictingSchema = dot !== -1 && schema !== undefined && schema !== schemaName;
  if (hasContradictingSchema) {
    throw new RangeError(`table name ${name} names schema ${schemaName}, not ${schema}`);
  }
  return schemaName === undefined || schemaName === "public"
    ? tableName
    : `${schemaName}.${tableName}`;
}

/**
 * Every application table exported from `src/schema.ts`, in the
 * {@link qualifiedTableName} form (bare name = `public`).
 */
export function listSchemaTables(): string[] {
  const tables: string[] = [];
  for (const value of Object.values(schema)) {
    if (is(value, PgTable)) {
      const config = getTableConfig(value);
      tables.push(qualifiedTableName(config.name, config.schema));
    }
  }
  return tables.sort();
}
