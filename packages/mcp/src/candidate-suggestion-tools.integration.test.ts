import { randomUUID } from "node:crypto";
import {
  disclosureEvents,
  impressions,
  jobStaffAssignments,
  jobs,
  listCandidateSuggestions,
  notificationDeliveries,
  organizations,
  orgMemberships,
  type Person,
  persons,
  postMessage,
  recordConversationAskedFacts,
  recordInterest,
  suggestionDismissals,
  upsertCandidateJobAssessment,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  type CandidateProfile,
  POST_MESSAGE_INPUT_VERSION,
  type ViewerContext,
} from "@matchwire/schema";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dismissSuggestionTool, listCandidateSuggestionsTool } from "./candidate-suggestion-tools";
import { FIRST_MOVE_ANCHOR } from "./guidance";
import { replyToConversationTool } from "./conversation-tools";
import { getPatrolDigestTool } from "./patrol-tools";
import { connectTools, type ToolCallResult } from "./testing/confidential-job-world";
import type { ToolContext } from "./tool";
import type { productTools } from "./tools";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";
import { toolErrorEnvelopeOf } from "./tool-error";

/**
 * With a real database, the two "Requests for you" tools reproduce the web
 * surface's own seam exactly, and the load-bearing part: `dismiss_suggestion`
 * is genuinely side-effect-free beyond its own row.
 *
 * The side-effect claim is measured against NON-ZERO baselines. An "after the
 * call these tables are empty" assertion passes on an empty database whether
 * or not the tool writes, so each of the four tables is seeded first and the
 * seeds are asserted non-zero inside the same test — that count is the only
 * thing standing between a seeding no-op and a vacuous green.
 */

const SUGGESTION_TOOLS = [listCandidateSuggestionsTool, dismissSuggestionTool];
/** The asked-fact scene also replies in the chat and reads the patrol. */
const ASKED_FACT_TOOLS = [...SUGGESTION_TOOLS, replyToConversationTool, getPatrolDigestTool];
const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS);

let t: TestDb;
let viewer: ViewerContext;
let organizationId: string;
let candidate: Person;

beforeAll(async () => {
  t = await createTestDb();
});

afterAll(async () => {
  await t.drop();
});

beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "Proposal Test Ltd." }).returning(),
  ).id;
  viewer = { organizationId, viewerToken: randomUUID() };
  candidate = await seedPerson(completeResume());
});

// Leave just these sections empty so that both suggestions still apply.
function completeResume(): CandidateProfile {
  return {
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name: "Taro Proposal", summary: "Backend engineer.", url: "https://example.com" },
    work: [{ name: "Acme", position: "Engineer", summary: "Small achievement." }],
    education: [{ institution: "Toto University" }],
    skills: [] as { name: string; provenance: "provided" }[],
    languages: [{ language: "en", fluency: "business" }],
    desiredSalaries: [{ currency: "JPY", min: 8_000_000, unit: "YEAR" }],
    mobility: "actively_looking",
    desiredLocations: ["JP-13"],
    certificates: [] as { name: string; provenance: "provided" }[],
  } as CandidateProfile;
}

async function seedPerson(resume: CandidateProfile): Promise<Person> {
  return first(
    await t.db
      .insert(persons)
      .values({ name: resume.basics.name ?? "", resume })
      .returning(),
  );
}

/**
 * The `assessment_gap` source: the agent's own assessment recorded the empty skills slot. With
 * `withUnanswered`, the same assessment also carries an unanswered posting requirement, so
 * `unanswered_fact` stands behind it.
 */
async function seedAssessmentGapSource(options: { withUnanswered?: boolean } = {}): Promise<void> {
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
        publishedAt: new Date(),
      })
      .returning(),
  ).id;
  await upsertCandidateJobAssessment(
    t.db,
    { organizationId },
    {
      personId: candidate.id,
      jobId,
      payload: {
        gaps: ["skills"],
        ...(options.withUnanswered
          ? {
              unanswered: [
                {
                  kind: "requirement" as const,
                  axis: "certification" as const,
                  name: null,
                  sectionId: "certificates" as const,
                },
              ],
            }
          : {}),
      },
      inputDigest: `digest-${jobId}`,
      generatedAt: daysAgo(3),
    },
  );
}

/** The candidate face: explicit persona binding. */
function candidateContext(personId: string = candidate.id): ToolContext {
  return {
    db: t.db,
    viewer,
    credential: { scopes: ["*"], personId, realm: "candidate" },
  };
}

async function call(
  ctx: ToolContext,
  name: string,
  args: Record<string, unknown>,
  tools: ReadonlyArray<(typeof productTools)[number]> = SUGGESTION_TOOLS,
): Promise<ToolCallResult> {
  const { client, close } = await connectTools(tools, ctx);
  try {
    return (await client.callTool({ name, arguments: args })) as ToolCallResult;
  } finally {
    await close();
  }
}

async function dismissalCount(): Promise<number> {
  return (await t.db.select().from(suggestionDismissals)).length;
}

describe("registry", () => {
  it("the read names both answering verbs behind the first-move anchor", () => {
    const { description } = listCandidateSuggestionsTool;
    const cue = description.indexOf(FIRST_MOVE_ANCHOR);
    const end = description.indexOf(". ");
    expect(end).toBeGreaterThan(0);
    expect(cue).toBeGreaterThan(end);
    for (const verb of ["update_candidate_profile", "dismiss_suggestion"]) {
      expect(description.indexOf(verb)).toBeGreaterThan(cue);
    }
  });
});

describe("list_candidate_suggestions", () => {
  it("returns nothing, one, or the capped two — the same rules the person's own page runs", async () => {
    const namesOf = async () => {
      const result = await call(candidateContext(), "list_candidate_suggestions", {
        personId: candidate.id,
      });
      expect(result.isError).not.toBe(true);
      const { suggestions } = result.structuredContent as {
        suggestions: { ruleKey: string; sourceRef: string; sourceEvent: { occurredAt: string } }[];
      };
      return suggestions;
    };
    expect(await namesOf()).toEqual([]);

    await seedAssessmentGapSource();
    const one = await namesOf();
    expect(one.map((entry) => entry.ruleKey)).toEqual(["skills_empty"]);
    // The instant crosses the wire as the ISO string the contract declares,
    // not as the read model's Date.
    expect(one[0]?.sourceEvent.occurredAt).toMatch(/^\d{4}-\d\d-\d\dT/);

    candidate = await seedPerson(completeResume());
    await seedAssessmentGapSource({ withUnanswered: true });
    const two = await namesOf();
    expect(two.map((entry) => entry.ruleKey)).toEqual(["skills_empty", "certificates_empty"]);
    expect(two[0]).toMatchObject({
      sourceRef: "skills",
      factName: null,
      sourceEvent: { count: 1 },
    });
    expect(two[1]).toMatchObject({ sourceRef: "certificates", factName: null });
  });

  it("pages by cursor with the wire contract every other list tool has", async () => {
    await seedAssessmentGapSource({ withUnanswered: true });
    const firstPage = (
      await call(candidateContext(), "list_candidate_suggestions", {
        personId: candidate.id,
        limit: 1,
      })
    ).structuredContent as {
      suggestions: { ruleKey: string; sourceRef: string }[];
      nextCursor: string | null;
    };
    expect(firstPage.suggestions.map((entry) => entry.ruleKey)).toEqual(["skills_empty"]);
    expect(firstPage.nextCursor).not.toBeNull();

    const secondPage = (
      await call(candidateContext(), "list_candidate_suggestions", {
        personId: candidate.id,
        limit: 1,
        cursor: firstPage.nextCursor,
      })
    ).structuredContent as {
      suggestions: { ruleKey: string; sourceRef: string }[];
      nextCursor: string | null;
    };
    expect(secondPage.suggestions.map((entry) => entry.ruleKey)).toEqual(["certificates_empty"]);
    expect(secondPage.nextCursor).toBeNull();

    // The cursor key is `sourceRef`, and the in-memory slicer resumes by anchor
    // EQUALITY — a duplicate key would silently restart the second page at the
    // wrong item. One fact yields exactly one suggestion; this pins that, so a
    // fold that starts returning one fact twice fails here instead of paging
    // wrong.
    const keys = [...firstPage.suggestions, ...secondPage.suggestions].map(
      (entry) => entry.sourceRef,
    );
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("answers an unknown person with an empty list rather than an existence oracle", async () => {
    const missingId = randomUUID();
    const result = await call(candidateContext(missingId), "list_candidate_suggestions", {
      personId: missingId,
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ suggestions: [] });
  });
});

describe("dismiss_suggestion", () => {
  it("succeeds under a gate that denies everything, and appends exactly one row", async () => {
    await seedAssessmentGapSource();
    const [suggestion] = await listCandidateSuggestions(t.db, { personId: candidate.id });
    if (suggestion === undefined) throw new Error("fixture produced no suggestion");
    expect(await dismissalCount()).toBe(0);

    const result = await call(candidateContext(), "dismiss_suggestion", {
      personId: candidate.id,
      ruleKey: suggestion.ruleKey,
      sourceRef: suggestion.sourceRef,
      kind: "none",
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      dismissal: { ruleKey: "skills_empty", sourceRef: "skills", kind: "none" },
    });
    expect(await dismissalCount()).toBe(1);
    // And the person's own page stops showing it.
    expect(await listCandidateSuggestions(t.db, { personId: candidate.id })).toEqual([]);
  });

  it("leaves the three side-effect tables at their NON-ZERO baselines", async () => {
    await seedAssessmentGapSource();
    const [suggestion] = await listCandidateSuggestions(t.db, { personId: candidate.id });
    if (suggestion === undefined) throw new Error("fixture produced no suggestion");

    await t.db.insert(notificationDeliveries).values({
      provenance: "provided",
      organizationId,
      occurredAt: new Date(),
      recipientToken: candidate.subjectToken,
      kind: "proposal_received",
      channel: "in_app",
      subjectKind: "organization",
      subjectRef: organizationId,
    });
    await t.db.insert(impressions).values({
      organizationId,
      provenance: "inferred",
      occurredAt: new Date(),
      viewerToken: viewer.viewerToken,
      itemKind: "person",
      itemRef: candidate.subjectToken,
      surface: "test:baseline",
      rank: 1,
      setHash: "baseline",
      rankerVersion: "test/1",
    });
    await t.db.insert(disclosureEvents).values({
      provenance: "observed",
      occurredAt: new Date(),
      personToken: candidate.subjectToken,
      granteeOrganizationId: organizationId,
      materialId: randomUUID(),
      materialAction: "opened",
    });

    const counts = async () => ({
      notifications: (await t.db.select().from(notificationDeliveries)).length,
      impressions: (await t.db.select().from(impressions)).length,
      disclosures: (await t.db.select().from(disclosureEvents)).length,
    });
    const before = await counts();
    // The anti-vacuity pin. Every number below is > 0, so the equality after
    // the call is a real invariance claim; were the seeding above a no-op,
    // this line is what fails instead of the comparison passing on zeros.
    for (const [table, count] of Object.entries(before)) {
      expect(count, `${table} baseline must be non-zero`).toBeGreaterThan(0);
    }

    const result = await call(candidateContext(), "dismiss_suggestion", {
      personId: candidate.id,
      ruleKey: suggestion.ruleKey,
      sourceRef: suggestion.sourceRef,
      kind: "none",
    });
    expect(result.isError).not.toBe(true);
    expect(await counts()).toEqual(before);
  });

  it("takes a second answer to the same suggestion through the tool", async () => {
    await seedAssessmentGapSource();
    const [suggestion] = await listCandidateSuggestions(t.db, { personId: candidate.id });
    if (suggestion === undefined) throw new Error("fixture produced no suggestion");
    const args = {
      personId: candidate.id,
      ruleKey: suggestion.ruleKey,
      sourceRef: suggestion.sourceRef,
    };

    expect(
      (await call(candidateContext(), "dismiss_suggestion", { ...args, kind: "later" })).isError,
    ).not.toBe(true);
    expect(
      (await call(candidateContext(), "dismiss_suggestion", { ...args, kind: "none" })).isError,
    ).not.toBe(true);
  });

  it("refuses `written` at the input boundary — the coordinator's record is never an answer a client sends, and nothing is written", async () => {
    await seedAssessmentGapSource();
    const result = await call(candidateContext(), "dismiss_suggestion", {
      personId: candidate.id,
      ruleKey: "skills_empty",
      sourceRef: "skills",
      kind: "written",
    });
    expect(result.isError).toBe(true);
    expect(await dismissalCount()).toBe(0);
  });

  it("refuses a retired ruleKey at the input boundary — the seven facts are the whole vocabulary", async () => {
    await seedAssessmentGapSource();
    for (const [ruleKey, sourceRef] of [
      ["assessment_gap", "assessment_gap:2026-07-01T00:00:00.000Z"],
      ["unanswered_fact", "requirement_unanswered:req:skill:go"],
    ]) {
      const result = await call(candidateContext(), "dismiss_suggestion", {
        personId: candidate.id,
        ruleKey,
        sourceRef,
        kind: "none",
      });
      expect(result.isError).toBe(true);
    }
    expect(await dismissalCount()).toBe(0);
  });

  it("refuses a foreign or unknown person, writing nothing either way", async () => {
    const args = {
      ruleKey: "skills_empty",
      sourceRef: "skills",
      kind: "none",
    } as const;

    const foreign = await call(candidateContext(), "dismiss_suggestion", {
      ...args,
      personId: randomUUID(),
    });
    expect(foreign.isError).toBe(true);
    expect(toolErrorEnvelopeOf(foreign)).toMatchObject({
      error: { code: "forbidden", reason: "persona_mismatch" },
    });

    // A credential that outlived its person is the only caller that reaches
    // the choke's own existence check.
    const missingId = randomUUID();
    const unknown = await call(candidateContext(missingId), "dismiss_suggestion", {
      ...args,
      personId: missingId,
    });
    expect(unknown.isError).toBe(true);
    expect(toolErrorEnvelopeOf(unknown)).toMatchObject({ error: { code: "not_found" } });
    expect(await dismissalCount()).toBe(0);
  });
});

describe("a fact a company asked for in a chat", () => {
  /** A chat opened by mutual interest, where the company asked for the desired salary. */
  async function askedChat(): Promise<{ threadId: string; askedAt: Date }> {
    const resume = completeResume();
    candidate = await seedPerson({
      ...resume,
      skills: [{ name: "Go", provenance: "provided" }],
      certificates: [{ name: "AWS SAA", provenance: "provided" }],
      desiredSalaries: [],
    } as CandidateProfile);
    const employer = await seedPerson({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Hana Recruiter" },
    });
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: employer.id, role: "member" });
    const jobId = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "SRE",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "SRE",
            description: "Operating payment infrastructure.",
            hiringOrganization: { name: "matchwire" },
          } as never,
          publishedAt: new Date(),
        })
        .returning(),
    ).id;
    await t.db
      .insert(jobStaffAssignments)
      .values({ organizationId, jobId, personId: employer.id, role: "owner" });
    await recordInterest(
      t.db,
      { organizationId },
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
      { organizationId },
      {
        actorToken: employer.subjectToken,
        direction: "job_to_person",
        kind: "offered",
        personToken: candidate.subjectToken,
        jobId,
      },
    );
    const threadId = completed.openedThread?.id;
    if (threadId === undefined) throw new Error("expected the mutual to open a chat");
    const posted = await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId,
        senderPersonId: employer.id,
        body: "Could you share your desired salary if comfortable?",
      },
      "employer",
    );
    await recordConversationAskedFacts(t.db, {
      threadId,
      personId: candidate.id,
      asked: [{ messageId: posted.message.id, sectionId: "desiredSalary" }],
      recordedAt: new Date(),
    });
    return { threadId, askedAt: posted.message.createdAt };
  }

  const factTotal = async (): Promise<unknown> => {
    const digest = await call(
      candidateContext(),
      "get_patrol_digest",
      { personId: candidate.id },
      ASKED_FACT_TOOLS,
    );
    expect(digest.isError).toBeUndefined();
    const needs = (digest.structuredContent as { needs_person: { totalCounts: { fact: unknown } } })
      .needs_person;
    return needs.totalCounts.fact;
  };

  it("the candidate's agent reads the fact with its chat and a null jobId, and no longer reads it after replying through reply_to_conversation — the patrol's fact total moves with it", async () => {
    const { threadId, askedAt } = await askedChat();
    const listed = await call(
      candidateContext(),
      "list_candidate_suggestions",
      { personId: candidate.id },
      ASKED_FACT_TOOLS,
    );
    expect(listed.isError).toBeUndefined();
    expect(listed.structuredContent?.suggestions).toEqual([
      {
        ruleKey: "question_unanswered",
        target: { sectionId: "desiredSalary" },
        factName: null,
        sourceEvent: {
          occurredAt: askedAt.toISOString(),
          jobId: null,
          threadId,
          count: 1,
        },
        sourceRef: "desiredSalary",
      },
    ]);
    const before = await factTotal();

    const replied = await call(
      candidateContext(),
      "reply_to_conversation",
      {
        personId: candidate.id,
        threadId,
        body: "Thank you for reaching out. I will reply shortly.",
      },
      ASKED_FACT_TOOLS,
    );
    expect(replied.isError).toBeUndefined();

    const after = await call(candidateContext(), "list_candidate_suggestions", {
      personId: candidate.id,
    });
    expect(after.structuredContent?.suggestions).toEqual([]);
    expect(before).toBe(1);
    expect(await factTotal()).toBe(0);
  });
});
