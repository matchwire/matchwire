import {
  createCandidateProfile,
  interestNoteDrafts,
  jobs,
  matchCards,
  organizations,
  setInterestNoteDraft,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  JOB_POSTING_VERSION,
  type ViewerContext,
} from "@matchwire/schema";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { getInterestNoteDraftTool } from "./interest-note-draft-tools";
import { expressInterestTool } from "./interest-tools";
import { connectTools, type ToolCallResult } from "./testing/confidential-job-world";
import type { ToolContext, ToolCredential } from "./tool";
import { toolErrorEnvelopeSchema, toolErrorEnvelopeOf } from "./tool-error";

const baseResume = (name: string): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name },
  // A match card stands only while the person's intentions keep them in matching.
  mobility: "actively_looking",
});

let t: TestDb;
let viewer: ViewerContext;
let organizationId: string;
let personId: string;
let otherPersonId: string;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  viewer = { organizationId: crypto.randomUUID(), viewerToken: crypto.randomUUID() };
  organizationId = first(
    await t.db.insert(organizations).values({ name: "Aoba Instruments Ltd." }).returning(),
  ).id;
  ({ personId } = await createCandidateProfile(t.db, { resume: baseResume("Hana Smith") }));
  ({ personId: otherPersonId } = await createCandidateProfile(t.db, {
    resume: baseResume("Taro Stranger"),
  }));
});

async function seedJob(publishedAt: Date | null = new Date()): Promise<string> {
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title: "SRE",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "SRE",
          description: "Run the platform.",
          hiringOrganization: { name: "Aoba Instruments Ltd." },
          // biome-ignore lint/suspicious/noExplicitAny: partial posting fixture
        } as any,
        publishedAt,
      })
      .returning(),
  ).id;
}

function boundContext(credential: Partial<ToolCredential> = {}): ToolContext {
  return {
    db: t.db,
    viewer,
    credential: { scopes: ["intent:read"], personId, realm: "candidate", ...credential },
  };
}

async function read(
  args: Record<string, unknown>,
  ctx: ToolContext = boundContext(),
): Promise<ToolCallResult> {
  const { client, close } = await connectTools([getInterestNoteDraftTool], ctx);
  try {
    return (await client.callTool({
      name: "get_interest_note_draft",
      arguments: args,
    })) as ToolCallResult;
  } finally {
    await close();
  }
}

const outputOf = (result: ToolCallResult) => {
  expect(result.isError).toBeFalsy();
  return z.object(getInterestNoteDraftTool.outputSchema).parse(result.structuredContent);
};

const tableState = async () => ({
  drafts: await t.db.select().from(interestNoteDrafts),
  cards: await t.db.select().from(matchCards),
});

describe("registry posture", () => {
  it("its description says what the read will not do (AC10)", () => {
    const description = getInterestNoteDraftTool.description;
    for (const promise of [
      "reading never generates one",
      "draft is null when none exists",
      "express_interest's note",
      "get_drafting_instructions",
    ]) {
      expect(description, promise).toContain(promise);
    }
  });

  it("express_interest names the read where it says where a note may come from, on the same contract version (AC10)", () => {
    expect(expressInterestTool.description).toContain("get_interest_note_draft");
    const note = expressInterestTool.inputSchema.note as z.ZodType;
    expect(note.description).toContain("get_interest_note_draft");
  });
});

describe("get_interest_note_draft (AC9)", () => {
  it("answers the kept draft with moment outreach for a job the person found, and null before any was made", async () => {
    const jobId = await seedJob();
    expect(outputOf(await read({ personId, jobId }))).toEqual({
      jobId,
      moment: "outreach",
      draft: null,
      generatedAt: null,
    });
    const now = new Date("2026-09-01T01:00:00.000Z");
    await setInterestNoteDraft(t.db, { personId, jobId, body: "My opening message", now });
    expect(outputOf(await read({ personId, jobId }))).toEqual({
      jobId,
      moment: "outreach",
      draft: "My opening message",
      generatedAt: now.toISOString(),
    });
  });

  it("answers the standing card's draft with moment match — never the kept outreach draft — and null while the card has none", async () => {
    const jobId = await seedJob();
    await setInterestNoteDraft(t.db, { personId, jobId, body: "My opening message" });
    const generatedAt = new Date("2026-09-01T02:00:00.000Z");
    const card = first(
      await t.db
        .insert(matchCards)
        .values({ personId, jobId, organizationId, round: 1, position: 0 })
        .returning(),
    );
    expect(outputOf(await read({ personId, jobId }))).toEqual({
      jobId,
      moment: "match",
      draft: null,
      generatedAt: null,
    });
    await t.db
      .update(matchCards)
      .set({ draft: "My reply to the match", draftGeneratedAt: generatedAt });
    expect(card.id).toBeDefined();
    expect(outputOf(await read({ personId, jobId }))).toEqual({
      jobId,
      moment: "match",
      draft: "My reply to the match",
      generatedAt: generatedAt.toISOString(),
    });
  });

  it("refuses a missing job and an unpublished one as the same not_found, a kept draft notwithstanding", async () => {
    const jobId = await seedJob();
    await setInterestNoteDraft(t.db, { personId, jobId, body: "Previous short note" });
    await t.db.update(jobs).set({ publishedAt: null });
    const answers = [];
    for (const id of [jobId, crypto.randomUUID()]) {
      const result = await read({ personId, jobId: id });
      expect(result.isError).toBe(true);
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(result)).error).toMatchObject({
        code: "not_found",
      });
      answers.push(result.content.map((part) => part.text));
    }
    expect(answers[0]).toEqual(answers[1]);
  });

  it("refuses another person's id at the credential gate, and a credential without the intent read scope", async () => {
    const jobId = await seedJob();
    const foreign = await read({ personId: otherPersonId, jobId });
    expect(foreign.isError).toBe(true);
    expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(foreign)).error).toMatchObject({
      code: "forbidden",
      reason: "persona_mismatch",
    });
    const unscoped = await read({ personId, jobId }, boundContext({ scopes: ["profile:read"] }));
    expect(unscoped.isError).toBe(true);
    expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(unscoped)).error.code).toBe(
      "forbidden",
    );
  });

  it("writes nothing, whatever it answers (AC8)", async () => {
    const found = await seedJob();
    const matched = await seedJob();
    await setInterestNoteDraft(t.db, { personId, jobId: found, body: "My opening message" });
    await t.db
      .insert(matchCards)
      .values({ personId, jobId: matched, organizationId, round: 1, position: 0 });
    const before = await tableState();
    for (const jobId of [found, matched, crypto.randomUUID()]) await read({ personId, jobId });
    expect(await tableState()).toEqual(before);
  });
});
