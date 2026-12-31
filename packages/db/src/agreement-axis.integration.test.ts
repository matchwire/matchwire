import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CandidateProfile } from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  agreements,
  candidacyDecisionRecords,
  candidacyTransitions,
  evaluationRequests,
  jobs,
  matchDeclines,
  matchOutcomes,
  materialRequests,
  organizations,
  type Person,
  persons,
} from "./schema";
import { seatColumns } from "./seat";
import {
  createTestDb,
  first,
  openCandidacyForTest,
  type TestDb,
  truncateAll,
} from "./testing/harness";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

const here = dirname(fileURLToPath(import.meta.url));
const journalPath = join(here, "..", "drizzle", "meta", "_journal.json");

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

let t: TestDb;
let organizationId: string;
let person: Person;
let jobId: string;
let agreementId: string;
let candidacyId: string;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});

beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "Axis Ltd." }).returning(),
  ).id;
  person = first(
    await t.db
      .insert(persons)
      .values({ name: "Taro Candidate", resume: resume as CandidateProfile })
      .returning(),
  );
  jobId = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title: "Founding Engineer",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "Founding Engineer",
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
        publishedAt: new Date(),
      })
      .returning(),
  ).id;
  agreementId = first(
    await t.db
      .insert(agreements)
      .values({
        organizationId,
        personId: person.id,
        // A proposal-born record needs no chat (the chat-born one does).
        origin: "proposal",
        recordedAt: new Date(),
        answer: "proceed",
        answeredAt: new Date(),
      })
      .returning(),
  ).id;
  candidacyId = (await openCandidacyForTest(t.db, { personId: person.id, jobId })).candidacy.id;
});

/** Which constraint a failed write tripped, read off the driver's cause chain (the `pg-errors.ts` walk). */
async function violatedConstraint(promise: Promise<unknown>): Promise<string | undefined> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  for (let cursor = error; cursor instanceof Error; cursor = cursor.cause as Error) {
    const pg = cursor as Error & { constraint?: string };
    if (pg.constraint !== undefined) return pg.constraint;
    const hit = /"?([a-z_]+_(?:seat_check|unique|declaration_seat_check))"?/.exec(cursor.message);
    if (hit?.[1] !== undefined) return hit[1];
  }
  return undefined;
}

const capture = () => ({ organizationId, provenance: "provided" as const, occurredAt: new Date() });

/** One insert per table with the seat's two columns supplied by the caller — the six writers' shape. */
const inserts = {
  candidacy_transitions: (seat: { jobId: string | null; agreementId: string | null }) =>
    t.db.insert(candidacyTransitions).values({
      ...capture(),
      ...seat,
      candidacyId: randomUUID(),
      subjectToken: person.subjectToken,
      fromState: "applied",
      toState: "interviewing",
    }),
  match_outcomes: (seat: { jobId: string | null; agreementId: string | null }) =>
    t.db.insert(matchOutcomes).values({
      ...capture(),
      ...seat,
      personToken: person.subjectToken,
      kind: "mutual_interest",
    }),
  candidacy_decision_records: (seat: { jobId: string | null; agreementId: string | null }) =>
    t.db.insert(candidacyDecisionRecords).values({
      organizationId,
      ...seat,
      candidacyId,
      personId: person.id,
      stage: "interview",
    }),
  match_declines: (seat: { jobId: string | null; agreementId: string | null }) =>
    t.db.insert(matchDeclines).values({
      organizationId,
      ...seat,
      personId: person.id,
      kind: "company_unfit",
    }),
  material_requests: (seat: { jobId: string | null; agreementId: string | null }) =>
    t.db.insert(materialRequests).values({
      organizationId,
      ...seat,
      personId: person.id,
      origin: "offer",
      kind: "identity",
    }),
  evaluation_requests: (seat: { jobId: string | null; agreementId: string | null }) =>
    t.db.insert(evaluationRequests).values({
      organizationId,
      ...seat,
      evaluatorPersonId: person.id,
      origin: "interview",
    }),
} as const;

const TABLES = Object.keys(inserts) as (keyof typeof inserts)[];

async function countRows(table: string): Promise<number> {
  const result = await t.db.execute(sql.raw(`SELECT count(*)::int AS n FROM "${table}"`));
  return (result.rows[0] as { n: number }).n;
}

describe("the seat names exactly one thing on every widened table (AC4)", () => {
  it.each(TABLES)(
    "%s refuses neither and both, accepts the job alone and the agreed terms alone",
    async (table) => {
      expect(await violatedConstraint(inserts[table]({ jobId: null, agreementId: null }))).toBe(
        `${table}_seat_check`,
      );
      expect(await violatedConstraint(inserts[table]({ jobId, agreementId }))).toBe(
        `${table}_seat_check`,
      );
      await inserts[table](seatColumns({ kind: "job", jobId }));
      await inserts[table](seatColumns({ kind: "agreement", agreementId }));
      expect(await countRows(table)).toBe(2);
    },
  );

  it("the partitioned parent and every child carry the nullable job axis, the agreement column and the CHECK (the 0146 shape)", async () => {
    const partitions = await t.db.execute(sql`
      SELECT c.relname FROM pg_inherits i
        JOIN pg_class c ON c.oid = i.inhrelid
        JOIN pg_class p ON p.oid = i.inhparent
       WHERE p.relname = 'candidacy_transitions'`);
    expect(partitions.rows.length).toBeGreaterThan(0);
    for (const table of [
      "candidacy_transitions",
      ...partitions.rows.map((row) => (row as { relname: string }).relname),
    ]) {
      const columns = await t.db.execute(sql`
        SELECT column_name, is_nullable FROM information_schema.columns
         WHERE table_name = ${table} AND column_name IN ('job_id', 'agreement_id')
         ORDER BY column_name`);
      expect(columns.rows).toEqual([
        { column_name: "agreement_id", is_nullable: "YES" },
        { column_name: "job_id", is_nullable: "YES" },
      ]);
      const checks = await t.db.execute(sql`
        SELECT conname FROM pg_constraint
         WHERE conrelid = ${table}::regclass AND conname = 'candidacy_transitions_seat_check'`);
      expect(checks.rows).toHaveLength(1);
    }
  });

  it("a declared material ask keeps its job: a declaration on the agreed terms is refused", async () => {
    expect(
      await violatedConstraint(
        t.db.insert(materialRequests).values({
          organizationId,
          agreementId,
          personId: person.id,
          origin: "declaration",
          kind: "resume",
          stage: "match",
        }),
      ),
    ).toBe("material_requests_declaration_seat_check");
  });
});

describe("the agreed-terms pairs of the partial UNIQUE locks (R7, AC4)", () => {
  it("match_declines: one active reasoned decline per (org, person, agreement); a released row frees the lock", async () => {
    await inserts.match_declines(seatColumns({ kind: "agreement", agreementId }));
    expect(
      await violatedConstraint(
        inserts.match_declines(seatColumns({ kind: "agreement", agreementId })),
      ),
    ).toBe("match_declines_agreement_active_unique");
    await t.db
      .update(matchDeclines)
      .set({ releasedAt: new Date() })
      .where(eq(matchDeclines.agreementId, agreementId));
    await inserts.match_declines(seatColumns({ kind: "agreement", agreementId }));
    expect(await countRows("match_declines")).toBe(2);
  });

  it("material_requests: the offer floor's identity ask once per pair × agreement, one open ask per pair × kind per agreement", async () => {
    await inserts.material_requests(seatColumns({ kind: "agreement", agreementId }));
    // The answered ask leaves the open lock; the offer lock still holds — an
    // offer is one event, and its ask is never repeated by a second reach.
    await t.db
      .update(materialRequests)
      .set({ status: "fulfilled", resolution: "grant", resolvedAt: new Date() })
      .where(eq(materialRequests.agreementId, agreementId));
    expect(
      await violatedConstraint(
        inserts.material_requests(seatColumns({ kind: "agreement", agreementId })),
      ),
    ).toBe("material_requests_agreement_offer_unique");
    const adhoc = () =>
      t.db.insert(materialRequests).values({
        organizationId,
        agreementId,
        personId: person.id,
        origin: "adhoc",
        kind: "resume",
      });
    await adhoc();
    expect(await violatedConstraint(adhoc())).toBe("material_requests_agreement_open_unique");
  });
});

describe("the FK posture follows each table's job_id (R6, AC4)", () => {
  it("the four FK tables die with the agreement; the two opaque capture tables keep their rows", async () => {
    for (const table of TABLES) {
      await inserts[table](seatColumns({ kind: "agreement", agreementId }));
    }
    await t.db.delete(agreements).where(eq(agreements.id, agreementId));
    expect(await countRows("candidacy_decision_records")).toBe(0);
    expect(await countRows("match_declines")).toBe(0);
    expect(await countRows("material_requests")).toBe(0);
    expect(await countRows("evaluation_requests")).toBe(0);
    expect(await countRows("candidacy_transitions")).toBe(1);
    expect(await countRows("match_outcomes")).toBe(1);
  });

  it("creates the exclusive agreement axis in the first entry", () => {
    const { entries } = JSON.parse(readFileSync(journalPath, "utf8"));
    expect(entries[0]).toMatchObject({ idx: 0, tag: "0000_initial_schema" });
    const ddl = readFileSync(join(here, "..", "drizzle", "0000_initial_schema.sql"), "utf8");
    for (const table of TABLES)
      expect(ddl).toContain(
        `CONSTRAINT ${table}_seat_check CHECK ((num_nonnulls(job_id, agreement_id) = 1))`,
      );
  });
});
