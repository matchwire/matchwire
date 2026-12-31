import type { CandidateProfile } from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { transitionCandidacy } from "./candidacies";
import {
  getContactSharesForPerson,
  getOwnContactChannels,
  getSharedContactsForOrganization,
} from "./contact-share";
import { getDisclosurePoliciesForPerson, setDisclosurePolicy } from "./disclosure-policy";
import {
  confirmInterviewSlot,
  proposeInterviewSlot,
  recordInterviewVerdict,
} from "./interview-slots";
import { staffRecordViewer } from "./person-record-visibility";
import { deletePhone } from "./phone-verification";
import {
  contactShareRecords,
  disclosureEvents,
  disclosurePolicyRecords,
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
  reachMutualForTest,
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
    await t.db.insert(organizations).values({ name: "Contact Pair Ltd." }).returning(),
  ).id;
  person = await seedPerson("Taro Contact", "contact-taro@example.com");
  employerActor = await seedPerson("Hana Recruiter", "hr-hanako@example.com");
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

async function seedPerson(name: string, email: string | null): Promise<Person> {
  return first(
    await t.db
      .insert(persons)
      .values({ name, email, resume: resume as CandidateProfile })
      .returning(),
  );
}

/** The verified number, planted directly — tests are outside the choke sweep. */
async function registerPhone(personId: string, contactUse: boolean): Promise<void> {
  await t.db
    .update(persons)
    .set({ phone: "+818012345678", phoneContactUse: contactUse })
    .where(eq(persons.id, personId));
}

async function reachScheduling(): Promise<{ candidacyId: string; slotId: string }> {
  const { candidacy } = await openCandidacyForTest(t.db, { personId: person.id, jobId });
  await transitionCandidacy(t.db, staffRecordViewer(context()), {
    candidacyId: candidacy.id,
    to: "interviewing",
  });
  // In the past, so a verdict can follow (the interview is already done).
  const slot = await seedInterviewSlotForTest(t.db, context(), {
    candidacyId: candidacy.id,
    startsAt: daysFromNow(-1),
  });
  return { candidacyId: candidacy.id, slotId: slot.id };
}

async function contactRows() {
  return await t.db.select().from(contactShareRecords);
}

describe("policy stream and read for the contact subjects", () => {
  it("returns all three subjects with defaults (identity on_match, contacts on_scheduling)", async () => {
    expect(await getDisclosurePoliciesForPerson(t.db, person.id)).toEqual({
      identity: "on_match",
      email: "on_scheduling",
      phone: "on_scheduling",
    });
  });

  it("setDisclosurePolicy on a contact subject appends ONE row and writes nothing else", async () => {
    // The pair reaches scheduling FIRST — a later loosening must not sweep it.
    await setDisclosurePolicy(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      subject: "email",
      policy: "private",
    });
    await reachScheduling();
    expect(await contactRows()).toHaveLength(0);

    await setDisclosurePolicy(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      subject: "email",
      policy: "on_scheduling",
    });
    expect(await contactRows()).toHaveLength(0);
    expect(await t.db.select().from(disclosurePolicyRecords)).toHaveLength(2);
    expect(await getDisclosurePoliciesForPerson(t.db, person.id)).toMatchObject({
      email: "on_scheduling",
    });
  });
});

describe("the ledger's grant_trigger vocabulary (the CHECK)", () => {
  it("accepts the reach vocabulary and `request` (the explicit answer) and nothing else", async () => {
    const insert = (grantTrigger: string) =>
      t.db
        .insert(contactShareRecords)
        .values({
          provenance: "provided",
          occurredAt: new Date(),
          personToken: person.subjectToken,
          granteeOrganizationId: organizationId,
          subject: "phone",
          // The CHECK is the last line — the insert bypasses the choke on purpose.
          grantTrigger: grantTrigger as "request",
        })
        .then(
          () => undefined,
          (e: unknown) => e as Error & { cause?: Error },
        );
    expect(await insert("request")).toBeUndefined();
    const error = await insert("manual");
    expect(`${error?.message} ${error?.cause?.message ?? ""}`).toMatch(
      /contact_share_records_grant_trigger_check/,
    );
    expect(await contactRows()).toMatchObject([{ subject: "phone", grantTrigger: "request" }]);
  });
});

describe("contact arm of the auto-open seam", () => {
  it("the scheduling reach writes the default person's email grant — one value-free row, trigger=scheduling", async () => {
    await reachScheduling();
    const rows = await contactRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      personToken: person.subjectToken,
      granteeOrganizationId: organizationId,
      subject: "email",
      grantTrigger: "scheduling",
    });
    // Value-free: the ledger names the channel, never the address.
    expect(Object.keys(rows[0] ?? {})).not.toContain("email");
  });

  it("a contact-use verified number rides the same reach; an auth-only number does not (D-014)", async () => {
    await registerPhone(person.id, true);
    await reachScheduling();
    expect((await contactRows()).map((row) => row.subject).sort()).toEqual(["email", "phone"]);

    await truncateAll(t.db);
    organizationId = first(
      await t.db.insert(organizations).values({ name: "Auth Pair Ltd." }).returning(),
    ).id;
    person = await seedPerson("Jiro Auth", "auth-jiro@example.com");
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
    await registerPhone(person.id, false);
    await reachScheduling();
    expect((await contactRows()).map((row) => row.subject)).toEqual(["email"]);
  });

  it("a person with no email and no number produces no rows at any reach", async () => {
    person = await seedPerson("Saburo NoContact", null);
    const { candidacyId, slotId } = await reachScheduling();
    await confirmInterviewSlot(t.db, context(), { slotId });
    await recordInterviewVerdict(t.db, context(), { slotId, verdict: "passed" });
    expect(await contactRows()).toHaveLength(0);
    expect(candidacyId).toBeTruthy();
  });

  it("on_match fires at the pair's mutual reach; on_interview_passed waits for the verdict; private never fires (subject×policy parametric)", async () => {
    await setDisclosurePolicy(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      subject: "email",
      policy: "on_match",
    });
    // phone: on_interview_passed — present and contact-use from the start.
    await registerPhone(person.id, true);
    await setDisclosurePolicy(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      subject: "phone",
      policy: "on_interview_passed",
    });
    const { candidacy } = await openCandidacyForTest(t.db, { personId: person.id, jobId });
    await reachMutualForTest(t.db, {
      personId: person.id,
      jobId,
      employerToken: employerActor.subjectToken,
    });
    expect(await contactRows()).toMatchObject([
      { subject: "email", grantTrigger: "mutual_interest" },
    ]);

    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "interviewing",
    });
    const slot = await seedInterviewSlotForTest(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(-1),
    });
    expect(await contactRows()).toHaveLength(1);
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
    await recordInterviewVerdict(t.db, context(), { slotId: slot.id, verdict: "passed" });
    const rows = await contactRows();
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.subject === "phone")).toMatchObject({
      grantTrigger: "interview_passed",
    });
  });

  it("a private contact policy never auto-grants — not even at the passed verdict", async () => {
    await registerPhone(person.id, true);
    for (const subject of ["email", "phone"] as const) {
      await setDisclosurePolicy(t.db, {
        personId: person.id,
        actorPersonId: person.id,
        subject,
        policy: "private",
      });
    }
    const { slotId } = await reachScheduling();
    await confirmInterviewSlot(t.db, context(), { slotId });
    await recordInterviewVerdict(t.db, context(), { slotId, verdict: "passed" });
    expect(await contactRows()).toHaveLength(0);
  });

  it("a re-fired reach never duplicates the (pair, subject) row (idempotent)", async () => {
    const { candidacyId } = await reachScheduling();
    // A second slot proposal is a second scheduling reach of the same pair.
    await proposeInterviewSlot(t.db, context(), {
      candidacyId,
      startsAt: daysFromNow(5),
    });
    expect(await contactRows()).toHaveLength(1);
  });

  it("registering or promoting a number after the reach writes nothing (non-retroactive)", async () => {
    await reachScheduling();
    expect((await contactRows()).map((row) => row.subject)).toEqual(["email"]);
    // Registration and promotion are settings writes — no seam runs, so the
    // already-reached pair gains no phone row.
    await registerPhone(person.id, false);
    await t.db.update(persons).set({ phoneContactUse: true }).where(eq(persons.id, person.id));
    expect((await contactRows()).map((row) => row.subject)).toEqual(["email"]);
  });
});

describe("getContactSharesForPerson", () => {
  it("returns name-resolved grant rows and stays oracle-free", async () => {
    await registerPhone(person.id, true);
    await reachScheduling();
    const shares = await getContactSharesForPerson(t.db, person.id);
    expect(shares).toHaveLength(2);
    expect(shares?.[0]).toMatchObject({
      organizationId,
      organizationName: "Contact Pair Ltd.",
      grantTrigger: "scheduling",
    });
    expect(await getContactSharesForPerson(t.db, "garbage")).toBeNull();
  });
});

describe("getSharedContactsForOrganization (the employer-facing reader)", () => {
  const read = (personId = person.id, granteeOrganizationId = organizationId) =>
    getSharedContactsForOrganization(t.db, { organizationId: granteeOrganizationId, personId });

  it("composes the ledger row with the current value: the email, and the number only while it is contact-use", async () => {
    await registerPhone(person.id, true);
    await reachScheduling();
    expect(await read()).toEqual({ email: "contact-taro@example.com", phone: "+818012345678" });

    // The row stays (grant-only); the value it names went out of the
    // sharing world — a demotion to auth-only, then a deletion.
    await t.db.update(persons).set({ phoneContactUse: false }).where(eq(persons.id, person.id));
    expect(await read()).toEqual({ email: "contact-taro@example.com", phone: null });
    await t.db.update(persons).set({ phoneContactUse: true }).where(eq(persons.id, person.id));
    expect((await read()).phone).toBe("+818012345678");
    await deletePhone(t.db, { personId: person.id });
    expect(await read()).toEqual({ email: "contact-taro@example.com", phone: null });
    expect((await contactRows()).map((row) => row.subject).sort()).toEqual(["email", "phone"]);
  });

  it("an auth-only number never opened a row, so only the email reads", async () => {
    await registerPhone(person.id, false);
    await reachScheduling();
    expect(await read()).toEqual({ email: "contact-taro@example.com", phone: null });
  });

  it("no row → nothing (the value alone is not a share); another organization's row → nothing; the sign-in email's change reads through", async () => {
    await registerPhone(person.id, true);
    expect(await read()).toEqual({ email: null, phone: null });
    await reachScheduling();
    const otherOrganizationId = first(
      await t.db.insert(organizations).values({ name: "Unrelated Ltd." }).returning(),
    ).id;
    expect(await read(person.id, otherOrganizationId)).toEqual({ email: null, phone: null });
    await t.db
      .update(persons)
      .set({ email: "contact-taro-renamed@example.com" })
      .where(eq(persons.id, person.id));
    expect((await read()).email).toBe("contact-taro-renamed@example.com");
  });

  it("is oracle-free and writes nothing — no disclosure_events row for a read", async () => {
    await registerPhone(person.id, true);
    await reachScheduling();
    const eventsBefore = (await t.db.select().from(disclosureEvents)).length;
    expect(await read("garbage")).toEqual({ email: null, phone: null });
    expect(await read(crypto.randomUUID())).toEqual({ email: null, phone: null });
    expect((await read()).email).toBe("contact-taro@example.com");
    expect(await t.db.select().from(disclosureEvents)).toHaveLength(eventsBefore);
    expect(await contactRows()).toHaveLength(2);
  });
});

describe("getOwnContactChannels (the person-facing reader)", () => {
  it("email only: the sign-in email reads, the phone is null", async () => {
    expect(await getOwnContactChannels(t.db, person.id)).toEqual({
      email: "contact-taro@example.com",
      phone: null,
    });
  });

  it("a contact-use number reads beside the email — no grant row is needed for one's own values", async () => {
    await registerPhone(person.id, true);
    expect(await getOwnContactChannels(t.db, person.id)).toEqual({
      email: "contact-taro@example.com",
      phone: "+818012345678",
    });
    expect(await contactRows()).toHaveLength(0);
  });

  it("an auth-only number does not exist in the sharing world, so it reads null (D-014)", async () => {
    await registerPhone(person.id, false);
    expect(await getOwnContactChannels(t.db, person.id)).toEqual({
      email: "contact-taro@example.com",
      phone: null,
    });
  });

  it("a missing or garbage person reads both null and writes nothing", async () => {
    const eventsBefore = (await t.db.select().from(disclosureEvents)).length;
    expect(await getOwnContactChannels(t.db, "garbage")).toEqual({ email: null, phone: null });
    expect(await getOwnContactChannels(t.db, crypto.randomUUID())).toEqual({
      email: null,
      phone: null,
    });
    expect(await t.db.select().from(disclosureEvents)).toHaveLength(eventsBefore);
  });
});
