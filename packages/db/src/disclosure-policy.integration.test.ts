import type { CandidateProfile } from "@matchwire/schema";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { transitionCandidacy } from "./candidacies";
import { withdrawConsent } from "./consent";
import {
  type DisclosurePolicyRefusedError,
  getDisclosurePoliciesForPerson,
  setDisclosurePolicy,
} from "./disclosure-policy";
import { recordInterest } from "./interests";
import {
  confirmInterviewSlot,
  proposeInterviewSlot,
  recordInterviewVerdict,
} from "./interview-slots";
import { staffRecordViewer } from "./person-record-visibility";
import {
  consentRecords,
  disclosurePolicyRecords,
  disclosureEvents,
  jobs,
  organizations,
  type Person,
  persons,
} from "./schema";
import {
  createTestDb,
  first,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
  seedInterviewSlotForTest,
} from "./testing/harness";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

const daysFromNow = (days: number) => new Date(Date.now() + days * 24 * 60 * 60 * 1000);

let t: TestDb;
let organizationId: string;
let person: Person;
let employerActor: Person;
let jobId: string;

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
    await t.db.insert(organizations).values({ name: "Name Pair Ltd." }).returning(),
  ).id;
  person = await seedPerson("Taro Disclosure");
  employerActor = await seedPerson("Hana Recruiter");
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
});

async function seedPerson(name: string): Promise<Person> {
  return first(
    await t.db
      .insert(persons)
      .values({ name, resume: resume as CandidateProfile })
      .returning(),
  );
}

async function completeMutual(): Promise<void> {
  // Candidate first: the employer's strong interest requires a formed pair.
  await recordInterest(t.db, context(), {
    actorToken: person.subjectToken,
    direction: "person_to_job",
    kind: "interested",
    personToken: person.subjectToken,
    jobId,
  });
  await recordInterest(t.db, context(), {
    actorToken: employerActor.subjectToken,
    direction: "job_to_person",
    kind: "offered",
    personToken: person.subjectToken,
    jobId,
  });
}

async function grantRows() {
  return await t.db.select().from(consentRecords);
}

describe("setDisclosurePolicy — the person-level policy choke", () => {
  it("appends ONE stream row and writes nothing else (non-retroactivity is structural)", async () => {
    // The pair reached match BEFORE the person loosens their policy: mutual
    // under a private policy grants nothing.
    await setDisclosurePolicy(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      subject: "identity",
      policy: "private",
    });
    await completeMutual();
    expect(await grantRows()).toHaveLength(0);

    // Loosening back to the default writes only the policy row — no grant
    // appears for the already-reached pair, and no disclosure receipt either.
    await setDisclosurePolicy(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      subject: "identity",
      policy: "on_match",
    });
    expect(await grantRows()).toHaveLength(0);
    expect(await t.db.select().from(disclosureEvents)).toHaveLength(0);
    expect(await t.db.select().from(disclosurePolicyRecords)).toHaveLength(2);
  });

  it("the stream is append-only at the DB layer: UPDATE and DELETE are refused by the trigger", async () => {
    await setDisclosurePolicy(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      subject: "identity",
      policy: "private",
    });
    expect(await t.db.select().from(disclosurePolicyRecords)).toHaveLength(1);

    // Drizzle wraps the pg error, so the trigger's text lives on `cause`.
    const failure = async (write: Promise<unknown>) =>
      await write.then(
        () => "",
        (e: Error & { cause?: Error }) => `${e.message} ${e.cause?.message ?? ""}`,
      );
    await expect(
      failure(t.db.update(disclosurePolicyRecords).set({ policy: "on_match" })),
    ).resolves.toMatch(/append-only/);
    await expect(failure(t.db.delete(disclosurePolicyRecords))).resolves.toMatch(/append-only/);
    expect(await t.db.select().from(disclosurePolicyRecords)).toHaveLength(1);
  });

  it("refuses not_self and person_not_found typed, writing nothing", async () => {
    await expect(
      setDisclosurePolicy(t.db, {
        personId: person.id,
        actorPersonId: employerActor.id,
        subject: "identity",
        policy: "private",
      }),
    ).rejects.toMatchObject({ reason: "not_self" } satisfies Partial<DisclosurePolicyRefusedError>);
    await expect(
      setDisclosurePolicy(t.db, {
        personId: "not-a-person",
        actorPersonId: "not-a-person",
        subject: "identity",
        policy: "private",
      }),
    ).rejects.toMatchObject({
      reason: "person_not_found",
    } satisfies Partial<DisclosurePolicyRefusedError>);
    expect(await t.db.select().from(disclosurePolicyRecords)).toHaveLength(0);
  });

  it("folds latest-wins and resolves an empty stream to the per-subject defaults", async () => {
    expect(await getDisclosurePoliciesForPerson(t.db, person.id)).toEqual({
      identity: "on_match",
      email: "on_scheduling",
      phone: "on_scheduling",
    });
    await setDisclosurePolicy(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      subject: "identity",
      policy: "private",
    });
    await setDisclosurePolicy(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      subject: "identity",
      policy: "on_interview_passed",
    });
    expect(await getDisclosurePoliciesForPerson(t.db, person.id)).toEqual({
      identity: "on_interview_passed",
      email: "on_scheduling",
      phone: "on_scheduling",
    });
    expect(await getDisclosurePoliciesForPerson(t.db, "garbage")).toBeNull();
  });
});

describe("identity arm of the auto-open seam (ADR-0200)", () => {
  it("the mutual transition writes the granted/full/consent row the decision screen promises, trigger=mutual_interest", async () => {
    await completeMutual();
    const rows = await grantRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      personToken: person.subjectToken,
      granteeOrganizationId: organizationId,
      kind: "granted",
      level: "full",
      grantTrigger: "mutual_interest",
    });
  });

  it("a second reach of the same pair never duplicates the grant (idempotent)", async () => {
    await completeMutual();
    // Applying after the mutual is a second match reach of the same pair.
    await openCandidacyForTest(t.db, { personId: person.id, jobId });
    expect(await grantRows()).toHaveLength(1);
  });

  it("a standing withdrawal is never passed over by a later reach (ADR-0109)", async () => {
    // The mutual reach grants under the default on_match policy …
    await completeMutual();
    const { candidacy } = await openCandidacyForTest(t.db, { personId: person.id, jobId });
    await withdrawConsent(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      granteeOrganizationId: organizationId,
    });
    // … and a later reach — a passed interview — must not re-grant.
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "interviewing",
    });
    const slot = await seedInterviewSlotForTest(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(-1),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
    await recordInterviewVerdict(t.db, context(), { slotId: slot.id, verdict: "passed" });

    const rows = await grantRows();
    expect(rows.filter((row) => row.kind === "granted")).toHaveLength(1);
    expect(rows.at(-1)?.kind).toBe("withdrawn");
  });

  it("a deferred policy (on_interview_passed) writes no grant on applying and grants at the passed verdict", async () => {
    await setDisclosurePolicy(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      subject: "identity",
      policy: "on_interview_passed",
    });
    const { candidacy } = await openCandidacyForTest(t.db, { personId: person.id, jobId });
    expect(await grantRows()).toHaveLength(0);

    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "interviewing",
    });
    const slot = await seedInterviewSlotForTest(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(-1),
    });
    expect(await grantRows()).toHaveLength(0);
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
    await recordInterviewVerdict(t.db, context(), { slotId: slot.id, verdict: "passed" });

    const rows = await grantRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "granted",
      level: "full",
      grantTrigger: "interview_passed",
    });
  });

  it("an on_scheduling policy waits past applying and grants at the slot proposal, trigger=scheduling", async () => {
    await setDisclosurePolicy(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      subject: "identity",
      policy: "on_scheduling",
    });
    const { candidacy } = await openCandidacyForTest(t.db, { personId: person.id, jobId });
    expect(await grantRows()).toHaveLength(0);

    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "interviewing",
    });
    await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(3),
    });
    const rows = await grantRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "granted", level: "full", grantTrigger: "scheduling" });
  });

  it("a private policy never auto-grants — not even at the offered reach", async () => {
    await setDisclosurePolicy(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      subject: "identity",
      policy: "private",
    });
    const { candidacy } = await openCandidacyForTest(t.db, { personId: person.id, jobId });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "interviewing",
    });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "offered",
    });
    expect(await grantRows()).toHaveLength(0);
  });
});
