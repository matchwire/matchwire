import { randomUUID } from "node:crypto";
import type { CandidateProfile } from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { recordImpressions } from "./impressions";
import { listJobFitPairsForPerson } from "./job-fit-person-pairs";
import { registerMatchDeclineCore } from "./match-declines";
import {
  agreements,
  candidacies,
  interests,
  jobs,
  matchRankings,
  organizations,
  type Person,
  persons,
  requisitions,
} from "./schema";
import { createTestDb, first, seedJob, type TestDb, truncateAll } from "./testing/harness";
import { withTransaction } from "./transaction";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

const NOW = new Date("2026-09-18T03:00:00Z"); // clock-free: every listJobFitPairsForPerson call receives NOW
const DAY = 24 * 60 * 60 * 1000;

let t: TestDb;
let organizationId: string;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = await seedOrganization("Acme Ltd.");
});

async function seedOrganization(name: string): Promise<string> {
  return first(await t.db.insert(organizations).values({ name }).returning()).id;
}

async function seedPerson(name = "Taro Candidate"): Promise<Person> {
  return first(
    await t.db
      .insert(persons)
      .values({
        name,
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } } as CandidateProfile,
      })
      .returning(),
  );
}

/** The room rail showed `person` under `jobId`, `daysAgo` days before {@link NOW}. */
async function exposed(
  person: Person,
  jobId: string,
  options: { orgId?: string; daysAgo?: number; surface?: string } = {},
): Promise<void> {
  await recordImpressions(t.db, { organizationId: options.orgId ?? organizationId }, [
    {
      viewerToken: randomUUID(),
      itemKind: "person",
      itemRef: person.subjectToken,
      surface: options.surface ?? "web:candidate-match",
      rank: 0,
      setHash: "hash",
      rankerVersion: "test",
      provenance: "observed",
      occurredAt: new Date(NOW.getTime() - (options.daysAgo ?? 1) * DAY),
      context: { jobId },
    },
  ]);
}

async function candidacy(
  person: Person,
  jobId: string,
  options: { state?: "applied" | "declined"; appliedAt?: Date } = {},
): Promise<void> {
  const seat = first(
    await t.db.insert(requisitions).values({ organizationId, jobId, state: "open" }).returning(),
  );
  await t.db.insert(candidacies).values({
    organizationId,
    requisitionId: seat.id,
    personId: person.id,
    state: options.state ?? "applied",
    appliedAt: options.appliedAt ?? NOW,
    stateChangedAt: NOW,
  });
}

/** One interest event on the pair, written straight onto the append-only stream. */
async function interest(
  person: Person,
  jobId: string,
  event: {
    direction: "person_to_job" | "job_to_person";
    kind: string;
    minutesAgo?: number;
    orgId?: string;
  },
): Promise<void> {
  await t.db.insert(interests).values({
    organizationId: event.orgId ?? organizationId,
    provenance: "provided",
    occurredAt: new Date(NOW.getTime() - (event.minutesAgo ?? 60) * 60_000),
    actorToken: randomUUID(),
    direction: event.direction,
    personToken: person.subjectToken,
    jobId,
    kind: event.kind,
  });
}

async function ranked(person: Person, jobId: string, rank: number, orgId = organizationId) {
  await t.db.insert(matchRankings).values({
    direction: "person_to_job",
    organizationId: orgId,
    personId: person.id,
    jobId,
    rank,
    forwardScore: 0.5,
    fusedScore: 0.5,
    rankingCount: 1,
    retrievers: ["dense"],
    sections: [],
    rankerVersion: "test",
    computedAt: NOW,
  });
}

const read = (person: Person) => listJobFitPairsForPerson(t.db, { personId: person.id, now: NOW });

describe("the order — company acting, then the person's interest, then the engine's matches (AC4)", () => {
  it("returns proposal and live-candidacy pairs first (by the person's rank), then the interested pair, then the rest by rank", async () => {
    const person = await seedPerson();
    // Seeded in an order that is NOT the expected one, with ranks that cut across the tiers.
    const e = await seedJob(t.db, organizationId, { title: "E" });
    const c = await seedJob(t.db, organizationId, { title: "C" });
    const b = await seedJob(t.db, organizationId, { title: "B" });
    const d = await seedJob(t.db, organizationId, { title: "D" });
    const a = await seedJob(t.db, organizationId, { title: "A" });
    await exposed(person, e);
    await exposed(person, d);
    await exposed(person, c);
    await exposed(person, a);
    await candidacy(person, b, { appliedAt: new Date("2026-09-10T00:00:00Z") });
    await interest(person, a, { direction: "job_to_person", kind: "offered" });
    await interest(person, c, { direction: "person_to_job", kind: "interested" });
    await ranked(person, a, 7);
    await ranked(person, b, 9);
    await ranked(person, c, 0);
    await ranked(person, d, 3);
    await ranked(person, e, 4);

    expect(await read(person)).toEqual([
      { organizationId, jobId: a },
      { organizationId, jobId: b, appliedAt: new Date("2026-09-10T00:00:00Z") },
      { organizationId, jobId: c },
      { organizationId, jobId: d },
      { organizationId, jobId: e },
    ]);
  });

  it("reads the tier off the interest FOLD: a withdrawn interest and a proposal the company took back fall to the last tier; unranked pairs follow ranked ones by job id", async () => {
    const person = await seedPerson();
    const withdrawn = await seedJob(t.db, organizationId, { title: "withdrawn" });
    const declined = await seedJob(t.db, organizationId, { title: "declined" });
    const unrankedOne = await seedJob(t.db, organizationId, { title: "unranked-1" });
    const unrankedTwo = await seedJob(t.db, organizationId, { title: "unranked-2" });
    for (const jobId of [withdrawn, declined, unrankedOne, unrankedTwo]) {
      await exposed(person, jobId);
    }
    await interest(person, withdrawn, {
      direction: "person_to_job",
      kind: "interested",
      minutesAgo: 120,
    });
    await interest(person, withdrawn, {
      direction: "person_to_job",
      kind: "withdrawn",
      minutesAgo: 30,
    });
    await interest(person, declined, {
      direction: "job_to_person",
      kind: "offered",
      minutesAgo: 120,
    });
    await interest(person, declined, {
      direction: "job_to_person",
      kind: "declined",
      minutesAgo: 30,
    });
    await ranked(person, declined, 1);
    await ranked(person, withdrawn, 2);

    expect((await read(person)).map((pair) => pair.jobId)).toEqual([
      declined,
      withdrawn,
      ...[unrankedOne, unrankedTwo].sort(),
    ]);
  });
});

describe("the set — the floor's universe narrowed to the person (AC5)", () => {
  it("leaves out a stale exposure, another surface's exposure, an ended candidacy and the agreement seat; spans organizations", async () => {
    const person = await seedPerson();
    const otherOrg = await seedOrganization("Separate Company");
    const recent = await seedJob(t.db, organizationId, { title: "recent" });
    const elsewhere = await seedJob(t.db, otherOrg, { title: "elsewhere" });
    const stale = await seedJob(t.db, organizationId, { title: "stale" });
    const otherSurface = await seedJob(t.db, organizationId, { title: "other-surface" });
    const ended = await seedJob(t.db, organizationId, { title: "ended" });
    // Seen ONLY on the home / Decisions tab, and only through the representative AI:
    // the company's other two matched-candidates faces are the same universe as the room rail.
    const onDecisions = await seedJob(t.db, organizationId, { title: "on-decisions" });
    const onMcp = await seedJob(t.db, organizationId, { title: "on-mcp" });
    // Every job below is one the engine ranked for the person, so what keeps a pair out is the
    // window, the surface or the candidacy's state — never the organization narrowing (last test).
    await ranked(person, recent, 0);
    await ranked(person, elsewhere, 1, otherOrg);
    await ranked(person, stale, 2);
    await ranked(person, otherSurface, 3);
    await ranked(person, ended, 4);
    await ranked(person, onDecisions, 5);
    await ranked(person, onMcp, 6);
    await exposed(person, recent, { daysAgo: 13 });
    await exposed(person, onDecisions, { surface: "decisions:matched-candidates" });
    await exposed(person, onMcp, { surface: "mcp:matched-candidates" });
    // The same pair on two faces is still one pair.
    await exposed(person, recent, { surface: "decisions:matched-candidates" });
    await exposed(person, elsewhere, { orgId: otherOrg });
    await exposed(person, stale, { daysAgo: 15 });
    // A person row under a surface outside the set (the candidate-side round's name) joins nothing.
    await exposed(person, otherSurface, { surface: "decisions:match-round" });
    await candidacy(person, ended, { state: "declined" });
    // The agreement seat names no job: a live candidacy on it is not a pair.
    const agreementId = first(
      await t.db
        .insert(agreements)
        .values({
          organizationId,
          personId: person.id,
          origin: "proposal",
          recordedAt: NOW,
          answer: "proceed",
          answeredAt: NOW,
        })
        .returning(),
    ).id;
    const seat = first(
      await t.db
        .insert(requisitions)
        .values({ organizationId, agreementId, state: "open" })
        .returning(),
    );
    await t.db.insert(candidacies).values({
      organizationId,
      requisitionId: seat.id,
      personId: person.id,
      state: "applied",
      appliedAt: NOW,
      stateChangedAt: NOW,
    });
    // Another person's exposure under the same job never enters this person's list.
    await exposed(await seedPerson("Hana Other"), stale);

    const pairs = await read(person);

    expect(pairs).toHaveLength(4);
    expect(pairs).toEqual(
      expect.arrayContaining([
        { organizationId, jobId: recent },
        { organizationId: otherOrg, jobId: elsewhere },
        { organizationId, jobId: onDecisions },
        { organizationId, jobId: onMcp },
      ]),
    );
  });

  it("a job the person's interest stands on — no candidacy, no exposure — is a pair in the second tier; a withdrawn interest, a proposed pair and a passed pair are not", async () => {
    const person = await seedPerson();
    // The interest leg reads published jobs only (an interest is written on a published job).
    const published = { publishedAt: NOW };
    const interestedOnly = await seedJob(t.db, organizationId, {
      title: "interested-only",
      ...published,
    });
    const exposedToo = await seedJob(t.db, organizationId, { title: "exposed-too", ...published });
    const withdrawn = await seedJob(t.db, organizationId, { title: "withdrawn", ...published });
    const proposed = await seedJob(t.db, organizationId, { title: "proposed", ...published });
    const passed = await seedJob(t.db, organizationId, { title: "passed", ...published });
    const unpublishedSince = await seedJob(t.db, organizationId, {
      title: "unpublished-since",
      ...published,
    });
    const otherOrg = await seedOrganization("Separate Company");
    const elsewhere = await seedJob(t.db, otherOrg, { title: "elsewhere", ...published });
    await ranked(person, exposedToo, 0);
    await ranked(person, interestedOnly, 1);
    await interest(person, interestedOnly, { direction: "person_to_job", kind: "interested" });
    await interest(person, exposedToo, { direction: "person_to_job", kind: "interested" });
    await exposed(person, exposedToo);
    await interest(person, withdrawn, { direction: "person_to_job", kind: "interested" });
    await interest(person, withdrawn, {
      direction: "person_to_job",
      kind: "withdrawn",
      minutesAgo: 30,
    });
    await interest(person, proposed, { direction: "person_to_job", kind: "interested" });
    await interest(person, proposed, {
      direction: "job_to_person",
      kind: "offered",
      minutesAgo: 30,
    });
    await interest(person, passed, { direction: "person_to_job", kind: "interested" });
    await interest(person, unpublishedSince, { direction: "person_to_job", kind: "interested" });
    await t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, unpublishedSince));
    const staff = await seedPerson("Taro Recruiter");
    await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(
        tx,
        { organizationId },
        {
          personId: person.id,
          seat: { kind: "job", jobId: passed },
          kind: "match_passed",
          decidedBy: staff.id,
        },
      ),
    );
    await interest(person, elsewhere, {
      direction: "person_to_job",
      kind: "interested",
      orgId: otherOrg,
    });

    // The interested pairs by rank, then the other organization's interested pair (unranked,
    // tier 2 all). The proposed pair is mutual — off the interest leg, and with no candidacy and
    // no exposure it is on no leg at all until screening opens the candidacy. The job unpublished
    // since the interest is off the leg too: the company's faces no longer list it.
    expect(await read(person)).toEqual([
      { organizationId, jobId: exposedToo },
      { organizationId, jobId: interestedOnly },
      { organizationId: otherOrg, jobId: elsewhere },
    ]);
  });

  it("one pair that is both a live candidacy and an exposure is returned once, carrying the newest candidacy's appliedAt", async () => {
    const person = await seedPerson();
    const jobId = await seedJob(t.db, organizationId);
    await exposed(person, jobId);
    await candidacy(person, jobId, { appliedAt: new Date("2026-09-01T00:00:00Z") });

    expect(await read(person)).toEqual([
      { organizationId, jobId, appliedAt: new Date("2026-09-01T00:00:00Z") },
    ]);
  });

  it("reads empty for an erased person, an unknown person and a garbage id", async () => {
    const person = await seedPerson();
    const jobId = await seedJob(t.db, organizationId);
    await ranked(person, jobId, 0);
    await exposed(person, jobId);
    expect(await read(person)).toHaveLength(1);

    await t.db.delete(persons).where(eq(persons.id, person.id));

    expect(await read(person)).toEqual([]);
    expect(await listJobFitPairsForPerson(t.db, { personId: randomUUID(), now: NOW })).toEqual([]);
    expect(await listJobFitPairsForPerson(t.db, { personId: "not-a-uuid", now: NOW })).toEqual([]);
  });

  it("asks the exposure log only under organizations that hold a row about the person — the stated limit", async () => {
    // `impressions` is indexed organization-first, so the read names its organizations: those with a
    // card, a ranking row, an interest or a live candidacy for this person. The room rail serves
    // cards and answered pairs only, so a real exposure always has one; a bare log row with none is
    // left to the daily floor. Pinned so the limit cannot widen or vanish silently.
    const person = await seedPerson();
    const bare = await seedJob(t.db, organizationId, { title: "bare" });
    await exposed(person, bare);
    expect(await read(person)).toEqual([]);

    // Any one of the four rows, under the same organization, brings the exposure into the read —
    // and a standing interest is a pair of its own, tiered before the bare exposure.
    const sibling = await seedJob(t.db, organizationId, { title: "sibling", publishedAt: NOW });
    await interest(person, sibling, { direction: "person_to_job", kind: "interested" });
    expect(await read(person)).toEqual([
      { organizationId, jobId: sibling },
      { organizationId, jobId: bare },
    ]);
  });
});
