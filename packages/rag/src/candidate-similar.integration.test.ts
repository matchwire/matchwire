import { createHash } from "node:crypto";
import {
  addCandidateRefusal,
  chunks as chunksTable,
  impressions,
  jobs,
  organizations,
  orgMemberships,
  revokeCandidateRefusal,
  persons,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  candidateProfileSchema,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CANDIDATE_SIMILAR_RANKER_VERSION, similarCandidatesForViewer } from "./candidate-similar";
import { matchDegradation } from "./degradation";
import { reindexPerson } from "./reindex";

/**
 * Exercises the person-as-query similarity seam against a real database.
 * Embeddings are seeded deterministically at the reindex `EmbedTexts` seam
 * with GRADED vectors (mixtures on a text-derived axis), so similarity
 * ordering is a pure function of the fixture — and the seam itself is
 * proven to make ZERO embedding calls (there is no embed dep to begin
 * with; the reference person's stored vectors are the query).
 */

const VIEWER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

/** Deterministic unit axis per text (identical text → aligned). */
function axisOf(text: string): number[] {
  let hash = 0;
  for (const char of text) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  const vector = new Array<number>(1536).fill(0);
  vector[hash % 1536] = 1;
  return vector;
}

/**
 * A seed-time embedder that maps each text to a DESIGNED mixture over the
 * reference axis: the reference person's own text is the pure axis, and
 * each candidate text gets a fixed cosine against it — graded similarity
 * without any shared text, which is exactly what the leak-ban assertions
 * need (reference text and result snippets are string-disjoint).
 */
function gradedEmbedder(anchorText: string, weights: Record<string, number>) {
  const anchor = axisOf(anchorText);
  return {
    embed: async (texts: string[]): Promise<number[][]> =>
      texts.map((text) => {
        if (text === anchorText) return anchor;
        const weight = weights[text];
        if (weight === undefined) return axisOf(text); // orthogonal
        const own = axisOf(`own:${text}`);
        const vector = new Array<number>(1536).fill(0);
        const residual = Math.sqrt(Math.max(0, 1 - weight * weight));
        for (let i = 0; i < 1536; i += 1) {
          vector[i] = weight * (anchor[i] ?? 0) + residual * (own[i] ?? 0);
        }
        return vector;
      }),
  };
}

/**
 * Distinct names per seeded person: every resume produces a `basics` chunk
 * from the name, and a SHARED name would give every person an identical
 * basics axis (cosine 1 to the reference's own basics chunk) — polluting
 * every ranking with the whole corpus. Distinct names keep the basics
 * chunks orthogonal, so similarity is a pure function of the summary texts.
 */
let seedSeq = 0;
function resumeDoc(summary: string, overrides: Partial<CandidateProfile> = {}): CandidateProfile {
  seedSeq += 1;
  return candidateProfileSchema.parse({
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name: `Applicant ${seedSeq}`, summary },
    ...overrides,
  });
}

let t: TestDb;
let organizationId: string;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization" }).returning(),
  ).id;
});

const REF_TEXT = "Unique work summary for the reference person only.";

async function seedPerson(
  doc: CandidateProfile,
  embed: (texts: string[]) => Promise<number[][]>,
  options: { index?: boolean } = {},
) {
  const person = first(
    await t.db
      .insert(persons)
      .values({ name: doc.basics.name ?? "", email: null, resume: doc })
      .returning(),
  );
  if (options.index ?? true) {
    await reindexPerson(t.db, { personId: person.id }, { embed });
  }
  return person;
}

async function storedImpressions() {
  return await t.db.select().from(impressions).orderBy(asc(impressions.rank));
}

describe("reference person exclusion before the cut", () => {
  it("never returns the reference person, and the limit still fills from the pool", async () => {
    const near = "Very similar profile summary.";
    const far = "Slightly similar profile summary.";
    const { embed } = gradedEmbedder(REF_TEXT, { [near]: 0.9, [far]: 0.6 });
    // The reference person trivially ranks first against their own vectors —
    // a post-cut exclusion would permanently eat one slot.
    const reference = await seedPerson(resumeDoc(REF_TEXT), embed);
    const nearest = await seedPerson(resumeDoc(near), embed);
    const farther = await seedPerson(resumeDoc(far), embed);

    const hits = await similarCandidatesForViewer(
      t.db,
      { organizationId },
      { personId: reference.id, viewerToken: VIEWER, limit: 2 },
    );

    // limit 2 fills with BOTH candidates: the self-drop happened pre-cut.
    expect(hits.map((hit) => hit.personId)).toEqual([nearest.id, farther.id]);
    expect(hits.some((hit) => hit.personId === reference.id)).toBe(false);
    // The reference person named in upper case is the same person.
    const upper = await similarCandidatesForViewer(
      t.db,
      { organizationId },
      { personId: reference.id.toUpperCase(), viewerToken: VIEWER, limit: 2 },
    );
    expect(upper.map((hit) => hit.personId)).toEqual([nearest.id, farther.id]);
    for (const hit of hits) {
      expect(hit.score).toBeGreaterThan(0);
      expect(hit.score).toBeLessThanOrEqual(1);
      // No wire contract checks this shape (ADR-0134), so the test asserts that
      // identity and evidence are complete on every hit.
      expect(hit.personId).toMatch(/^[0-9a-f-]{36}$/);
      expect(hit.personToken).toMatch(/^[0-9a-f-]{36}$/);
      expect(hit.name).not.toBe("");
      expect(hit.snippet).not.toBe("");
      expect(Array.isArray(hit.skills)).toBe(true);
    }
  });

  it("the reference person's chunk text appears in NO field of any hit (query-only leak ban)", async () => {
    const near = "Similar result summary.";
    const { embed } = gradedEmbedder(REF_TEXT, { [near]: 0.8 });
    const reference = await seedPerson(resumeDoc(REF_TEXT), embed);
    const candidate = await seedPerson(resumeDoc(near), embed);

    const hits = await similarCandidatesForViewer(
      t.db,
      { organizationId },
      { personId: reference.id, viewerToken: VIEWER },
    );

    expect(hits.map((hit) => hit.personId)).toEqual([candidate.id]);
    // The snippet is the RESULT person's own chunk; the reference text is
    // string-disjoint from the entire serialized hit.
    expect(hits[0]?.snippet).toBe(near);
    expect(JSON.stringify(hits)).not.toContain(REF_TEXT);
  });
});

describe("exclusions and facets fold before the cut", () => {
  const near = "High similarity candidate summary.";
  const mid = "Medium similarity candidate summary.";
  const weights = { [near]: 0.9, [mid]: 0.7 };

  it("excludePersonId (the viewer) and closed org members drop pre-cut; the next candidate fills the slot", async () => {
    const { embed } = gradedEmbedder(REF_TEXT, weights);
    const reference = await seedPerson(resumeDoc(REF_TEXT), embed);
    const closedMember = await seedPerson(resumeDoc(near), embed);
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: organizationId, personId: closedMember.id, role: "member" });
    const candidate = await seedPerson(resumeDoc(mid), embed);

    // The closed member ranks #1; with limit 1 the exclusion must let the
    // candidate fill the cut — never an empty page while the pool matches.
    const hits = await similarCandidatesForViewer(
      t.db,
      { organizationId },
      {
        personId: reference.id,
        viewerToken: VIEWER,
        limit: 1,
        excludeClosedOrgMembers: true,
      },
    );
    expect(hits.map((hit) => hit.personId)).toEqual([candidate.id]);
    expect((await storedImpressions()).map((row) => row.itemRef)).toEqual([candidate.subjectToken]);

    // excludePersonId drops exactly that person (the viewer's own card).
    const withoutViewer = await similarCandidatesForViewer(
      t.db,
      { organizationId },
      { personId: reference.id, viewerToken: VIEWER, excludePersonId: candidate.id },
    );
    expect(withoutViewer.map((hit) => hit.personId)).toEqual([closedMember.id]);
    // The same person named in upper case is dropped as well.
    const withoutViewerUpper = await similarCandidatesForViewer(
      t.db,
      { organizationId },
      { personId: reference.id, viewerToken: VIEWER, excludePersonId: candidate.id.toUpperCase() },
    );
    expect(withoutViewerUpper.map((hit) => hit.personId)).toEqual([closedMember.id]);
  });

  it("facets fold applies before the cut, and a mobility facet fails closed for a non-openToWork candidate", async () => {
    const { embed } = gradedEmbedder(REF_TEXT, weights);
    const reference = await seedPerson(resumeDoc(REF_TEXT), embed);
    // Ranks #1 but is closed with mobility set — the facet must never match.
    await seedPerson(resumeDoc(near, { openToWork: false, mobility: "actively_looking" }), embed);
    // Ranks #2 (beyond limit 1 unfiltered) and matches the facet.
    const open = await seedPerson(
      resumeDoc(mid, { openToWork: true, mobility: "actively_looking" }),
      embed,
    );

    const hits = await similarCandidatesForViewer(
      t.db,
      { organizationId },
      {
        personId: reference.id,
        viewerToken: VIEWER,
        limit: 1,
        facets: { mobility: ["actively_looking"] },
      },
    );

    expect(hits.map((hit) => hit.personId)).toEqual([open.id]);
  });
});

describe("retirement of organization-specific hidden-field projections", () => {
  const near = "Projection test candidate summary.";

  it("builds hits from all sections without organization-specific projection", async () => {
    const { embed } = gradedEmbedder(REF_TEXT, { [near]: 0.8 });
    const reference = await seedPerson(resumeDoc(REF_TEXT), embed);
    const candidate = await seedPerson(
      resumeDoc(near, {
        skills: [
          { name: "Python", provenance: "provided" },
          { name: "TensorFlow", provenance: "provided" },
        ],
      }),
      embed,
    );
    const hits = await similarCandidatesForViewer(
      t.db,
      { organizationId },
      { personId: reference.id, viewerToken: VIEWER },
    );
    expect(hits.map((hit) => hit.personId)).toEqual([candidate.id]);
    expect(hits[0]?.skills).toEqual(["Python", "TensorFlow"]);
  });
});

describe("intent exclusions narrow only projected hits", () => {
  const near = "Exclusion test candidate summary.";

  it("a deny-listed org keeps the hit and loses only the intent key; revoke restores it", async () => {
    const { embed } = gradedEmbedder(REF_TEXT, { [near]: 0.8 });
    const reference = await seedPerson(resumeDoc(REF_TEXT), embed);
    const candidate = await seedPerson(
      resumeDoc(near, { openToWork: true, mobility: "actively_looking" }),
      embed,
    );
    const [baseline] = await similarCandidatesForViewer(
      t.db,
      { organizationId },
      { personId: reference.id, viewerToken: VIEWER },
    );
    expect(baseline?.personId).toBe(candidate.id);
    expect(baseline?.intent?.mobility).toBe("actively_looking");

    const refusal = await addCandidateRefusal(t.db, {
      personId: candidate.id,
      refusedOrgId: organizationId,
    });
    const denied = await similarCandidatesForViewer(
      t.db,
      { organizationId },
      { personId: reference.id, viewerToken: VIEWER },
    );
    // AC3a for this face: the hit set is unchanged — the deny list reaches
    // the card projection only, never ranking, exclusion or the cut.
    const { intent: _hidden, ...baselineSansIntent } = baseline ?? {};
    expect(denied).toEqual([baselineSansIntent]);

    await revokeCandidateRefusal(t.db, {
      personId: candidate.id,
      refusalId: refusal.id,
    });
    const restored = await similarCandidatesForViewer(
      t.db,
      { organizationId },
      { personId: reference.id, viewerToken: VIEWER },
    );
    expect(restored).toEqual([baseline]);
  });
});

describe("impressions at the return boundary", () => {
  const dA = "Summary for exposure A.";
  const dB = "Summary for exposure B.";
  const weights = { [dA]: 0.9, [dB]: 0.6 };

  it("writes exactly one row per returned hit with the new ranker version and the reference token in context", async () => {
    const { embed } = gradedEmbedder(REF_TEXT, weights);
    const reference = await seedPerson(resumeDoc(REF_TEXT), embed);
    const personA = await seedPerson(resumeDoc(dA), embed);
    const personB = await seedPerson(resumeDoc(dB), embed);

    const hits = await similarCandidatesForViewer(
      t.db,
      { organizationId },
      { personId: reference.id, viewerToken: VIEWER, surface: "test:candidate-similar" },
    );

    expect(hits.map((hit) => hit.personId)).toEqual([personA.id, personB.id]);
    const rows = await storedImpressions();
    expect(rows).toHaveLength(2);
    const expectedHash = createHash("sha256")
      .update(hits.map((hit) => hit.personToken).join("\n"))
      .digest("hex");
    rows.forEach((row, index) => {
      expect(row.viewerToken).toBe(VIEWER);
      expect(row.itemKind).toBe("person");
      // itemRef is the person's subject_token, never persons.id (ADR-0064).
      expect(row.itemRef).toBe(hits[index]?.personToken);
      expect(row.itemRef).not.toBe(hits[index]?.personId);
      expect(row.surface).toBe("test:candidate-similar");
      expect(row.rank).toBe(index);
      expect(row.setHash).toBe(expectedHash);
      expect(row.rankerVersion).toBe(CANDIDATE_SIMILAR_RANKER_VERSION);
      expect(row.score).toBeCloseTo(hits[index]?.score ?? Number.NaN, 5);
      // The audit trail names the QUERY: the reference person's token —
      // never their persons.id (capture stays PII-free by vocabulary).
      expect(row.context).toEqual({ queryPersonToken: reference.subjectToken });
      expect(row.provenance).toBe("observed");
      expect(row.organizationId).toBe(organizationId);
    });
  });

  it("defaults the surface to candidate-similar and the limit to 10", async () => {
    const { embed } = gradedEmbedder(REF_TEXT, { [dA]: 0.8 });
    const reference = await seedPerson(resumeDoc(REF_TEXT), embed);
    await seedPerson(resumeDoc(dA), embed);

    const hits = await similarCandidatesForViewer(
      t.db,
      { organizationId },
      { personId: reference.id, viewerToken: VIEWER },
    );

    expect(hits).toHaveLength(1);
    expect((await storedImpressions())[0]?.surface).toBe("candidate-similar");
  });

  it("a failing impressions write fails the whole call and persists nothing (exposure-or-fail)", async () => {
    const { embed } = gradedEmbedder(REF_TEXT, { [dA]: 0.8 });
    const reference = await seedPerson(resumeDoc(REF_TEXT), embed);
    await seedPerson(resumeDoc(dA), embed);

    await expect(
      similarCandidatesForViewer(
        t.db,
        { organizationId },
        { personId: reference.id, viewerToken: VIEWER },
        {
          recordImpressions: async () => {
            throw new Error("impressions unavailable");
          },
        },
      ),
    ).rejects.toThrow("impressions unavailable");
    expect(await storedImpressions()).toHaveLength(0);
  });

  it("an orthogonal corpus returns [] and logs nothing", async () => {
    const { embed } = gradedEmbedder(REF_TEXT, {});
    const reference = await seedPerson(resumeDoc(REF_TEXT), embed);
    await seedPerson(resumeDoc("Unrelated summary."), embed);

    const hits = await similarCandidatesForViewer(
      t.db,
      { organizationId },
      { personId: reference.id, viewerToken: VIEWER },
    );

    // The reference person is the only cosine-positive owner; dropping them
    // leaves nothing — and nothing is logged.
    expect(hits).toEqual([]);
    expect(await storedImpressions()).toHaveLength(0);
  });
});

describe("missing / erased / chunk-less reference person", () => {
  it("a chunk-less reference returns [] with zero logs, and matchDegradation reports index_pending", async () => {
    const { embed } = gradedEmbedder(REF_TEXT, {});
    const reference = await seedPerson(resumeDoc(REF_TEXT), embed, { index: false });
    await seedPerson(resumeDoc("Someone else's summary."), embed);

    const hits = await similarCandidatesForViewer(
      t.db,
      { organizationId },
      { personId: reference.id, viewerToken: VIEWER },
    );

    expect(hits).toEqual([]);
    expect(await storedImpressions()).toHaveLength(0);
    // The person→persons probe distinguishes "index not ready" for the
    // visible-but-unindexed reference person (source signal).
    const signal = await matchDegradation(t.db, { referencePersonId: reference.id });
    expect(signal).toEqual({ reason: "index_pending" });
  });

  it("a reference whose rows another embedder made reads as chunk-less: [] and zero logs", async () => {
    const near = "Very similar profile summary.";
    const { embed } = gradedEmbedder(REF_TEXT, { [near]: 0.9 });
    const reference = await seedPerson(resumeDoc(REF_TEXT), embed);
    await seedPerson(resumeDoc(near), embed);
    await t.db
      .update(chunksTable)
      .set({ embeddingModel: "embedder-before" })
      .where(and(eq(chunksTable.ownerType, "person"), eq(chunksTable.ownerId, reference.id)));

    const hits = await similarCandidatesForViewer(
      t.db,
      { organizationId },
      { personId: reference.id, viewerToken: VIEWER },
    );

    expect(hits).toEqual([]);
    expect(await storedImpressions()).toHaveLength(0);
  });

  it("the person→persons probe consults the RESUME corpus, never the job index (no wrong-corpus false positive)", async () => {
    const { embed } = gradedEmbedder(REF_TEXT, {});
    // An indexed reference in an indexed resume corpus, while the JOB index
    // is empty: a facet-filtered empty result must be a genuine no-match.
    const reference = await seedPerson(resumeDoc(REF_TEXT), embed);
    const signal = await matchDegradation(t.db, { referencePersonId: reference.id });
    expect(signal).toBeUndefined();
    // The person→jobs probe on the same database DOES report the pending
    // job index once a published-but-unindexed job exists — the contrast
    // that proves the direction split matters (the observed false positive).
    await t.db.insert(jobs).values({
      organizationId: organizationId,
      title: "Unindexed job",
      posting: {
        schemaVersion: JOB_POSTING_VERSION,
        title: "Unindexed job",
        description: "Description.",
        hiringOrganization: { name: "matchwire" },
      } as never,
      publishedAt: new Date(),
    });
    expect(await matchDegradation(t.db, { personId: reference.id })).toEqual({
      reason: "index_pending",
    });
  });

  it("an unknown reference person returns [] and logs nothing (an erased person leaves no new trace)", async () => {
    const { embed } = gradedEmbedder(REF_TEXT, {});
    await seedPerson(resumeDoc("Someone else's summary."), embed);

    const hits = await similarCandidatesForViewer(
      t.db,
      { organizationId },
      { personId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", viewerToken: VIEWER },
    );

    expect(hits).toEqual([]);
    expect(await storedImpressions()).toHaveLength(0);
  });
});
