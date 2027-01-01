import { randomUUID } from "node:crypto";
import {
  declinePatternDraftText,
  type EmployerAsks,
  type EvaluationAspectAnswer,
  REPORT_EVENTS_MAX,
  OPEN_THREAD_INPUT_VERSION,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  asksForJobs,
  declineClustersForJob,
  getInterviewDraft,
  respondToAsk,
} from "./employer-asks";
import { openThread } from "./messaging";
import { confirmInterviewSlot, cancelInterviewSlot, proposeInterviewSlot } from "./interview-slots";
import { interviewChoiceAnswerItems } from "./evaluation-requests";
import { saveJobBrief } from "./job-briefs";
import {
  candidacies,
  employerAskResponses,
  evaluationRequestItems,
  evaluationRequests,
  impressions,
  interests,
  interviewConfirmations,
  orgMemberships,
  jobStaffAssignments,
  jobs,
  notificationDeliveries,
  organizations,
  persons,
  requisitions,
} from "./schema";
import {
  createTestDb,
  first,
  openCandidacyForTest,
  futureSlotStart,
  setRecruitmentForTest,
  type TestDb,
  truncateAll,
} from "./testing/harness";

/**
 * Real-database coverage of the derived ask read over the REAL report reads (an in-window interested event fires
 * `tell_unwritten` end to end), disappearance WITHOUT a response when the fact gets written, the response
 * lifecycle (`none` suppresses for good / `later` and `have` never do / latest-wins keeps ONE row), the draft
 * seam (rework appears ONLY when a provider returns refs), zero-oracle refusals, structural privacy (row counts
 * of the three signal tables never move), and the job-CASCADE. Real database per ADR-0056.
 */

const NOW = new Date("2026-07-14T12:00:00Z");
/** Inside the m1 window ([2026-06-15, NOW] in UTC). */
const IN_WINDOW = new Date("2026-07-01T09:00:00Z");

let t: TestDb;
let organizationId: string;
let otherOrganizationId: string;

const context = () => ({ organizationId });
const otherContext = () => ({ organizationId: otherOrganizationId });

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "owner organization" }).returning(),
  ).id;
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "other organization" }).returning(),
  ).id;
});

async function seedJob(overrides: { title?: string } = {}) {
  const title = overrides.title ?? "Founding SRE";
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
        publishedAt: new Date("2026-05-01T00:00:00Z"),
      })
      .returning(),
  );
}

/** One in-window interested event (the ADR-0084 strong verb — erasure-proof capture). */
async function seedConversation(jobId: string, occurredAt: Date = IN_WINDOW) {
  await t.db.insert(interests).values({
    organizationId: organizationId,
    provenance: "provided",
    actorToken: randomUUID(),
    personToken: randomUUID(),
    jobId,
    direction: "job_to_person",
    kind: "offered",
    occurredAt,
  });
}

const windowInput = (jobIds: string[]) => ({
  jobIds,
  window: "m1" as const,
  timeZone: "UTC",
  now: NOW,
});

const read = (jobIds: string[]): Promise<EmployerAsks> =>
  asksForJobs(t.db, context(), { side: "staff", personId: null }, windowInput(jobIds));

describe("asksForJobs derives entries per read and never stores them", () => {
  it("an in-window event × unwritten brief fires tell_unwritten end to end", async () => {
    const job = await seedJob();
    await seedConversation(job.id);
    const asks = await read([job.id]);
    expect(asks.items).toHaveLength(1);
    expect(asks.items[0]).toMatchObject({
      rule: "tell_unwritten",
      kind: "fact",
      jobId: job.id,
      source: { type: "event", kind: "interested", occurredAt: IN_WINDOW },
      input: { kind: "tell", jobId: job.id },
      refKey: "",
    });
    await expect(t.db.select().from(employerAskResponses)).resolves.toHaveLength(0);
  });

  it("stops firing when an event leaves the rolling window", async () => {
    const job = await seedJob();
    await seedConversation(job.id, new Date("2026-05-01T00:00:00Z"));
    await expect(read([job.id])).resolves.toEqual({ items: [] });
  });

  it("writing the fact removes the ask without storing a response", async () => {
    const job = await seedJob();
    await seedConversation(job.id);
    await respondToAsk(
      t.db,
      context(),
      { personId: null },
      {
        jobId: job.id,
        rule: "tell_unwritten",
        response: "have",
      },
    );
    // `have` alone does not hide it…
    await expect(read([job.id])).resolves.toMatchObject({ items: [{ rule: "tell_unwritten" }] });
    // …the WRITTEN FACT does.
    await saveJobBrief(t.db, context(), {
      jobId: job.id,
      brief: { meetCriteria: "Meeting criteria", talkingPoints: "Talking points" },
    });
    await expect(read([job.id])).resolves.toEqual({ items: [] });
  });

  it("confirmed interviews replace the slot advice with the request for whom to meet, without a stage change", async () => {
    const job = await seedJob();
    await saveJobBrief(t.db, context(), {
      jobId: job.id,
      brief: { talkingPoints: "Talking points" },
    });
    const candidacyIds: string[] = [];
    for (const name of ["Ichiro", "Jiro", "Saburo"]) {
      const person = first(
        await t.db
          .insert(persons)
          .values({ name, resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } } })
          .returning(),
      );
      const { candidacy } = await openCandidacyForTest(t.db, {
        personId: person.id,
        jobId: job.id,
        occurredAt: IN_WINDOW,
      });
      candidacyIds.push(candidacy.id);
    }
    const before = await read([job.id]);
    expect(before.items.map((entry) => entry.rule)).toEqual(["interview_rate_slots"]);

    const confirmedAt = [2, 3, 4].map((day) => new Date(`2026-07-0${day}T09:00:00Z`));
    // Direct insert: capture forbids UPDATE and the confirm choke stamps the current time.
    await t.db.insert(interviewConfirmations).values(
      candidacyIds.map((candidacyRef, index) => ({
        organizationId,
        provenance: "provided" as const,
        occurredAt: confirmedAt[index] ?? IN_WINDOW,
        jobId: job.id,
        candidacyRef,
      })),
    );
    await expect(read([job.id])).resolves.toMatchObject({
      items: [
        {
          rule: "interview_criteria_gap",
          source: { type: "event", kind: "interview_confirmed", occurredAt: confirmedAt[2] },
        },
      ],
    });

    await saveJobBrief(t.db, context(), {
      jobId: job.id,
      brief: { meetCriteria: "Meeting criteria", talkingPoints: "Talking points" },
    });
    await expect(read([job.id])).resolves.toEqual({ items: [] });
  });

  it("a busy sibling job never evicts a quiet job's ask (per-job read — no cross-job cap coupling)", async () => {
    const quiet = await seedJob({ title: "Quiet job" });
    const busy = await seedJob({ title: "Busy job" });
    // The quiet job's only event is OLDER than every busy-job event: in a
    // merged capped read it would be evicted; the per-job read keeps it.
    await seedConversation(quiet.id, new Date("2026-06-20T00:00:00Z"));
    for (let i = 0; i < REPORT_EVENTS_MAX + 1; i += 1) {
      await seedConversation(busy.id, new Date(`2026-07-0${(i % 9) + 1}T0${i % 10}:00:00Z`));
    }
    const asks = await read([quiet.id, busy.id]);
    expect(
      asks.items.some((entry) => entry.jobId === quiet.id && entry.rule === "tell_unwritten"),
    ).toBe(true);
    // Selection narrowing must not CHANGE the quiet job's asks (determinism).
    const narrowed = await read([quiet.id]);
    expect(narrowed.items.map((entry) => entry.rule)).toEqual(["tell_unwritten"]);
  });

  it("another organization's context sees nothing for this job", async () => {
    const job = await seedJob();
    await seedConversation(job.id);
    await expect(
      asksForJobs(t.db, otherContext(), { side: "staff", personId: null }, windowInput([job.id])),
    ).resolves.toEqual({
      items: [],
    });
  });
});

describe("routes drafting rework only through a provider", () => {
  it("an unbound viewer sees only facts for a job without an interview", async () => {
    const job = await seedJob();
    await seedConversation(job.id);
    const asks = await read([job.id]);
    expect(asks.items.every((entry) => entry.kind === "fact")).toBe(true);
  });

  async function fixture(identified = true) {
    const { id: jobId } = await seedJob();
    const [author, colleague, candidate] = await Promise.all(
      ["Author", "Colleague", "Candidate"].map(
        async (name) =>
          first(
            await t.db
              .insert(persons)
              .values({
                name,
                resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } },
              })
              .returning(),
          ).id,
      ),
    );
    if (!author || !colleague || !candidate) throw new Error("missing participant");
    await t.db.insert(orgMemberships).values(
      [author, colleague].map((personId) => ({
        organizationId,
        personId,
        role: "admin" as const,
      })),
    );
    const { id: threadId } = await openThread(t.db, {
      organizationId,
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      subject: { kind: "job", ref: jobId },
      participants: [
        { personId: author, role: "employer" },
        { personId: candidate, role: "candidate" },
      ],
    });
    const { candidacy } = await openCandidacyForTest(t.db, { personId: candidate, jobId });
    const confirm = async () => {
      const { id: slotId } = await proposeInterviewSlot(t.db, context(), {
        candidacyId: candidacy.id,
        startsAt: futureSlotStart(70),
      });
      return confirmInterviewSlot(t.db, context(), {
        slotId,
        ...(identified && { actorPersonId: author }),
      });
    };
    const slot = await confirm();
    const offered = async (
      personId: string | null = author,
      now = new Date(),
      window: "m1" | "m3" = "m1",
    ) =>
      (
        await asksForJobs(
          t.db,
          context(),
          { side: "staff", personId },
          { jobIds: [jobId], timeZone: "UTC", now, window },
        )
      ).items.filter((row) => row.rule === "agent_draft");
    const draft = (personId: string | null = author, ctx = context()) =>
      getInterviewDraft(t.db, ctx, { personId }, threadId, "en");
    return { author, colleague, jobId, threadId, slot, offered, draft, confirm };
  }

  it("offers an invitation only in the report window and keeps the draft after viewing", async () => {
    const { slot, offered, draft, author } = await fixture();
    const { refKey, jobId } = first(await offered());
    const later = futureSlotStart(45);
    expect(await offered(author, later)).toEqual([]);
    expect(await offered(author, later, "m3")).toHaveLength(1);
    expect(await offered(author, slot.startsAt, "m3")).toEqual([]);
    await respondToAsk(
      t.db,
      context(),
      { personId: author },
      { jobId, rule: "agent_draft", response: "viewed", refKey },
    );
    expect(await offered()).toEqual([]);
    expect(await draft()).toMatchObject({
      source: { kind: "interview_confirmed", occurredAt: slot.confirmedAt?.toISOString() },
    });
  });

  it("reveals nothing for a missing confirmer", async () => {
    const { offered, draft } = await fixture(false);
    expect(await offered()).toEqual([]);
    expect(await draft()).toBeUndefined();
  });

  it("refuses another reader, a changed reference and lost authority without saving", async () => {
    const { author, colleague, jobId, draft, offered } = await fixture();
    const { refKey } = first(await offered());
    const refused = async (personId: string | null, key = refKey, ctx = context()) => {
      await expect(
        respondToAsk(
          t.db,
          ctx,
          { personId },
          { jobId, rule: "agent_draft", refKey: key, response: "viewed" },
        ),
      ).rejects.toMatchObject({ reason: "job_not_found" });
    };
    await refused(author, `${refKey}0`);
    await refused(author, refKey, otherContext());
    expect(await draft(author, otherContext())).toBeUndefined();
    for (const reader of [null, colleague]) {
      expect(await offered(reader)).toEqual([]);
      expect(await draft(reader)).toBeUndefined();
      await refused(reader);
    }
    await t.db
      .insert(jobStaffAssignments)
      .values({ jobId, organizationId, personId: colleague, role: "owner" });
    await t.db.update(jobs).set({ assigneeOnly: true }).where(eq(jobs.id, jobId));
    expect(await draft()).toBeUndefined();
    await refused(author);
    await t.db.update(jobs).set({ assigneeOnly: false }).where(eq(jobs.id, jobId));
    await t.db
      .update(orgMemberships)
      .set({ role: "member" })
      .where(eq(orgMemberships.personId, author));
    expect(await offered()).toEqual([]);
    expect(await draft()).toBeUndefined();
    await refused(author);
    expect(await t.db.select().from(employerAskResponses)).toEqual([]);
  });

  it("drops the draft when recruiting stops or the first confirmation is cancelled or replaced", async () => {
    const { slot, jobId, draft, confirm, author } = await fixture();
    expect(await draft()).toBeDefined();
    await setRecruitmentForTest(t.db, { organizationId, jobId }, "on_hold");
    expect(await draft()).toBeUndefined();
    await setRecruitmentForTest(t.db, { organizationId, jobId }, "open");
    await cancelInterviewSlot(t.db, context(), { slotId: slot.id, actorPersonId: author });
    expect(await draft()).toBeUndefined();
    await confirm();
    expect(await draft()).toBeUndefined();
  });
});

describe("respondToAsk is the single latest-wins writer", () => {
  it("`none` suppresses the (job, rule, refKey) for good; `later` keeps it shown", async () => {
    const job = await seedJob();
    await seedConversation(job.id);
    await respondToAsk(
      t.db,
      context(),
      { personId: null },
      {
        jobId: job.id,
        rule: "tell_unwritten",
        response: "later",
      },
    );
    await expect(read([job.id])).resolves.toMatchObject({ items: [{ rule: "tell_unwritten" }] });
    await respondToAsk(
      t.db,
      context(),
      { personId: null },
      {
        jobId: job.id,
        rule: "tell_unwritten",
        response: "none",
      },
    );
    await expect(read([job.id])).resolves.toEqual({ items: [] });
    // Suppression remains permanent for this refKey while the firing condition holds.
    await seedConversation(job.id, new Date("2026-07-10T00:00:00Z"));
    await expect(read([job.id])).resolves.toEqual({ items: [] });
  });

  it("latest wins: re-answers keep ONE row and the LATEST decides", async () => {
    const job = await seedJob();
    await seedConversation(job.id);
    await respondToAsk(
      t.db,
      context(),
      { personId: null },
      {
        jobId: job.id,
        rule: "tell_unwritten",
        response: "none",
      },
    );
    await respondToAsk(
      t.db,
      context(),
      { personId: null },
      {
        jobId: job.id,
        rule: "tell_unwritten",
        response: "later",
      },
    );
    const rows = await t.db.select().from(employerAskResponses);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.response).toBe("later");
    await expect(read([job.id])).resolves.toMatchObject({ items: [{ rule: "tell_unwritten" }] });
  });

  it("refuses an invisible job with ONE indistinguishable job_not_found, zero writes", async () => {
    const job = await seedJob();
    for (const target of [
      { db: t.db, ctx: otherContext(), jobId: job.id },
      { db: t.db, ctx: context(), jobId: "not-a-uuid" },
      { db: t.db, ctx: context(), jobId: "00000000-0000-4000-8000-000000000000" },
    ]) {
      await expect(
        respondToAsk(
          target.db,
          target.ctx,
          { personId: null },
          {
            jobId: target.jobId,
            rule: "tell_unwritten",
            response: "none",
          },
        ),
      ).rejects.toMatchObject({ name: "EmployerAskRefusedError", reason: "job_not_found" });
    }
    await expect(t.db.select().from(employerAskResponses)).resolves.toHaveLength(0);
  });

  it("parse-rejects unknown rules and kind-incoherent responses, zero writes", async () => {
    const job = await seedJob();
    await expect(
      respondToAsk(
        t.db,
        context(),
        { personId: null },
        // @ts-expect-error — unknown rule is exactly what the parse wall stops
        { jobId: job.id, rule: "unknown_rule", response: "have" },
      ),
    ).rejects.toThrow();
    await expect(
      respondToAsk(
        t.db,
        context(),
        { personId: null },
        { jobId: job.id, rule: "tell_unwritten", response: "viewed" },
      ),
    ).rejects.toThrow();
    await expect(
      respondToAsk(
        t.db,
        context(),
        { personId: null },
        { jobId: job.id, rule: "agent_draft", response: "none" },
      ),
    ).rejects.toThrow();
    await expect(t.db.select().from(employerAskResponses)).resolves.toHaveLength(0);
  });

  it("deleting the job cascades its responses away", async () => {
    const job = await seedJob();
    await respondToAsk(
      t.db,
      context(),
      { personId: null },
      {
        jobId: job.id,
        rule: "tell_unwritten",
        response: "none",
      },
    );
    await t.db.delete(jobs).where(eq(jobs.id, job.id));
    await expect(t.db.select().from(employerAskResponses)).resolves.toHaveLength(0);
  });
});

describe("structural privacy keeps notifications, interests, and impressions empty", () => {
  it("the full ask lifecycle moves NONE of the three signal tables", async () => {
    const job = await seedJob();
    await seedConversation(job.id);
    const counts = async () => ({
      deliveries: (await t.db.select().from(notificationDeliveries)).length,
      interests: (await t.db.select().from(interests)).length,
      impressions: (await t.db.select().from(impressions)).length,
    });
    const before = await counts();
    await read([job.id]);
    await respondToAsk(
      t.db,
      context(),
      { personId: null },
      {
        jobId: job.id,
        rule: "tell_unwritten",
        response: "later",
      },
    );
    await respondToAsk(
      t.db,
      context(),
      { personId: null },
      {
        jobId: job.id,
        rule: "tell_unwritten",
        response: "have",
      },
    );
    await respondToAsk(
      t.db,
      context(),
      { personId: null },
      {
        jobId: job.id,
        rule: "tell_unwritten",
        response: "none",
      },
    );
    await read([job.id]);
    expect(await counts()).toEqual(before);
    expect(before).toEqual({ deliveries: 0, interests: 1, impressions: 0 });
  });
});

describe("decline_pattern_tell with persisted decline clusters", () => {
  const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };
  const ASPECT = "Can you join the on-call rotation?";
  const ANSWER = "Seems difficult";

  async function seedDeclinedPerson(
    jobId: string,
    declinedAt: Date,
    options: {
      /** Per submitted evaluator: the item's choice answers (null = an unsubmitted item). */
      evaluations?: (EvaluationAspectAnswer[] | null)[];
      origin?: "manual" | "interview";
      canceled?: boolean;
      state?: "declined" | "interviewing";
    } = {},
  ) {
    const person = first(
      await t.db.insert(persons).values({ name: "Declined Person", resume }).returning(),
    );
    const requisitionId = first(
      await t.db
        .insert(requisitions)
        .values({ organizationId, jobId })
        .onConflictDoNothing()
        .returning()
        .then(async (rows) =>
          rows.length > 0
            ? rows
            : await t.db.select().from(requisitions).where(eq(requisitions.jobId, jobId)),
        ),
    ).id;
    await t.db.insert(candidacies).values({
      organizationId,
      requisitionId,
      personId: person.id,
      state: options.state ?? "declined",
      appliedAt: new Date("2026-06-01T00:00:00Z"),
      stateChangedAt: declinedAt,
    });
    for (const answers of options.evaluations ?? []) {
      const evaluator = first(
        await t.db.insert(persons).values({ name: "Evaluator", resume }).returning(),
      );
      const request = first(
        await t.db
          .insert(evaluationRequests)
          .values({
            organizationId,
            jobId,
            requesterPersonId: null,
            evaluatorPersonId: evaluator.id,
            origin: options.origin ?? "interview",
            canceledAt: options.canceled === true ? new Date("2026-07-03T00:00:00Z") : null,
          })
          .returning(),
      );
      await t.db.insert(evaluationRequestItems).values({
        organizationId,
        requestId: request.id,
        personId: person.id,
        aspectAnswers: answers ?? [],
        evaluatedAt: answers === null ? null : new Date("2026-07-03T00:00:00Z"),
      });
    }
    return person;
  }

  const choice = (answer: string, aspect = ASPECT): EvaluationAspectAnswer => ({
    aspect,
    type: "choice",
    answer,
  });

  it("three declines with unanimous answers produce a card sourced by count and date range (AC1, AC3)", async () => {
    const job = await seedJob();
    await seedDeclinedPerson(job.id, new Date("2026-06-20T00:00:00Z"), {
      evaluations: [[choice(ANSWER)], [choice(ANSWER)]],
    });
    await seedDeclinedPerson(job.id, new Date("2026-06-25T00:00:00Z"), {
      evaluations: [[choice(ANSWER)]],
    });
    await seedDeclinedPerson(job.id, new Date("2026-07-02T00:00:00Z"), {
      evaluations: [[choice(ANSWER)]],
    });

    const asks = await read([job.id]);
    const card = asks.items.find((entry) => entry.rule === "decline_pattern_tell");
    expect(card).toMatchObject({
      kind: "rework",
      jobId: job.id,
      source: {
        type: "records",
        aspect: ASPECT,
        answer: ANSWER,
        count: 3,
        from: new Date("2026-06-20T00:00:00Z"),
        to: new Date("2026-07-02T00:00:00Z"),
      },
      input: { kind: "tell", jobId: job.id },
      refKey: JSON.stringify([ASPECT, ANSWER]),
    });
  });

  it("two declines stay silent and disputed answers do not count (AC4)", async () => {
    const job = await seedJob();
    await seedDeclinedPerson(job.id, new Date("2026-06-20T00:00:00Z"), {
      evaluations: [[choice(ANSWER)]],
    });
    await seedDeclinedPerson(job.id, new Date("2026-06-25T00:00:00Z"), {
      evaluations: [[choice(ANSWER)]],
    });
    // Evaluators disagree on the third person, so their answers cannot support a common finding.
    await seedDeclinedPerson(job.id, new Date("2026-07-02T00:00:00Z"), {
      evaluations: [[choice(ANSWER)], [choice("Likely available")]],
    });
    const asks = await read([job.id]);
    expect(asks.items.map((entry) => entry.rule)).not.toContain("decline_pattern_tell");
  });

  it("omits a suggestion once the decline conditions contain the saved draft (AC4)", async () => {
    const job = await seedJob();
    for (const declinedAt of [
      new Date("2026-06-20T00:00:00Z"),
      new Date("2026-06-25T00:00:00Z"),
      new Date("2026-07-02T00:00:00Z"),
    ]) {
      await seedDeclinedPerson(job.id, declinedAt, { evaluations: [[choice(ANSWER)]] });
    }
    await saveJobBrief(t.db, context(), {
      jobId: job.id,
      brief: {
        meetCriteria: "Meeting criteria",
        declineCriteria: declinePatternDraftText({ aspect: ASPECT, answer: ANSWER }),
        salaryLatitude: null,
        talkingPoints: "Talking points",
      },
    });
    const asks = await read([job.id]);
    expect(asks.items.map((entry) => entry.rule)).not.toContain("decline_pattern_tell");
  });

  it("reads only submitted, uncanceled interview evaluation answers (AC6)", async () => {
    const job = await seedJob();
    const submitted = await seedDeclinedPerson(job.id, new Date("2026-06-20T00:00:00Z"), {
      evaluations: [[choice(ANSWER)]],
    });
    const unsubmitted = await seedDeclinedPerson(job.id, new Date("2026-06-21T00:00:00Z"), {
      evaluations: [null],
    });
    const canceled = await seedDeclinedPerson(job.id, new Date("2026-06-22T00:00:00Z"), {
      evaluations: [[choice(ANSWER)]],
      canceled: true,
    });
    const manual = await seedDeclinedPerson(job.id, new Date("2026-06-23T00:00:00Z"), {
      evaluations: [[choice(ANSWER)]],
      origin: "manual",
    });
    const items = await interviewChoiceAnswerItems(t.db, context(), {
      jobId: job.id,
      personIds: [submitted.id, unsubmitted.id, canceled.id, manual.id],
    });
    expect(items).toEqual([
      {
        personId: submitted.id,
        requestId: expect.any(String),
        choiceAnswers: [{ aspect: ASPECT, answer: ANSWER }],
      },
    ]);
    // Return only the people requested.
    expect(
      await interviewChoiceAnswerItems(t.db, context(), { jobId: job.id, personIds: [] }),
    ).toEqual([]);
  });

  it("restricts clusters to the organization and counts only declines (AC6, AC8)", async () => {
    const job = await seedJob();
    for (const declinedAt of [new Date("2026-06-20T00:00:00Z"), new Date("2026-06-25T00:00:00Z")]) {
      await seedDeclinedPerson(job.id, declinedAt, { evaluations: [[choice(ANSWER)]] });
    }
    // The same answer for a candidate still interviewing does not enter the decline cluster.
    await seedDeclinedPerson(job.id, new Date("2026-07-02T00:00:00Z"), {
      evaluations: [[choice(ANSWER)]],
      state: "interviewing",
    });
    expect(await declineClustersForJob(t.db, context(), job.id)).toEqual([
      {
        aspect: ASPECT,
        answer: ANSWER,
        count: 2,
        from: new Date("2026-06-20T00:00:00Z"),
        to: new Date("2026-06-25T00:00:00Z"),
      },
    ]);
    expect(await declineClustersForJob(t.db, otherContext(), job.id)).toEqual([]);
    expect(await declineClustersForJob(t.db, context(), "not-a-uuid")).toEqual([]);
  });
});
