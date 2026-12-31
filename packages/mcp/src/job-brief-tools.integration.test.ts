import { createJobPosting, jobBriefs, requisitions } from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { JOB_POSTING_VERSION, type JobPosting, type ViewerContext } from "@matchwire/schema";
import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { getJobBriefTool, saveJobBriefTool } from "./job-brief-tools";
import { updateJobPostingTool } from "./job-posting-tools";
import { connectTools, type ToolCallResult } from "./testing/confidential-job-world";
import type { ToolContext, ToolCredential } from "./tool";
import { toolErrorEnvelopeSchema, toolErrorEnvelopeOf } from "./tool-error";

/**
 * With a real database, the two brief tools preserve their choke-point
 * behavior. `save_job_brief` is decided by the credential alone, like
 * `update_job_posting`; an invisible job refuses `not_found` before any write;
 * and the brief is credential-invisible without the `brief` scope category
 * (`forbidden` / `insufficient_scope`).
 */

const posting = (title = "Founding Engineer"): JobPosting => ({
  schemaVersion: JOB_POSTING_VERSION,
  title,
  description: "Help build the AI-native talent marketplace.",
  hiringOrganization: { name: "matchwire" },
});

const BRIEF = {
  meetCriteria: "Meet independent candidates experienced in operating distributed systems",
  declineCriteria: "Decline management-only applicants",
  salaryLatitude: "Up to 9.5 million yen. Negotiable for strong results",
  talkingPoints: "Build agent negotiation from the ground up",
};

let t: TestDb;
let organizationId: string;
let viewer: ViewerContext;

beforeAll(async () => {
  t = await createTestDb();
});

afterAll(async () => {
  await t.drop();
});

beforeEach(async () => {
  await truncateAll(t.db);
  const org = (
    await t.db.execute(
      `INSERT INTO organizations (name) VALUES ('brief organization') RETURNING id`,
    )
  ).rows[0] as { id: string };
  organizationId = org.id;
  viewer = { organizationId, viewerToken: crypto.randomUUID() };
});

const ALL_TOOLS = [getJobBriefTool, saveJobBriefTool, updateJobPostingTool];

async function connectedClient(
  credential: ToolCredential = { scopes: ["*"], personId: null, realm: "employer" },
) {
  const ctx: ToolContext = {
    db: t.db,
    viewer,
    credential,
  };
  return await connectTools(ALL_TOOLS, ctx);
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  return (await client.callTool({ name, arguments: args })) as ToolCallResult;
}

async function seedJob(context = { organizationId }): Promise<string> {
  const { jobId } = await createJobPosting(t.db, context, { posting: posting() });
  return jobId;
}

describe("get_job_brief", () => {
  it("returns brief: null for a visible job with nothing saved, and the stored document after a save", async () => {
    const jobId = await seedJob();
    const { client, close } = await connectedClient();
    try {
      const empty = await call(client, "get_job_brief", { jobId });
      expect(empty.isError).toBeUndefined();
      expect(z.object(getJobBriefTool.outputSchema).parse(empty.structuredContent)).toEqual({
        jobId,
        brief: null,
        version: 0,
      });

      await call(client, "save_job_brief", { jobId, brief: BRIEF });
      const filled = await call(client, "get_job_brief", { jobId });
      expect(filled.isError).toBeUndefined();
      expect(z.object(getJobBriefTool.outputSchema).parse(filled.structuredContent)).toEqual({
        jobId,
        brief: BRIEF,
        version: 1,
      });
    } finally {
      await close();
    }
  });

  it("refuses a nonexistent id and another organization's real job with the SAME stable not_found (no existence oracle)", async () => {
    const otherOrganizationId = (
      (await t.db.execute(`INSERT INTO organizations (name) VALUES ('other') RETURNING id`))
        .rows[0] as { id: string }
    ).id;
    const foreignJobId = await seedJob({ organizationId: otherOrganizationId });
    const { client, close } = await connectedClient();
    try {
      const nonexistent = await call(client, "get_job_brief", { jobId: crypto.randomUUID() });
      const crossOrg = await call(client, "get_job_brief", { jobId: foreignJobId });
      expect(nonexistent.isError).toBe(true);
      expect(crossOrg.isError).toBe(true);
      expect(first(nonexistent.content).text).toBe("no such job posting in this organization");
      expect(first(crossOrg.content).text).toBe(first(nonexistent.content).text);
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(nonexistent)).error).toEqual({
        code: "not_found",
      });
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(crossOrg)).error).toEqual({
        code: "not_found",
      });
    } finally {
      await close();
    }
  });
});

describe("save_job_brief carries the version it read", () => {
  const briefRows = async () => await t.db.select().from(jobBriefs);

  it("a save over a brief that moved since the read refuses brief_moved with nothing written; the read version saves", async () => {
    const jobId = await seedJob();
    const { client, close } = await connectedClient();
    try {
      const first0 = await call(client, "save_job_brief", {
        jobId,
        brief: BRIEF,
        expectedVersion: 0,
      });
      expect(z.object(saveJobBriefTool.outputSchema).parse(first0.structuredContent)).toEqual({
        jobId,
        brief: BRIEF,
        version: 1,
      });
      const read = z
        .object(getJobBriefTool.outputSchema)
        .parse((await call(client, "get_job_brief", { jobId })).structuredContent);
      // Another writer adds a decline criterion after this read.
      await call(client, "save_job_brief", {
        jobId,
        brief: { ...BRIEF, declineCriteria: "Decline condition from another writer" },
      });
      const stored = await briefRows();

      const refused = await call(client, "save_job_brief", {
        jobId,
        brief: { ...read.brief, talkingPoints: "Revision based on the version read" },
        expectedVersion: read.version,
      });
      expect(refused.isError).toBe(true);
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(refused)).error).toEqual({
        code: "refused",
        reason: "brief_moved",
      });
      expect(await briefRows()).toEqual(stored);

      const reread = z
        .object(getJobBriefTool.outputSchema)
        .parse((await call(client, "get_job_brief", { jobId })).structuredContent);
      expect(reread.version).toBe(2);
      const saved = await call(client, "save_job_brief", {
        jobId,
        brief: { ...reread.brief, talkingPoints: "Revision based on the version read" },
        expectedVersion: reread.version,
      });
      expect(z.object(saveJobBriefTool.outputSchema).parse(saved.structuredContent)).toEqual({
        jobId,
        brief: {
          ...BRIEF,
          declineCriteria: "Decline condition from another writer",
          talkingPoints: "Revision based on the version read",
        },
        version: 3,
      });
    } finally {
      await close();
    }
  });

  it("a save without expectedVersion replaces the current brief as before", async () => {
    const jobId = await seedJob();
    const { client, close } = await connectedClient();
    try {
      await call(client, "save_job_brief", { jobId, brief: BRIEF });
      const replaced = await call(client, "save_job_brief", {
        jobId,
        brief: { meetCriteria: "Replacement meeting criteria" },
      });
      expect(z.object(saveJobBriefTool.outputSchema).parse(replaced.structuredContent)).toEqual({
        jobId,
        brief: {
          meetCriteria: "Replacement meeting criteria",
          declineCriteria: null,
          salaryLatitude: null,
          talkingPoints: null,
        },
        version: 2,
      });
    } finally {
      await close();
    }
  });
});

describe("save_job_brief is ungated", () => {
  it("an invisible job refuses: not_found, nothing written", async () => {
    const { client, close } = await connectedClient();
    try {
      const refused = await call(client, "save_job_brief", {
        jobId: crypto.randomUUID(),
        brief: BRIEF,
      });
      expect(refused.isError).toBe(true);
      expect(first(refused.content).text).toBe("no such job posting in this organization");
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(refused)).error).toEqual({
        code: "not_found",
      });
      expect(await t.db.select().from(jobBriefs)).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("a filled/closed seat refuses with the job_closed reason, zero-write", async () => {
    const jobId = await seedJob();
    await t.db
      .insert(requisitions)
      .values({ organizationId: organizationId, jobId, state: "filled" });
    const { client, close } = await connectedClient();
    try {
      const refused = await call(client, "save_job_brief", { jobId, brief: BRIEF });
      expect(refused.isError).toBe(true);
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(refused)).error).toEqual({
        code: "refused",
        reason: "job_closed",
      });
      expect(await t.db.select().from(jobBriefs)).toHaveLength(0);
    } finally {
      await close();
    }
  });
});

describe("save_job_brief legal lint (ADR-0146)", () => {
  it("prohibited criteria refuse with the stable fixed text + refused/prohibited_criteria envelope carrying the typed violations, zero-write", async () => {
    const jobId = await seedJob();
    const { client, close } = await connectedClient();
    try {
      const refused = await call(client, "save_job_brief", {
        jobId,
        brief: { ...BRIEF, declineCriteria: "35歳以下は見送る" },
      });
      expect(refused.isError).toBe(true);
      // The wire prose is the catalog's fixed template + the caller's own
      // flagged expressions — never raw Error.message.
      expect(first(refused.content).text).toBe(
        "The text contains prohibited criteria: declineCriteria “35歳以下”. " +
          "Rephrase them in terms of the applicant's own aptitude, ability, experience, and working conditions.",
      );
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(refused)).error).toEqual({
        code: "refused",
        reason: "prohibited_criteria",
        details: {
          violations: [
            {
              field: "declineCriteria",
              entryId: "age-limit-ja",
              category: "age",
              expression: "35歳以下",
            },
          ],
        },
      });
      expect(await t.db.select().from(jobBriefs)).toHaveLength(0);

      // The same call is stable: byte-identical refusal on retry.
      const again = await call(client, "save_job_brief", {
        jobId,
        brief: { ...BRIEF, declineCriteria: "35歳以下は見送る" },
      });
      expect(first(again.content).text).toBe(first(refused.content).text);

      // Rewriting the flagged expression clears the gate.
      const saved = await call(client, "save_job_brief", {
        jobId,
        brief: {
          ...BRIEF,
          declineCriteria:
            "Decline candidates with less than three years of implementation experience",
        },
      });
      expect(saved.isError).toBeUndefined();
    } finally {
      await close();
    }
  });

  it("an invisible job still refuses not_found FIRST — the lint never fires", async () => {
    const { client, close } = await connectedClient();
    try {
      const refused = await call(client, "save_job_brief", {
        jobId: crypto.randomUUID(),
        brief: { ...BRIEF, declineCriteria: "35歳以下は見送る" },
      });
      expect(refused.isError).toBe(true);
      expect(first(refused.content).text).toBe("no such job posting in this organization");
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(refused)).error).toEqual({
        code: "not_found",
      });
      expect(await t.db.select().from(jobBriefs)).toHaveLength(0);
    } finally {
      await close();
    }
  });
});

describe("credential invisibility requires the dedicated brief scope", () => {
  it("a credential without brief scopes — posting:read included — is forbidden on both tools", async () => {
    const jobId = await seedJob();
    // A candidate-style bound credential AND posting access: neither reaches the brief.
    const { client, close } = await connectedClient({
      scopes: ["posting:read", "posting:write", "profile:read", "application:write"],
      personId: crypto.randomUUID(),
      realm: "candidate",
    });
    try {
      const read = await call(client, "get_job_brief", { jobId });
      expect(read.isError).toBe(true);
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(read)).error).toEqual({
        code: "forbidden",
        reason: "insufficient_scope",
        details: { requiredScope: "brief:read" },
      });

      const write = await call(client, "save_job_brief", { jobId, brief: BRIEF });
      expect(write.isError).toBe(true);
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(write)).error).toEqual({
        code: "forbidden",
        reason: "insufficient_scope",
        details: { requiredScope: "brief:write" },
      });
      expect(await t.db.select().from(jobBriefs)).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("a brief-scoped credential passes the scope wall and the ungated write lands", async () => {
    const jobId = await seedJob();
    const { client, close } = await connectedClient({
      scopes: ["brief:read", "brief:write"],
      personId: null,
      realm: "employer",
    });
    try {
      const read = await call(client, "get_job_brief", { jobId });
      expect(read.isError).toBeUndefined();
      const write = await call(client, "save_job_brief", { jobId, brief: BRIEF });
      expect(write.isError).toBeUndefined();
    } finally {
      await close();
    }
  });
});
