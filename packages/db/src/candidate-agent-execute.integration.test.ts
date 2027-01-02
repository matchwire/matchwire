import {
  type CandidateProfile,
  type PrivateConditionRule,
  DEFAULT_INTERVIEW_LEAD_TIME,
  JOB_POSTING_VERSION,
  type JobPosting,
  OPEN_THREAD_INPUT_VERSION,
  POST_MESSAGE_INPUT_VERSION,
  leadTimeBoundary,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addAvailabilitySlot,
  deleteAvailabilitySlot,
  listAvailabilitySlots,
} from "./availability-slots";
import { answerProposalTermsCore, recordProposalTermsCore } from "./agreements";
import { listCandidateDecisionsPage } from "./candidate-decisions";
import { runCandidateAgentExecute } from "./candidate-agent-execute";
import { setPersonInterviewLeadTime, setPersonTimeZone } from "./candidate-profile";
import {
  confirmInterviewSlot,
  confirmInterviewSlotTx,
  proposeConversationInterviewSlot,
  respondToInterviewSlot,
} from "./interview-slots";
import { recordInterest } from "./interests";
import { saveJobPeople } from "./job-staff";
import { openThread, postMessage } from "./messaging";
import {
  candidatePrivateConditions,
  delegationConsumptions,
  interests,
  interviewSlots,
  jobs,
  matchDeclines,
  messages,
  notificationDeliveries,
  organizations,
  orgMemberships,
  type Person,
  persons,
} from "./schema";
import { listConversationsForPerson } from "./conversation-inbox";
import { listPrivateConditionRows } from "./private-conditions";
import { grantStandingDelegation, revokeStandingDelegation } from "./standing-delegations";
import { behindUncommitted } from "./testing/lock-race";
import { withTransaction } from "./transaction";
import {
  createTestDb,
  first,
  recordingDb,
  seedEngineExposure,
  type TestDb,
  truncateAll,
  utcNoonOf,
} from "./testing/harness";

const OCCUPATION = "00000000-0000-4000-8000-00000000805a";
const ONBOARDED = new Date("2026-07-01T00:00:00Z");

let t: TestDb;
let organizationId: string;

const context = () => ({ organizationId });

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
afterEach(() => {
  vi.useRealTimers();
});

beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "Acme Ltd." }).returning(),
  ).id;
});

const DESIRES = {
  desiredOccupations: [{ id: OCCUPATION, name: "Engineer" }],
  desiredLocations: ["JP-13"],
  desiredSalaries: [{ currency: "JPY", min: 5_000_000, unit: "YEAR" as const }],
  desiredOfficeFrequency: { min: "remote_only" as const, max: "office_1_2_days" as const },
};

/** Work + skills + summary present, so the person reads as match-ready. */
const FULL_MATERIAL = {
  work: [
    {
      name: "Payments Ltd.",
      position: "Software Engineer",
      startDate: "2019-04-01",
      summary: "Payment infrastructure design and operations.",
    },
  ],
  skills: [{ name: "TypeScript" }],
};

async function seedPerson(
  overrides: {
    mobility?: string | null;
    onboardedAt?: Date | null;
    work?: unknown[];
    education?: unknown[];
    emptyMaterial?: boolean;
  } = {},
): Promise<Person> {
  const name = "Taro Candidate";
  const resume: Record<string, unknown> = {
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: overrides.emptyMaterial ? { name } : { name, summary: "Seven years in payments." },
    ...(overrides.emptyMaterial ? {} : FULL_MATERIAL),
    ...(overrides.work === undefined ? {} : { work: overrides.work }),
    ...(overrides.education === undefined ? {} : { education: overrides.education }),
    ...DESIRES,
  };
  if (overrides.mobility !== null) resume.mobility = overrides.mobility ?? "actively_looking";
  return first(
    await t.db
      .insert(persons)
      .values({
        name,
        resume: resume as unknown as CandidateProfile,
        onboardedAt: overrides.onboardedAt === undefined ? ONBOARDED : overrides.onboardedAt,
      })
      .returning(),
  );
}

/** In-frame on all four axes against {@link DESIRES}. */
const IN_FRAME: Partial<JobPosting> = {
  occupations: [{ id: OCCUPATION, name: "Engineer" }],
  jobLocation: "JP-13",
  baseSalary: { currency: "JPY", min: 6_000_000, max: 8_000_000, unit: "YEAR" },
  remote: "hybrid",
} as Partial<JobPosting>;

async function seedJob(): Promise<string> {
  const title = "Founding Engineer";
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title,
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title,
          description: "Hiring an engineer to design and run payment infrastructure.",
          hiringOrganization: { name: "matchwire" },
          ...IN_FRAME,
        } as JobPosting,
        publishedAt: new Date("2026-07-10T00:00:00Z"),
      })
      .returning(),
  ).id;
}

/**
 * An inbound scout on the pair (untriaged until the person answers): the
 * job-subject thread with both participants, the employer's first message,
 * and the sender's job→person `offered` verb.
 */
async function seedConversation(person: Person, jobId: string): Promise<void> {
  const sender = first(
    await t.db
      .insert(persons)
      .values({
        name: "Hana Recruiter",
        resume: {
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name: "Hana Recruiter" },
        } as unknown as CandidateProfile,
      })
      .returning(),
  );
  // The scouting staff member speaks for the company as an admin.
  await t.db.insert(orgMemberships).values({ organizationId, personId: sender.id, role: "admin" });
  const opened = await openThread(t.db, {
    schemaVersion: OPEN_THREAD_INPUT_VERSION,
    organizationId,
    subject: { kind: "job", ref: jobId },
    participants: [
      { personId: person.id, role: "candidate" },
      { personId: sender.id, role: "employer" },
    ],
  });
  await postMessage(
    t.db,
    {
      schemaVersion: POST_MESSAGE_INPUT_VERSION,
      threadId: opened.id,
      senderPersonId: sender.id,
      body: "I noticed your experience in payments and would like to talk.",
    },
    "employer",
  );
  await seedEngineExposure(t.db, context(), { personToken: person.subjectToken, jobId });
  await recordInterest(t.db, context(), {
    actorToken: sender.subjectToken,
    direction: "job_to_person",
    kind: "offered",
    personToken: person.subjectToken,
    jobId,
  });
}

const consumptionRows = () => t.db.select().from(delegationConsumptions);
const slotRows = () => t.db.select().from(interviewSlots);
const acceptedSlots = async () =>
  (await slotRows()).filter((slot) => slot.candidateResponse === "accepted");

const daysAhead = (days: number, hours = 0) =>
  new Date(Date.now() + days * 86_400_000 + hours * 3_600_000);

// A slot proposal from the chat requires a mutual pair. The coordinator's answer requires a delegation.
async function seedSlotReady(
  given?: Person,
  options: { delegated?: boolean } = {},
): Promise<{ person: Person; jobId: string }> {
  const person = given ?? (await seedPerson());
  if (options.delegated !== false) {
    await grantStandingDelegation(t.db, {
      personId: person.id,
      verb: "slots",
    });
  }
  const jobId = await seedJob();
  await seedConversation(person, jobId);
  await recordInterest(t.db, context(), {
    actorToken: person.subjectToken,
    direction: "person_to_job",
    kind: "interested",
    personToken: person.subjectToken,
    jobId,
  });
  return { person, jobId };
}

/** One proposed slot that fits the person's availability — the move the arm would carry. */
async function seedFittingSlot(person: Person, jobId: string): Promise<string> {
  const proposed = await proposeConversationInterviewSlot(t.db, context(), {
    topic: { kind: "job", jobId },
    personId: person.id,
    startsAt: daysAhead(2, 10),
    endsAt: daysAhead(2, 11),
  });
  await addAvailabilitySlot(t.db, {
    personId: person.id,
    startsAt: daysAhead(2, 9),
    endsAt: daysAhead(2, 12),
    source: "manual",
  });
  return proposed.id;
}

/** A person whose fitting slot the coordinator would answer if the person were running. */
async function seedEligibleSlot(given?: Person): Promise<{ person: Person; jobId: string }> {
  const { person, jobId } = await seedSlotReady(given);
  await seedFittingSlot(person, jobId);
  return { person, jobId };
}

describe("who runs — no-run and no-delegation people (AC1/AC2)", () => {
  it("a dormant person moves nothing and consumes nothing — delegation and all (AC1)", async () => {
    const { person } = await seedEligibleSlot();
    const profile = person.resume as Record<string, unknown>;
    await t.db
      .update(persons)
      .set({ resume: { ...profile, mobility: "not_looking" } as unknown as CandidateProfile })
      .where(sql`${persons.id} = ${person.id}`);

    const result = await runCandidateAgentExecute(t.db);

    expect(result.running).toBe(0);
    expect(result.slots).toEqual({ executed: 0, skipped: 0 });
    expect(await acceptedSlots()).toHaveLength(0);
    expect(await consumptionRows()).toHaveLength(0);
  });

  it("skips candidates without a location with no movement or consumption", async () => {
    const { person } = await seedEligibleSlot();
    const profile = person.resume as Record<string, unknown>;
    const { desiredLocations: _removed, ...noLocations } = profile;
    await t.db
      .update(persons)
      .set({ resume: noLocations as unknown as CandidateProfile })
      .where(sql`${persons.id} = ${person.id}`);

    const result = await runCandidateAgentExecute(t.db);

    expect(result.running).toBe(0);
    expect(result.slots).toEqual({ executed: 0, skipped: 0 });
    expect(await acceptedSlots()).toHaveLength(0);
    expect(await consumptionRows()).toHaveLength(0);
  });

  it("an un-onboarded person is equally silent, whatever the intent (AC1)", async () => {
    const person = await seedPerson({ onboardedAt: null, mobility: "actively_looking" });
    await seedEligibleSlot(person);

    const result = await runCandidateAgentExecute(t.db);

    expect(result.running).toBe(0);
    expect(await acceptedSlots()).toHaveLength(0);
    expect(await consumptionRows()).toHaveLength(0);
  });

  it("a candidate with summary, skills and one education entry but zero work entries can execute", async () => {
    const person = await seedPerson({
      mobility: "actively_looking",
      work: [],
      education: [{ institution: "University of Tokyo", area: "Computer science" }],
    });
    await seedEligibleSlot(person);

    const result = await runCandidateAgentExecute(t.db);

    expect(result.running).toBe(1);
    expect(result.slots.executed).toBe(1);
    expect(await acceptedSlots()).toHaveLength(1);
    expect(await consumptionRows()).toHaveLength(1);
  });

  it("a candidate with summary and skills but neither work nor education is silent — skills are not profile material", async () => {
    const person = await seedPerson({ mobility: "actively_looking", work: [] });
    await seedEligibleSlot(person);

    const result = await runCandidateAgentExecute(t.db);

    expect(result.running).toBe(0);
    expect(result.slots).toEqual({ executed: 0, skipped: 0 });
    expect(await acceptedSlots()).toHaveLength(0);
    expect(await consumptionRows()).toHaveLength(0);
  });

  it("a truly empty profile is equally silent", async () => {
    const person = await seedPerson({ mobility: "actively_looking", emptyMaterial: true });
    await seedEligibleSlot(person);

    const result = await runCandidateAgentExecute(t.db);

    expect(result.running).toBe(0);
    expect(await acceptedSlots()).toHaveLength(0);
    expect(await consumptionRows()).toHaveLength(0);
  });

  it("a running person WITHOUT a delegation gets zero moves (AC2)", async () => {
    const { person, jobId } = await seedSlotReady(undefined, { delegated: false });
    await seedFittingSlot(person, jobId);

    const result = await runCandidateAgentExecute(t.db);

    expect(result.running).toBe(1);
    expect(result.delegated).toBe(0);
    expect(result.slots).toEqual({ executed: 0, skipped: 0 });
    expect(await acceptedSlots()).toHaveLength(0);
    expect(await consumptionRows()).toHaveLength(0);
  });
});

describe("the envelope's state rule (AC5/AC6, R2/R8)", () => {
  it("a revoked delegation stops the move at execution time (AC6)", async () => {
    const { person } = await seedEligibleSlot();
    await revokeStandingDelegation(t.db, {
      personId: person.id,
      verb: "slots",
    });

    const result = await runCandidateAgentExecute(t.db);

    expect(result.delegated).toBe(0);
    expect(result.slots.executed).toBe(0);
    expect(await acceptedSlots()).toHaveLength(0);
    expect(await consumptionRows()).toHaveLength(0);
  });
});

describe("double-sided fail closed (AC7, R2)", () => {
  it("a consumption insert failure rolls back the whole move — no answered slot without its row (AC7a)", async () => {
    await seedEligibleSlot();
    await t.db.execute(sql`
      CREATE OR REPLACE FUNCTION agent_execute_consumption_boom() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'agent_execute injected consumption failure'; END
      $$ LANGUAGE plpgsql
    `);
    await t.db.execute(sql`
      CREATE TRIGGER agent_execute_boom BEFORE INSERT ON delegation_consumptions
      FOR EACH ROW EXECUTE FUNCTION agent_execute_consumption_boom()
    `);
    try {
      const result = await runCandidateAgentExecute(t.db);

      expect(result.failed).toBe(1);
      expect(result.slots.executed).toBe(0);
      expect(await acceptedSlots()).toHaveLength(0);
      expect(await consumptionRows()).toHaveLength(0);
    } finally {
      await t.db.execute(sql`DROP TRIGGER agent_execute_boom ON delegation_consumptions`);
      await t.db.execute(sql`DROP FUNCTION agent_execute_consumption_boom()`);
    }
  });

  it("a choke failure rolls back the consumption — no row without its move (AC7b)", async () => {
    await seedEligibleSlot();
    // The consumption row lands first inside the envelope; the choke write then throws, and the
    // transaction — consumption row included — rolls back whole.
    await t.db.execute(sql`
      CREATE OR REPLACE FUNCTION agent_execute_choke_boom() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'agent_execute injected choke failure'; END
      $$ LANGUAGE plpgsql
    `);
    await t.db.execute(sql`
      CREATE TRIGGER agent_execute_choke_boom BEFORE UPDATE ON interview_slots
      FOR EACH ROW EXECUTE FUNCTION agent_execute_choke_boom()
    `);
    try {
      const result = await runCandidateAgentExecute(t.db);

      expect(result.failed).toBe(1);
      expect(await acceptedSlots()).toHaveLength(0);
      expect(await consumptionRows()).toHaveLength(0);
      // The invariant both sides enforce: executed moves === consumption rows (here 0 === 0).
      expect(result.slots.executed).toBe((await consumptionRows()).length);
    } finally {
      await t.db.execute(sql`DROP TRIGGER agent_execute_choke_boom ON interview_slots`);
      await t.db.execute(sql`DROP FUNCTION agent_execute_choke_boom()`);
    }
  });
});

describe("when the candidate acts during slot selection", () => {
  async function setup() {
    const { person, jobId } = await seedSlotReady();
    const owner = first(await t.db.select().from(orgMemberships)).personId;
    await saveJobPeople(t.db, context(), {
      jobId,
      actorPersonId: null,
      people: { owners: [owner], interviewers: [] },
    });
    return { personId: person.id, slotId: await seedFittingSlot(person, jobId) };
  }

  const deliveries = () =>
    t.db
      .select()
      .from(notificationDeliveries)
      .where(eq(notificationDeliveries.kind, "interview_slot_responded"));

  it("keeps the candidate's decline, note and original notice", async () => {
    const { personId, slotId } = await setup();
    const { held, outcome } = await behindUncommitted(
      t,
      (tx) =>
        respondToInterviewSlot(tx, {
          personId,
          slotId,
          response: "declined",
          availabilityNote: "Friday instead",
        }),
      runCandidateAgentExecute,
    );

    expect(outcome.error).toBeUndefined();
    expect(outcome.value).toMatchObject({ failed: 0, slots: { executed: 0, skipped: 1 } });
    expect(await slotRows()).toEqual([held]);
    expect(await deliveries()).toHaveLength(1);
    expect(await consumptionRows()).toHaveLength(0);
  });

  it("leaves the proposal unanswered when the candidate removes the covering interval", async () => {
    const { personId } = await setup();
    const interval = first(await listAvailabilitySlots(t.db, personId));
    const before = await slotRows();
    const { outcome } = await behindUncommitted(
      t,
      (tx) => deleteAvailabilitySlot(tx, { personId, slotId: interval.id }),
      runCandidateAgentExecute,
    );

    expect(outcome.error).toBeUndefined();
    expect(outcome.value).toMatchObject({ failed: 0, slots: { executed: 0, skipped: 1 } });
    expect(await slotRows()).toEqual(before);
    expect(await deliveries()).toHaveLength(0);
    expect(await consumptionRows()).toHaveLength(0);
  });
});

describe("slots — the earliest fit, accepted only (AC11/AC13, R7)", () => {
  it("accepts exactly the earliest fitting slot — one per run, never a decline (AC11)", async () => {
    const { person, jobId } = await seedSlotReady();
    const early = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: person.id,
      startsAt: daysAhead(2, 10),
      endsAt: daysAhead(2, 11),
    });
    const late = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: person.id,
      startsAt: daysAhead(3, 10),
      endsAt: daysAhead(3, 11),
    });
    await addAvailabilitySlot(t.db, {
      personId: person.id,
      startsAt: daysAhead(2, 9),
      endsAt: daysAhead(2, 12),
      source: "manual",
    });
    await addAvailabilitySlot(t.db, {
      personId: person.id,
      startsAt: daysAhead(3, 9),
      endsAt: daysAhead(3, 12),
      source: "manual",
    });

    const result = await runCandidateAgentExecute(t.db);

    expect(result.slots.executed).toBe(1);
    const slots = await slotRows();
    expect(slots.find((slot) => slot.id === early.id)?.candidateResponse).toBe("accepted");
    expect(slots.find((slot) => slot.id === late.id)?.candidateResponse).toBeNull();
    expect(slots.some((slot) => slot.candidateResponse === "declined")).toBe(false);
    const rows = await consumptionRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.toolName).toBe("respond_interview_slot");
    expect(rows[0]?.personToken).toBe(person.subjectToken);
    expect(rows[0]?.jobId).toBe(jobId);
    // The capture layer's contract column (D25): the system's own observation.
    expect(rows[0]?.provenance).toBe("observed");
  });

  async function proposeOnTerms(person: Person) {
    const company = first(
      await t.db.insert(organizations).values({ name: "Terms Ltd." }).returning(),
    );
    const staff = await seedPerson({ onboardedAt: null });
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: company.id, personId: staff.id, role: "admin" });
    const { agreementId } = await withTransaction(t.db, (tx) =>
      recordProposalTermsCore(tx, {
        organizationId: company.id,
        personId: person.id,
        actorPersonId: staff.id,
        occurredAt: new Date(),
      }),
    );
    await withTransaction(t.db, (tx) =>
      answerProposalTermsCore(tx, {
        agreementId,
        personId: person.id,
        answer: "interested",
      }),
    );
    const slot = await proposeConversationInterviewSlot(
      t.db,
      { organizationId: company.id },
      {
        topic: { kind: "agreement", agreementId },
        personId: person.id,
        startsAt: daysAhead(1, 10),
        endsAt: daysAhead(1, 11),
      },
    );
    return { slot, agreementId, company };
  }

  const coverTerms = (person: Person) =>
    addAvailabilitySlot(t.db, {
      personId: person.id,
      startsAt: daysAhead(1, 9),
      endsAt: daysAhead(1, 12),
      source: "manual",
    });

  it.each([true, false])(
    "answers the earliest fit across companies and topics (earlier agreement fits: %s)",
    async (fits) => {
      const { person, jobId } = await seedSlotReady(undefined, { delegated: false });
      const grant = await grantStandingDelegation(t.db, { personId: person.id, verb: "slots" });
      const { slot, agreementId, company } = await proposeOnTerms(person);
      const jobSlotId = await seedFittingSlot(person, jobId);
      if (fits) await coverTerms(person);

      const result = await runCandidateAgentExecute(t.db);

      expect(result.slots).toEqual({ executed: 1, skipped: 0 });
      expect(result.failed).toBe(0);
      const slots = await slotRows();
      expect(slots.find((row) => row.id === slot.id)?.candidateResponse).toBe(
        fits ? "accepted" : null,
      );
      expect(slots.find((row) => row.id === jobSlotId)?.candidateResponse).toBe(
        fits ? null : "accepted",
      );
      expect(await consumptionRows()).toMatchObject([
        {
          delegationId: grant.id,
          organizationId: fits ? company.id : organizationId,
          personToken: person.subjectToken,
          toolName: "respond_interview_slot",
          provenance: "observed",
          jobId: fits ? null : jobId,
          agreementId: fits ? agreementId : null,
        },
      ]);
    },
  );

  it.each(["job", "agreement"])(
    "skips a busy %s proposal across companies and accepts only the next free time",
    async (kind) => {
      const { person, jobId } = await seedSlotReady();
      const terms = await proposeOnTerms(person);
      const job = await proposeConversationInterviewSlot(t.db, context(), {
        topic: { kind: "job", jobId },
        personId: person.id,
        startsAt: terms.slot.startsAt,
      });
      await coverTerms(person);
      const booked = kind === "job" ? terms.slot : job;
      const skipped = kind === "job" ? job : terms.slot;
      await confirmInterviewSlot(
        t.db,
        { organizationId: booked.organizationId },
        { slotId: booked.id },
      );
      expect((await runCandidateAgentExecute(t.db)).slots.executed).toBe(0);
      expect(await consumptionRows()).toEqual([]);
      const later = await seedFittingSlot(person, jobId);
      expect((await runCandidateAgentExecute(t.db)).slots.executed).toBe(1);
      const rows = await slotRows();
      expect(rows.find((row) => row.id === skipped.id)?.candidateResponse).toBeNull();
      expect(rows.find((row) => row.id === later)?.candidateResponse).toBe("accepted");
      expect(await consumptionRows()).toMatchObject([{ jobId }]);
    },
  );

  it("checks again after waiting on another company's confirmation", async () => {
    const { person, jobId } = await seedSlotReady();
    const { slot, company } = await proposeOnTerms(person);
    const job = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: person.id,
      startsAt: slot.startsAt,
    });
    await coverTerms(person);
    // Only the job is open for an automatic answer during the race.
    await respondToInterviewSlot(t.db, {
      personId: person.id,
      slotId: slot.id,
      response: "accepted",
    });
    const { outcome } = await behindUncommitted(
      t,
      (tx) => confirmInterviewSlotTx(tx, { organizationId: company.id }, { slotId: slot.id }),
      runCandidateAgentExecute,
    );
    expect(outcome.error).toBeUndefined();
    expect(outcome.value).toMatchObject({ failed: 0, slots: { executed: 0, skipped: 1 } });
    expect((await slotRows()).find((row) => row.id === job.id)?.candidateResponse).toBeNull();
    expect(await consumptionRows()).toEqual([]);
  });

  it("answers a proposal without any job once and leaves confirmation to the company", async () => {
    const person = await seedPerson();
    await grantStandingDelegation(t.db, { personId: person.id, verb: "slots" });
    const { slot, agreementId, company } = await proposeOnTerms(person);
    const decisions = async () =>
      (await listCandidateDecisionsPage(t.db, { personId: person.id })).entries.filter(
        (entry) => entry.kind === "slot",
      );
    expect(await decisions()).toMatchObject([{ agreementId }]);
    await coverTerms(person);
    expect((await runCandidateAgentExecute(t.db)).slots.executed).toBe(1);
    expect((await runCandidateAgentExecute(t.db)).slots.executed).toBe(0);
    expect(await slotRows()).toMatchObject([
      { id: slot.id, candidateResponse: "accepted", status: "proposed" },
    ]);
    expect(await consumptionRows()).toMatchObject([{ jobId: null, agreementId }]);
    expect(await decisions()).toEqual([]);
    const confirmed = await confirmInterviewSlot(
      t.db,
      { organizationId: company.id },
      { slotId: slot.id },
    );
    expect(confirmed.status).toBe("confirmed");
  });

  it("does not respond when nothing fits, or when the calendar is unset (AC11)", async () => {
    const { person, jobId } = await seedSlotReady();
    await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: person.id,
      startsAt: daysAhead(2, 10),
      endsAt: daysAhead(2, 11),
    });

    // Unset calendar first.
    const noCalendar = await runCandidateAgentExecute(t.db);
    expect(noCalendar.slots.executed).toBe(0);

    // Then a calendar the slot does not fit.
    await addAvailabilitySlot(t.db, {
      personId: person.id,
      startsAt: daysAhead(5, 9),
      endsAt: daysAhead(5, 12),
      source: "manual",
    });
    const noFit = await runCandidateAgentExecute(t.db);
    expect(noFit.slots.executed).toBe(0);

    const slots = await slotRows();
    expect(slots.every((slot) => slot.candidateResponse === null)).toBe(true);
    expect(await consumptionRows()).toHaveLength(0);
  });

  it("never cancels: an entrusted person's CONFIRMED interview stays confirmed after the run and no consumption row appears — the walk reads proposed slots only (canon §2 matchwire)", async () => {
    const { person, jobId } = await seedSlotReady();
    const fitting = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: person.id,
      startsAt: daysAhead(2, 10),
      endsAt: daysAhead(2, 11),
    });
    // The person's availability covers nothing — the confirmed interview is
    // outside it, the way a changed calendar would leave a promise standing.
    await addAvailabilitySlot(t.db, {
      personId: person.id,
      startsAt: daysAhead(5, 9),
      endsAt: daysAhead(5, 12),
      source: "manual",
    });
    const confirmed = await confirmInterviewSlot(t.db, context(), { slotId: fitting.id });
    expect(confirmed.status).toBe("confirmed");

    const result = await runCandidateAgentExecute(t.db);

    expect(result.slots.executed).toBe(0);
    const after = (await slotRows()).find((slot) => slot.id === fitting.id);
    expect(after).toMatchObject({
      status: "confirmed",
      cancelledAt: null,
      cancelledBy: null,
      candidateResponse: null,
    });
    expect(after?.updatedAt.getTime()).toBe(confirmed.updatedAt.getTime());
    expect(await consumptionRows()).toEqual([]);
  });

  it("re-running responds to nothing already answered (AC13)", async () => {
    const { person, jobId } = await seedSlotReady();
    await seedFittingSlot(person, jobId);

    const firstRun = await runCandidateAgentExecute(t.db);
    const secondRun = await runCandidateAgentExecute(t.db);

    expect(firstRun.slots.executed).toBe(1);
    expect(secondRun.slots.executed).toBe(0);
    expect(await consumptionRows()).toHaveLength(1);
  });
});

describe("slots — the screen's own boundary: availability ∩ on-or-after the lead time", () => {
  /** A proposed slot on the pair at `startsAt`, with an availability interval wrapped around it. */
  async function seedSlotInsideAvailability(
    person: Person,
    jobId: string,
    startsAt: Date,
  ): Promise<string> {
    const proposed = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: person.id,
      startsAt,
      endsAt: new Date(startsAt.getTime() + 3_600_000),
    });
    await addAvailabilitySlot(t.db, {
      personId: person.id,
      startsAt: new Date(startsAt.getTime() - 3_600_000),
      endsAt: new Date(startsAt.getTime() + 2 * 3_600_000),
      source: "manual",
    });
    return proposed.id;
  }

  /** A person who widened the hatch to 14 days, in the stored zone Asia/Tokyo. */
  async function seedWideLeadTime(): Promise<{ person: Person; jobId: string }> {
    const ready = await seedSlotReady();
    await setPersonInterviewLeadTime(t.db, {
      personId: ready.person.id,
      leadTime: { value: 14, unit: "day" },
    });
    await setPersonTimeZone(t.db, { personId: ready.person.id, timeZone: "Asia/Tokyo" });
    return ready;
  }

  it("skips a fit inside the boundary and accepts the earliest fit beyond it — never a decline (AC4)", async () => {
    const { person, jobId } = await seedWideLeadTime();
    const inside = await seedSlotInsideAvailability(person, jobId, daysAhead(2, 10));
    const beyond = await seedSlotInsideAvailability(person, jobId, daysAhead(16, 10));

    const result = await runCandidateAgentExecute(t.db);

    expect(result.slots.executed).toBe(1);
    expect(result.failed).toBe(0);
    const slots = await slotRows();
    expect(slots.find((slot) => slot.id === inside)?.candidateResponse).toBeNull();
    expect(slots.find((slot) => slot.id === beyond)?.candidateResponse).toBe("accepted");
    expect(slots.some((slot) => slot.candidateResponse === "declined")).toBe(false);
    const rows = await consumptionRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.jobId).toBe(jobId);
  });

  it("writes nothing when the only fit is inside the boundary — the slot stays on the person's seat (AC5)", async () => {
    const { person, jobId } = await seedWideLeadTime();
    const inside = await seedSlotInsideAvailability(person, jobId, daysAhead(2, 10));

    const result = await runCandidateAgentExecute(t.db);

    expect(result.slots.executed).toBe(0);
    expect(result.slots.skipped).toBeGreaterThanOrEqual(1);
    expect(result.failed).toBe(0);
    expect(await consumptionRows()).toHaveLength(0);
    const slots = await slotRows();
    expect(slots.find((slot) => slot.id === inside)?.candidateResponse).toBeNull();
    expect(slots.some((slot) => slot.candidateResponse === "declined")).toBe(false);
  });

  it("with no setting and no zone, the default 1-day UTC boundary is the `>=` edge — a minute before is skipped, a minute after is accepted (AC6)", async () => {
    const { person, jobId } = await seedSlotReady();
    // The coordinator's own instant for an unset person: `DEFAULT_INTERVIEW_LEAD_TIME` at UTC midnight.
    // Frozen at noon: on the real clock "a minute before" is already past between 23:59Z and midnight
    // (the propose choke refuses it), and a run straddling midnight would draw the boundary a day later.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(utcNoonOf());
    const boundary = leadTimeBoundary(new Date(), DEFAULT_INTERVIEW_LEAD_TIME, "UTC");
    const before = await seedSlotInsideAvailability(
      person,
      jobId,
      new Date(boundary.getTime() - 60_000),
    );
    const after = await seedSlotInsideAvailability(
      person,
      jobId,
      new Date(boundary.getTime() + 60_000),
    );

    const result = await runCandidateAgentExecute(t.db);

    expect(result.slots.executed).toBe(1);
    const slots = await slotRows();
    expect(slots.find((slot) => slot.id === before)?.candidateResponse).toBeNull();
    expect(slots.find((slot) => slot.id === after)?.candidateResponse).toBe("accepted");
    expect(await consumptionRows()).toHaveLength(1);
  });
});

const NOT_FULL_REMOTE_REJECT: PrivateConditionRule = {
  kind: "reject",
  when: [{ field: "remote", anyOf: ["none", "hybrid"] }],
};

/** An enabled `reject` rule the in-frame job (remote: "hybrid") definitively hits. */
async function setRejectRule(personId: string): Promise<void> {
  // Raw row write — production writes go only through the private-conditions choke verbs.
  await t.db.insert(candidatePrivateConditions).values({
    personId,
    text: "Decline jobs without full remote work",
    position: 0,
    classification: "auto",
    enabled: true,
    rule: NOT_FULL_REMOTE_REJECT,
  });
}

const messagesFrom = async (person: Person) =>
  (await t.db.select().from(messages)).filter((message) => message.senderPersonId === person.id);
const interestsBy = async (person: Person) =>
  (await t.db.select().from(interests)).filter(
    (row) => row.direction === "person_to_job" && row.personToken === person.subjectToken,
  );
const declineRows = () => t.db.select().from(matchDeclines);

describe("the reject rule steers nothing here — the decline arm is retired (canon §2)", () => {
  it("a definite reject hit on an inbound scout writes NOTHING, and the same person's entrusted slot answer still runs alone (AC1)", async () => {
    const person = await seedPerson();
    await setRejectRule(person.id);
    const hybridJob = await seedJob(); // remote: "hybrid" — the rule's definite hit
    await seedConversation(person, hybridJob);

    const result = await runCandidateAgentExecute(t.db);

    // Walked as running, left alone: no rule of the person's licenses the coordinator to write.
    expect(result.running).toBe(1);
    expect(result.delegated).toBe(0);
    expect(result.slots).toEqual({ executed: 0, skipped: 0 });
    expect(await messagesFrom(person)).toHaveLength(0);
    expect(await interestsBy(person)).toHaveLength(0);
    expect(await declineRows()).toHaveLength(0);
    expect(await consumptionRows()).toHaveLength(0);
    // The scout stays in the triage queue — that seat is the person's own.
    const [thread] = await listConversationsForPerson(t.db, person.id);
    expect(thread?.triage.mine.strong).toBeUndefined();

    // The ONE entrusted move, on the SAME rule holder: the person engages the scout themselves, leaves
    // the slot answer to matchwire, and a proposed slot fits their availability — the walk answers it
    // and nothing else.
    await recordInterest(t.db, context(), {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: hybridJob,
    });
    await grantStandingDelegation(t.db, {
      personId: person.id,
      verb: "slots",
    });
    await seedFittingSlot(person, hybridJob);

    const second = await runCandidateAgentExecute(t.db);

    expect(second.delegated).toBe(1);
    expect(second.slots.executed).toBe(1);
    expect(await acceptedSlots()).toHaveLength(1);
    expect(await consumptionRows()).toHaveLength(1);
    expect(await messagesFrom(person)).toHaveLength(0);
    expect(await declineRows()).toHaveLength(0);
  });
});

describe("the walk reads nothing of the person's beyond the delegation", () => {
  /**
   * The thread-list select inside `listConversationsForPerson` and the private-conditions table read.
   * Pinned as exact counts, never ceilings: a query-shape change that stops matching a fragment reads
   * as 0 and fails here rather than passing vacuously — so the positive control below proves each
   * fragment still matches the real query.
   */
  const CONVERSATION_LIST_READ = 'from "threads" inner join "thread_participants"';
  const CONDITIONS_READ = 'from "candidate_private_conditions"';

  it("the fragments still match the real reads (positive control)", async () => {
    const person = await seedPerson();
    await setRejectRule(person.id);
    await seedConversation(person, await seedJob());
    const { db, queries } = recordingDb(t.pool);

    await listConversationsForPerson(db, person.id);
    await listPrivateConditionRows(db, person.id);

    expect(queries.filter((query) => query.includes(CONVERSATION_LIST_READ))).toHaveLength(1);
    expect(queries.filter((query) => query.includes(CONDITIONS_READ))).toHaveLength(1);
  });

  it("issues NEITHER for a slots-delegated person", async () => {
    const { person, jobId } = await seedSlotReady();
    await seedFittingSlot(person, jobId);

    const { db, queries } = recordingDb(t.pool);
    const result = await runCandidateAgentExecute(db);

    expect(result.delegated).toBe(1);
    expect(result.slots.executed).toBe(1);
    expect(queries.filter((query) => query.includes(CONVERSATION_LIST_READ))).toHaveLength(0);
    expect(queries.filter((query) => query.includes(CONDITIONS_READ))).toHaveLength(0);
  });

  it("issues NEITHER for a reject-rule holder with an untriaged scout — no rule buys the coordinator a look", async () => {
    const person = await seedPerson();
    await setRejectRule(person.id);
    await seedConversation(person, await seedJob());

    const { db, queries } = recordingDb(t.pool);
    const result = await runCandidateAgentExecute(db);

    expect(result.running).toBe(1);
    expect(result.delegated).toBe(0);
    expect(queries.filter((query) => query.includes(CONVERSATION_LIST_READ))).toHaveLength(0);
    expect(queries.filter((query) => query.includes(CONDITIONS_READ))).toHaveLength(0);
  });
});
