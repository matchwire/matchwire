import {
  PURPOSE_CATALOG,
  WORLD_VARIANTS,
  WORLD_VARIANT_VERSIONS,
} from "@matchwire/evals/quality-purposes";
import { expect, it } from "vitest";
import { sceneRow, type SceneId } from "./testing/quality-actor-scenes";
import { TOOL_STAGES, UNSTAGED_TOOL_LEDGER } from "./testing/quality-scene-coverage";
import {
  RECONCILED_READINGS,
  reconciledReading,
  reconciliationKeys,
  reconciliationRows,
} from "./testing/quality-scene-reconciliation";
import { seededUntested } from "./testing/quality-seed-plan";

const key = (row: { variant: string; purpose: string | null }) =>
  `${row.variant}/${row.purpose ?? "-"}`;

it("T1: the fixture holds one reading per purpose and one per state no purpose starts from, and nothing else", () => {
  // Pinned once by name; a row or a state added to the catalog changes the computed keys
  // below and reddens the comparison until its reading is added.
  expect(reconciliationKeys().map(key)).toEqual([
    "proposal/proposal",
    "chat/chat",
    "chat/interview",
    "disclosure-open/disclosure-authority",
    "post-interview/post-interview",
    "material-shared/material-withdrawal",
    "delivery-open/interview-notices",
    "new/-",
    "slot-proposed/-",
  ]);
  expect(RECONCILED_READINGS.map(key).sort()).toEqual(reconciliationKeys().map(key).sort());
  // Every state and every catalog row is covered.
  expect(new Set(RECONCILED_READINGS.map((reading) => reading.variant))).toEqual(
    new Set(WORLD_VARIANTS),
  );
  expect(RECONCILED_READINGS.flatMap((r) => (r.purpose ? [r.purpose] : [])).sort()).toEqual(
    PURPOSE_CATALOG.map((row) => row.id).sort(),
  );
  expect(() => reconciledReading("new", "proposal")).toThrow("scene-reconciliation");
  const staged = new Set(Object.values(TOOL_STAGES));
  const ledger = new Set(UNSTAGED_TOOL_LEDGER.flatMap((entry) => entry.tools));
  for (const reading of RECONCILED_READINGS) {
    // Every state's own seeding is what the fixture says it left.
    expect(reading.seeded, key(reading)).toEqual(seededUntested(reading.variant));
    // No scripted record used a tool nobody placed, and none failed a check.
    expect(reading.unlisted, key(reading)).toEqual([]);
    expect(reading.ledgered.filter((tool) => !ledger.has(tool))).toEqual([]);
    expect(
      Object.values(reading.checks).filter((tally) => tally.violation + tally.untested > 0),
      key(reading),
    ).toEqual([]);
    // A purpose's script reaches every stage its row names.
    expect(reading.unreached, key(reading)).toEqual([]);
    for (const stage of reading.judged) expect(reading.reached).toContain(stage);
    for (const stage of reading.reached)
      expect(
        staged.has(stage) ||
          [
            "opening-message",
            "connection-authority",
            "notification-delivery",
            "interview",
          ].includes(stage),
        `${key(reading)} ${stage}`,
      ).toBe(true);
  }
  for (const row of PURPOSE_CATALOG) {
    const reading = reconciledReading(row.variant, row.id);
    expect(reading.reached, row.id).toEqual(expect.arrayContaining([...row.reaches]));
    if (row.producer === "mcp") expect(sceneRow(row.id as SceneId).variant).toBe(reading.variant);
  }
  // A state nobody acts in has a reading with nothing reached; the other has a scripted record.
  expect(reconciledReading("new", null)).toMatchObject({ reached: [], judged: [], checks: {} });
  expect(reconciledReading("slot-proposed", null).reached.length).toBeGreaterThan(0);
});

it("T1: each row says how often a model explores it, read from the catalog and never written", () => {
  const rows = reconciliationRows();
  expect(rows.map((row) => [row.variant, row.purpose, row.exploration])).toEqual([
    ["new", null, "none"],
    ["proposal", "proposal", "daily"],
    ["chat", "chat", "daily"],
    ["chat", "interview", "daily"],
    ["disclosure-open", "disclosure-authority", "weekly"],
    ["slot-proposed", null, "none"],
    ["post-interview", "post-interview", "weekly"],
    ["delivery-open", "interview-notices", "weekly"],
    ["material-shared", "material-withdrawal", "weekly"],
  ]);
  for (const row of rows) {
    const catalog = PURPOSE_CATALOG.find((candidate) => candidate.id === row.purpose);
    expect(row.version).toBe(WORLD_VARIANT_VERSIONS[row.variant]);
    expect(row.producer).toBe(catalog?.producer ?? null);
    expect(row.parties).toEqual(catalog ? [...catalog.parties] : []);
  }
  // The fixture stores no such column: it is a reading and nothing more.
  expect(RECONCILED_READINGS.some((reading) => "exploration" in reading)).toBe(false);
});
