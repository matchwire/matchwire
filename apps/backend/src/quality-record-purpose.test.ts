import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dailyReservation, runSchema } from "@matchwire/evals/quality-collection";
import { purposeReasons, weeklyPurposes } from "@matchwire/evals/quality-purposes";
import fc from "fast-check";
import { expect, it } from "vitest";
import { admitLocal, readEvidence, summarizeReplay } from "./testing/quality-admission";
import { startSchema } from "./testing/quality-daily";
import { newQualityRecord, recordSchema, type QualityRecord } from "./testing/quality-record";

const sha = "a".repeat(40);
const finished = (purposeId?: QualityRecord["purposeId"]) => ({
  ...newQualityRecord({
    sourceSha: sha,
    executionSha: sha,
    fixture: {
      version: "party-world-2",
      variant: "post-interview",
      seed: 17,
      clock: { kind: "relative", anchor: new Date(0).toISOString(), offsetMs: 0 },
    },
    run: { id: "trial", attempt: 1, job: "mcp" },
    runtime: { name: "test", model: null, usage: { kind: "unknown" } },
    purpose: "Synthetic parties after an interview",
    ...(purposeId ? { purposeId } : {}),
    untested: ["matching-index"],
  }),
  termination: "completed" as const,
});

it("K4: a record carries a catalog purpose id or none, and never an id the MCP catalog lacks", () => {
  for (const id of ["proposal", "disclosure-authority", "post-interview"] as const) {
    const named = finished(id);
    expect(recordSchema.parse(named).purposeId).toBe(id);
    expect(readEvidence(named).purposeId).toBe(id);
  }
  const bare = finished();
  expect("purposeId" in recordSchema.parse(bare)).toBe(false);
  expect(readEvidence(bare)).toEqual(bare);
  for (const id of ["chat", "interview", "unknown", "", null, 7])
    expect(recordSchema.safeParse({ ...bare, purposeId: id }).success).toBe(false);
});

it("K4: admission takes both forms and replay identity includes the purpose id", () => {
  const root = mkdtempSync(join(tmpdir(), "record-purpose-"));
  try {
    for (const original of [finished("post-interview"), finished()]) {
      const path = join(root, `${original.artifactId}.json`);
      writeFileSync(path, JSON.stringify(original));
      const admitted = admitLocal(path);
      expect(admitted.record).toEqual(original);
      const replay = { record: structuredClone(original), cleanup: "passed" };
      // Nothing was performed, so nothing is claimed; the identity still has to agree.
      expect(summarizeReplay(original, replay, sha).status).toBe("untested");
      for (const other of ["disclosure-authority", undefined] as const) {
        if (other === original.purposeId) continue;
        const { purposeId: _dropped, ...rest } = structuredClone(original);
        const renamed = other ? { ...rest, purposeId: other } : rest;
        expect(() =>
          summarizeReplay(original, { record: renamed, cleanup: "passed" }, sha),
        ).toThrow("replay-identity-mismatch");
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const reservationRun = (created: number, attempt = 1, id = 7) =>
  runSchema.parse({
    id,
    run_attempt: attempt,
    path: ".github/workflows/harness-tests.yml",
    event: "workflow_dispatch",
    head_branch: "main",
    head_sha: sha,
    status: "completed",
    conclusion: "success",
    created_at: new Date(created).toISOString(),
    updated_at: new Date(created).toISOString(),
  });
const weeklyIds = weeklyPurposes("mcp").map((row) => row.id);

it("K5: the start schema reads a reservation whose MCP trial names a weekly row, and only a coherent one", () => {
  const current = reservationRun(Date.UTC(2026, 0, 10));
  const start = dailyReservation(current, [current], true, {
    explored: {},
    changed: () => new Set(),
  });
  if (!("trials" in start)) throw new Error("missing trials");
  expect(startSchema.parse(start)).toEqual(start);
  const [mcp, ui] = start.trials;
  if (!mcp || !ui) throw new Error("missing trials");
  expect([start.purpose, mcp.purpose, mcp.reason]).toEqual([
    "disclosure-authority",
    "disclosure-authority",
    "unexplored",
  ]);
  for (const id of weeklyIds) {
    const named = { ...start, purpose: id, trials: [{ ...mcp, purpose: id }, ui] };
    for (const reason of purposeReasons(id))
      expect(
        startSchema.safeParse({ ...named, trials: [{ ...named.trials[0], reason }, ui] }).success,
      ).toBe(true);
    // The day count and a sole purpose never chose a weekly row.
    for (const reason of ["day-rotation", "sole-purpose"])
      expect(
        startSchema.safeParse({ ...named, trials: [{ ...named.trials[0], reason }, ui] }).success,
      ).toBe(false);
    // The UI producer holds no weekly row, and the flat purpose is the MCP trial's.
    expect(startSchema.safeParse({ ...start, trials: [mcp, { ...ui, purpose: id }] }).success).toBe(
      false,
    );
    expect(startSchema.safeParse({ ...named, purpose: "proposal" }).success).toBe(false);
  }
  expect(
    startSchema.safeParse({
      ...start,
      purpose: "proposal",
      trials: [{ ...mcp, purpose: "proposal" }, ui],
    }).success,
  ).toBe(false);
});

it("K4: a start that does not hold, or has no restored map, never names a weekly row", () => {
  const dayMs = 86_400_000,
    midnight = Date.UTC(2026, 0, 10);
  fc.assert(
    fc.property(
      fc.integer({ min: 0, max: 60 }),
      fc.constantFrom("rerun", "second-run", "unrestored", "no-history"),
      fc.subarray(weeklyIds),
      (days, kind, reserved) => {
        const prior = Array.from({ length: days }, (_, n) =>
          reservationRun(midnight - (n + 1) * dayMs, 1, 100 + n),
        );
        if (kind === "second-run") prior.push(reservationRun(midnight - 3_600_000, 1, 99));
        const current = reservationRun(midnight, kind === "rerun" ? 2 : 1);
        // Every stamp is old enough that a start with this map restored would take the turn.
        const explored = Object.fromEntries(
          reserved.map((id, n) => [id, { sha, day: "2025-12-01", runId: n + 1 }]),
        );
        const start = dailyReservation(
          current,
          [...prior, current],
          true,
          kind === "no-history"
            ? undefined
            : {
                explored: kind === "unrestored" ? undefined : explored,
                changed: () => new Set(weeklyIds),
              },
        );
        if (!("trials" in start)) throw new Error("missing trials");
        expect(start.start).toBe(kind === "unrestored" || kind === "no-history");
        expect([start.purpose, ...start.trials.map((trial) => trial.purpose)]).toEqual([
          "proposal",
          "proposal",
          expect.stringMatching(/^(chat|interview)$/),
        ]);
        expect(startSchema.safeParse(start).success).toBe(true);
      },
    ),
  );
});
