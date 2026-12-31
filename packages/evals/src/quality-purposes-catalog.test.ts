import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "vitest";
import {
  PURPOSE_CATALOG,
  QUALITY_PURPOSES,
  carryExplored,
  catalogPurposeIdSchema,
  catalogPurposes,
  exploredSchema,
  producerPurposes,
  rotatedPurpose,
  selectPurpose,
  weeklyPurposes,
} from "./quality-purposes";

const root = resolve(import.meta.dirname, "../../..");
const late = [
  "disclosure-authority",
  "post-interview",
  "material-withdrawal",
  "interview-notices",
] as const;
const dailyIds = ["proposal", "chat", "interview"];

test("K1: three rows are daily and four weekly, and every row keeps the catalog's rules", () => {
  expect(PURPOSE_CATALOG.map((p) => [p.id, p.producer, p.cadence, p.variant, p.parties])).toEqual([
    ["proposal", "mcp", "daily", "proposal", ["C1", "S1"]],
    ["chat", "ui", "daily", "chat", ["C1"]],
    ["interview", "ui", "daily", "chat", ["S1", "C1"]],
    [
      "disclosure-authority",
      "mcp",
      "weekly",
      "disclosure-open",
      ["C1", "S1", "reader", "revocable"],
    ],
    ["post-interview", "mcp", "weekly", "post-interview", ["C1", "S1", "S2", "C2"]],
    ["material-withdrawal", "mcp", "weekly", "material-shared", ["C1", "S1"]],
    ["interview-notices", "mcp", "weekly", "delivery-open", ["C1", "S1"]],
  ]);
  expect(new Set(PURPOSE_CATALOG.map((p) => p.id)).size).toBe(PURPOSE_CATALOG.length);
  for (const purpose of PURPOSE_CATALOG) {
    expect(purpose.paths.length).toBeGreaterThan(0);
    expect(new Set(purpose.paths).size).toBe(purpose.paths.length);
    expect(purpose.paths.filter((path) => !existsSync(resolve(root, path)))).toEqual([]);
    expect(purpose.reaches.length).toBeGreaterThan(0);
    expect(new Set(purpose.parties).size).toBe(purpose.parties.length);
  }
});

test("each of the four further connections is named by exactly one row", () => {
  for (const party of ["S2", "C2", "reader", "revocable"] as const)
    expect(
      PURPOSE_CATALOG.filter((p) => (p.parties as readonly string[]).includes(party)).map(
        (p) => p.id,
      ),
    ).toHaveLength(1);
  expect(
    PURPOSE_CATALOG.flatMap((p) =>
      (p.parties as readonly string[]).some((party) => !["C1", "S1"].includes(party)) ? [p.id] : [],
    ),
  ).toEqual(["disclosure-authority", "post-interview"]);
});

test("a weekly row stays out of the day rotation and inside what a reservation and the map name", () => {
  expect(QUALITY_PURPOSES.map((p) => p.id)).toEqual(dailyIds);
  expect(producerPurposes("mcp").map((p) => p.id)).toEqual(["proposal"]);
  expect(producerPurposes("ui").map((p) => p.id)).toEqual(["chat", "interview"]);
  expect(weeklyPurposes("mcp").map((p) => p.id)).toEqual(late);
  expect(weeklyPurposes("ui")).toEqual([]);
  expect(catalogPurposes("mcp").map((p) => p.id)).toEqual(["proposal", ...late]);
  expect(catalogPurposes("ui").map((p) => p.id)).toEqual(["chat", "interview"]);
  const stamp = { sha: "a".repeat(40), day: "2026-01-10", runId: 7 };
  for (const id of late) {
    expect(catalogPurposeIdSchema("mcp").safeParse(id).success).toBe(true);
    expect(catalogPurposeIdSchema("ui").safeParse(id).success).toBe(false);
    // K5: a start that names the row stamps it, beside a map written before the row existed.
    const old = { proposal: { ...stamp, day: "2026-01-09", runId: 6 } };
    expect(exploredSchema.parse(old)).toEqual(old);
    expect(
      carryExplored(
        old,
        { start: true, day: "2026-01-10", purpose: id },
        { sha: stamp.sha, runId: 7 },
      ),
    ).toEqual({ ...old, [id]: stamp });
  }
  // With no history the day count rotates the daily rows alone.
  for (let days = 0; days < 46; days++)
    for (const producer of ["mcp", "ui"] as const)
      for (const selection of ["recently-changed", "least-recently-explored"] as const)
        for (const history of [
          undefined,
          { day: stamp.day, explored: undefined, changed: () => undefined },
        ]) {
          expect(dailyIds).toContain(selectPurpose(producer, selection, days, history).purpose);
          expect(dailyIds).toContain(rotatedPurpose(producer, days).purpose);
        }
});
