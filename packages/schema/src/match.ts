import { z } from "zod";
import { writtenBy } from "./text-author";
import { candidateProfileSchema } from "./candidate";
import { anonymousCandidateProfileSchema } from "./disclosure";
import { jobPostingSchema } from "./job";
import { STRING_SHORT_MAX_LENGTH } from "./string-limits";

/**
 * Match explainability (ADR-0072): the structured explanation the
 * engine computes from its own retrieval evidence at decision time. Two
 * forms, one shape:
 *
 * - the CAPTURE form ({@link matchExplanationCaptureSchema}) is PII-free by
 *   construction — section names, numeric weights, stage scores, version
 *   numbers; NO snippet field exists — and is what the engine writes into
 *   `impressions.context` (ADR-0064 append-only, erasure-safe);
 * - the DISPLAY form ({@link matchExplanationSchema}) adds the strongest
 *   snippet per section and travels only on the ephemeral `MatchProposal`,
 *   never into capture.
 *
 * `formatVersion` absorbs future shape growth without
 * migration; `MATCH_RANKER_VERSION` does not bump — explanation is a
 * read-out, not a ranking change.
 */

/** One matched section's summed RRF contribution — the capture (PII-free) entry. */
export const matchSectionWeightSchema = z.strictObject({
  section: writtenBy("matchwire", z.string().min(1)).describe(
    'Chunk section name (e.g. "skills", "description").',
  ),
  weight: z.number().positive().describe("Summed RRF contribution of this section's hits."),
});

/** The display entry: the capture entry plus the strongest evidence snippet. */
export const matchExplainedSectionSchema = matchSectionWeightSchema
  .extend({
    // Cut from the profile or the posting, whichever side the chunk belongs to.
    snippet: writtenBy("either", z.string().min(1)).describe(
      "The strongest-contributing chunk text in this section (display only, never captured).",
    ),
  })
  .describe("A matched section with its strongest evidence snippet.");

/**
 * Per-pair reciprocal evidence (format version 2): the two-sided quantities
 * behind the combined score. PII-free by construction — three normalized
 * scores and an evidence flag. `reverse` is the value the combine used: the
 * source owner's normalized score in the counterpart's OWN stored ranking
 * when that ranking holds the source (`windowed: true` — reverse evidence
 * existed), the deterministic floor when it does not (`windowed: false`) —
 * never `null` for a served pair. `null` survives only on explanations logged
 * before the precomputed serve (ADR-0072), where no reverse pass ran for the
 * owner.
 */
export const matchReciprocalSchema = z.strictObject({
  forward: z
    .number()
    .positive()
    .max(1)
    .describe("Normalized forward (source→counterpart) retrieval score in (0, 1]."),
  reverse: z
    .number()
    .positive()
    .max(1)
    .nullable()
    .describe(
      "Normalized score in the other party's ranking. Uses the minimum score if the source is outside that ranking. Null if no reverse score was calculated.",
    ),
  combined: z
    .number()
    .positive()
    .max(1)
    .describe(
      "Ranking score. The harmonic mean of forward and reverse, or forward alone if reverse is null.",
    ),
  windowed: z
    .boolean()
    .describe(
      "True if the source appeared in the other party's ranking. False if the minimum score was used.",
    ),
});
export type MatchReciprocal = z.infer<typeof matchReciprocalSchema>;

/**
 * Optional rerank-phase stage ids as stamped into the composed ranker
 * version (`+learned:<artifactId>` / `+fair:<policyId>` suffixes). The
 * segment payload is regex-locked so a stamped id can never smuggle
 * separator characters into the version grammar.
 */
export const MATCH_STAGE_ID_PATTERN = /^(learned|fair):[a-z0-9][a-z0-9.-]*$/;

/**
 * The deterministic counterfactual (CJEU C-203/22 style): the engine's own
 * RRF arithmetic — the score recomputed without the top section's
 * contribution, and whether that score would still clear the returned set's
 * lowest displayed score. Never a model's guess.
 */
export const matchCounterfactualSchema = z.strictObject({
  section: writtenBy("matchwire", z.string().min(1)).describe(
    "The top contributing section's name.",
  ),
  scoreWithout: z
    .number()
    .describe("Normalized score recomputed without the top section's RRF contribution."),
  wouldDisplay: z
    .boolean()
    .describe("Whether that score still clears the returned set's lowest displayed score."),
});

/**
 * The CAPTURE form of a match explanation — what the engine writes into
 * `impressions.context.explanation` on every returned proposal's row.
 * Strict and PII-free by construction: no snippet field exists, humans
 * appear nowhere, profile/job content is referenced only as version pins
 * (the pointer that makes snippets lawfully recomputable later).
 */
export const matchExplanationCaptureSchema = z
  .strictObject({
    formatVersion: z
      .union([z.literal(1), z.literal(2)])
      .describe(
        "Explanation format version. Version 2 can include two-sided scores and the stages used to rank matches.",
      ),
    retrievers: z
      .array(z.enum(["dense", "bm25"]))
      .min(1)
      .describe("Retrieval stages that produced the fused ranking."),
    rankingCount: z
      .int()
      .min(1)
      .describe("Number of fused rankings (the RRF normalization denominator input)."),
    fusedScore: z.number().positive().describe("The pre-normalization fused RRF score."),
    sections: z
      .array(matchSectionWeightSchema)
      .describe("Matched sections, strongest first (descending weight)."),
    profileVersion: z
      .int()
      .nullable()
      .describe("Profile version when the match was made, null if unavailable."),
    jobVersion: z
      .int()
      .nullable()
      .describe("Job version when the match was made, null if unavailable."),
    counterfactual: matchCounterfactualSchema
      .nullable()
      .describe(
        "Deterministic counterfactual over the top section; null when evidence has <2 sections.",
      ),
    reciprocal: matchReciprocalSchema
      .optional()
      .describe(
        "Two-sided scoring evidence (format version 2): forward, reverse, and " +
          "combined normalized scores plus window membership.",
      ),
    stages: z
      .array(writtenBy("matchwire", z.string().regex(MATCH_STAGE_ID_PATTERN)))
      .optional()
      .describe(
        "Optional ranking stages used, in order. Their IDs match the suffixes of the ranking version. Empty for the base ranking alone.",
      ),
  })
  .describe("PII-free match explanation capture (impressions.context payload).");
export type MatchExplanationCapture = z.infer<typeof matchExplanationCaptureSchema>;

/**
 * The DISPLAY form on `MatchProposal`: the capture form plus the strongest
 * snippet per section. Snippets are derived from resume / posting content
 * (PII) and therefore live only on the ephemeral proposal — project through
 * {@link matchExplanationToCapture} before any capture write.
 */
export const matchExplanationSchema = matchExplanationCaptureSchema
  .extend({
    sections: z
      .array(matchExplainedSectionSchema)
      .describe("Matched sections with snippets, strongest first (descending weight)."),
  })
  .describe("A match explanation as returned on a proposal (snippet-bearing display form).");
export type MatchExplanation = z.infer<typeof matchExplanationSchema>;

/**
 * Precomputed ranking rows (ADR-0072): the contracts of the
 * `match_rankings` storage layer. A stored row is derived MATERIAL the engine
 * rebuilds — so its evidence keeps only the strongest few sections and a
 * short excerpt each, and the row input is strict end to end. Both ceilings
 * below are ADR-0153 deviation-rule constants: neither is a string tier, so
 * each carries its own name and docblock.
 */

/** Most sections one stored ranking row keeps — the strongest, descending weight. */
export const MATCH_RANKING_SECTIONS_MAX = 5;

/** Longest stored evidence snippet, in characters: an excerpt of the chunk, never the chunk. */
export const MATCH_RANKING_SNIPPET_MAX_LENGTH = 160;

/** One stored section: the capture entry plus a BOUNDED evidence snippet. */
export const matchRankingSectionSchema = matchSectionWeightSchema
  .extend({
    snippet: z
      .string()
      .min(1)
      .max(MATCH_RANKING_SNIPPET_MAX_LENGTH)
      .describe(
        "The strongest-contributing chunk excerpt in this section, at most 160 characters.",
      ),
  })
  .describe("A matched section with its bounded evidence snippet, as stored on a ranking row.");

/** The `match_rankings.sections` payload: one to five stored sections, strongest first. */
export const matchRankingEvidenceSchema = z
  .strictObject({
    sections: z
      .array(matchRankingSectionSchema)
      .min(1)
      .max(MATCH_RANKING_SECTIONS_MAX)
      .describe("Matched sections with bounded snippets, strongest first (descending weight)."),
  })
  .describe("The stored evidence of one precomputed ranking row.");
export type MatchRankingEvidence = z.infer<typeof matchRankingEvidenceSchema>;

/**
 * One row of a source's forward ranking as handed to the storage writer.
 * The source (direction + id) travels beside the rows, so a row names only
 * its COUNTERPART; the organization is never an input — the writer resolves
 * it from the job inside the transaction. Field vocabulary and bounds are
 * those of {@link matchExplanationCaptureSchema} where the two overlap.
 */
export const matchRankingRowInputSchema = z
  .strictObject({
    counterpartId: z
      .uuid()
      .describe(
        "The counterpart's id: the job for a person's table, the person for a job's table.",
      ),
    rank: z.int().min(0).describe("0-based position in the source's forward ranking."),
    forwardScore: z
      .number()
      .positive()
      .max(1)
      .describe("Normalized forward retrieval score in (0, 1]."),
    fusedScore: z.number().positive().describe("The pre-normalization fused RRF score."),
    rankingCount: z
      .int()
      .min(1)
      .describe("Number of fused rankings (the RRF normalization denominator input)."),
    retrievers: z
      .array(z.enum(["dense", "bm25"]))
      .min(1)
      .describe("Retrieval stages that produced the fused ranking."),
    sections: matchRankingEvidenceSchema.shape.sections,
    profileVersion: z
      .int()
      .nullable()
      .describe("The person's profile_versions.version at computation; null when none exists."),
    jobVersion: z
      .int()
      .nullable()
      .describe("The job's job_versions.version at computation; null when none exists."),
    rankerVersion: z
      .string()
      .min(1)
      .max(STRING_SHORT_MAX_LENGTH)
      .describe("The ranker base segment the computation ran under."),
    computedAt: z.date().describe("When the ranking was computed."),
  })
  .describe("One precomputed ranking row, as handed to the match_rankings writer.");
export type MatchRankingRowInput = z.infer<typeof matchRankingRowInputSchema>;

/**
 * Project the display form to the capture form: strip every snippet, then
 * parse against the strict capture schema — the Zod gate on the write path
 * that makes the captured payload PII-free by construction.
 */
export function matchExplanationToCapture(explanation: MatchExplanation): MatchExplanationCapture {
  return matchExplanationCaptureSchema.parse({
    formatVersion: explanation.formatVersion,
    retrievers: explanation.retrievers,
    rankingCount: explanation.rankingCount,
    fusedScore: explanation.fusedScore,
    sections: explanation.sections.map(({ section, weight }) => ({ section, weight })),
    profileVersion: explanation.profileVersion,
    jobVersion: explanation.jobVersion,
    counterfactual: explanation.counterfactual,
    ...(explanation.reciprocal !== undefined && { reciprocal: explanation.reciprocal }),
    ...(explanation.stages !== undefined && { stages: explanation.stages }),
  });
}

/**
 * The in-band degradation notice on an EMPTY match/recommendation envelope
 * explains why `proposals: []` is a temporary condition rather than a
 * genuine no-match. It is an attribute of the (empty) ANSWER, never of a
 * proposal item — a genuine no-match simply omits the field, and it is never
 * an out-of-band `isError` refusal (an empty proposal set is a legitimate
 * answer). `reason` grows additively only; `message` is a stable, non-leaky
 * constant (no backend detail, ADR-0073).
 */
export const matchDegradationSchema = z
  .strictObject({
    reason: z
      .enum(["index_pending", "precompute_pending"])
      .describe(
        "Retry later. index_pending means the matching index is still being prepared. precompute_pending means the index is ready but the match ranking is not.",
      ),
    message: writtenBy("matchwire", z.string().min(1)).describe(
      "Stable, human-readable degradation notice — a fixed constant per tool, " +
        "never backend or organization detail.",
    ),
  })
  .describe(
    "Degradation notice attached to an empty match/recommendation result: " +
      "the emptiness is temporary (e.g. the matching index is not ready), not a no-match.",
  );

/**
 * The match proposal contract (ADR-0065): the shape the matching
 * engine returns and a candidate AI and a company AI exchange. Strict and
 * snapshot-guarded like every canonical contract; the `MatchProposal` type is
 * derived from this schema so the two can never drift.
 */
export const matchProposalSchema = z
  .strictObject({
    candidate: z
      .union([candidateProfileSchema, anonymousCandidateProfileSchema])
      .describe(
        "Candidates see their full profile. Companies see an anonymous profile without basics unless full disclosure is active.",
      ),
    job: jobPostingSchema.describe("The job side, as the canonical posting."),
    score: z
      .number()
      .min(0)
      .max(1)
      .describe(
        "0..1 confidence that this is a good mutual match: the engine's combined " +
          "two-sided score (harmonic mean of forward and reverse content evidence " +
          "for owners inside the reciprocal window).",
      ),
    // Quotes the strongest snippet, which is cut from the profile or the posting.
    rationale: writtenBy("either", z.string().min(1)).describe(
      "Deterministic explanation naming the top contributing evidence.",
    ),
    itemRef: writtenBy("matchwire", z.string().min(1))
      .optional()
      .describe(
        "Reference to the match. It is a job ID when matching jobs and an opaque candidate token when matching candidates.",
      ),
    explanation: matchExplanationSchema
      .optional()
      .describe(
        "Optional explanation of the match, including excerpts and weights for matching sections, stage scores, versions and how a change would affect the result.",
      ),
  })
  .describe("A match proposal exchanged between a candidate AI and a company AI.");

/** A match proposal exchanged between a candidate AI and a company AI. */
export type MatchProposal = z.infer<typeof matchProposalSchema>;
