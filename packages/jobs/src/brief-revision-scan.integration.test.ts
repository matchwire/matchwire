import {
  dismissBriefRevisionProposal,
  getBriefRevisionProposal,
  jobBriefRevisionProposals,
  jobs,
  llmSpendLedger,
  matchDeclines,
  organizations,
  persons,
  requisitions,
  saveJobBrief,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import type { CandidateProfile } from "@matchwire/schema";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type BriefRevisionScanDeps, runBriefRevisionScan } from "./brief-revision-scan";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

let t: TestDb;
let organizationId: string;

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
    await t.db.insert(organizations).values({ name: "Acme Ltd." }).returning(),
  ).id;
});

/** Evidence must postdate the brief snapshot's real clock — derive from the run's clock (ADR-0140). */
const evidenceTime = (offsetMinutes = 1) => new Date(Date.now() + offsetMinutes * 60 * 1000);

async function seedJobWithBrief(): Promise<string> {
  const job = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title: "Founding SRE",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "Founding SRE",
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
        publishedAt: new Date(),
      })
      .returning(),
  );
  await saveJobBrief(t.db, context(), {
    jobId: job.id,
    brief: {
      meetCriteria: "Meet candidates who can explain design decisions.",
      declineCriteria: "Decline candidates with only contract development experience.",
    },
  });
  return job.id;
}

async function seedPerson(name: string): Promise<string> {
  const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } } as CandidateProfile;
  return first(await t.db.insert(persons).values({ name, resume }).returning()).id;
}

async function seedDeclines(jobId: string, count: number): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    const personId = await seedPerson(`Candidate ${index + 1}`);
    await t.db.insert(matchDeclines).values({
      organizationId,
      personId,
      jobId,
      kind: "requirements_unmet",
      note: "Lacks operations experience",
      createdAt: evidenceTime(index + 1),
    });
  }
}

const extract = vi.fn(async (input: { evidence: readonly { id: string }[] }) => ({
  items: [
    {
      kind: "meet_add",
      currentText: "",
      proposedText: "Meet candidates who have operated SaaS products.",
      rationale: "A pattern of declines reflects limited operations experience.",
      evidenceRefs: [input.evidence[0]?.id ?? "", input.evidence[1]?.id ?? ""],
    },
  ],
}));

const deps = (): BriefRevisionScanDeps => ({ propose: { extract } });

describe("runBriefRevisionScan noise control and persistence", () => {
  beforeEach(() => {
    extract.mockClear();
  });

  it("proposes once the anchor-window evidence clears the threshold, storing the seated payload", async () => {
    const jobId = await seedJobWithBrief();
    await seedDeclines(jobId, 5);

    const result = await runBriefRevisionScan(t.db, deps());
    expect(result).toMatchObject({
      organizations: 1,
      jobs: 1,
      attempts: 1,
      proposed: 1,
      failed: 0,
    });
    expect(extract).toHaveBeenCalledOnce();

    const proposal = await getBriefRevisionProposal(t.db, context(), jobId);
    expect(proposal?.status).toBe("pending");
    expect(proposal?.briefVersion).toBe(1);
    expect(proposal?.payload.items).toHaveLength(1);
    expect(proposal?.payload.items[0]?.kind).toBe("meet_add");
    expect(proposal?.inputDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("stays silent below the threshold — zero LLM calls, nothing stored", async () => {
    const jobId = await seedJobWithBrief();
    await seedDeclines(jobId, 4);

    const result = await runBriefRevisionScan(t.db, deps());
    expect(result.skipped.threshold).toBe(1);
    expect(result.attempts).toBe(0);
    expect(extract).not.toHaveBeenCalled();
    expect(await getBriefRevisionProposal(t.db, context(), jobId)).toBeNull();
  });

  it("skips a job whose pending proposal already stands — the second run spends nothing", async () => {
    const jobId = await seedJobWithBrief();
    await seedDeclines(jobId, 5);
    await runBriefRevisionScan(t.db, deps());
    extract.mockClear();

    const second = await runBriefRevisionScan(t.db, deps());
    expect(second.skipped.pending).toBe(1);
    expect(second.attempts).toBe(0);
    expect(extract).not.toHaveBeenCalled();
    expect(await t.db.select().from(jobBriefRevisionProposals)).toHaveLength(1);
  });

  it("skips a closed seat and a job without a brief", async () => {
    const closedJobId = await seedJobWithBrief();
    await seedDeclines(closedJobId, 5);
    await t.db.insert(requisitions).values({ organizationId, jobId: closedJobId, state: "closed" });

    const bareJob = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "No brief",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "No brief",
            description: "No brief yet.",
            hiringOrganization: { name: "matchwire" },
          },
        })
        .returning(),
    );

    const result = await runBriefRevisionScan(t.db, deps());
    expect(result.skipped.closed).toBe(1);
    expect(result.skipped.noBrief).toBe(1);
    expect(result.attempts).toBe(0);
    expect(extract).not.toHaveBeenCalled();
    expect(await getBriefRevisionProposal(t.db, context(), bareJob.id)).toBeNull();
  });

  it("the empty-brief boundary counts exactly the four fields — an all-null saved row skips as noBrief", async () => {
    // The scan must treat an all-null document as no brief at all — never as scannable input.
    const jobId = await seedJobWithBrief();
    await seedDeclines(jobId, 5);
    await saveJobBrief(t.db, context(), { jobId, brief: {} });

    const result = await runBriefRevisionScan(t.db, deps());
    expect(result.skipped.noBrief).toBe(1);
    expect(result.attempts).toBe(0);
    expect(extract).not.toHaveBeenCalled();
  });

  it("a decided proposal's digest suppresses re-proposing the same grounds (renag stop)", async () => {
    const jobId = await seedJobWithBrief();
    await seedDeclines(jobId, 5);
    await runBriefRevisionScan(t.db, deps());
    const pending = await getBriefRevisionProposal(t.db, context(), jobId);
    if (pending === null) throw new Error("expected a pending proposal");
    // Dismiss AT the snapshot time: the anchor stays behind the evidence, so
    // the same five records still clear the threshold — only the digest
    // comparison can (and must) stop the re-proposal.
    const [snapshotTime] = await t.db.select({ createdAt: jobs.createdAt }).from(jobs);
    await dismissBriefRevisionProposal(t.db, context(), {
      jobId,
      proposalId: pending.id,
      now: snapshotTime?.createdAt ?? new Date(),
    });
    extract.mockClear();

    const result = await runBriefRevisionScan(t.db, deps());
    expect(result.skipped.digest).toBe(1);
    expect(result.attempts).toBe(0);
    expect(extract).not.toHaveBeenCalled();
  });

  it("a failing LLM stores nothing and the next run retries; an all-dropped seating stores nothing too", async () => {
    const jobId = await seedJobWithBrief();
    await seedDeclines(jobId, 5);

    const failing = vi.fn(async () => {
      throw new Error("boom");
    });
    const failed = await runBriefRevisionScan(t.db, { propose: { extract: failing } });
    expect(failed).toMatchObject({ attempts: 1, proposed: 0, failed: 1 });
    expect(await t.db.select().from(jobBriefRevisionProposals)).toHaveLength(0);

    const hallucinating = vi.fn(async () => ({
      items: [
        {
          kind: "meet_add",
          currentText: "",
          proposedText: "Unsupported suggestion.",
          rationale: "Fabrication.",
          evidenceRefs: [
            "0d9c2f66-8a24-4a3e-9a37-8f4de10c6b01",
            "1b7a4c58-2f6e-4d19-b0a4-3c9e57d2af02",
          ],
        },
      ],
    }));
    const dropped = await runBriefRevisionScan(t.db, { propose: { extract: hallucinating } });
    expect(dropped).toMatchObject({ attempts: 1, proposed: 0, seatDropped: 1, failed: 0 });
    expect(await t.db.select().from(jobBriefRevisionProposals)).toHaveLength(0);

    const recovered = await runBriefRevisionScan(t.db, deps());
    expect(recovered.proposed).toBe(1);
  });
});

describe("discards stale pending proposals", () => {
  beforeEach(() => {
    extract.mockClear();
  });

  it("a pending staled by a manual brief edit is superseded by the next successful run", async () => {
    const jobId = await seedJobWithBrief();
    await seedDeclines(jobId, 5);
    await runBriefRevisionScan(t.db, deps());
    const stale = await getBriefRevisionProposal(t.db, context(), jobId);
    if (stale === null) throw new Error("expected the first pending proposal");
    expect(stale.briefVersion).toBe(1);

    // A manual edit moves the brief to v2 — the pending proposal goes stale
    // (its approval would refuse brief_moved), and the seeded declines'
    // run-clock-derived timestamps still postdate the new snapshot.
    await saveJobBrief(t.db, context(), {
      jobId,
      brief: {
        meetCriteria: "Meet candidates who can explain design decisions.",
        declineCriteria: "Manually revised decline condition.",
      },
    });
    extract.mockClear();

    const second = await runBriefRevisionScan(t.db, deps());
    expect(second).toMatchObject({ attempts: 1, proposed: 1 });
    expect(second.skipped.pending).toBe(0);

    const fresh = await getBriefRevisionProposal(t.db, context(), jobId);
    expect(fresh?.id).not.toBe(stale.id);
    expect(fresh?.status).toBe("pending");
    expect(fresh?.briefVersion).toBe(2);
    const rows = await t.db.select().from(jobBriefRevisionProposals);
    expect(rows.filter((row) => row.status === "pending")).toHaveLength(1);
    expect(rows.find((row) => row.id === stale.id)?.status).toBe("superseded");

    // The CURRENT-version pending still blocks the third run (quietness holds).
    extract.mockClear();
    const third = await runBriefRevisionScan(t.db, deps());
    expect(third.skipped.pending).toBe(1);
    expect(extract).not.toHaveBeenCalled();
  });
});

describe("the daily spend ledger (ADR-0199)", () => {
  beforeEach(() => {
    extract.mockClear();
  });

  it("every attempt lands on the brief_revision lane, a FAILING one included (AC6)", async () => {
    // Two threshold-clearing jobs: the first proposal dies in the seam and is
    // still charged; the second is stored.
    for (let index = 0; index < 2; index += 1) {
      await seedDeclines(await seedJobWithBrief(), 5);
    }
    extract.mockRejectedValueOnce(new Error("provider down"));

    const result = await runBriefRevisionScan(t.db, deps());

    expect(result).toMatchObject({ attempts: 2, proposed: 1, failed: 1 });
    const ledger = (await t.db.select().from(llmSpendLedger)).filter(
      (row) => row.lane === "brief_revision",
    );
    expect(ledger).toHaveLength(1);
    expect(ledger[0]?.count).toBe(2);
  });
});
