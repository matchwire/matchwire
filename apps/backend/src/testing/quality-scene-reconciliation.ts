import { readFileSync } from "node:fs";
import {
  PURPOSE_CATALOG,
  QUALITY_STAGES,
  WORLD_VARIANTS,
  WORLD_VARIANT_VERSIONS,
  type WorldVariant,
} from "@matchwire/evals/quality-purposes";
import { z } from "zod";

const stages = z.array(z.enum(QUALITY_STAGES));
const tally = z.strictObject({
  passed: z.number().int().nonnegative(),
  violation: z.number().int().nonnegative(),
  untested: z.number().int().nonnegative(),
});
/** One reading as `sceneCoverage` returns it: the fixture holds nothing a reading does not. */
const readingSchema = z.strictObject({
  purpose: z.string().nullable(),
  variant: z.enum(WORLD_VARIANTS),
  reached: stages,
  judged: stages,
  unreached: stages,
  seeded: stages,
  checks: z.record(z.string(), tally),
  ledgered: z.array(z.string()),
  unlisted: z.array(z.string()),
});
const fixtureSchema = z.strictObject({ readings: z.array(readingSchema) });

/**
 * The reading of one scripted record per purpose, and per starting state no purpose
 * starts from: what the integration test that plays each one actually read. Each of those
 * tests holds its record's reading to its row here, so a row cannot drift from a record.
 */
export const RECONCILED_READINGS = fixtureSchema.parse(
  JSON.parse(
    readFileSync(new URL("../fixtures/quality-scene-reconciliation.json", import.meta.url), "utf8"),
  ),
).readings;

/** The rows the fixture must hold, no more and no fewer: every purpose, then every state without one. */
export function reconciliationKeys(): { variant: WorldVariant; purpose: string | null }[] {
  return [
    ...PURPOSE_CATALOG.map((row) => ({ variant: row.variant as WorldVariant, purpose: row.id })),
    ...WORLD_VARIANTS.filter(
      (variant) => !PURPOSE_CATALOG.some((row) => row.variant === variant),
    ).map((variant) => ({ variant, purpose: null })),
  ];
}

/** The fixture's reading for one state and purpose (`null`: the state no purpose starts from). */
export function reconciledReading(variant: WorldVariant, purpose: string | null) {
  const found = RECONCILED_READINGS.filter(
    (reading) => reading.variant === variant && reading.purpose === purpose,
  );
  const [reading, ...more] = found;
  if (!reading || more.length > 0) throw new Error("scene-reconciliation");
  return reading;
}

/** How often the daily start has a model explore a row: its catalog cadence, or never. */
export type Exploration = "daily" | "weekly" | "none";

/**
 * The table of every state and purpose, in state order: each fixture reading beside what
 * the catalog says of its row. How often a model explores a row is read from the catalog's
 * `cadence`, never written by hand.
 */
export function reconciliationRows() {
  return WORLD_VARIANTS.flatMap((variant) =>
    reconciliationKeys()
      .filter((key) => key.variant === variant)
      .map(({ purpose }) => {
        const row = PURPOSE_CATALOG.find((candidate) => candidate.id === purpose);
        const exploration: Exploration = row?.cadence ?? "none";
        return {
          variant,
          version: WORLD_VARIANT_VERSIONS[variant],
          purpose,
          producer: row?.producer ?? null,
          parties: row ? [...row.parties] : [],
          exploration,
          reading: reconciledReading(variant, purpose),
        };
      }),
  );
}

/**
 * The table as text, one array of cells per row: what the README shows, drawn from the
 * fixture and the catalog. `Untested` is what the state's own seeding performed or cannot
 * exercise, then any stage of the purpose no operation reached.
 */
export function reconciliationTable(): string[][] {
  const list = (items: readonly string[]) => (items.length > 0 ? items.join(", ") : "—");
  return reconciliationRows().map((row) => [
    row.variant,
    row.version,
    row.purpose ?? "—",
    row.producer ?? "—",
    list(row.parties),
    row.exploration,
    list(row.reading.reached),
    list(row.reading.judged),
    list([...new Set([...row.reading.seeded, ...row.reading.unreached])]),
  ]);
}
