import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";

const initialTag = "0000_initial_schema";
const metadata = "_compatibility.json";
const digest = z
  .string()
  .max(64)
  .regex(/^[0-9a-f]{64}$/);
const identifier = z
  .string()
  .max(63)
  .regex(/^[a-zA-Z_][a-zA-Z0-9_$]*$/);
const qualified = z
  .string()
  .max(127)
  .refine((name) => {
    const parts = name.split(".");
    return parts.length === 2 && parts.every((part) => identifier.safeParse(part).success);
  });

const proofSchema = z.strictObject({
  version: z.literal(1),
  previousRelease: z
    .string()
    .max(64)
    .regex(/^v\d+\.\d+\.\d+$/),
  count: z.int().positive(),
  digests: z.array(digest).min(1),
  additionalHistories: z.array(z.strictObject({ count: z.int().positive(), digest })).optional(),
  ownedSchemas: z.array(identifier),
  entries: z
    .array(
      z.strictObject({
        when: z.int().positive(),
        hash: digest,
        relations: z
          .array(
            z.strictObject({
              name: qualified,
              kind: z.enum(["r", "p", "v", "m"]),
              columns: z.array(identifier).min(1),
              defaultPartition: qualified.optional(),
              retiredColumns: z.array(identifier).optional(),
            }),
          )
          .min(1),
        retired: z.array(qualified),
      }),
    )
    .min(1),
});
type Proof = z.infer<typeof proofSchema>;

export function validateProof(raw: unknown, through: number): Proof {
  const result = proofSchema.safeParse(raw);
  if (
    !result.success ||
    result.data.entries.at(-1)?.when !== through ||
    result.data.entries.some((entry, i, all) => entry.when <= (all[i - 1]?.when ?? 0))
  ) {
    throw new Error("Invalid migration compatibility metadata or journal target");
  }
  return result.data;
}

/** The marker and file must travel together. Ordinary journals never need a proof. */
export function readProof(
  folder: string,
  entries: readonly { tag: string; when: number; hash?: string }[],
) {
  const meta = join(folder, "meta");
  if (!entries.some(({ tag }) => tag === initialTag) && !readdirSync(meta).includes(metadata))
    return;
  const last = entries.at(-1);
  if (!last || entries[0]?.tag !== initialTag) throw new Error("Missing initial migration tag");
  const proof = validateProof(JSON.parse(readFileSync(join(meta, metadata), "utf8")), last.when);
  if (
    entries.length !== proof.entries.length ||
    entries.some(({ tag, when, hash }, i) => {
      if (!/^[\w-]+$/.test(tag) || (i > 0 && tag === initialTag)) return true;
      const actual =
        hash ??
        createHash("sha256")
          .update(readFileSync(join(folder, `${tag}.sql`)))
          .digest("hex");
      return when !== proof.entries[i]?.when || actual !== proof.entries[i]?.hash;
    })
  )
    throw new Error("Migration compatibility metadata does not match the shipped SQL");
  return proof;
}

const receipt = z.strictObject({
  created_at: z
    .string()
    .max(16)
    .regex(/^[1-9]\d*$/),
  hash: digest,
});

/** Preserve receipt order and the database's exact timestamp strings. */
export function migrationHistoryDigest(
  rows: readonly { created_at: string | null; hash: string }[],
) {
  const pairs = rows.map(({ created_at, hash }) => [created_at, hash]);
  return createHash("sha256").update(JSON.stringify(pairs)).digest("hex");
}

/** Number of this build's entries proved. Serial IDs can have gaps after rollback. */
export function verifiedPrefix(proof: Proof, rows: unknown[]): number {
  const invalid = new Error(
    `Unknown or incomplete migration history. Request review against ${proof.previousRelease} before attempting recovery.`,
  );
  const result = z.array(receipt).safeParse(rows);
  if (!result.success) throw invalid;
  const receipts = result.data;
  let previous = 0;
  for (const row of receipts) {
    const time = Number(row.created_at);
    if (!Number.isSafeInteger(time) || time <= previous) throw invalid;
    previous = time;
  }
  if (!receipts.length) return 0;
  let start = 0;
  if (
    receipts[0]?.created_at !== String(proof.entries[0]?.when) ||
    receipts[0]?.hash !== proof.entries[0]?.hash
  ) {
    // Some releases inserted temporary backfills. The final legacy timestamp
    // anchors the full prefix even when a later build has appended receipts.
    start = receipts.findIndex((row) => row.created_at === String(proof.entries[0]?.when)) + 1;
    if (!start) throw invalid;
    const digest = migrationHistoryDigest(receipts.slice(0, start));
    if (
      !(start === proof.count && proof.digests.includes(digest)) &&
      !proof.additionalHistories?.some(
        (history) => history.count === start && history.digest === digest,
      )
    )
      throw invalid;
  }
  let applied = start ? 1 : 0;
  for (const row of receipts.slice(start)) {
    const expected = proof.entries[applied];
    if (!expected) break; // A newer build already applied our entire prefix.
    if (String(expected.when) !== row.created_at || expected.hash !== row.hash) throw invalid;
    applied++;
  }
  return applied;
}

/** Inspect only declared names, so an extension or another journal can share this database. */
export async function inspectMigrations(
  db: Pick<NodePgDatabase, "execute">,
  table: string,
  proof: Proof,
) {
  const [schema, name] = qualified.parse(table).split(".");
  if (!schema || !name) throw new Error("Invalid migration table");
  const ledger = await db.execute(
    sql`SELECT relkind FROM pg_catalog.pg_class WHERE oid = to_regclass(${`"${schema}"."${name}"`})`,
  );
  if (ledger.rows.length && ledger.rows[0]?.relkind !== "r")
    throw new Error("Invalid migration ledger");
  const rows = !ledger.rows.length
    ? []
    : (
        await db.execute(sql`
    SELECT created_at::text, hash FROM ${sql.identifier(schema)}.${sql.identifier(name)} ORDER BY id
  `)
      ).rows;
  const applied = verifiedPrefix(proof, rows);
  const version = proof.entries[applied - 1];
  const names = proof.entries.flatMap((e) => [
    ...e.relations.flatMap((r) => (r.defaultPartition ? [r.name, r.defaultPartition] : [r.name])),
    ...e.retired,
  ]);
  const catalog = await db.execute<{
    name: string;
    kind: string;
    columns: string[];
    default_partition: string | null;
  }>(sql`
    SELECT n.nspname || '.' || c.relname AS name, c.relkind AS kind,
      ARRAY(SELECT a.attname::text FROM pg_catalog.pg_attribute a
        WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS columns,
      dn.nspname || '.' || d.relname AS default_partition
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_catalog.pg_partitioned_table p ON p.partrelid = c.oid
    LEFT JOIN pg_catalog.pg_class d ON d.oid = p.partdefid AND d.relkind = 'r' AND d.relispartition
    LEFT JOIN pg_catalog.pg_namespace dn ON dn.oid = d.relnamespace
    WHERE (n.nspname || '.' || c.relname) = ANY(${sql.param(names)}::text[])
    UNION ALL SELECT nspname, 'n', '{}'::text[], NULL::text FROM pg_catalog.pg_namespace
      WHERE nspname = ANY(${sql.param(proof.ownedSchemas)}::text[])
  `);
  const objects = new Map(catalog.rows.map((row) => [row.name, row]));
  if (
    !version
      ? objects.size > 0
      : proof.ownedSchemas.some((s) => !objects.has(s)) ||
        version.retired.some((n) => objects.has(n)) ||
        version.relations.some((r) => {
          const found = objects.get(r.name);
          return (
            !found ||
            found.kind !== r.kind ||
            (r.defaultPartition !== undefined && found.default_partition !== r.defaultPartition) ||
            r.columns.some((c) => !found.columns.includes(c)) ||
            r.retiredColumns?.some((c) => found.columns.includes(c))
          );
        })
  )
    throw new Error("Managed objects do not match the migration history. Request schema review.");
  return applied;
}
