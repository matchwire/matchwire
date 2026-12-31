import { randomUUID } from "node:crypto";
import {
  type CandidateProfile,
  type InterestEvent,
  resolveInterestState,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";
import fc from "fast-check";
import { afterAll, beforeAll, expect, it } from "vitest";
import { toInterestEvent } from "./interests";
import { interests, jobs, organizations, type Person, persons } from "./schema";
import { createTestDb, first, type TestDb } from "./testing/harness";
import { progressStatesFor } from "./work-states";

/**
 * A pool member is under consideration if any job qualifies. Fold the stored
 * events separately for each job with resolveInterestState. Ties in occurred_at
 * and created_at force the SQL and the fold to break ties by id.
 */

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

let t: TestDb;
let organizationId: string;
let jobIds: [string, string];

beforeAll(async () => {
  t = await createTestDb();
  organizationId = first(
    await t.db.insert(organizations).values({ name: "Acme Ltd." }).returning(),
  ).id;
  const seedJob = async (title: string) =>
    first(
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
  jobIds = [await seedJob("Job A"), await seedJob("Job B")];
});
afterAll(async () => {
  await t.drop();
});

const context = () => ({ organizationId });

/**
 * Convention-valid (direction, kind) pairs — the `recordInterest` gate's domain — plus the
 * one legacy spelling the DB still holds: a `job_to_person` × `interested` row written before
 * the proposal vocabulary, which the fold reads as `offered` (append-only history).
 */
const kindAndDirection = fc.oneof(
  fc.record({
    direction: fc.constantFrom("person_to_job" as const, "job_to_person" as const),
    kind: fc.constantFrom("interested", "not_interested"),
  }),
  fc.constant({ direction: "job_to_person" as const, kind: "offered" }),
  fc.constant({ direction: "person_to_job" as const, kind: "passed" }),
  fc.constant({ direction: "person_to_job" as const, kind: "withdrawn" }),
  fc.constant({ direction: "job_to_person" as const, kind: "declined" }),
  fc.record({
    direction: fc.constantFrom("person_to_job" as const, "job_to_person" as const),
    kind: fc.constantFrom("saved", "dismissed"),
  }),
);

/** A tiny instant pool so occurred/created collisions (and the id tiebreak) actually happen. */
const instantIndex = fc.integer({ min: 0, max: 2 });

const eventArb = fc.record({
  pair: kindAndDirection,
  jobIndex: fc.integer({ min: 0, max: 1 }),
  occurredIndex: instantIndex,
  createdIndex: instantIndex,
});

const BASE = Date.UTC(2026, 5, 1, 9);
const instant = (index: number) => new Date(BASE + index * 60_000);

/** The fold-side considering oracle for ONE pair's events. */
function foldConsidering(events: InterestEvent[]): boolean {
  if (events.length === 0) return false;
  const state = resolveInterestState(events);
  const employer = state.jobToPerson.strong?.kind;
  const candidate = state.personToJob.strong?.kind;
  return employer === "offered" && (candidate === undefined || candidate === "interested");
}

it("SQL considering ≡ resolveInterestState fold over generated event streams (fixed seed)", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(eventArb, { maxLength: 14 }), async (drafts) => {
      const person: Person = first(
        await t.db
          .insert(persons)
          .values({
            name: `Attribute ${randomUUID().slice(0, 8)}`,
            resume: resume as CandidateProfile,
          })
          .returning(),
      );
      for (const draft of drafts) {
        await t.db.insert(interests).values({
          organizationId,
          provenance: "provided",
          occurredAt: instant(draft.occurredIndex),
          createdAt: instant(draft.createdIndex),
          actorToken: randomUUID(),
          direction: draft.pair.direction,
          personToken: person.subjectToken,
          jobId: jobIds[draft.jobIndex] as string,
          kind: draft.pair.kind,
        });
      }
      // The oracle folds the rows AS STORED (ids and createdAt from the DB).
      const stored = await t.db
        .select()
        .from(interests)
        .where(eq(interests.personToken, person.subjectToken));
      const byJob = new Map<string, InterestEvent[]>();
      for (const row of stored) {
        const events = byJob.get(row.jobId) ?? [];
        events.push(toInterestEvent(row));
        byJob.set(row.jobId, events);
      }
      const expectedAnyJob = [...byJob.values()].some(foldConsidering);

      // No candidacies/threads exist for the person, so in_contact is false
      // and considering IS the pair predicate.
      const flags = await progressStatesFor(t.db, context(), [person.id], { personId: null });
      expect(flags.get(person.id)?.considering ?? false).toBe(expectedAnyJob);
    }),
    { numRuns: 24, seed: 897 },
  );
}, 120_000);
