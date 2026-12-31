import type { DocDecisionInput, JobEvalAspect } from "@matchwire/schema";
import { ZodError } from "zod";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  latestDecisionRecordForCandidacy,
  latestDecisionRecordsForCandidacies,
  DocDecisionInputError,
  latestDocDecisionHandoffs,
  transitionCandidacy,
} from "./candidacies";
import { EvaluationRequestRefusedError } from "./evaluation-requests";
import { staffRecordViewer } from "./person-record-visibility";
import {
  candidacies,
  candidacyDecisionRecords,
  candidacyTransitions,
  jobEvaluationForms,
  jobs,
  matchDeclines,
  organizations,
  persons,
} from "./schema";
import {
  createTestDb,
  first,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
} from "./testing/harness";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

let t: TestDb;
let organizationId: string;
let otherOrganizationId: string;

const context = () => ({ organizationId });
const staff = () => staffRecordViewer(context());

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization A" }).returning(),
  ).id;
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "organization B" }).returning(),
  ).id;
});

const DOC_LANE: JobEvalAspect[] = [
  {
    type: "choice",
    label: "Screening impression",
    required: true,
    options: ["Strong interest", "Ask in person", "Decline"],
  },
  {
    type: "multi",
    label: "Questions for the interview",
    required: false,
    options: ["Design depth", "Proximity to the team", "Conditions"],
  },
  { type: "text", label: "Screening feedback", required: false },
];

const OPTIONAL_DOC_LANE: JobEvalAspect[] = [
  { type: "text", label: "Screening feedback", required: false },
];

const FULL_ANSWERS: DocDecisionInput = {
  aspectAnswers: [
    { type: "choice", answer: "Strong interest" },
    { type: "multi", answer: ["Design depth", "Conditions"] },
    null,
  ],
  decidingNote: "Implementation and communication",
  handoffNote: "Explore design rationale",
};

async function seedPerson(name = "Test Person") {
  return first(await t.db.insert(persons).values({ name, resume }).returning());
}

async function seedJob(docLane: JobEvalAspect[] | null, title = "Founding Engineer") {
  const job = first(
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
  );
  if (docLane !== null) {
    await t.db.insert(jobEvaluationForms).values({
      jobId: job.id,
      organizationId,
      aspects: { doc: docLane, interview: [] },
    });
  }
  return job;
}

async function seedAppliedCandidacy(jobId: string, personId: string) {
  const result = await openCandidacyForTest(t.db, { personId, jobId });
  return result.candidacy;
}

async function ledgerRows() {
  return await t.db.select().from(candidacyDecisionRecords);
}

async function stateOf(candidacyId: string) {
  const [row] = await t.db.select().from(candidacies);
  expect(row?.id).toBe(candidacyId);
  return row?.state;
}

describe("transitionCandidacy with docDecision", () => {
  it("writes the screening pass and decision snapshot in one transaction", async () => {
    const person = await seedPerson();
    const actor = await seedPerson("Deciding Staff");
    const job = await seedJob(DOC_LANE);
    const candidacy = await seedAppliedCandidacy(job.id, person.id);

    const occurredAt = new Date("2026-08-20T09:00:00Z");
    const result = await transitionCandidacy(t.db, staff(), {
      candidacyId: candidacy.id,
      to: "screening_passed",
      actorToken: actor.subjectToken,
      occurredAt,
      docDecision: FULL_ANSWERS,
    });

    expect(result.candidacy.state).toBe("screening_passed");
    const records = await ledgerRows();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      organizationId,
      candidacyId: candidacy.id,
      jobId: job.id,
      personId: person.id,
      stage: "doc",
      aspectAnswers: [
        { aspect: "Screening impression", type: "choice", answer: "Strong interest" },
        {
          aspect: "Questions for the interview",
          type: "multi",
          answer: ["Design depth", "Conditions"],
        },
      ],
      decidingNote: "Implementation and communication",
      handoffNote: "Explore design rationale",
    });
    expect(records[0]?.createdAt.getTime()).toBe(occurredAt.getTime());
  });

  it("records the decision in the same transaction as the decline", async () => {
    const person = await seedPerson();
    const job = await seedJob(DOC_LANE);
    const candidacy = await seedAppliedCandidacy(job.id, person.id);

    await transitionCandidacy(t.db, staff(), {
      candidacyId: candidacy.id,
      to: "declined",
      decline: { kind: "requirements_unmet", note: "Requirements mismatch" },
      docDecision: {
        aspectAnswers: [{ type: "choice", answer: "Decline" }, null, null],
        decidingNote: "Different experience",
      },
    });

    expect(await stateOf(candidacy.id)).toBe("declined");
    expect(await t.db.select().from(matchDeclines)).toHaveLength(1);
    const records = await ledgerRows();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      decidingNote: "Different experience",
      handoffNote: null,
    });
  });

  it("rolls back transitions for a type mismatch, unknown option or missing required answer", async () => {
    const person = await seedPerson();
    const job = await seedJob(DOC_LANE);
    const candidacy = await seedAppliedCandidacy(job.id, person.id);

    const attempts: { input: DocDecisionInput; reason: string; missing?: number[] }[] = [
      {
        input: { aspectAnswers: [{ type: "text", answer: "Wrong type" }, null, null] },
        reason: "aspect_type_mismatch",
      },
      {
        input: { aspectAnswers: [{ type: "choice", answer: "Undefined option" }, null, null] },
        reason: "option_unknown",
      },
      {
        input: { aspectAnswers: [null, { type: "multi", answer: ["Conditions"] }, null] },
        reason: "required_unanswered",
        missing: [0],
      },
    ];
    for (const attempt of attempts) {
      const error = await transitionCandidacy(t.db, staff(), {
        candidacyId: candidacy.id,
        to: "screening_passed",
        docDecision: attempt.input,
      }).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error, attempt.reason).toBeInstanceOf(EvaluationRequestRefusedError);
      expect((error as EvaluationRequestRefusedError).reason).toBe(attempt.reason);
      if (attempt.missing !== undefined) {
        expect((error as EvaluationRequestRefusedError).missingIndices).toEqual(attempt.missing);
      }
      expect(await stateOf(candidacy.id)).toBe("applied");
      expect(await t.db.select().from(candidacyTransitions)).toHaveLength(0);
      expect(await ledgerRows()).toHaveLength(0);
    }
  });

  it("rejects either screening action without docDecision as required_unanswered when criteria are mandatory", async () => {
    const person = await seedPerson();
    const job = await seedJob(DOC_LANE);
    const candidacy = await seedAppliedCandidacy(job.id, person.id);

    for (const to of ["screening_passed", "declined"] as const) {
      const error = await transitionCandidacy(t.db, staff(), {
        candidacyId: candidacy.id,
        to,
      }).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error, to).toBeInstanceOf(EvaluationRequestRefusedError);
      expect((error as EvaluationRequestRefusedError).reason).toBe("required_unanswered");
      expect(await stateOf(candidacy.id)).toBe("applied");
    }
  });

  it("allows missing docDecision without records for jobs with optional criteria or none", async () => {
    const person = await seedPerson();
    const bare = await seedJob(null, "Job Without Form");
    const optional = await seedJob(OPTIONAL_DOC_LANE, "Job With Optional Aspect");
    const bareCandidacy = await seedAppliedCandidacy(bare.id, person.id);

    await transitionCandidacy(t.db, staff(), {
      candidacyId: bareCandidacy.id,
      to: "screening_passed",
    });
    expect(await ledgerRows()).toHaveLength(0);

    const person2 = await seedPerson("Second Person");
    const optionalCandidacy = await seedAppliedCandidacy(optional.id, person2.id);
    await transitionCandidacy(t.db, staff(), {
      candidacyId: optionalCandidacy.id,
      to: "screening_passed",
    });
    expect(await ledgerRows()).toHaveLength(0);
  });

  it("skips the decision record when every docDecision field is empty", async () => {
    const person = await seedPerson();
    const job = await seedJob(OPTIONAL_DOC_LANE);
    const candidacy = await seedAppliedCandidacy(job.id, person.id);

    await transitionCandidacy(t.db, staff(), {
      candidacyId: candidacy.id,
      to: "screening_passed",
      docDecision: { aspectAnswers: [null] },
    });
    expect(await stateOf(candidacy.id)).toBe("screening_passed");
    expect(await ledgerRows()).toHaveLength(0);
  });

  it("rejects docDecision outside screening at the wrapper for invalid targets and in the transaction for sources other than applied", async () => {
    const person = await seedPerson();
    const job = await seedJob(OPTIONAL_DOC_LANE);
    const candidacy = await seedAppliedCandidacy(job.id, person.id);

    // An invalid target decision fails wrapper validation before database access.
    await expect(
      transitionCandidacy(t.db, staff(), {
        candidacyId: candidacy.id,
        to: "interviewing",
        docDecision: { aspectAnswers: [] },
      }),
    ).rejects.toBeInstanceOf(DocDecisionInputError);

    // A source other than applied rolls back even a valid interviewing-to-declined edge.
    await transitionCandidacy(t.db, staff(), { candidacyId: candidacy.id, to: "screening_passed" });
    await transitionCandidacy(t.db, staff(), { candidacyId: candidacy.id, to: "interviewing" });
    const before = await t.db.select().from(candidacyTransitions);
    await expect(
      transitionCandidacy(t.db, staff(), {
        candidacyId: candidacy.id,
        to: "declined",
        docDecision: { aspectAnswers: [] },
      }),
    ).rejects.toBeInstanceOf(DocDecisionInputError);
    expect(await stateOf(candidacy.id)).toBe("interviewing");
    expect(await t.db.select().from(candidacyTransitions)).toHaveLength(before.length);
    expect(await ledgerRows()).toHaveLength(0);
  });

  it("throws ZodError before database writes on an empty memo (ADR-0065)", async () => {
    const person = await seedPerson();
    const job = await seedJob(OPTIONAL_DOC_LANE);
    const candidacy = await seedAppliedCandidacy(job.id, person.id);

    await expect(
      transitionCandidacy(t.db, staff(), {
        candidacyId: candidacy.id,
        to: "screening_passed",
        docDecision: { aspectAnswers: [null], decidingNote: "" },
      }),
    ).rejects.toBeInstanceOf(ZodError);
    expect(await stateOf(candidacy.id)).toBe("applied");
  });
});

describe("decision record readers", () => {
  it("latestDocDecisionHandoffs returns only the latest non-null handoff per requested job and person", async () => {
    const person = await seedPerson();
    const silent = await seedPerson("No Handoff Person");
    const job = await seedJob(OPTIONAL_DOC_LANE);

    // First decision: decline with handoff. Reapplication after termination needs no release.
    const firstCandidacy = await seedAppliedCandidacy(job.id, person.id);
    await transitionCandidacy(t.db, staff(), {
      candidacyId: firstCandidacy.id,
      to: "declined",
      occurredAt: new Date("2026-08-01T00:00:00Z"),
      docDecision: { aspectAnswers: [null], handoffNote: "First handoff" },
    });
    // Second and latest decision: advance with handoff.
    const secondCandidacy = await seedAppliedCandidacy(job.id, person.id);
    await transitionCandidacy(t.db, staff(), {
      candidacyId: secondCandidacy.id,
      to: "screening_passed",
      occurredAt: new Date("2026-08-02T00:00:00Z"),
      docDecision: { aspectAnswers: [null], handoffNote: "Second handoff" },
    });
    // Omit the entire section when the record has no handoff.
    const silentCandidacy = await seedAppliedCandidacy(job.id, silent.id);
    await transitionCandidacy(t.db, staff(), {
      candidacyId: silentCandidacy.id,
      to: "screening_passed",
      docDecision: { aspectAnswers: [null], decidingNote: "Deciding factor only" },
    });

    const map = await latestDocDecisionHandoffs(t.db, context(), job.id, [
      person.id,
      silent.id,
      "garbage",
    ]);
    expect(map.get(person.id)).toBe("Second handoff");
    expect(map.has(silent.id)).toBe(false);
    expect(map.size).toBe(1);

    const foreign = await latestDocDecisionHandoffs(
      t.db,
      { organizationId: otherOrganizationId },
      job.id,
      [person.id],
    );
    expect(foreign.size).toBe(0);
  });

  it("latestDecisionRecordForCandidacy at stage doc returns the latest record or null for unknown and foreign references alike", async () => {
    const person = await seedPerson();
    const job = await seedJob(OPTIONAL_DOC_LANE);
    const candidacy = await seedAppliedCandidacy(job.id, person.id);
    await transitionCandidacy(t.db, staff(), {
      candidacyId: candidacy.id,
      to: "screening_passed",
      docDecision: { aspectAnswers: [{ type: "text", answer: "Feedback" }] },
    });

    const record = await latestDecisionRecordForCandidacy(t.db, context(), candidacy.id, "doc");
    expect(record).toMatchObject({
      candidacyId: candidacy.id,
      aspectAnswers: [{ aspect: "Screening feedback", type: "text", answer: "Feedback" }],
    });
    expect(await latestDecisionRecordForCandidacy(t.db, context(), "garbage", "doc")).toBeNull();
    expect(
      await latestDecisionRecordForCandidacy(
        t.db,
        { organizationId: otherOrganizationId },
        candidacy.id,
        "doc",
      ),
    ).toBeNull();
  });

  it("latestDecisionRecordsForCandidacies returns the latest row for each requested candidate within the organization", async () => {
    const person = await seedPerson();
    const other = await seedPerson("Second Person");
    const unrecorded = await seedPerson("Unrecorded Person");
    const job = await seedJob(OPTIONAL_DOC_LANE);

    const firstCandidacy = await seedAppliedCandidacy(job.id, person.id);
    await transitionCandidacy(t.db, staff(), {
      candidacyId: firstCandidacy.id,
      to: "declined",
      occurredAt: new Date("2026-08-01T00:00:00Z"),
      docDecision: { aspectAnswers: [null], decidingNote: "First deciding factor" },
    });
    const otherCandidacy = await seedAppliedCandidacy(job.id, other.id);
    await transitionCandidacy(t.db, staff(), {
      candidacyId: otherCandidacy.id,
      to: "screening_passed",
      occurredAt: new Date("2026-08-02T00:00:00Z"),
      docDecision: { aspectAnswers: [null], decidingNote: "Another person's deciding factor" },
    });
    const unrecordedCandidacy = await seedAppliedCandidacy(job.id, unrecorded.id);

    const map = await latestDecisionRecordsForCandidacies(t.db, context(), [
      firstCandidacy.id,
      otherCandidacy.id,
      unrecordedCandidacy.id,
      "garbage",
    ]);
    expect(map.get(firstCandidacy.id)).toMatchObject({
      decidingNote: "First deciding factor",
    });
    expect(map.get(otherCandidacy.id)).toMatchObject({
      decidingNote: "Another person's deciding factor",
    });
    // Missing records and invalid IDs both yield no entry, hiding candidacy existence.
    expect(map.size).toBe(2);

    // Append an interview decision for the same candidacy and return the latest row.
    await t.db.insert(candidacyDecisionRecords).values({
      organizationId,
      candidacyId: otherCandidacy.id,
      jobId: job.id,
      personId: other.id,
      stage: "interview",
      aspectAnswers: [],
      decidingNote: "Latest deciding factor",
      handoffNote: null,
      createdAt: new Date("2026-08-03T00:00:00Z"),
    });
    const latest = await latestDecisionRecordsForCandidacies(t.db, context(), [otherCandidacy.id]);
    expect(latest.get(otherCandidacy.id)).toMatchObject({
      stage: "interview",
      decidingNote: "Latest deciding factor",
    });

    // Restrict results to input IDs and organization. Empty input and unrelated organizations return nothing.
    expect((await latestDecisionRecordsForCandidacies(t.db, context(), [])).size).toBe(0);
    expect(
      (
        await latestDecisionRecordsForCandidacies(t.db, { organizationId: otherOrganizationId }, [
          firstCandidacy.id,
        ])
      ).size,
    ).toBe(0);
  });
});
