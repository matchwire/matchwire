import { expect, it } from "vitest";
import { baseDatabaseUrl, createTestDb, templateDatabaseName } from "@matchwire/db/testing";
import { summarizeReplay } from "./testing/quality-admission";
import { DELIVERY_CHECKS } from "./testing/quality-delivery-checks";
import {
  newQualityRecord,
  recordSchema,
  type QualityRecord,
  type RecordedAction,
} from "./testing/quality-record";
import { runQualityReplay } from "./testing/quality-record-owner";

const sha = "a".repeat(40);
const fresh = (sha: string, anchor = new Date().toISOString(), untested: string[] = []) =>
  newQualityRecord({
    sourceSha: sha,
    executionSha: sha,
    fixture: {
      version: "party-world-3",
      variant: "delivery-open",
      seed: 17,
      clock: { kind: "relative", anchor, offsetMs: 0 },
    },
    run: { id: "trial", attempt: 1, job: "mcp" },
    runtime: { name: "test", model: null, usage: { kind: "unknown" } },
    purpose: "Follow one interview's notices from the queue to the party they are for",
    untested,
  });
const statuses = (record: QualityRecord) =>
  record.operations.map((op) => [op.action.tool, ...op.checks.map((check) => check.status)]);

it("replays a delivery record through the tracked replay worker on this tree, and its namespace, backend and worker are all released", async () => {
  // The checkout, install and build of a revision are the same for every record and are
  // proved once, by quality-revisions.integration.test.ts; what a delivery record adds is
  // here: the tracked worker builds a world with sinks and a delivery worker inside its own
  // process group.
  const observer = await createTestDb();
  try {
    const observed = (
      actor: "C1" | "S1",
      tool: string,
      args: Record<string, null | string>,
      bindings: RecordedAction["bindings"],
      checks: QualityRecord["operations"][number]["checks"],
    ): QualityRecord["operations"][number] => ({
      state: "observed",
      replayable: true,
      missing: "none",
      observation: "success",
      action: {
        actor,
        tool,
        args,
        bindings,
        captures: [],
        expect: "success",
        checks: checks.map((check) => check.id) as RecordedAction["checks"],
      },
      checks,
    });
    const delivered = DELIVERY_CHECKS.map((id) => ({ id, status: "passed" as const }));
    const slot = { path: ["slotId"], ref: { kind: "slot" as const, name: "slot" } };
    const evidence = fresh(sha);
    evidence.operations.push(
      observed(
        "C1",
        "respond_interview_slot",
        { personId: null, slotId: null, response: "accepted" },
        [{ path: ["personId"], ref: { kind: "actor", name: "C1" } }, slot],
        delivered,
      ),
      observed(
        "S1",
        "confirm_interview_slot",
        { slotId: null },
        [slot],
        [{ id: "interview-facts", status: "passed" }, ...delivered],
      ),
    );
    evidence.termination = "completed";
    const namespaces: string[] = [];
    const backends: number[] = [];
    const result = await runQualityReplay(recordSchema.parse(evidence), sha, {
      databaseUrl: baseDatabaseUrl(),
      template: templateDatabaseName(),
      onNamespace: (prefix) => namespaces.push(prefix),
      onBackend: (pid) => backends.push(pid),
    });
    expect(result).toMatchObject({
      verdict: "passed",
      termination: "completed",
      cleanup: "passed",
    });
    // Every delivery check was answered in the worker's own world, not carried from the record.
    const replayed = recordSchema.parse(result.record);
    expect(statuses(replayed)).toEqual([
      ["respond_interview_slot", "passed", "passed", "passed"],
      ["confirm_interview_slot", "passed", "passed", "passed", "passed"],
    ]);
    expect(replayed.fixture).toEqual(evidence.fixture);
    expect(replayed.untested.some((name) => name.startsWith("unprocessed-job:"))).toBe(true);
    expect(summarizeReplay(evidence, result, sha)).toMatchObject({
      status: "passed",
      completedChecks: 7,
      violations: [],
    });
    // Nothing of the replay is left: no clone and no connection in its namespace (the
    // delivery worker held one), and the backend it reported is gone.
    expect(namespaces).toHaveLength(1);
    const pattern = `${namespaces[0]?.replaceAll("_", "\\_")}%`;
    for (const sql of [
      "SELECT datname FROM pg_database WHERE datname LIKE $1",
      "SELECT pid FROM pg_stat_activity WHERE datname LIKE $1",
    ])
      expect((await observer.pool.query(sql, [pattern])).rows).toEqual([]);
    expect(backends).toHaveLength(1);
    for (const pid of backends) expect(() => process.kill(pid, 0)).toThrow();
  } finally {
    await observer.drop();
  }
}, 120_000);
