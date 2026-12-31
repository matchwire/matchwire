import { createJobPosting, orgMemberships, persons, saveJobPeople } from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  JOB_POSTING_VERSION,
  type JobPosting,
  type ViewerContext,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { getJobPeopleTool } from "./job-staff-tools";
import { connectTools, type ToolCallResult } from "./testing/confidential-job-world";
import type { ToolContext } from "./tool";
import { toolErrorEnvelopeSchema, toolErrorEnvelopeOf } from "./tool-error";

/**
 * With a real database, the read-only `get_job_people` tool preserves the
 * job-people choke point. The tool
 * resolves job visibility FIRST, so an invisible job (nonexistent,
 * cross-organization) refuses `not_found` — the choke point's zero-assignment
 * shape stays reserved for a VISIBLE, genuinely unassigned job.
 */

const posting = (title = "Founding SRE"): JobPosting => ({
  schemaVersion: JOB_POSTING_VERSION,
  title,
  description: "Run the marketplace.",
  hiringOrganization: { name: "matchwire" },
});

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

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
      `INSERT INTO organizations (name) VALUES ('staff organization') RETURNING id`,
    )
  ).rows[0] as { id: string };
  organizationId = org.id;
  viewer = { organizationId, viewerToken: crypto.randomUUID() };
});

async function connectedClient() {
  const ctx: ToolContext = {
    db: t.db,
    viewer,
    credential: { scopes: ["staff:read"], personId: null, realm: "employer" },
  };
  return await connectTools([getJobPeopleTool], ctx);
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

async function seedMember(name: string) {
  const person = first(await t.db.insert(persons).values({ name, resume }).returning());
  await t.db
    .insert(orgMemberships)
    .values({ organizationId: organizationId, personId: person.id, role: "member" });
  return person;
}

describe("get_job_people", () => {
  it("returns both roles with display names for a visible, assigned job", async () => {
    const jobId = await seedJob();
    const owner = await seedMember("Aoi Owner");
    const interviewer = await seedMember("Ichiko Interviewer");
    await saveJobPeople(
      t.db,
      { organizationId },
      {
        jobId,
        actorPersonId: null,
        people: {
          owners: [owner.id],
          interviewers: [interviewer.id],
        },
      },
    );

    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "get_job_people", { jobId });
      expect(result.isError).toBeUndefined();
      expect(z.object(getJobPeopleTool.outputSchema).parse(result.structuredContent)).toEqual({
        jobId,
        people: {
          owners: [{ personId: owner.id, name: "Aoi Owner" }],
          interviewers: [{ personId: interviewer.id, name: "Ichiko Interviewer" }],
        },
      });
    } finally {
      await close();
    }
  });

  it("a VISIBLE unassigned job returns the empty shape as a SUCCESS — distinguishable from invisibility", async () => {
    const jobId = await seedJob();
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "get_job_people", { jobId });
      expect(result.isError).toBeUndefined();
      expect(z.object(getJobPeopleTool.outputSchema).parse(result.structuredContent)).toEqual({
        jobId,
        people: { owners: [], interviewers: [] },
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
      const nonexistent = await call(client, "get_job_people", { jobId: crypto.randomUUID() });
      const crossOrg = await call(client, "get_job_people", { jobId: foreignJobId });
      expect(nonexistent.isError).toBe(true);
      expect(crossOrg.isError).toBe(true);
      expect(first(nonexistent.content).text).toBe("no such job posting in this organization");
      expect(first(crossOrg.content).text).toBe(first(nonexistent.content).text);
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(nonexistent)).error).toEqual({
        code: "not_found",
      });
    } finally {
      await close();
    }
  });
});
