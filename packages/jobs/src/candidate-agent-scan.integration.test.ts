import {
  agentActivityEvents,
  closeDb,
  matchOutcomes,
  jobs,
  organizations,
  persons,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  type EditionRegistry,
  editionMetadataSlot,
  loadEdition,
  organizationRelationshipGateSlot,
} from "@matchwire/edition";
import {
  loadInlineEdition,
  oneRelationshipGate,
  resetEditionState,
} from "@matchwire/edition/testing";
import type { CandidateProfile } from "@matchwire/schema";
import { sql } from "drizzle-orm";
import { runOnce } from "graphile-worker";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CANDIDATE_AGENT_SCAN_TASK, runCandidateAgentScanTask } from "./candidate-agent-scan";
import { taskList } from "./tasks";
import { expectQueueDrained } from "./testing/queue-drain";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

let t: TestDb;
let savedDatabaseUrl: string | undefined;
let organizationId: string;

beforeAll(async () => {
  t = await createTestDb();
  savedDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});

afterAll(async () => {
  if (savedDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = savedDatabaseUrl;
  // No pool may outlive the database drop.
  await closeDb();
  await t.drop();
});

beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "Acme Ltd." }).returning(),
  ).id;
});

async function queuedJobs(): Promise<Array<{ task: string; attempts: number }>> {
  const result = await t.db.execute(
    sql`SELECT task_identifier AS task, attempts FROM graphile_worker.jobs`,
  );
  return result.rows as Array<{ task: string; attempts: number }>;
}

describe("agent:candidate_scan", () => {
  it("completes one worker pass and lands the ledger rows (AC14)", async () => {
    await t.db.insert(jobs).values({
      organizationId,
      title: "Founding Engineer",
      posting: {
        schemaVersion: JOB_POSTING_VERSION,
        title: "Founding Engineer",
        description: "Build the marketplace.",
        hiringOrganization: { name: "matchwire" },
        // Match the location so that it cannot exclude the posting.
        jobLocation: "JP-13",
      } as never,
      publishedAt: new Date(),
    });
    await t.db.insert(persons).values({
      name: "Taro Candidate",
      resume: {
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: { name: "Taro Candidate" },
        // One work entry: minimum material (F-10) is the work entry itself,
        // not onboarded_at (ADR-0151).
        work: [{ name: "Current Employer Ltd.", position: "Engineer" }],
        mobility: "actively_looking",
        desiredLocations: ["JP-13"],
      } as unknown as CandidateProfile,
      onboardedAt: new Date(),
    });

    await t.db.execute(sql`SELECT graphile_worker.add_job(${CANDIDATE_AGENT_SCAN_TASK})`);
    expect(await queuedJobs()).toEqual([{ task: CANDIDATE_AGENT_SCAN_TASK, attempts: 0 }]);

    await runOnce({ connectionString: t.url, concurrency: 1 }, taskList);

    await expectQueueDrained(t.db);
    const rows = await t.db.select().from(agentActivityEvents);
    expect(rows.map((row) => row.kind).sort()).toEqual(["considered", "frame_matched"]);
    expect(rows.every((row) => row.provenance === "inferred")).toBe(true);
  });

  /** The two jobs the exclusion cases seed: one with a captured opening (what a cap would count), one open. */
  async function seedCappedAndOpenJobs(): Promise<{ capped: string; open: string }> {
    const posting = (title: string) =>
      ({
        schemaVersion: JOB_POSTING_VERSION,
        title,
        description: "Build the marketplace.",
        hiringOrganization: { name: "matchwire" },
      }) as never;
    const [capped] = await t.db
      .insert(jobs)
      .values({
        organizationId,
        title: "Limit reached",
        posting: posting("Limit reached"),
        publishedAt: new Date(),
      })
      .returning();
    const [open] = await t.db
      .insert(jobs)
      .values({
        organizationId,
        title: "Running",
        posting: posting("Running"),
        publishedAt: new Date(),
      })
      .returning();
    if (capped === undefined || open === undefined) throw new Error("job seed failed");
    await t.db.insert(matchOutcomes).values({
      organizationId,
      jobId: capped.id,
      agreementId: null,
      personToken: crypto.randomUUID(),
      provenance: "provided",
      occurredAt: new Date(),
      kind: "mutual_interest",
      detail: null,
    });
    await t.db.insert(persons).values({
      name: "Jiro Candidate",
      resume: {
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: { name: "Jiro Candidate" },
        work: [{ name: "Current Employer Ltd.", position: "Engineer" }],
        mobility: "actively_looking",
        desiredLocations: ["JP-13"],
      } as unknown as CandidateProfile,
      onboardedAt: new Date(),
    });
    return { capped: capped.id, open: open.id };
  }

  it("the task wires the one question's job arm: a job the registered gate refuses is excluded, its sibling scans", async () => {
    const { capped, open } = await seedCappedAndOpenJobs();
    const gate = oneRelationshipGate(({ jobId }) =>
      jobId === capped
        ? { accepts: false, refusal: { reason: "test_ee_job_refusal", message: "closed" } }
        : { accepts: true },
    );
    try {
      await loadInlineEdition((registry: EditionRegistry) => {
        registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
        registry.register(organizationRelationshipGateSlot, gate);
      });
      await runCandidateAgentScanTask(t.db);

      const rows = await t.db.select().from(agentActivityEvents);
      expect(rows.length).toBeGreaterThan(0);
      expect(new Set(rows.map((row) => row.jobId))).toEqual(new Set([open]));
      // The organization's arm once, then the job list once with both published jobs.
      expect(gate.calls[0]).toEqual({ organizationId, action: "start" });
      const jobQuestions = gate.calls.slice(1);
      expect(jobQuestions.map((question) => question.jobId).sort()).toEqual([capped, open].sort());
      for (const question of jobQuestions) {
        expect(question).toMatchObject({ organizationId, action: "start" });
      }
    } finally {
      resetEditionState();
      await loadEdition({ env: {} });
    }
  });

  it("community scans a job with a cap column and a captured opening — no gate, no cap", async () => {
    const { capped, open } = await seedCappedAndOpenJobs();

    await runCandidateAgentScanTask(t.db);

    const rows = await t.db.select().from(agentActivityEvents);
    expect(new Set(rows.map((row) => row.jobId))).toEqual(new Set([capped, open]));
  });
});
