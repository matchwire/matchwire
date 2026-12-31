import { randomUUID } from "node:crypto";
import type { CandidateProfile } from "@matchwire/schema";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { AgentActivityPersonNotFoundError, recordAgentActivityEventsIfNew } from "./agent-activity";
import { isUniqueViolation } from "./pg-errors";
import { agentActivityEvents, jobs, organizations, type Person, persons } from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

/** The dedupe anchor added by migration 0092. */
const CONSTRAINT = "agent_activity_events_person_kind_job_unique";

let t: TestDb;
let organizationId: string;
let candidate: Person;

const context = () => ({ organizationId });

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "Acme Ltd." }).returning(),
  ).id;
  candidate = first(
    await t.db
      .insert(persons)
      .values({
        name: "Taro Report",
        resume: {
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name: "Taro Report" },
          mobility: "actively_looking",
        } as unknown as CandidateProfile,
      })
      .returning(),
  );
});

async function seedJob(title = "Founding Engineer"): Promise<string> {
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title,
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title,
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
        publishedAt: new Date(),
      })
      .returning(),
  ).id;
}

const rowCount = async (): Promise<number> =>
  (await t.db.select().from(agentActivityEvents)).length;

describe("recordAgentActivityEventsIfNew", () => {
  it("appends every new fact and reports how many rows it wrote", async () => {
    const jobA = await seedJob("A");
    const jobB = await seedJob("B");

    const result = await recordAgentActivityEventsIfNew(t.db, context(), [
      { personId: candidate.id, kind: "considered", jobId: jobA, provenance: "inferred" },
      { personId: candidate.id, kind: "considered", jobId: jobB, provenance: "inferred" },
      { personId: candidate.id, kind: "frame_matched", jobId: jobA, provenance: "inferred" },
    ]);

    expect(result).toEqual({ inserted: 3 });
    expect(await rowCount()).toBe(3);
    // Each row carries the person's subject token, never the internal id.
    const stored = await t.db
      .select({ personToken: agentActivityEvents.personToken })
      .from(agentActivityEvents);
    expect(stored.map((row) => row.personToken)).toEqual(
      Array.from({ length: 3 }, () => candidate.subjectToken),
    );
  });

  it("is idempotent: a replay of the same batch inserts nothing (AC7)", async () => {
    const jobA = await seedJob("A");
    const batch = [
      {
        personId: candidate.id,
        kind: "considered" as const,
        jobId: jobA,
        provenance: "inferred" as const,
      },
      {
        personId: candidate.id,
        kind: "frame_matched" as const,
        jobId: jobA,
        provenance: "inferred" as const,
      },
    ];

    expect(await recordAgentActivityEventsIfNew(t.db, context(), batch)).toEqual({ inserted: 2 });
    // A later `occurredAt` must not create a second row: the FIRST instant is
    // the fact, so `occurred_at` is out of the dedupe key.
    expect(
      await recordAgentActivityEventsIfNew(
        t.db,
        context(),
        // clock-free: move occurredAt outside the dedupe key forward without reading the real clock
        batch.map((input) => ({ ...input, occurredAt: new Date("2027-01-01T00:00:00Z") })),
      ),
    ).toEqual({ inserted: 0 });
    expect(await rowCount()).toBe(2);
  });

  it("collapses in-batch repeats onto one row, and folds nothing when ONE component differs", async () => {
    const jobA = await seedJob("A");
    const jobB = await seedJob("B");
    const input = {
      personId: candidate.id,
      kind: "considered" as const,
      jobId: jobA,
      provenance: "inferred" as const,
    };
    expect(await recordAgentActivityEventsIfNew(t.db, context(), [input, input, input])).toEqual({
      inserted: 1,
    });
    expect(await rowCount()).toBe(1);

    // The batch below is built so that EVERY component of the fold key is
    // load-bearing — each of the three later entries differs from the first in
    // exactly one of person / kind / job and in nothing else. A fold key that
    // dropped any one component would fuse that pair and lose a row silently,
    // with the batch still reporting success.
    const jobC = await seedJob("C");
    const otherPerson = first(
      await t.db
        .insert(persons)
        .values({
          name: "Jiro Report",
          resume: {
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name: "Jiro Report" },
            mobility: "actively_looking",
          } as unknown as CandidateProfile,
        })
        .returning(),
    );
    const anchor = { ...input, jobId: jobB };
    expect(
      await recordAgentActivityEventsIfNew(t.db, context(), [
        anchor,
        { ...anchor, kind: "frame_matched" as const },
        { ...anchor, personId: otherPerson.id },
        { ...anchor, jobId: jobC },
      ]),
    ).toEqual({ inserted: 4 });
    expect(await rowCount()).toBe(5);
  });

  it("touches nothing for an empty batch", async () => {
    expect(await recordAgentActivityEventsIfNew(t.db, context(), [])).toEqual({ inserted: 0 });
    expect(await rowCount()).toBe(0);
  });

  it("refuses the WHOLE batch when any entry is invalid (validated before the transaction)", async () => {
    const jobA = await seedJob("A");
    const good = {
      personId: candidate.id,
      kind: "considered" as const,
      jobId: jobA,
      provenance: "inferred" as const,
    };

    await expect(
      recordAgentActivityEventsIfNew(t.db, context(), [
        good,
        { ...good, kind: "shortlisted" as never },
      ]),
    ).rejects.toBeInstanceOf(ZodError);
    await expect(
      recordAgentActivityEventsIfNew(t.db, context(), [good, { ...good, jobId: "not-a-uuid" }]),
    ).rejects.toBeInstanceOf(RangeError);
    for (const personId of [randomUUID(), "not-a-uuid"]) {
      await expect(
        recordAgentActivityEventsIfNew(t.db, context(), [good, { ...good, personId }]),
      ).rejects.toBeInstanceOf(AgentActivityPersonNotFoundError);
    }

    expect(await rowCount()).toBe(0);
  });
});

describe("the agent_activity_events dedupe constraint (AC8)", () => {
  it("refuses a second row for the same person×kind×job at the constraint itself, occurredAt notwithstanding", async () => {
    const jobA = await seedJob("A");
    const input = {
      personId: candidate.id,
      kind: "considered" as const,
      jobId: jobA,
      provenance: "inferred" as const,
      occurredAt: new Date("2026-07-01T00:00:00Z"),
    };
    expect(await recordAgentActivityEventsIfNew(t.db, context(), [input])).toEqual({ inserted: 1 });

    // The writer's onConflictDoNothing hides the constraint; a raw INSERT on
    // the same key — first verbatim, then with a different `occurredAt`, which
    // is the same fact — must hit it.
    for (const occurredAt of [input.occurredAt, new Date("2026-07-02T00:00:00Z")]) {
      const replay = await t.db
        .insert(agentActivityEvents)
        .values({
          organizationId: context().organizationId,
          provenance: input.provenance,
          occurredAt,
          personToken: candidate.subjectToken,
          kind: input.kind,
          jobId: input.jobId,
        })
        .catch((error: unknown) => error);
      expect(isUniqueViolation(replay, CONSTRAINT)).toBe(true);
    }

    expect(await rowCount()).toBe(1);
  });
});
