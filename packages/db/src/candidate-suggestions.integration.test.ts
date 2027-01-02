import { randomUUID } from "node:crypto";
import {
  ASSESSMENT_GAP_KINDS,
  ASSESSMENT_GAP_SECTIONS,
  type CandidateProfile,
  COMPLETENESS_SECTION_IDS,
  POST_MESSAGE_INPUT_VERSION,
  type SuggestionRuleKey,
  type UnansweredRequirementFact,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { asc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { saveCandidateProfileSections } from "./candidate-profile";
import { recordConversationAskedFacts } from "./conversation-asked-facts";
import { answerProposal, proposeJobs, recordInterest } from "./interests";
import { postMessage } from "./messaging";
import {
  dismissSuggestion,
  listCandidateSuggestions,
  listPermanentlyDeclinedFactRefs,
  recordWrittenFacts,
  SUGGESTION_SNOOZE_DAYS,
} from "./candidate-suggestions";
import { upsertCandidateJobAssessment } from "./candidate-job-assessments";
import {
  candidacies,
  candidateJobAssessments,
  candidateRefusals,
  interests,
  jobStaffAssignments,
  jobs,
  matchDeclines,
  matchOutcomes,
  organizations,
  orgMemberships,
  type Person,
  persons,
  profileVersions,
  requisitions,
  suggestionDismissals,
} from "./schema";
import {
  createTestDb,
  first,
  futureSlotStart,
  openCandidacyForTest,
  seedEngineExposure,
  seedInterviewSlotForTest,
  setRecruitmentForTest,
  STOPPED_STATES,
  type TestDb,
  truncateAll,
} from "./testing/harness";

/**
 * Real-database coverage of the deterministic suggestion rule table: source-event requirement (a rule that
 * cannot name its source stays silent), priority order without a cap, the dismissal fold (none =
 * per-source permanent, later = 7-day snooze), and no duplicate suggestion for a pending decision. Real database per ADR-0056; capture fixtures pin their instants at INSERT, while profile versions
 * insert directly with pinned `created_at`.
 */

/** The fixed "today". */
const NOW = new Date("2026-07-14T12:00:00Z");
const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY_MS);

let t: TestDb;
let organizationId: string;
let candidate: Person;

const context = () => ({ organizationId });

/** A long, unstructured achievement — the removed `rewrite_entry` rule's trigger shape (ADR-0160). */
const LONG_SUMMARY = "Led the replacement of the order management system. ".repeat(4);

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
  candidate = await seedPerson({});
});

/** A COMPLETE profile scores 100 — nothing left reads completeness, so only seeded assessments speak. */
function completeResume(overrides: Partial<CandidateProfile> = {}): CandidateProfile {
  return {
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: {
      name: "Taro Proposal",
      summary: "Backend engineer.",
      url: "https://example.com",
    },
    work: [{ name: "Acme", position: "Engineer", summary: "Small achievement." }],
    education: [{ institution: "Toto University" }],
    skills: [
      { name: "TypeScript", proficiency: { scale: "mw7", level: 5 } },
      { name: "PostgreSQL" },
      { name: "React" },
    ],
    languages: [{ language: "en", fluency: "business" }],
    desiredSalaries: [{ currency: "JPY", min: 8_000_000, unit: "YEAR" }],
    mobility: "actively_looking",
    desiredLocations: ["JP-13"],
    certificates: [{ name: "AWS SAA" }],
    ...overrides,
  } as CandidateProfile;
}

async function seedPerson(overrides: { resume?: CandidateProfile }): Promise<Person> {
  const resume = overrides.resume ?? completeResume();
  return first(
    await t.db
      .insert(persons)
      .values({
        name: resume.basics.name ?? "",
        resume,
      })
      .returning(),
  );
}

/** A saved version with a pinned instant (append-by-discipline: insert only). */
async function seedVersion(personId: string, createdAt: Date, version = 1): Promise<void> {
  await t.db.insert(profileVersions).values({
    personId,
    version,
    resume: completeResume(),
    createdAt,
  });
}

/** An assessment carrying one recorded gap, generated at `generatedAt`. */
async function seedAssessment(gap: string, generatedAt: Date, personId = candidate.id) {
  const jobId = first(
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
        } as never,
        publishedAt: NOW,
      })
      .returning(),
  ).id;
  await upsertCandidateJobAssessment(t.db, context(), {
    personId,
    jobId,
    payload: {
      gaps: [gap as "skills"],
    },
    inputDigest: `digest-${gap}-${generatedAt.toISOString()}`,
    generatedAt,
  });
  return jobId;
}

/** The record of a company's question, as rows of an earlier release still hold it. */
interface OldQuestionRecord {
  kind: "question";
  messageId: string;
  threadId: string;
  sectionId: string;
}
type StoredRecord = UnansweredRequirementFact | OldQuestionRecord;

/** The writer drops an old question record, so the row takes the records as they are, past the writer. */
async function storeRecords(jobId: string, unanswered: readonly StoredRecord[]): Promise<void> {
  await t.db
    .update(candidateJobAssessments)
    .set({
      payload: sql`jsonb_set(${candidateJobAssessments.payload}, '{unanswered}', ${JSON.stringify(unanswered)}::jsonb)`,
    })
    .where(eq(candidateJobAssessments.jobId, jobId));
}

/** One assessment carrying an empty-slot gap AND one unanswered record, on a published job. */
async function seedAssessmentWith(
  gap: string,
  record: StoredRecord,
  generatedAt: Date,
): Promise<string> {
  const jobId = first(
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
        } as never,
        publishedAt: NOW,
      })
      .returning(),
  ).id;
  await upsertCandidateJobAssessment(t.db, context(), {
    personId: candidate.id,
    jobId,
    payload: {
      gaps: [gap as "skills"],
    },
    inputDigest: `digest-${gap}-${record.kind}-${generatedAt.toISOString()}`,
    generatedAt,
  });
  await storeRecords(jobId, [record]);
  return jobId;
}

/** The certification axis records the EMPTY section, nameless. */
const certRecord: UnansweredRequirementFact = {
  kind: "requirement",
  axis: "certification",
  name: null,
  sectionId: "certificates",
};

async function suggestions(personId = candidate.id, now = NOW) {
  return await listCandidateSuggestions(t.db, { personId, now });
}

// Other fields are complete so only the seeded facts can surface.
async function seedGapCandidate(overrides: Partial<CandidateProfile> = {}): Promise<void> {
  candidate = await seedPerson({ resume: completeResume({ skills: [], ...overrides }) });
}

const RETIRED_RULE_KEYS = [
  ["rewrite_entry", "profile_version:2026-07-01T00:00:00.000Z"],
  ["freshness", "profile_version:2026-07-01T00:00:00.000Z"],
  ["completeness_gap", "profile_version:2026-07-01T00:00:00.000Z"],
  ["initial_gap", "profile_version:2026-07-01T00:00:00.000Z"],
  ["assessment_gap", "assessment_gap:2026-07-01T00:00:00.000Z"],
  ["unanswered_fact", "requirement_unanswered:req:skill:go"],
] as const;

describe("the removed rewrite_entry rule (ADR-0160)", () => {
  it("stays silent on the former trigger shape — a long, highlight-less summary with a saved version", async () => {
    // The exact state that used to fire forever: a complete profile whose work
    // summary is prose with no highlights (every imported profile's shape),
    // saved. A request stands only on a citable fact of a problem; this is not one.
    candidate = await seedPerson({
      resume: completeResume({
        work: [
          {
            name: "Company B",
            position: "PM",
            summary: LONG_SUMMARY,
            provenance: "provided" as const,
          },
        ],
      }),
    });
    await seedVersion(candidate.id, daysAgo(5));
    expect(await suggestions()).toHaveLength(0);
  });
});

describe("retired rule keys are dead data (ADR-0160)", () => {
  it.each(RETIRED_RULE_KEYS)(
    "a stale %s dismissal row (%s) is ignored, not a crash, and the live facts serve on",
    async (ruleKey, sourceRef) => {
      // Pre-removal rows survive in suggestion_dismissals; the per-fact fold simply never matches
      // them against a live fact's identifier.
      await t.db.insert(suggestionDismissals).values({
        personId: candidate.id,
        // A key from before the vocabulary shrank — exactly what old rows hold.
        ruleKey: ruleKey as unknown as SuggestionRuleKey,
        sourceRef,
        kind: "none",
        dismissedAt: NOW,
      });
      await seedGapCandidate();
      await seedAssessment("skills", daysAgo(1));
      expect((await suggestions()).map((s) => s.ruleKey)).toEqual(["skills_empty"]);
    },
  );
});

describe("priority and no cap", () => {
  /** Every rule standing at once: one assessment carrying an empty-slot gap AND an unanswered requirement. */
  async function seedAll(): Promise<string> {
    // Filling either section invalidates its corresponding fact.
    await seedGapCandidate({ certificates: [] });
    return await seedAssessmentWith("skills", certRecord, daysAgo(1));
  }

  it("returns every standing fact in priority order — three facts are three cards, none hidden behind a cap", async () => {
    // Three facts: the empty skills slot, the empty certificates section a posting requires, and
    // the empty languages section another posting requires.
    await seedGapCandidate({ certificates: [], languages: [] });
    await seedAssessmentWith("skills", certRecord, daysAgo(1));
    await seedAssessmentWith(
      "skills",
      { kind: "requirement", axis: "language", name: null, sectionId: "languages" },
      daysAgo(2),
    );
    const result = await suggestions();
    expect(result.map((s) => s.ruleKey)).toEqual([
      "skills_empty",
      "languages_empty",
      "certificates_empty",
    ]);
    expect(result.map((s) => s.sourceRef)).toEqual(["skills", "languages", "certificates"]);

    const legacy = {
      occupation: "match",
      location: "inside",
      salary: "outside",
      workstyle: "inside",
    };
    await t.db
      .update(candidateJobAssessments)
      .set({
        payload: sql`jsonb_set(${candidateJobAssessments.payload}, '{verdicts}', ${JSON.stringify(legacy)}::jsonb)`,
      })
      .where(eq(candidateJobAssessments.personId, candidate.id));
    expect(await suggestions()).toStrictEqual(result);
  });

  it("a pending decision changes nothing", async () => {
    const jobId = await seedAll();
    const { candidacy } = await openCandidacyForTest(t.db, { personId: candidate.id, jobId });
    const before = await suggestions();
    expect(before).not.toEqual([]);
    // An interview time that waits for this person's answer.
    await seedInterviewSlotForTest(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(1),
    });
    const after = await suggestions();
    expect(after).toEqual(before);
  });
});

describe("dismissals", () => {
  beforeEach(async () => {
    await seedGapCandidate();
  });

  it("`none` is permanent for the FACT: a newer assessment of ANOTHER posting recording the same empty slot never re-surfaces it, while a different fact serves", async () => {
    await seedAssessment("skills", daysAgo(5));
    const [suggestion] = await suggestions();
    expect(suggestion?.ruleKey).toBe("skills_empty");
    expect(suggestion?.sourceRef).toBe("skills");

    await dismissSuggestion(t.db, {
      personId: candidate.id,
      ruleKey: "skills_empty",
      sourceRef: "skills",
      kind: "none",
      now: NOW,
    });
    expect(await suggestions()).toHaveLength(0);
    // Still suppressed far in the future (no time component to `none`).
    expect(await suggestions(candidate.id, new Date(NOW.getTime() + 30 * DAY_MS))).toHaveLength(0);

    await seedAssessment("skills", daysAgo(1));
    expect(await suggestions()).toEqual([]);

    // A different fact — the unset desired salary — is a different key and serves.
    await seedGapCandidate({ desiredSalaries: [] });
    await seedAssessment("salary_desire", daysAgo(1));
    await t.db.insert(suggestionDismissals).values({
      personId: candidate.id,
      ruleKey: "skills_empty",
      sourceRef: "skills",
      kind: "none",
      dismissedAt: NOW,
    });
    expect((await suggestions()).map((s) => s.sourceRef)).toEqual(["desiredSalary"]);
  });

  it("later snoozes the fact until the seven-day boundary", async () => {
    await seedAssessment("skills", daysAgo(5));
    const [suggestion] = await suggestions();
    await dismissSuggestion(t.db, {
      personId: candidate.id,
      ruleKey: "skills_empty",
      sourceRef: suggestion?.sourceRef ?? "",
      kind: "later",
      now: NOW,
    });
    const resurfaceMs = NOW.getTime() + SUGGESTION_SNOOZE_DAYS * DAY_MS;
    const justBefore = new Date(resurfaceMs - 60_000);
    const justAfter = new Date(NOW.getTime() + SUGGESTION_SNOOZE_DAYS * DAY_MS + 60_000);
    expect(await suggestions(candidate.id, justBefore)).toHaveLength(0);
    expect((await suggestions(candidate.id, justAfter)).map((s) => s.ruleKey)).toEqual([
      "skills_empty",
    ]);
  });

  it("the latest row per fact decides — a later `later` supersedes an older `none`", async () => {
    await seedAssessment("skills", daysAgo(5));
    const [suggestion] = await suggestions();
    await dismissSuggestion(t.db, {
      personId: candidate.id,
      ruleKey: "skills_empty",
      sourceRef: suggestion?.sourceRef ?? "",
      kind: "none",
      now: daysAgo(2),
    });
    await dismissSuggestion(t.db, {
      personId: candidate.id,
      ruleKey: "skills_empty",
      sourceRef: suggestion?.sourceRef ?? "",
      kind: "later",
      now: daysAgo(1),
    });
    // The snooze (not the permanent none) governs: visible after 7 days.
    expect(
      (await suggestions(candidate.id, new Date(NOW.getTime() + 7 * DAY_MS))).map((s) => s.ruleKey),
    ).toEqual(["skills_empty"]);
  });

  it("dismissals are person-scoped: another person's answers change nothing", async () => {
    await seedAssessment("skills", daysAgo(5));
    const other = await seedPerson({});
    await dismissSuggestion(t.db, {
      personId: other.id,
      ruleKey: "skills_empty",
      sourceRef: "skills",
      kind: "later",
      now: NOW,
    });
    expect((await suggestions()).map((s) => s.ruleKey)).toEqual(["skills_empty"]);
  });

  it("rows keyed on the OLD time-stamped grammar are dead data: they match no fact and the card serves on", async () => {
    await seedAssessment("skills", daysAgo(5));
    await t.db.insert(suggestionDismissals).values({
      personId: candidate.id,
      ruleKey: "skills_empty",
      sourceRef: `assessment_gap:${daysAgo(5).toISOString()}`,
      kind: "none",
      dismissedAt: NOW,
    });
    expect((await suggestions()).map((s) => s.sourceRef)).toEqual(["skills"]);
  });
});

describe("the coordinator's `written` record", () => {
  /** The stored answer rows, oldest first. */
  async function rows(personId = candidate.id) {
    return await t.db
      .select({
        ruleKey: suggestionDismissals.ruleKey,
        sourceRef: suggestionDismissals.sourceRef,
        kind: suggestionDismissals.kind,
      })
      .from(suggestionDismissals)
      .where(eq(suggestionDismissals.personId, personId))
      .orderBy(asc(suggestionDismissals.dismissedAt), asc(suggestionDismissals.id));
  }

  it("writing a standing section fact through the profile choke lands ONE written row, the fact leaves the read, and a second save adds no second row (AC7)", async () => {
    await seedGapCandidate();
    await seedAssessment("skills", daysAgo(1));
    expect((await suggestions()).map((s) => s.sourceRef)).toEqual(["skills"]);

    // The person writes one skill — through the sections choke, the way every door writes.
    const saved = await saveCandidateProfileSections(t.db, {
      personId: candidate.id,
      sections: { skills: [{ name: "Go", provenance: "provided" }] },
      expectedVersion: 0,
    });
    expect(await rows()).toEqual([
      { ruleKey: "skills_empty", sourceRef: "skills", kind: "written" },
    ]);
    expect(await suggestions()).toEqual([]);

    // Saving the section again while the skill still stands written: nothing settled, nothing recorded.
    await saveCandidateProfileSections(t.db, {
      personId: candidate.id,
      sections: {
        skills: [
          { name: "Go", provenance: "provided" },
          { name: "Rust", provenance: "provided" },
        ],
      },
      expectedVersion: saved.version,
    });
    expect(await rows()).toHaveLength(1);
  });

  it("a save that touches no fact-bearing section reads nothing and writes nothing — the recorder returns before any query (AC7)", async () => {
    await seedGapCandidate();
    await seedAssessment("skills", daysAgo(1));
    // A transaction stub that throws on ANY query: the unchanged-section short-circuit is the pin.
    const throwing = new Proxy(
      {},
      {
        get: () => {
          throw new Error("the recorder must not read when no fact section changed");
        },
      },
    ) as never;
    const previous = completeResume({ skills: [] });
    // Neither a project nor a basics edit outside the self-introduction is a field a fact can ask for.
    const resume = completeResume({
      skills: [],
      projects: [
        { name: "Internal tool", description: "New achievement.", provenance: "provided" },
      ],
      basics: { ...previous.basics, url: "https://example.com/new" },
    });
    expect(
      await recordWrittenFacts(throwing, { personId: candidate.id, previous, resume }),
    ).toEqual([]);
    // And through the real choke: a projects-only save leaves the standing fact and the table alone.
    await saveCandidateProfileSections(t.db, {
      personId: candidate.id,
      sections: {
        projects: [
          { name: "Internal tool", description: "New achievement.", provenance: "provided" },
        ],
      },
      expectedVersion: 0,
    });
    expect(await rows()).toEqual([]);
    expect((await suggestions()).map((s) => s.sourceRef)).toEqual(["skills"]);
  });

  it("a question record stored in an assessment row raises nothing, and no save records anything for it", async () => {
    const messageId = randomUUID();
    // A complete profile, so no section fact stands: the assessment's one stored question record is
    // all there is — and the read no longer reads it (a company's ask lives on the chat's side).
    await seedAssessmentWith(
      "skills",
      { kind: "question", messageId, threadId: randomUUID(), sectionId: "desiredSalary" },
      daysAgo(1),
    );
    expect(await suggestions()).toEqual([]);
    await saveCandidateProfileSections(t.db, {
      personId: candidate.id,
      sections: { skills: [{ name: "Go", provenance: "provided" }] },
      expectedVersion: 0,
    });
    expect(await rows()).toEqual([]);
  });

  it("`written` never suppresses: a fact written, blanked again and recorded anew stands again (AC8)", async () => {
    await seedGapCandidate();
    await seedAssessment("skills", daysAgo(3));
    const saved = await saveCandidateProfileSections(t.db, {
      personId: candidate.id,
      sections: { skills: [{ name: "Go", provenance: "provided" }] },
      expectedVersion: 0,
    });
    expect((await rows()).map((row) => row.kind)).toEqual(["written"]);
    expect(await suggestions()).toEqual([]);

    // Blanked again (the recorder sees nothing settle) and recorded anew by another posting: the same
    // fact stands, because the section's own emptiness decides — the written row hides nothing.
    await saveCandidateProfileSections(t.db, {
      personId: candidate.id,
      sections: { skills: [] },
      expectedVersion: saved.version,
    });
    await seedAssessment("skills", daysAgo(1));
    expect((await suggestions()).map((s) => s.sourceRef)).toEqual(["skills"]);
    expect(await rows()).toHaveLength(1);
  });

  it("the answers keep their own semantics beside a written row: `none` stays permanent, `later` stays 7 days (AC8)", async () => {
    await seedGapCandidate({ desiredSalaries: [] });
    await seedAssessment("skills", daysAgo(3));
    await seedAssessment("salary_desire", daysAgo(3));
    // A written row on each fact first: it neither hides the fact nor outranks the answer that follows.
    await t.db.insert(suggestionDismissals).values([
      {
        personId: candidate.id,
        ruleKey: "skills_empty",
        sourceRef: "skills",
        kind: "written",
        dismissedAt: daysAgo(2),
      },
      {
        personId: candidate.id,
        ruleKey: "desired_salary_empty",
        sourceRef: "desiredSalary",
        kind: "written",
        dismissedAt: daysAgo(2),
      },
    ]);
    expect((await suggestions()).map((s) => s.sourceRef)).toEqual(["skills", "desiredSalary"]);

    await dismissSuggestion(t.db, {
      personId: candidate.id,
      ruleKey: "skills_empty",
      sourceRef: "skills",
      kind: "none",
      now: daysAgo(1),
    });
    await dismissSuggestion(t.db, {
      personId: candidate.id,
      ruleKey: "desired_salary_empty",
      sourceRef: "desiredSalary",
      kind: "later",
      now: daysAgo(1),
    });
    expect(await suggestions()).toEqual([]);
    const past = new Date(NOW.getTime() + (SUGGESTION_SNOOZE_DAYS + 1) * DAY_MS);
    expect((await suggestions(candidate.id, past)).map((s) => s.sourceRef)).toEqual([
      "desiredSalary",
    ]);
  });

  it("a newer written row cannot displace a permanent negative answer even after clearing the section again (AC8)", async () => {
    await seedGapCandidate();
    await seedAssessment("skills", daysAgo(3));
    await dismissSuggestion(t.db, {
      personId: candidate.id,
      ruleKey: "skills_empty",
      sourceRef: "skills",
      kind: "none",
      now: daysAgo(2),
    });
    expect(await suggestions()).toEqual([]);

    // The person writes the skill anyway — the coordinator records that it was written, at a time
    // NEWER than their own answer (the save's clock is the real one).
    const saved = await saveCandidateProfileSections(t.db, {
      personId: candidate.id,
      sections: { skills: [{ name: "Go", provenance: "provided" }] },
      expectedVersion: 0,
    });
    expect((await rows()).map((row) => row.kind)).toEqual(["none", "written"]);

    // Clearing and recording again leaves the section empty but the underlying negative answer still
    // the person's standing answer and stays permanent — the record above it is not an answer.
    await saveCandidateProfileSections(t.db, {
      personId: candidate.id,
      sections: { skills: [] },
      expectedVersion: saved.version,
    });
    await seedAssessment("skills", daysAgo(1));
    expect(await suggestions()).toEqual([]);
    expect(await suggestions(candidate.id, new Date(NOW.getTime() + 30 * DAY_MS))).toEqual([]);
  });

  it("the person's answer input refuses `written`: dismissSuggestion takes none and later only (AC9)", async () => {
    await expect(
      dismissSuggestion(t.db, {
        personId: candidate.id,
        ruleKey: "skills_empty",
        sourceRef: "skills",
        kind: "written" as never,
      }),
    ).rejects.toThrow();
    expect(await rows()).toEqual([]);
  });
});

describe("listPermanentlyDeclinedFactRefs lists facts permanently answered none", () => {
  const answer = (sourceRef: string, kind: "none" | "later", now: Date) =>
    dismissSuggestion(t.db, {
      personId: candidate.id,
      ruleKey: "skills_empty",
      sourceRef,
      kind,
      now,
    });

  it("includes a latest none answer until a newer later answer and ignores written rows", async () => {
    await answer("desiredSalary", "none", daysAgo(3));
    await answer("skills", "later", daysAgo(3));
    await answer("languages", "none", daysAgo(3));
    await answer("languages", "later", daysAgo(2));
    await t.db.insert(suggestionDismissals).values({
      personId: candidate.id,
      ruleKey: "desired_salary_empty",
      sourceRef: "desiredSalary",
      kind: "written",
      dismissedAt: daysAgo(1),
    });
    expect(await listPermanentlyDeclinedFactRefs(t.db, { personId: candidate.id })).toEqual([
      "desiredSalary",
    ]);
  });

  it("is empty for a person with no answers, another person's answers, and an unknown person", async () => {
    await answer("desiredSalary", "none", daysAgo(1));
    const other = await seedPerson({});
    expect(await listPermanentlyDeclinedFactRefs(t.db, { personId: other.id })).toEqual([]);
    expect(await listPermanentlyDeclinedFactRefs(t.db, { personId: randomUUID() })).toEqual([]);
  });
});

describe("disclosure + writer guards", () => {
  it("returns [] for a garbage id and a nonexistent person (no oracle)", async () => {
    expect(await suggestions("not-a-uuid")).toEqual([]);
    expect(await suggestions(randomUUID())).toEqual([]);
  });

  it("dismissSuggestion refuses a nonexistent person (RangeError, zero writes)", async () => {
    await expect(
      dismissSuggestion(t.db, {
        personId: randomUUID(),
        ruleKey: "skills_empty",
        sourceRef: "skills",
        kind: "none",
      }),
    ).rejects.toThrow(RangeError);
  });
});

describe("assessment_gap uses the assessment_gap source (rule 1)", () => {
  beforeEach(async () => {
    await seedGapCandidate();
  });

  it("stands naming the assessment, keyed on the section, targeting it (AC21)", async () => {
    const jobId = await seedAssessment("skills", daysAgo(1));
    const [suggestion] = await suggestions();
    expect(suggestion?.ruleKey).toBe("skills_empty");
    expect(suggestion?.target).toEqual({ sectionId: "skills" });
    expect(suggestion?.sourceEvent).toEqual({
      occurredAt: daysAgo(1),
      jobId,
      threadId: null,
      count: 1,
    });
    expect(suggestion?.sourceRef).toBe("skills");
  });

  it("the empty skills slot from three postings is ONE card, sourced from the newest reading and counting the postings", async () => {
    await seedAssessment("skills", daysAgo(3));
    const newest = await seedAssessment("skills", daysAgo(1));
    await seedAssessment("skills", daysAgo(2));
    const result = await suggestions();
    expect(result).toHaveLength(1);
    expect(result[0]?.sourceRef).toBe("skills");
    expect(result[0]?.sourceEvent).toMatchObject({
      jobId: newest,
      occurredAt: daysAgo(1),
      count: 3,
    });
  });

  it("the unset desired salary is its own fact, keyed `desiredSalary`, ranked after skills", async () => {
    await seedGapCandidate({ desiredSalaries: [] });
    await seedAssessment("salary_desire", daysAgo(2));
    await seedAssessment("skills", daysAgo(3));
    const result = await suggestions();
    expect(result.map((s) => s.sourceRef)).toEqual(["skills", "desiredSalary"]);
    expect(result[1]?.target).toEqual({ sectionId: "desiredSalary" });
  });

  it("stands only while the section is STILL empty: writing the fact settles it without a re-run", async () => {
    await seedGapCandidate({ desiredSalaries: [] });
    await seedAssessment("skills", daysAgo(1));
    await seedAssessment("salary_desire", daysAgo(1));
    expect((await suggestions()).map((s) => s.sourceRef)).toEqual(["skills", "desiredSalary"]);
    // The person writes one skill and a desired salary; the assessment rows are untouched.
    await t.db
      .update(persons)
      .set({ resume: completeResume({ skills: [{ name: "Go", provenance: "provided" }] }) })
      .where(eq(persons.id, candidate.id));
    expect(await suggestions()).toEqual([]);
  });

  it("the other empty slots are never asked for, however empty the profile", async () => {
    await seedGapCandidate({
      work: [],
      basics: { name: "Taro Proposal" },
      languages: [],
      education: [],
      certificates: [],
    });
    for (const gap of [
      "work_history",
      "locations",
      "summary",
      "languages",
      "education",
      "certificates",
    ]) {
      await seedAssessment(gap, daysAgo(1));
    }
    expect(await suggestions()).toEqual([]);
  });

  it("a gap fact needs a LIVE source posting too: unpublished, ended by a terminal candidacy, or a refused employer serve nothing", async () => {
    // Unpublished.
    const unpublished = await seedAssessment("skills", daysAgo(1));
    await t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, unpublished));
    expect(await suggestions()).toEqual([]);

    // Terminal candidacy on the pair.
    const ended = await seedAssessment("skills", daysAgo(1));
    const requisitionId = first(
      await t.db.insert(requisitions).values({ organizationId, jobId: ended }).returning(),
    ).id;
    await t.db.insert(candidacies).values({
      organizationId,
      requisitionId,
      personId: candidate.id,
      state: "withdrawn",
      appliedAt: daysAgo(5),
      stateChangedAt: daysAgo(2),
    });
    expect(await suggestions()).toEqual([]);

    // The person's own active refusal of the employer parks it; revocation frees it.
    const live = await seedAssessment("skills", daysAgo(1));
    const refusal = first(
      await t.db
        .insert(candidateRefusals)
        .values({
          personId: candidate.id,
          refusedOrgId: organizationId,
          companyName: "Company name at designation",
        })
        .returning(),
    );
    expect(await suggestions()).toEqual([]);
    await t.db
      .update(candidateRefusals)
      .set({ revokedAt: NOW })
      .where(eq(candidateRefusals.id, refusal.id));
    // Only the live posting counts as a source.
    expect((await suggestions())[0]?.sourceEvent).toMatchObject({ jobId: live, count: 1 });
  });

  it("a job that stopped recruiting is no source until it reopens, except to a person in selection for it", async () => {
    const jobId = await seedAssessment("skills", daysAgo(1));
    const standing = await suggestions();
    expect(standing).toHaveLength(1);
    for (const state of STOPPED_STATES) {
      await setRecruitmentForTest(t.db, { organizationId, jobId }, state);
      expect(await suggestions(), state).toEqual([]);
    }
    await setRecruitmentForTest(t.db, { organizationId, jobId }, "open");
    expect(await suggestions()).toEqual(standing);

    await openCandidacyForTest(t.db, { jobId, personId: candidate.id });
    await setRecruitmentForTest(t.db, { organizationId, jobId }, "on_hold");
    expect(await suggestions()).toEqual(standing);
  });

  it("stays silent when the agent recorded no gap — a rule that cannot name its source returns nothing", async () => {
    const jobId = first(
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
          } as never,
          publishedAt: NOW,
        })
        .returning(),
    ).id;
    await upsertCandidateJobAssessment(t.db, context(), {
      personId: candidate.id,
      jobId,
      payload: {
        gaps: [],
      },
      inputDigest: "digest-no-gap",
      generatedAt: daysAgo(1),
    });
    expect(await suggestions()).toEqual([]);
  });

  it("every assessment gap kind resolves to a completeness section the seeker can fill (AC22)", () => {
    for (const kind of ASSESSMENT_GAP_KINDS) {
      expect(COMPLETENESS_SECTION_IDS).toContain(ASSESSMENT_GAP_SECTIONS[kind]);
    }
  });
});

describe("unanswered_fact (rule 2, one card per fact)", () => {
  const provided = { provenance: "provided" as const };
  // Other fields are complete so only the seeded facts can surface.
  beforeEach(async () => {
    candidate = await seedPerson({
      resume: completeResume({
        certificates: [],
        skills: [
          { name: "TypeScript", proficiency: { scale: "mw7", level: 5 }, ...provided },
          { name: "Go", ...provided },
          { name: "Rust", ...provided },
        ],
      }),
    });
  });

  /** A published job + an assessment whose payload carries the given unanswered records. */
  async function seedUnanswered(
    unanswered: StoredRecord[],
    options: {
      publishedAt?: Date | null;
      gaps?: string[];
      generatedAt?: Date;
      jobId?: string;
      title?: string;
    } = {},
  ): Promise<string> {
    const jobId =
      options.jobId ??
      first(
        await t.db
          .insert(jobs)
          .values({
            organizationId,
            title: options.title ?? "Founding Engineer",
            posting: {
              schemaVersion: JOB_POSTING_VERSION,
              title: options.title ?? "Founding Engineer",
              description: "Build the marketplace.",
              hiringOrganization: { name: "matchwire" },
            } as never,
            publishedAt: options.publishedAt === undefined ? NOW : options.publishedAt,
          })
          .returning(),
      ).id;
    const generatedAt = options.generatedAt ?? daysAgo(1);
    await upsertCandidateJobAssessment(t.db, context(), {
      personId: candidate.id,
      jobId,
      payload: {
        gaps: (options.gaps ?? []) as "skills"[],
      },
      inputDigest: `digest-${jobId}-${generatedAt.toISOString()}-${unanswered.length}`,
      generatedAt,
    });
    await storeRecords(jobId, unanswered);
    return jobId;
  }

  const questionRecord = (
    messageId: string,
    threadId: string,
    sectionId: "desiredSalary" | "skills" = "desiredSalary",
  ): OldQuestionRecord => ({
    kind: "question",
    messageId,
    threadId,
    sectionId,
  });
  /** The one named requirement record: a listed skill without a proficiency under a floor. */
  const skillRecord: UnansweredRequirementFact = {
    kind: "requirement",
    axis: "skill_proficiency",
    name: "Go",
    sectionId: "proficiency",
  };
  it("serves the requirement fact keyed on its identifier, and never the question record stored beside it (AC8)", async () => {
    const question = questionRecord(randomUUID(), randomUUID());
    const jobId = await seedUnanswered([question, skillRecord]);
    const [row] = await t.db
      .select({ payload: candidateJobAssessments.payload })
      .from(candidateJobAssessments)
      .where(eq(candidateJobAssessments.jobId, jobId));
    // The stored row really holds the old record, so the read below is what leaves it out.
    expect(row?.payload).toMatchObject({ unanswered: [question, skillRecord] });

    const result = await suggestions();
    expect(result.map((s) => s.sourceRef)).toEqual(["proficiency:go"]);
    const [proficiency] = result;
    expect(proficiency?.ruleKey).toBe("skill_proficiency_missing");
    expect(proficiency?.target).toEqual({ sectionId: "proficiency" });
    expect(proficiency?.sourceEvent).toEqual({
      occurredAt: daysAgo(1),
      jobId,
      threadId: null,
      count: 1,
    });
  });

  it("the same fact from several live postings is ONE card, sourced from the newest recording and counting the postings", async () => {
    const older = await seedUnanswered([skillRecord, certRecord], {
      generatedAt: daysAgo(3),
      title: "Older Posting",
    });
    const newest = await seedUnanswered([skillRecord], {
      generatedAt: daysAgo(1),
      title: "Newest",
    });
    await seedUnanswered([skillRecord, certRecord], { generatedAt: daysAgo(2), title: "Middle" });
    const result = await suggestions();
    expect(result.map((s) => s.sourceRef)).toEqual(["proficiency:go", "certificates"]);
    expect(result[0]?.sourceEvent).toMatchObject({
      jobId: newest,
      occurredAt: daysAgo(1),
      count: 3,
    });
    expect(result[1]?.sourceEvent).toMatchObject({ count: 2 });
    expect(result[1]?.sourceEvent.jobId).not.toBe(newest);
    expect(result[1]?.sourceEvent.jobId).not.toBe(older);
  });

  it("a requirement fact stands only against the CURRENT profile: writing the answer settles it before any re-run", async () => {
    const languageRecord: UnansweredRequirementFact = {
      kind: "requirement",
      axis: "language",
      name: null,
      sectionId: "languages",
    };
    const educationRecord: UnansweredRequirementFact = {
      kind: "requirement",
      axis: "education",
      name: null,
      sectionId: "education",
    };
    candidate = await seedPerson({
      resume: completeResume({
        languages: [],
        education: [],
        certificates: [],
        skills: [{ name: "Go", ...provided }],
      }),
    });
    await seedUnanswered([skillRecord, languageRecord, educationRecord, certRecord]);
    // All four stand, and all four serve — no cap hides the later ones.
    expect((await suggestions()).map((s) => s.sourceRef)).toEqual([
      "proficiency:go",
      "languages",
      "education",
      "certificates",
    ]);

    // Writing the level, the language and the education — with the assessment row untouched.
    await t.db
      .update(persons)
      .set({
        resume: completeResume({
          languages: [{ language: "ja", fluency: "native", ...provided }],
          education: [{ institution: "Toto University", ...provided }],
          certificates: [],
          skills: [{ name: "Go", proficiency: { scale: "mw7", level: 3 }, ...provided }],
        }),
      })
      .where(eq(persons.id, candidate.id));
    expect((await suggestions()).map((s) => s.sourceRef)).toEqual(["certificates"]);

    // Dropping the skill settles the proficiency fact just as writing its level does; a certificate
    // settles the last one.
    await t.db
      .update(persons)
      .set({
        resume: completeResume({ skills: [], certificates: [{ name: "AWS SAA", ...provided }] }),
      })
      .where(eq(persons.id, candidate.id));
    expect(await suggestions()).toEqual([]);
  });

  it("a stored question record on a requirement's section adds no second card (one section, one card)", async () => {
    const questionOnCertificates: OldQuestionRecord = {
      kind: "question",
      messageId: randomUUID(),
      threadId: randomUUID(),
      sectionId: "certificates",
    };
    await seedUnanswered([questionOnCertificates, certRecord]);
    expect((await suggestions()).map((s) => s.sourceRef)).toEqual(["certificates"]);
  });

  it("a stored question record on a SLOT section adds no second card beside the slot's own fact", async () => {
    // The same assessment records the empty skills slot AND a stored question record pointing at
    // `skills`: the section is asked once, by the slot fact — the question record is never read.
    await seedGapCandidate({ certificates: [] });
    await seedUnanswered([questionRecord(randomUUID(), randomUUID(), "skills"), certRecord], {
      gaps: ["skills"],
    });
    const result = await suggestions();
    expect(result.map((s) => [s.ruleKey, s.sourceRef])).toEqual([
      ["skills_empty", "skills"],
      ["certificates_empty", "certificates"],
    ]);
  });

  it("ranks LAST: with an empty-slot gap in the same assessment, the gap card comes first (AC8)", async () => {
    // One assessment carrying BOTH an empty-slot gap and an unanswered record: rule 1 and rule 2 stand
    // (both sections empty in the current profile).
    await seedGapCandidate({ certificates: [] });
    await seedUnanswered([certRecord], { gaps: ["skills"] });

    const result = await suggestions();
    expect(result.map((s) => s.ruleKey)).toEqual(["skills_empty", "certificates_empty"]);
    expect(result).toHaveLength(2);
  });

  it("static quiet: no unanswered records and no gaps mean no card (AC13)", async () => {
    await seedUnanswered([]);
    expect(await suggestions()).toEqual([]);
  });

  it("pair lapse: a terminal candidacy, an unpublished job, and a person-refused org serve nothing (AC9)", async () => {
    // Terminal candidacy on the pair.
    const jobA = await seedUnanswered([skillRecord]);
    const requisitionId = first(
      await t.db.insert(requisitions).values({ organizationId, jobId: jobA }).returning(),
    ).id;
    await t.db.insert(candidacies).values({
      organizationId,
      requisitionId,
      personId: candidate.id,
      state: "withdrawn",
      appliedAt: daysAgo(5),
      stateChangedAt: daysAgo(2),
    });
    expect(await suggestions()).toEqual([]);
    // The person's renewed interest brings the pair back.
    await t.db.insert(matchOutcomes).values({
      organizationId,
      provenance: "provided",
      occurredAt: daysAgo(1),
      personToken: candidate.subjectToken,
      jobId: jobA,
      kind: "mutual_interest",
    });
    expect((await suggestions()).map((s) => s.ruleKey)).toEqual(["skill_proficiency_missing"]);

    // Unpublished job.
    await truncateSuggestionsScope();
    await seedUnanswered([skillRecord], { publishedAt: null });
    expect(await suggestions()).toEqual([]);

    // The person's own active refusal of this organization parks the rule; revocation frees it.
    await truncateSuggestionsScope();
    await seedUnanswered([skillRecord]);
    const refusal = first(
      await t.db
        .insert(candidateRefusals)
        .values({
          personId: candidate.id,
          refusedOrgId: organizationId,
          companyName: "Company name at designation",
        })
        .returning(),
    );
    expect(await suggestions()).toEqual([]);
    await t.db
      .update(candidateRefusals)
      .set({ revokedAt: NOW })
      .where(eq(candidateRefusals.id, refusal.id));
    expect((await suggestions()).map((s) => s.ruleKey)).toEqual(["skill_proficiency_missing"]);
  });

  it("a stored question record is not read whether or not the person has a strong verb on the pair; the requirement beside it serves either way", async () => {
    const jobId = await seedUnanswered([questionRecord(randomUUID(), randomUUID()), certRecord]);
    expect((await suggestions()).map((s) => s.ruleKey)).toEqual(["certificates_empty"]);
    await t.db.insert(interests).values({
      organizationId,
      provenance: "provided",
      occurredAt: daysAgo(1),
      actorToken: candidate.subjectToken,
      direction: "person_to_job",
      personToken: candidate.subjectToken,
      jobId,
      kind: "not_interested",
    });
    const [suggestion, ...rest] = await suggestions();
    expect(suggestion?.ruleKey).toBe("certificates_empty");
    expect(suggestion?.target).toEqual({ sectionId: "certificates" });
    expect(rest).toEqual([]);
  });

  it("an active match_decline changes the serve byte-for-byte nothing (AC10 — non-perception)", async () => {
    const jobId = await seedUnanswered([certRecord, skillRecord]);
    const before = await suggestions();
    expect(before).toHaveLength(2);
    await t.db.insert(matchDeclines).values({
      organizationId,
      personId: candidate.id,
      jobId,
      kind: "requirements_unmet",
    });
    const after = await suggestions();
    expect(after).toEqual(before);
  });

  it("none suppresses the same fact across regenerations and postings, survives another negative answer and allows new facts (AC12)", async () => {
    const jobId = await seedUnanswered([certRecord, skillRecord]);
    const [served] = await suggestions();
    expect(served?.sourceRef).toBe("proficiency:go");

    // A negative answer on proficiency advances to the next fact without suppressing the rule.
    await dismissSuggestion(t.db, {
      personId: candidate.id,
      ruleKey: "skill_proficiency_missing",
      sourceRef: served?.sourceRef as string,
      kind: "none",
      now: NOW,
    });
    expect((await suggestions()).map((s) => s.sourceRef)).toEqual(["certificates"]);

    // An unrelated regeneration moves generated_at, and ANOTHER posting asks for the same skill's
    // level. The negative answer keyed by fact must hold against both.
    await seedUnanswered([certRecord, skillRecord], {
      jobId,
      generatedAt: new Date(NOW.getTime() - 6 * 60 * 60 * 1000),
    });
    await seedUnanswered([skillRecord], { title: "Another Posting" });
    expect((await suggestions()).map((s) => s.sourceRef)).toEqual(["certificates"]);

    // A different skill's level is a different fact and serves.
    const rustRecord: UnansweredRequirementFact = {
      kind: "requirement",
      axis: "skill_proficiency",
      name: "Rust",
      sectionId: "proficiency",
    };
    await seedUnanswered([rustRecord], { title: "Rust Posting" });
    expect((await suggestions()).map((s) => s.sourceRef)).toEqual([
      "proficiency:rust",
      "certificates",
    ]);

    // Negative answers on certificates and Rust silence the rule. The first fact must not
    // resurface (per-fact fold; rule-level latest-wins would revive it — the ADR-0160 loop).
    await dismissSuggestion(t.db, {
      personId: candidate.id,
      ruleKey: "certificates_empty",
      sourceRef: "certificates",
      kind: "none",
      now: NOW,
    });
    await dismissSuggestion(t.db, {
      personId: candidate.id,
      ruleKey: "skill_proficiency_missing",
      sourceRef: "proficiency:rust",
      kind: "none",
      now: NOW,
    });
    expect(await suggestions()).toEqual([]);

    // A NEW skill is a new fact and legitimately surfaces.
    await t.db
      .update(persons)
      .set({
        resume: completeResume({
          certificates: [],
          skills: [
            { name: "Go", ...provided },
            { name: "Rust", ...provided },
            { name: "Kotlin", ...provided },
          ],
        }),
      })
      .where(eq(persons.id, candidate.id));
    await seedUnanswered(
      [
        skillRecord,
        {
          kind: "requirement",
          axis: "skill_proficiency",
          name: "Kotlin",
          sectionId: "proficiency",
        },
      ],
      { jobId, generatedAt: new Date(NOW.getTime() - 3 * 60 * 60 * 1000) },
    );
    expect((await suggestions()).map((s) => s.sourceRef)).toEqual(["proficiency:kotlin"]);
  });

  it("drops a stale payload record the current vocabulary no longer admits — no crash, no serve, the rest serves on", async () => {
    // A pre-rename row: both records carry the retired `extras` section spelling, and one is of the retired
    // question kind. The choke's write parse drops them today, so the seed inserts directly — exactly how
    // such a row exists in reality (written before the vocabulary change).
    const staleJobId = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "Legacy Posting",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "Legacy Posting",
            description: "Written before the rename.",
            hiringOrganization: { name: "matchwire" },
          } as never,
          publishedAt: NOW,
        })
        .returning(),
    ).id;
    await t.db.insert(candidateJobAssessments).values({
      organizationId,
      jobId: staleJobId,
      personId: candidate.id,
      payload: {
        verdicts: {
          occupation: "no_condition",
          location: "no_condition",
          salary: "no_condition",
          workstyle: "no_condition",
        },
        gaps: [],
        unanswered: [
          {
            kind: "question",
            messageId: randomUUID(),
            threadId: randomUUID(),
            sectionId: "extras",
          },
          {
            kind: "requirement",
            axis: "certification",
            name: "IT Fundamentals",
            sectionId: "extras",
          },
          skillRecord,
        ],
      } as never,
      inputDigest: "digest-stale-vocabulary",
      generatedAt: daysAgo(1),
    });
    // No crash; the stale records serve nothing; the servable record in the SAME payload serves
    // exactly as normal.
    const result = await suggestions();
    expect(result.map((s) => s.ruleKey)).toEqual(["skill_proficiency_missing"]);
    expect(result[0]?.target).toEqual({ sectionId: "proficiency" });
    expect(result[0]?.sourceRef).toBe("proficiency:go");
  });

  it("a stored named-skill record on the retired axis is dropped on read — nothing serves, no crash", async () => {
    // Only an older row can carry this axis.
    const jobId = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "Legacy Posting",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "Legacy Posting",
            description: "Written before the axis retired.",
            hiringOrganization: { name: "matchwire" },
          } as never,
          publishedAt: NOW,
        })
        .returning(),
    ).id;
    await t.db.insert(candidateJobAssessments).values({
      organizationId,
      jobId,
      personId: candidate.id,
      payload: {
        verdicts: {
          occupation: "no_condition",
          location: "no_condition",
          salary: "no_condition",
          workstyle: "no_condition",
        },
        gaps: [],
        // Assembled so a bulk rename can never rewrite the retired spelling into vacuity.
        unanswered: [{ kind: "requirement", axis: "sk" + "ill", name: "Go", sectionId: "skills" }],
      } as never,
      inputDigest: "digest-retired-skill-axis",
      generatedAt: daysAgo(1),
    });
    expect(await suggestions()).toEqual([]);
  });

  it("later snoozes one fact for seven days without suppressing others (AC12)", async () => {
    await seedUnanswered([certRecord, skillRecord]);
    await dismissSuggestion(t.db, {
      personId: candidate.id,
      ruleKey: "skill_proficiency_missing",
      sourceRef: "proficiency:go",
      kind: "later",
      now: NOW,
    });
    // The snoozed fact yields to the next one immediately.
    expect((await suggestions()).map((s) => s.sourceRef)).toEqual(["certificates"]);
    // Inside the snooze window the fact stays down; past it, it returns to the front.
    const past = new Date(NOW.getTime() + (SUGGESTION_SNOOZE_DAYS + 1) * DAY_MS);
    expect((await suggestions(candidate.id, past)).map((s) => s.sourceRef)).toEqual([
      "proficiency:go",
      "certificates",
    ]);
  });

  /** Reset the assessment/job scope between sub-scenarios of one test. */
  async function truncateSuggestionsScope(): Promise<void> {
    await t.db.delete(candidateJobAssessments);
    await t.db.delete(candidacies);
    await t.db.delete(requisitions);
    await t.db.delete(jobs);
  }
});

describe("the facts a company asked for in a chat", () => {
  let employer: Person;
  const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

  beforeEach(async () => {
    // Everything filled but the desired salary — the maintainer's own example.
    candidate = await seedPerson({ resume: completeResume({ desiredSalaries: [] }) });
    employer = await seedEmployer(organizationId);
  });

  async function seedEmployer(orgId: string): Promise<Person> {
    const person = first(
      await t.db
        .insert(persons)
        .values({
          name: "Hana Recruiter",
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Hana Recruiter" } },
        })
        .returning(),
    );
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: orgId, personId: person.id, role: "member" });
    return person;
  }

  async function seedPostedJob(orgId: string, staff: Person): Promise<string> {
    const jobId = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId: orgId,
          title: "SRE",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "SRE",
            description: "Operating payment infrastructure.",
            hiringOrganization: { name: "matchwire" },
          } as never,
          publishedAt: NOW,
        })
        .returning(),
    ).id;
    await t.db
      .insert(jobStaffAssignments)
      .values({ organizationId: orgId, jobId, personId: staff.id, role: "owner" });
    return jobId;
  }

  /** A chat opened the product's own way: both sides said interested, and the completion opened it. */
  async function mutualChat(
    orgId = organizationId,
    staff = employer,
  ): Promise<{ threadId: string; jobId: string }> {
    const jobId = await seedPostedJob(orgId, staff);
    await recordInterest(
      t.db,
      { organizationId: orgId },
      {
        actorToken: candidate.subjectToken,
        direction: "person_to_job",
        kind: "interested",
        personToken: candidate.subjectToken,
        jobId,
      },
    );
    const completed = await recordInterest(
      t.db,
      { organizationId: orgId },
      {
        actorToken: staff.subjectToken,
        direction: "job_to_person",
        kind: "offered",
        personToken: candidate.subjectToken,
        jobId,
      },
    );
    const threadId = completed.openedThread?.id;
    if (threadId === undefined) throw new Error("expected the mutual to open a chat");
    return { threadId, jobId };
  }

  async function say(
    threadId: string,
    side: "candidate" | "employer",
    body: string,
    sender = side === "candidate" ? candidate : employer,
  ): Promise<{ id: string; createdAt: Date }> {
    await tick();
    const posted = await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId,
        senderPersonId: sender.id,
        body,
      },
      side,
    );
    return { id: posted.message.id, createdAt: posted.message.createdAt };
  }

  /** The company asks for a section's fact, and the run recorded it. */
  async function ask(
    threadId: string,
    sectionId: "desiredSalary" | "certificates" | "basics" = "desiredSalary",
    sender = employer,
  ): Promise<{ id: string; createdAt: Date }> {
    const message = await say(threadId, "employer", "Please share if comfortable.", sender);
    await recordConversationAskedFacts(t.db, {
      threadId,
      personId: candidate.id,
      asked: [{ messageId: message.id, sectionId }],
      recordedAt: new Date(),
    });
    return message;
  }

  const dismissalRows = async () =>
    (
      await t.db
        .select()
        .from(suggestionDismissals)
        .orderBy(asc(suggestionDismissals.dismissedAt), asc(suggestionDismissals.id))
    ).map((row) => ({ ruleKey: row.ruleKey, sourceRef: row.sourceRef, kind: row.kind }));

  it("a company's ask in a mutual-opened chat raises ONE fact keyed on the section, sourced from the chat and the message's own send time (AC3)", async () => {
    const { threadId } = await mutualChat();
    const message = await ask(threadId);
    expect(await suggestions()).toEqual([
      {
        ruleKey: "question_unanswered",
        target: { sectionId: "desiredSalary" },
        factName: null,
        sourceEvent: { occurredAt: message.createdAt, jobId: null, threadId, count: 1 },
        sourceRef: "desiredSalary",
      },
    ]);
  });

  it("raises it for a person who is not looking, and on a chat about the agreed terms (AC3)", async () => {
    candidate = await seedPerson({ resume: completeResume({ desiredSalaries: [] }) });
    const job = await seedPostedJob(organizationId, employer);
    await seedEngineExposure(
      t.db,
      { organizationId },
      { personToken: candidate.subjectToken, jobId: job },
    );
    const proposed = await proposeJobs(
      t.db,
      { organizationId },
      {
        actorToken: employer.subjectToken,
        personToken: candidate.subjectToken,
        jobIds: [],
        terms: true,
      },
    );
    await t.db
      .update(persons)
      .set({ resume: completeResume({ desiredSalaries: [], mobility: "not_looking" }) })
      .where(eq(persons.id, candidate.id));
    const answered = await answerProposal(t.db, {
      personToken: candidate.subjectToken,
      organizationId,
      agreementId: proposed.terms?.agreementId as string,
      answer: "interested",
    });
    const threadId = answered.threadId as string;
    await ask(threadId);
    const [suggestion] = await suggestions();
    expect(suggestion).toMatchObject({
      ruleKey: "question_unanswered",
      sourceRef: "desiredSalary",
      sourceEvent: { threadId, jobId: null },
    });
  });

  it("stops standing once the person's side replies — and the company's further messages never make it go (AC4)", async () => {
    const { threadId } = await mutualChat();
    await ask(threadId);
    await say(threadId, "employer", "I will also send interview options for next week.");
    expect((await suggestions()).map((s) => s.sourceRef)).toEqual(["desiredSalary"]);
    await say(threadId, "candidate", "Thank you for reaching out.");
    expect(await suggestions()).toEqual([]);
  });

  it("stops standing once the section is written, without a reply, and the save records it as written under the face it wore (AC5)", async () => {
    const { threadId } = await mutualChat();
    await ask(threadId);
    await saveCandidateProfileSections(t.db, {
      personId: candidate.id,
      sections: { desiredSalaries: [{ currency: "JPY", min: 8_000_000, unit: "YEAR" }] },
      expectedVersion: 0,
    });
    expect(await suggestions()).toEqual([]);
    expect(await dismissalRows()).toEqual([
      { ruleKey: "question_unanswered", sourceRef: "desiredSalary", kind: "written" },
    ]);
  });

  it("the self-introduction a company asked for settles through the same save path (the seat's inline line rides it)", async () => {
    candidate = await seedPerson({ resume: completeResume({ basics: { name: "Taro Proposal" } }) });
    const { threadId } = await mutualChat();
    await ask(threadId, "basics");
    expect((await suggestions()).map((s) => [s.ruleKey, s.sourceRef])).toEqual([
      ["question_unanswered", "basics"],
    ]);
    await saveCandidateProfileSections(t.db, {
      personId: candidate.id,
      sections: { basics: { name: "Taro Proposal", summary: "SRE for payment infrastructure." } },
      expectedVersion: 0,
    });
    expect(await suggestions()).toEqual([]);
    expect(await dismissalRows()).toEqual([
      { ruleKey: "question_unanswered", sourceRef: "basics", kind: "written" },
    ]);
  });

  it("none suppresses the section across companies and postings missing that section (AC5)", async () => {
    const { threadId } = await mutualChat();
    await ask(threadId);
    await dismissSuggestion(t.db, {
      personId: candidate.id,
      ruleKey: "question_unanswered",
      sourceRef: "desiredSalary",
      kind: "none",
      now: NOW,
    });
    expect(await suggestions()).toEqual([]);

    const otherOrg = first(
      await t.db.insert(organizations).values({ name: "Another Ltd." }).returning(),
    ).id;
    const otherStaff = await seedEmployer(otherOrg);
    const other = await mutualChat(otherOrg, otherStaff);
    await ask(other.threadId, "desiredSalary", otherStaff);
    await seedAssessment("salary_desire", daysAgo(1));
    expect(await suggestions()).toEqual([]);
  });

  it("later restores the section request after a seven-day snooze (AC5)", async () => {
    const { threadId } = await mutualChat();
    await ask(threadId);
    await dismissSuggestion(t.db, {
      personId: candidate.id,
      ruleKey: "question_unanswered",
      sourceRef: "desiredSalary",
      kind: "later",
      now: NOW,
    });
    expect(await suggestions()).toEqual([]);
    const past = new Date(NOW.getTime() + (SUGGESTION_SNOOZE_DAYS + 1) * DAY_MS);
    expect((await suggestions(candidate.id, past)).map((s) => s.ruleKey)).toEqual([
      "question_unanswered",
    ]);
  });

  it("one section is one card: the ask's face wins over the posting's, and the posting's face returns under the SAME key after the reply (AC6)", async () => {
    const postingJob = await seedAssessment("salary_desire", daysAgo(2));
    expect((await suggestions()).map((s) => [s.ruleKey, s.sourceRef])).toEqual([
      ["desired_salary_empty", "desiredSalary"],
    ]);
    const { threadId } = await mutualChat();
    await ask(threadId);
    const asked = await suggestions();
    expect(asked.map((s) => [s.ruleKey, s.sourceRef])).toEqual([
      ["question_unanswered", "desiredSalary"],
    ]);
    expect(asked[0]?.sourceEvent).toMatchObject({ jobId: null, threadId });

    await say(threadId, "candidate", "I will reply shortly.");
    const back = await suggestions();
    expect(back.map((s) => [s.ruleKey, s.sourceRef])).toEqual([
      ["desired_salary_empty", "desiredSalary"],
    ]);
    expect(back[0]?.sourceEvent).toMatchObject({ jobId: postingJob, threadId: null });
  });

  it("the ask's face never displaces a posting-sourced fact of ANOTHER key", async () => {
    candidate = await seedPerson({
      resume: completeResume({ desiredSalaries: [], certificates: [] }),
    });
    await seedAssessmentWith("salary_desire", certRecord, daysAgo(2));
    const { threadId } = await mutualChat();
    await ask(threadId);
    expect((await suggestions()).map((s) => [s.ruleKey, s.sourceRef])).toEqual([
      ["certificates_empty", "certificates"],
      ["question_unanswered", "desiredSalary"],
    ]);
  });

  it("two companies asking for the same section are ONE card counting both, represented by the newer message (AC6)", async () => {
    const first_ = await mutualChat();
    await ask(first_.threadId);
    const otherOrg = first(
      await t.db.insert(organizations).values({ name: "Another Ltd." }).returning(),
    ).id;
    const otherStaff = await seedEmployer(otherOrg);
    const second = await mutualChat(otherOrg, otherStaff);
    const newer = await ask(second.threadId, "desiredSalary", otherStaff);
    // The same company asking twice in one chat is still one chat.
    await ask(second.threadId, "desiredSalary", otherStaff);

    const result = await suggestions();
    expect(result).toHaveLength(1);
    expect(result[0]?.sourceEvent.count).toBe(2);
    expect(result[0]?.sourceEvent.threadId).toBe(second.threadId);
    expect(result[0]?.sourceEvent.occurredAt.getTime()).toBeGreaterThanOrEqual(
      newer.createdAt.getTime(),
    );

    // A reply in the newer chat leaves the older company's ask standing alone.
    await say(second.threadId, "candidate", "I will reply shortly.");
    const left = await suggestions();
    expect(left[0]?.sourceEvent).toMatchObject({ threadId: first_.threadId, count: 1 });
  });

  it("a refused company's ask raises nothing", async () => {
    const { threadId } = await mutualChat();
    await ask(threadId);
    await t.db.insert(candidateRefusals).values({
      personId: candidate.id,
      refusedOrgId: organizationId,
      companyName: "Acme Ltd.",
    });
    expect(await suggestions()).toEqual([]);
  });

  it("serves only the person whom the company asked", async () => {
    const { threadId } = await mutualChat();
    await ask(threadId);
    const stranger = await seedPerson({ resume: completeResume({ desiredSalaries: [] }) });
    expect(await suggestions(stranger.id)).toEqual([]);
    expect(await suggestions(employer.id)).toEqual([]);
  });
});
