import { randomUUID } from "node:crypto";
import {
  addCandidateRefusal,
  closeDb,
  createCandidateProfile,
  frameConsultationDismissals,
  interests,
  profileVersions,
  jobs,
  listFrameConsultationJobs,
  occupations,
  organizations,
  persons,
  replaceMatchRankings,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ResolvedViewer } from "./auth";
import { dismissSuggestionTool } from "./candidate-suggestion-tools";
import { dismissFrameConsultationTool } from "./frame-consultation-tools";
import { createMcpServer } from "./server";
import type { ToolCallResult } from "./testing/confidential-job-world";
import { toolErrorEnvelopeOf } from "./tool-error";

/**
 * dismiss_frame_consultation through the PRODUCTION composition root:
 * `createMcpServer` with `getDb()` repointed at the harness database, so the
 * scope check, the persona binding and the realm split are the real ones. The
 * fixture is the digest suite's own — a salary floor with three nearby
 * postings below it, so the derived frame card stands — and the claims are
 * measured against the table the person's own screen writes: the same
 * `{ axis }` projection `decisions-frame.integration.test.ts` reads, and the
 * next `get_patrol_digest` on the same connection shape.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

let t: TestDb;
let previousUrl: string | undefined;
let personId: string;
let personToken: string;
let organizationId: string;

const resume = (name: string): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name },
  mobility: "open_to_move",
  openToWork: true,
  // The person's frame: salary ≥ ¥6,000,000/year.
  desiredSalaries: [{ currency: "JPY", min: 6_000_000, unit: "YEAR" }],
});

beforeAll(async () => {
  t = await createTestDb();
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});

afterAll(async () => {
  await closeDb();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  await t.drop();
});

beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "Slot Test Ltd." }).returning(),
  ).id;
  ({ personId } = await createCandidateProfile(t.db, { resume: resume("Hana Slot") }));
  personToken = first(
    await t.db.select().from(persons).where(eq(persons.id, personId)),
  ).subjectToken;
});

/** Nearby postings outside the frame on exactly the salary axis — the card stands. */
async function seedSalaryOutsiders(count = 3): Promise<void> {
  const jobIds: string[] = [];
  for (let i = 0; i < count; i++) {
    jobIds.push(
      first(
        await t.db
          .insert(jobs)
          .values({
            organizationId,
            title: `Salary-out ${i}`,
            posting: {
              schemaVersion: JOB_POSTING_VERSION,
              title: `Salary-out ${i}`,
              description: "Build the marketplace.",
              hiringOrganization: { name: "matchwire" },
              baseSalary: { currency: "JPY", max: 4_000_000, unit: "YEAR" },
            },
            publishedAt: new Date(),
          })
          .returning(),
      ).id,
    );
  }
  await replaceMatchRankings(
    t.db,
    { direction: "person_to_job", sourceId: personId },
    jobIds.map((jobId, rank) => ({
      counterpartId: jobId,
      rank,
      forwardScore: 0.8,
      fusedScore: 0.05,
      rankingCount: 2,
      retrievers: ["dense", "bm25"],
      sections: [{ section: "skills", weight: 0.05, snippet: `evidence ${rank}` }],
      profileVersion: null,
      jobVersion: 1,
      rankerVersion: "content-rrf-v1",
      computedAt: new Date("2026-01-02T00:00:00Z"),
    })),
  );
}

/** The candidate OAuth lane: a person-bound connected agent with the scopes given. */
function candidateCredential(
  scopes: string[] = ["*"],
  boundPersonId: string | null = personId,
): ResolvedViewer {
  return {
    viewer: { viewerToken: personToken },
    scopes,
    personId: boundPersonId,
    realm: "candidate",
  };
}

/** One tool call on a fresh production-composed connection for `resolved`. */
async function call(
  resolved: ResolvedViewer,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  const server = createMcpServer(resolved);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    return (await client.callTool({ name, arguments: args })) as ToolCallResult;
  } finally {
    await client.close();
    await server.close();
  }
}

/** The same projection the web seat's test reads — one row per answer, axis only. */
async function dismissalRows(): Promise<{ axis: string }[]> {
  return await t.db
    .select({ axis: frameConsultationDismissals.axis })
    .from(frameConsultationDismissals)
    .where(eq(frameConsultationDismissals.personId, personId));
}

interface Digest {
  needs_person: {
    entries: { kind: string; ref: string; frameJobs?: { jobId: string }[] }[];
    totalCounts: Record<string, number>;
  };
}

async function digest(): Promise<Digest> {
  const result = await call(candidateCredential(), "get_patrol_digest", { personId });
  expect(result.isError).not.toBe(true);
  return result.structuredContent as unknown as Digest;
}

describe("registry", () => {
  it("names the two other exits and the digest it answers, and carries the sibling's annotations", () => {
    for (const name of ["get_patrol_digest", "save_conditions", "express_interest"]) {
      expect(dismissFrameConsultationTool.description).toContain(name);
    }
    expect(dismissFrameConsultationTool.annotations).toEqual(dismissSuggestionTool.annotations);
  });
});

describe("dismiss_frame_consultation", () => {
  it("writes the same one row the person's own screen writes, and the axis leaves the next digest (AC1, AC2)", async () => {
    await seedSalaryOutsiders();
    const before = await digest();
    expect(before.needs_person.totalCounts.frame).toBe(1);
    expect(before.needs_person.entries.find((entry) => entry.kind === "frame")?.ref).toBe("salary");
    expect(await dismissalRows()).toEqual([]);

    const result = await call(candidateCredential(), "dismiss_frame_consultation", {
      personId,
      axis: before.needs_person.entries.find((entry) => entry.kind === "frame")?.ref,
    });
    expect(result.isError).not.toBe(true);
    expect(await dismissalRows()).toEqual([{ axis: "salary" }]);

    // The bundle keeps the kind's total at 0 rather than dropping the key:
    // the frame arm always reports (`totalCount: 0` without a card), unlike
    // within_your_permissions, which never routes frame at all.
    const after = await digest();
    expect(after.needs_person.entries.find((entry) => entry.kind === "frame")).toBeUndefined();
    expect(after.needs_person.totalCounts.frame).toBe(0);
  });

  it("echoes the row it wrote, with quietUntil one cooldown after dismissedAt (AC6)", async () => {
    await seedSalaryOutsiders();
    const result = await call(candidateCredential(), "dismiss_frame_consultation", {
      personId,
      axis: "salary",
    });
    expect(result.isError).not.toBe(true);
    const { dismissal } = result.structuredContent as {
      dismissal: { axis: string; dismissedAt: string; quietUntil: string };
    };
    expect(dismissal.axis).toBe("salary");
    const [stored] = await t.db
      .select({ dismissedAt: frameConsultationDismissals.dismissedAt })
      .from(frameConsultationDismissals)
      .where(eq(frameConsultationDismissals.personId, personId));
    expect(stored).toBeDefined();
    expect(dismissal.dismissedAt).toBe(stored?.dismissedAt.toISOString());
    const cooldownMs = Date.parse(dismissal.quietUntil) - Date.parse(dismissal.dismissedAt);
    expect(cooldownMs).toBe(14 * DAY_MS);
  });

  it("refuses a read-only connection with the static required scope, writing nothing (AC3)", async () => {
    await seedSalaryOutsiders();
    const result = await call(candidateCredential(["profile:read"]), "dismiss_frame_consultation", {
      personId,
      axis: "salary",
    });
    expect(result.isError).toBe(true);
    expect(toolErrorEnvelopeOf(result)).toMatchObject({
      error: {
        code: "forbidden",
        reason: "insufficient_scope",
        details: { requiredScope: "profile:write" },
      },
    });
    expect(await dismissalRows()).toEqual([]);
  });

  it("refuses a foreign person and an unknown one, writing nothing either way (AC4)", async () => {
    const foreign = await call(candidateCredential(), "dismiss_frame_consultation", {
      personId: randomUUID(),
      axis: "salary",
    });
    expect(foreign.isError).toBe(true);
    expect(toolErrorEnvelopeOf(foreign)).toMatchObject({
      error: { code: "forbidden", reason: "persona_mismatch" },
    });

    // A credential that outlived its person is the only caller that reaches
    // the choke's own existence check.
    const missingId = randomUUID();
    const unknown = await call(
      candidateCredential(["*"], missingId),
      "dismiss_frame_consultation",
      { personId: missingId, axis: "salary" },
    );
    expect(unknown.isError).toBe(true);
    expect(toolErrorEnvelopeOf(unknown)).toMatchObject({ error: { code: "not_found" } });
    expect((await t.db.select().from(frameConsultationDismissals)).length).toBe(0);
  });

  it("refuses a token outside the axis vocabulary at the input schema, writing nothing (AC5)", async () => {
    const result = await call(candidateCredential(), "dismiss_frame_consultation", {
      personId,
      axis: "band",
    });
    expect(result.isError).toBe(true);
    expect(await dismissalRows()).toEqual([]);
  });
});

const edit = () => ({
  personId,
  expectedVersion: 1,
  desiredSalaries: [{ currency: "JPY", min: 7_000_000 }],
});
const apply = (jobId: string) => ({
  actorPersonId: personId,
  direction: "person_to_job",
  kind: "interested",
  jobId,
});

async function salaryCard() {
  const card = (await digest()).needs_person.entries.find((entry) => entry.kind === "frame");
  expect(card?.ref).toBe("salary");
  expect(card?.frameJobs).toHaveLength(4);
  return { frameAxis: card?.ref, jobId: first(card?.frameJobs ?? []).jobId };
}

describe("answering with an edit or application", () => {
  it.each(["save_conditions", "express_interest"])(
    "keeps the card after an ordinary %s",
    async (name) => {
      await seedSalaryOutsiders(4);
      const before = await digest();
      const seat = await listFrameConsultationJobs(t.db, { personId, axis: "salary" });
      const jobId = first(seat?.jobs ?? []).jobId;
      expect(before.needs_person.totalCounts.frame).toBe(1);
      expect(await dismissalRows()).toEqual([]);
      const result = await call(
        candidateCredential(),
        name,
        name === "save_conditions" ? edit() : apply(jobId),
      );
      expect(result.isError).not.toBe(true);
      expect((await digest()).needs_person.entries).toContainEqual(
        expect.objectContaining({ kind: "frame", ref: "salary" }),
      );
      expect(await dismissalRows()).toEqual([]);
    },
  );

  it.each(["save_conditions", "express_interest"])("sets the card aside with %s", async (name) => {
    await seedSalaryOutsiders(4);
    const { frameAxis, jobId } = await salaryCard();
    const saving = name === "save_conditions";
    const result = await call(candidateCredential(), name, {
      ...(saving ? edit() : apply(jobId)),
      frameAxis,
    });
    expect(result.isError).not.toBe(true);
    if (saving) {
      expect(result.structuredContent).toEqual({ personId, version: 2 });
      const row = first(await t.db.select().from(persons).where(eq(persons.id, personId)));
      expect(row.resume.desiredSalaries).toMatchObject([{ min: 7_000_000 }]);
      expect(row.resume).not.toHaveProperty("frameAxis");
    } else {
      expect(await t.db.select().from(interests)).toMatchObject([
        { jobId, personToken, kind: "interested" },
      ]);
    }
    expect(await dismissalRows()).toEqual([{ axis: frameAxis }]);
    expect((await digest()).needs_person.totalCounts.frame).toBe(0);
  });

  it("refuses stale, unrelated and unauthorized answers without changing either record", async () => {
    const denied = async (
      name: string,
      input: Record<string, unknown>,
      code?: string,
      credential = candidateCredential(),
    ) => {
      const result = await call(credential, name, input);
      expect(result.isError).toBe(true);
      expect(toolErrorEnvelopeOf(result)?.error.code).toBe(code);
    };
    await denied("save_conditions", { ...edit(), frameAxis: "salary" }, "not_found");
    const name = "Frame occupation";
    await denied(
      "save_conditions",
      { expectedVersion: 1, frameAxis: "occupation", desiredOccupations: [{ name }] },
      "not_found",
    );
    expect(await t.db.select().from(occupations).where(eq(occupations.nameEn, name))).toEqual([]);
    await seedSalaryOutsiders(4);
    const { frameAxis, jobId } = await salaryCard();
    const save = { ...edit(), frameAxis };
    const interest = { ...apply(jobId), frameAxis };
    await denied("save_conditions", { ...save, expectedVersion: 2 }, "version_conflict");
    await denied("save_conditions", { ...save, frameAxis: "occupation" });
    await denied("save_conditions", { ...save, frameAxis: "band" });
    await denied("express_interest", { ...interest, kind: "withdrawn" });
    await denied("express_interest", interest, "forbidden", candidateCredential(["*"], null));
    await denied("save_conditions", save, "forbidden", candidateCredential(["profile:read"]));
    await denied("express_interest", { ...interest, frameAxis: "location" }, "not_found");
    const job = first(await t.db.select().from(jobs));
    const other = first(
      await t.db
        .insert(jobs)
        .values({ organizationId, title: job.title, posting: job.posting, publishedAt: new Date() })
        .returning(),
    );
    await denied("express_interest", { ...interest, jobId: other.id }, "not_found");
    await addCandidateRefusal(t.db, { personId, refusedOrgId: organizationId });
    await denied("express_interest", { ...interest, jobId: other.id }, "not_found");
    await denied("express_interest", interest, "refused");
    expect(await t.db.select().from(profileVersions)).toHaveLength(1);
    expect(await t.db.select().from(interests)).toEqual([]);
    expect(await dismissalRows()).toEqual([]);
  });
});
