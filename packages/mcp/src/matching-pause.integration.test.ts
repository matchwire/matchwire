import {
  createJobPosting,
  jobs,
  matchOutcomes,
  organizations,
  publishJobPosting,
} from "@matchwire/db";
import {
  createTestDb,
  setRecruitmentForTest,
  STOPPED_STATES,
  type TestDb,
  truncateAll,
} from "@matchwire/db/testing";
import {
  type EditionRegistry,
  editionMetadataSlot,
  organizationRelationshipGateSlot,
} from "@matchwire/edition";
import {
  loadInlineEdition,
  oneRelationshipGate,
  resetEditionState,
} from "@matchwire/edition/testing";
import type { ViewerContext } from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { publishablePosting } from "./testing/confidential-job-world";
import { restoreCommunityEdition } from "./testing/paused-organizations";
import { ToolRefusedError, type ToolContext } from "./tool";
import { matchTool } from "./tools";

/**
 * The job's arm of the one question on `match`'s employer arm, on a real
 * database. The COMMUNITY edition has no gate: a job with a captured opening
 * still answers, because a cap is the EE module's to know. A registered gate's
 * refusal of ONE job reaches the tool verbatim — its reason word and its
 * sentence — and never its organization siblings.
 */

let t: TestDb;
let viewer: ViewerContext;
let organizationId: string;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
  resetEditionState();
});
beforeEach(async () => {
  await truncateAll(t.db);
  await restoreCommunityEdition(); // community — no gate at all
  const [organization] = await t.db
    .insert(organizations)
    .values({ name: "job gate org" })
    .returning();
  if (organization === undefined) throw new Error("organization seed failed");
  organizationId = organization.id;
  viewer = { organizationId, viewerToken: crypto.randomUUID() };
});

async function publishedJob(title: string): Promise<string> {
  const { jobId } = await createJobPosting(t.db, viewer, { posting: publishablePosting(title) });
  await publishJobPosting(
    t.db,
    viewer,
    { side: "staff", personId: null },
    { jobId, expectedVersion: 1 },
  );
  return jobId;
}

/** The capture a cap would count — a fact the community edition never consults (the caps themselves are the EE module's). */
async function capOut(jobId: string): Promise<void> {
  await t.db.insert(matchOutcomes).values({
    organizationId,
    jobId,
    agreementId: null,
    personToken: crypto.randomUUID(),
    provenance: "provided",
    occurredAt: new Date(),
    kind: "mutual_interest",
    detail: null,
  });
}

/** A fake EE whose gate refuses the one job named, in its own words. */
async function closeJob(closed: string): Promise<void> {
  await loadInlineEdition((registry: EditionRegistry) => {
    registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
    registry.register(
      organizationRelationshipGateSlot,
      oneRelationshipGate(({ jobId }) =>
        jobId === closed
          ? {
              accepts: false,
              refusal: { reason: "test_ee_job_refusal", message: "test-ee closes this one job" },
            }
          : { accepts: true },
      ),
    );
  });
}

function ctx(): ToolContext {
  return {
    db: t.db,
    viewer,
    credential: { scopes: ["*"], personId: null, realm: "employer" },
  } as unknown as ToolContext;
}

describe("match employer arm × the job's arm of the one question", () => {
  it("community answers a job with a cap column and a captured opening — no gate, no cap", async () => {
    const jobId = await publishedJob("Capped Role");
    await capOut(jobId);
    const result = await matchTool.handler({ jobId }, ctx());
    expect(Array.isArray((result as { proposals: unknown[] }).proposals)).toBe(true);
  });

  it("a registered gate's refusal of the job reaches the tool with its reason and sentence verbatim", async () => {
    const jobId = await publishedJob("Closed Role");
    await closeJob(jobId);
    const thrown = await matchTool.handler({ jobId }, ctx()).catch((error) => error);
    expect(thrown).toBeInstanceOf(ToolRefusedError);
    expect((thrown as ToolRefusedError).message).toBe("test-ee closes this one job");
    expect((thrown as { payload?: unknown }).payload).toEqual({
      code: "refused",
      reason: "test_ee_job_refusal",
    });
  });

  it("the same organization's other job passes the gate and answers", async () => {
    const closed = await publishedJob("Closed Role");
    const open = await publishedJob("Open Role");
    await closeJob(closed);
    const result = await matchTool.handler({ jobId: open }, ctx());
    expect(Array.isArray((result as { proposals: unknown[] }).proposals)).toBe(true);
  });
});

describe("match employer arm × a job that stopped recruiting", () => {
  it("refuses not_accepting while on hold, filled or closed without asking the edition, and answers once reopened", async () => {
    const jobId = await publishedJob("Stopped Role");
    const gate = oneRelationshipGate(() => ({ accepts: true }));
    await loadInlineEdition((registry: EditionRegistry) => {
      registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
      registry.register(organizationRelationshipGateSlot, gate);
    });
    for (const state of STOPPED_STATES) {
      await setRecruitmentForTest(t.db, { organizationId, jobId }, state);
      const thrown = await matchTool.handler({ jobId }, ctx()).catch((error) => error);
      expect(thrown, state).toBeInstanceOf(ToolRefusedError);
      expect((thrown as { payload?: unknown }).payload).toEqual({
        code: "refused",
        reason: "not_accepting",
      });
    }
    expect(gate.calls).toEqual([]);

    await setRecruitmentForTest(t.db, { organizationId, jobId }, "open");
    expect(await matchTool.handler({ jobId }, ctx())).toMatchObject({ proposals: [] });
    expect(gate.calls).toHaveLength(2);
  });

  it("answers a stopped job hidden from the caller like a job that does not exist", async () => {
    const jobId = await publishedJob("Hidden Role");
    await t.db.update(jobs).set({ assigneeOnly: true }).where(eq(jobs.id, jobId));
    await setRecruitmentForTest(t.db, { organizationId, jobId }, "closed");
    const missing = await matchTool.handler({ jobId: crypto.randomUUID() }, ctx());
    expect(await matchTool.handler({ jobId }, ctx())).toEqual(missing);
  });
});
