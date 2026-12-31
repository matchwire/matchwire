import {
  type CandidateProfile,
  OPEN_THREAD_INPUT_VERSION,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { recordSharingEndConsentClosure, withdrawConsent } from "./consent";
import { recordSharingEndMaterialClosures } from "./material-disclosure";
import { closeThreadsForSharingEnd, openThread } from "./messaging";
import {
  consentRecords,
  materialConsentRecords,
  organizations,
  type Person,
  persons,
  profileImportSources,
  threads,
} from "./schema";
import { pairSharingClockClosedAt } from "./sharing-clock";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";
import { withTransaction } from "./transaction";

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Arm Person" } };

let t: TestDb;
let organizationId: string;
let otherOrganizationId: string;
let person: Person;
let employer: Person;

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
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "Different Company" }).returning(),
  ).id;
  person = first(
    await t.db
      .insert(persons)
      .values({ name: "Taro Arm", resume: resume as CandidateProfile })
      .returning(),
  );
  employer = first(
    await t.db
      .insert(persons)
      .values({ name: "Hana Recruiter", resume: resume as CandidateProfile })
      .returning(),
  );
});

/** A standing `full` grant, written the way the milestone seam writes one. */
async function seedFullGrant(orgId: string = organizationId): Promise<void> {
  await t.db.insert(consentRecords).values({
    provenance: "provided",
    occurredAt: new Date(Date.now() - 60_000),
    personToken: person.subjectToken,
    granteeOrganizationId: orgId,
    kind: "granted",
    level: "full",
    grantTrigger: "application",
  });
}

async function seedMaterial(): Promise<string> {
  return first(
    await t.db
      .insert(profileImportSources)
      .values({
        personId: person.id,
        kind: "file_document",
        ref: "imports/test/resume.pdf",
        label: "Resume.pdf",
        status: "drafted",
      })
      .returning(),
  ).id;
}

async function seedRoom(orgId: string = organizationId): Promise<string> {
  const thread = await openThread(t.db, {
    schemaVersion: OPEN_THREAD_INPUT_VERSION,
    organizationId: orgId,
    subject: { kind: "job", ref: crypto.randomUUID() },
    participants: [
      { personId: person.id, role: "candidate" },
      { personId: employer.id, role: "employer" },
    ],
  });
  return thread.id;
}

describe("recordSharingEndConsentClosure", () => {
  it("appends ONE withdrawn row stamped with the clock's trigger at the instant it was handed", async () => {
    await seedFullGrant();
    const occurredAt = new Date(Date.now() - 1_000);

    const result = await withTransaction(t.db, (tx) =>
      recordSharingEndConsentClosure(tx, {
        personToken: person.subjectToken,
        granteeOrganizationId: organizationId,
        occurredAt,
      }),
    );

    expect(result).toEqual({ withdrawn: true });
    const rows = (await t.db.select().from(consentRecords)).filter(
      (row) => row.kind === "withdrawn",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      provenance: "provided",
      personToken: person.subjectToken,
      granteeOrganizationId: organizationId,
      level: null,
      endTrigger: "engagement_ended",
      // The caller's instant, not the arm's own clock — every leg of one
      // closure must land at the same moment.
      occurredAt,
    });
  });

  it("writes nothing when the fold is not `full` — the person's own withdrawal, and a second visit", async () => {
    await seedFullGrant();
    await withdrawConsent(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      granteeOrganizationId: organizationId,
    });
    const before = await t.db.select().from(consentRecords);

    const own = await withTransaction(t.db, (tx) =>
      recordSharingEndConsentClosure(tx, {
        personToken: person.subjectToken,
        granteeOrganizationId: organizationId,
        occurredAt: new Date(),
      }),
    );
    expect(own).toEqual({ withdrawn: false });
    expect(await t.db.select().from(consentRecords)).toHaveLength(before.length);

    // And a pair the clock already closed: the same emptiness of effect.
    await seedFullGrant(otherOrganizationId);
    await withTransaction(t.db, (tx) =>
      recordSharingEndConsentClosure(tx, {
        personToken: person.subjectToken,
        granteeOrganizationId: otherOrganizationId,
        occurredAt: new Date(),
      }),
    );
    const afterFirst = await t.db.select().from(consentRecords);
    const second = await withTransaction(t.db, (tx) =>
      recordSharingEndConsentClosure(tx, {
        personToken: person.subjectToken,
        granteeOrganizationId: otherOrganizationId,
        occurredAt: new Date(),
      }),
    );
    expect(second).toEqual({ withdrawn: false });
    expect(await t.db.select().from(consentRecords)).toHaveLength(afterFirst.length);
  });

  it("touches only the named pair — another company's grant is untouched", async () => {
    await seedFullGrant();
    await seedFullGrant(otherOrganizationId);

    await withTransaction(t.db, (tx) =>
      recordSharingEndConsentClosure(tx, {
        personToken: person.subjectToken,
        granteeOrganizationId: organizationId,
        occurredAt: new Date(),
      }),
    );

    const withdrawn = (await t.db.select().from(consentRecords)).filter(
      (row) => row.kind === "withdrawn",
    );
    expect(withdrawn.map((row) => row.granteeOrganizationId)).toEqual([organizationId]);
  });
});

describe("recordSharingEndMaterialClosures", () => {
  it("closes every material the fold holds granted, with one trigger and one instant", async () => {
    await seedFullGrant();
    const materialId = await seedMaterial();
    // The grant is BACKDATED so the closure's instant is genuinely later: the
    // fold orders by `occurred_at`, so a closure stamped before its grant is
    // a row the fold ignores. The sweep reads its instant inside the pair's
    // transaction and so can never produce that, but the arm trusts what it
    // is handed — the fixture must therefore be honest about the order.
    await t.db.insert(materialConsentRecords).values({
      provenance: "provided",
      occurredAt: new Date(Date.now() - 60_000),
      personToken: person.subjectToken,
      materialId,
      kind: "company_granted",
      granteeOrganizationId: organizationId,
      grantTrigger: "application",
    });
    const occurredAt = new Date(Date.now() - 1_000);

    const result = await withTransaction(t.db, (tx) =>
      recordSharingEndMaterialClosures(tx, {
        personToken: person.subjectToken,
        granteeOrganizationId: organizationId,
        occurredAt,
      }),
    );

    expect(result).toEqual({ closed: 1 });
    const closures = (await t.db.select().from(materialConsentRecords)).filter(
      (row) => row.kind === "company_withdrawn",
    );
    expect(closures).toHaveLength(1);
    expect(closures[0]).toMatchObject({
      materialId,
      granteeOrganizationId: organizationId,
      endTrigger: "engagement_ended",
      occurredAt,
    });

    // A second visit finds the axis withdrawn and writes nothing.
    const rerun = await withTransaction(t.db, (tx) =>
      recordSharingEndMaterialClosures(tx, {
        personToken: person.subjectToken,
        granteeOrganizationId: organizationId,
        occurredAt: new Date(),
      }),
    );
    expect(rerun).toEqual({ closed: 0 });
    expect(await t.db.select().from(materialConsentRecords)).toHaveLength(2);
  });

  it("writes nothing for a pair holding no granted material", async () => {
    await seedFullGrant();
    await seedMaterial();
    const before = await t.db.select().from(materialConsentRecords);

    const result = await withTransaction(t.db, (tx) =>
      recordSharingEndMaterialClosures(tx, {
        personToken: person.subjectToken,
        granteeOrganizationId: organizationId,
        occurredAt: new Date(),
      }),
    );

    expect(result).toEqual({ closed: 0 });
    expect(await t.db.select().from(materialConsentRecords)).toHaveLength(before.length);
  });
});

describe("closeThreadsForSharingEnd", () => {
  it("stamps every open room of the pair — subjectless rooms included — and re-stamps none", async () => {
    const roomA = await seedRoom();
    const roomB = await seedRoom();
    const foreignRoom = await seedRoom(otherOrganizationId);
    const closedAt = new Date(Date.now() - 1_000);

    const result = await withTransaction(t.db, (tx) =>
      closeThreadsForSharingEnd(tx, { personId: person.id, organizationId, closedAt }),
    );

    expect(result).toEqual({ closed: 2 });
    for (const id of [roomA, roomB]) {
      const [room] = await t.db.select().from(threads).where(eq(threads.id, id));
      expect(room?.closedAt).toEqual(closedAt);
    }
    // Another company's room is not this pair's.
    const [foreign] = await t.db.select().from(threads).where(eq(threads.id, foreignRoom));
    expect(foreign?.closedAt).toBeNull();

    // Idempotence: the `closed_at IS NULL` predicate is what keeps the stamp
    // still — a moving stamp would walk the epoch boundary forward hourly.
    const rerun = await withTransaction(t.db, (tx) =>
      closeThreadsForSharingEnd(tx, {
        personId: person.id,
        organizationId,
        closedAt: new Date(),
      }),
    );
    expect(rerun).toEqual({ closed: 0 });
    const [stillA] = await t.db.select().from(threads).where(eq(threads.id, roomA));
    expect(stillA?.closedAt).toEqual(closedAt);
  });

  it("does not close a room the person only reads as the EMPLOYER side", async () => {
    const thread = await openThread(t.db, {
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      organizationId,
      subject: { kind: "job", ref: crypto.randomUUID() },
      participants: [
        { personId: employer.id, role: "candidate" },
        { personId: person.id, role: "employer" },
      ],
    });

    const result = await withTransaction(t.db, (tx) =>
      closeThreadsForSharingEnd(tx, { personId: person.id, organizationId, closedAt: new Date() }),
    );

    expect(result).toEqual({ closed: 0 });
    const [row] = await t.db.select().from(threads).where(eq(threads.id, thread.id));
    expect(row?.closedAt).toBeNull();
  });
});

describe("pairSharingClockClosedAt", () => {
  const boundary = (orgId: string = organizationId) =>
    withTransaction(t.db, (tx) =>
      pairSharingClockClosedAt(tx, {
        personId: person.id,
        personToken: person.subjectToken,
        granteeOrganizationId: orgId,
      }),
    );

  it("is null before any closure, and null for the person's OWN withdrawal", async () => {
    await seedFullGrant();
    expect(await boundary()).toBeNull();

    await withdrawConsent(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      granteeOrganizationId: organizationId,
    });
    // The person's own act ends nothing's epoch — only the clock does.
    expect(await boundary()).toBeNull();
  });

  it("is the GREATEST instant any closure leg wrote, and each leg alone can supply it", async () => {
    // Room only.
    const roomAt = new Date(Date.now() - 30_000);
    await seedRoom();
    await withTransaction(t.db, (tx) =>
      closeThreadsForSharingEnd(tx, { personId: person.id, organizationId, closedAt: roomAt }),
    );
    expect(await boundary()).toEqual(roomAt);

    // A LATER consent closure moves the boundary forward.
    await seedFullGrant();
    const consentAt = new Date(Date.now() - 10_000);
    await withTransaction(t.db, (tx) =>
      recordSharingEndConsentClosure(tx, {
        personToken: person.subjectToken,
        granteeOrganizationId: organizationId,
        occurredAt: consentAt,
      }),
    );
    expect(await boundary()).toEqual(consentAt);

    // An EARLIER material closure does not move it back.
    const materialId = await seedMaterial();
    await t.db.insert(materialConsentRecords).values({
      provenance: "provided",
      occurredAt: new Date(Date.now() - 20_000),
      personToken: person.subjectToken,
      materialId,
      kind: "company_withdrawn",
      granteeOrganizationId: organizationId,
      endTrigger: "engagement_ended",
    });
    expect(await boundary()).toEqual(consentAt);
  });

  it("is scoped to the pair — another company's closure is not this pair's boundary", async () => {
    await seedRoom(otherOrganizationId);
    await withTransaction(t.db, (tx) =>
      closeThreadsForSharingEnd(tx, {
        personId: person.id,
        organizationId: otherOrganizationId,
        closedAt: new Date(),
      }),
    );
    expect(await boundary()).toBeNull();
    expect(await boundary(otherOrganizationId)).not.toBeNull();
  });
});

describe("threads.updated_at (the timestamps convention)", () => {
  it("the sharing-end closure advances updated_at together with closed_at", async () => {
    const room = await seedRoom();
    const stale = new Date(Date.now() - 60_000);
    await t.db.update(threads).set({ updatedAt: stale }).where(eq(threads.id, room));
    await withTransaction(t.db, (tx) =>
      closeThreadsForSharingEnd(tx, { personId: person.id, organizationId, closedAt: new Date() }),
    );
    const [row] = await t.db.select().from(threads).where(eq(threads.id, room));
    expect(row?.closedAt).not.toBeNull();
    expect(row?.updatedAt.getTime()).toBeGreaterThan(stale.getTime());
  });
});
