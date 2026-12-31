import { candidateProfileSchema, jobPostingSchema } from "@matchwire/schema";
import { z } from "zod";
import casesJson from "./cases.json";
import corpusJson from "./corpus.json";

/**
 * A committed corpus of canonical
 * candidate profiles / job postings plus golden cases naming which
 * counterparts are relevant for each query. The single source of truth for
 * the retrieval-quality regression gate — Zod-validated ON IMPORT: a drifted fixture
 * fails loudly here, never as a silent mis-scored eval.
 *
 * A `GoldenRetrievalCase` is ref-based: refs resolve to real DB ids only after the corpus
 * is seeded.
 *
 * CORPUS DESIGN PRINCIPLE (determinism): every RELEVANT counterpart must
 * share vocabulary with EVERY section of its query document (label, summary,
 * work, skills — cross-language pairs share Latin skill tokens). A relevant
 * doc with cosine exactly 0 against some query chunk lands in that ranking's
 * zero-similarity tail, where order falls back to the per-run random chunk
 * UUID — a real, observed flake source (the p-security case wobbled NDCG
 * 0.63↔0.50 before this rule). Non-zero graded similarities everywhere keep
 * every relevant doc's rank a pure function of the committed text. Verify
 * any corpus edit by running `pnpm golden:update` several times and checking
 * `baseline.json` stays byte-identical.
 */

const refSchema = z
  .string()
  .regex(/^[pj]-[a-z0-9-]+$/, "refs are stable slugs: p-<slug> (person) / j-<slug> (job)");

export const goldenCorpusSchema = z.strictObject({
  persons: z
    .array(
      z.strictObject({
        ref: refSchema.startsWith("p-"),
        /** Canonical strict contract (ADR-0065) — the corpus must seed as-is. */
        profile: candidateProfileSchema,
      }),
    )
    .min(1),
  jobs: z
    .array(
      z.strictObject({
        ref: refSchema.startsWith("j-"),
        posting: jobPostingSchema,
      }),
    )
    .min(1),
});
export type GoldenCorpus = z.infer<typeof goldenCorpusSchema>;

export const goldenRetrievalCaseSchema = z.strictObject({
  /** Stable id for the case (baseline ledger key). */
  id: z.string().min(1),
  /**
   * Compare `person->persons` through `similarCandidatesForViewer` against its own
   * baseline. The other directions use the matching engine.
   */
  direction: z.enum(["person->jobs", "job->persons", "person->persons"]),
  /** Corpus ref of the query owner (a job for job->persons, a person otherwise). */
  queryRef: refSchema,
  /** Corpus refs of the ground-truth counterparts (jobs for person->jobs, persons otherwise). */
  relevantRefs: z.array(refSchema).min(1).max(3),
});
export type GoldenRetrievalCase = z.infer<typeof goldenRetrievalCaseSchema>;

/**
 * Referential integrity across the two fixture files — schema-valid but
 * dangling refs would silently score zeros, so they fail the load instead.
 */
export function assertGoldenDatasetIntegrity(
  corpus: GoldenCorpus,
  cases: GoldenRetrievalCase[],
): void {
  const personRefs = new Set(corpus.persons.map((entry) => entry.ref));
  const jobRefs = new Set(corpus.jobs.map((entry) => entry.ref));
  if (personRefs.size !== corpus.persons.length || jobRefs.size !== corpus.jobs.length) {
    throw new Error("golden corpus refs must be unique");
  }
  const caseIds = new Set(cases.map((entry) => entry.id));
  if (caseIds.size !== cases.length) {
    throw new Error("golden case ids must be unique");
  }
  for (const goldenCase of cases) {
    const [queryPool, counterpartPool, counterpartSide] =
      goldenCase.direction === "person->jobs"
        ? [personRefs, jobRefs, "job"]
        : goldenCase.direction === "job->persons"
          ? [jobRefs, personRefs, "person"]
          : [personRefs, personRefs, "person"];
    if (!queryPool.has(goldenCase.queryRef)) {
      throw new Error(`case ${goldenCase.id} queryRef ${goldenCase.queryRef} not in corpus`);
    }
    for (const ref of goldenCase.relevantRefs) {
      if (!counterpartPool.has(ref)) {
        throw new Error(
          `case ${goldenCase.id} relevantRef ${ref} is not a corpus ${counterpartSide}`,
        );
      }
      // The similarity seam NEVER returns the reference person, so a
      // self-relevant case would silently score an unreachable zero.
      if (goldenCase.direction === "person->persons" && ref === goldenCase.queryRef) {
        throw new Error(`case ${goldenCase.id} lists its own queryRef as relevant`);
      }
    }
  }
}

export const goldenCorpus: GoldenCorpus = goldenCorpusSchema.parse(corpusJson);
export const goldenRetrievalCases: GoldenRetrievalCase[] = z
  .array(goldenRetrievalCaseSchema)
  .parse(casesJson);
assertGoldenDatasetIntegrity(goldenCorpus, goldenRetrievalCases);
