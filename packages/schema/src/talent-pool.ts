import { z } from "zod";
import { writtenBy } from "./text-author";
import { isoDatetimeSchema } from "./iso-datetime";
import { locationPreferenceSchema } from "./location";
import { candidateEvaluationSchema } from "./evaluation";
import { disclosedIntentFieldsSchema } from "./interest";
import { desiredSalariesSchema } from "./salary-rows";

/**
 * An organization keeps plain pools, job-specific target lists and a watchlist
 * created on demand for candidates that staff save. Staff manage their own
 * pools (ADR-0141). Only add to the text vocabularies. Validate them here
 * instead of using database enums (ADR-0091).
 */

/**
 * The pool faces. `target` = anchored to a job (`job_id` NOT NULL — the table CHECK makes the pairing total),
 * `pool` = long-lived named list, `watchlist` = THE per-organization system saved/interested list (at most one, immutable
 * name). Additive-only.
 */
export const TALENT_POOL_KINDS = ["target", "pool", "watchlist"] as const;
export type TalentPoolKind = (typeof TALENT_POOL_KINDS)[number];
/** Validates a pool kind at the choke points — the only validator, no PG enum. */
export const talentPoolKindSchema = z
  .enum(TALENT_POOL_KINDS)
  .describe("Talent-pool face: target (job-anchored) | pool | watchlist.");

/**
 * How a membership row came to exist: `manual` (a human — direct add or the
 * ★ watchlist toggle) is the whole vocabulary today. The seat stays a
 * vocabulary rather than a constant because ADR-0141's re-entry bar keeps a
 * place for automation that organizes people the organization already met.
 * Additive-only.
 */
export const TALENT_POOL_MEMBER_SOURCES = ["manual"] as const;
export type TalentPoolMemberSource = (typeof TALENT_POOL_MEMBER_SOURCES)[number];
/** Validates a membership source at the choke points — the only validator, no PG enum. */
export const talentPoolMemberSourceSchema = z
  .enum(TALENT_POOL_MEMBER_SOURCES)
  .describe("Membership provenance: manual (a human's own add).");

/**
 * THE reserved watchlist name: `saveTalentPool` refuses it for non-watchlist
 * pools (the `duplicate_pool_name` posture), so ★ always has exactly one
 * destination and the lazy create can never collide with a user pool.
 */
export const WATCHLIST_POOL_NAME = "気になる";

/**
 * One pool with aggregates (`$id` …/talent-pool-entry/2 — major 2 dropped the
 * rule-presence boolean with the stored rule column, ADR-0141). Strict and
 * additive-only (ADR-0065).
 */
export const talentPoolEntrySchema = z
  .strictObject({
    id: z.uuid().describe("Pool ID for listing or changing membership."),
    kind: talentPoolKindSchema,
    name: writtenBy("company", z.string()).describe(
      "The pool's display name (unique per organization).",
    ),
    jobId: z
      .uuid()
      .nullable()
      .describe("Job ID for a target list, null for plain pools and the watchlist."),
    aggregates: z
      .strictObject({
        members: z.int().min(0).describe("Exact member count."),
        uncontacted: z
          .int()
          .min(0)
          .describe("Members with no chat about a job or agreed terms that the viewer can read."),
        evaluated: z.int().min(0).describe("Members whose evaluation has a grade."),
        unevaluated: z.int().min(0).describe("members - evaluated."),
      })
      .describe("Per-pool triage counts — members / uncontacted / evaluated / unevaluated."),
  })
  .describe("One talent pool with its triage aggregates.");

/**
 * One pool member (`$id` …/talent-pool-member-entry/3 — major 2 narrowed the
 * provenance enum to `manual`; major 3 replaced the card's single legacy
 * desired-salary range with the resolved per-currency `desiredSalaries`
 * rows) — the candidate card projection (no contact fields; intent only
 * while openToWork, ADR-0084) plus membership provenance, contact state, and
 * the evaluation (null = never evaluated). Strict and additive-only.
 */
export const talentPoolMemberEntrySchema = z
  .strictObject({
    personId: z
      .uuid()
      .describe("Candidate ID for viewing evaluations or managing pool membership."),
    personToken: z
      .uuid()
      .describe("Opaque candidate reference for this result. Keep it distinct from a person ID."),
    source: talentPoolMemberSourceSchema,
    addedAt: isoDatetimeSchema().describe("When the membership was created (ISO 8601, UTC)."),
    contacted: z
      .boolean()
      .describe(
        "True if the viewer can read any part of this candidate's chat with the company about a job or agreed terms.",
      ),
    card: z
      .strictObject({
        name: writtenBy("candidate", z.string()).describe(
          "Candidate's real name only while full disclosure is active, otherwise a stable anonymous name.",
        ),
        skills: z
          .array(writtenBy("candidate", z.string()))
          .describe("The profile's verbatim skill names."),
        desiredLocations: z
          .array(locationPreferenceSchema)
          .optional()
          .describe(
            "Desired locations (country and/or region codes) when the profile declares them.",
          ),
        desiredSalaries: desiredSalariesSchema
          .optional()
          .describe("Annual minimums by currency, absent if the candidate specified none."),
        intent: disclosedIntentFieldsSchema
          .optional()
          .describe("Present only when the person has enabled openToWork."),
      })
      .describe("Details shown on the card, without contact information."),
    evaluation: candidateEvaluationSchema
      .nullable()
      .describe("The organization-level evaluation; null when never evaluated."),
  })
  .describe("Pool member, card details and evaluation status.");

export type TalentPoolMemberEntryOutput = z.infer<typeof talentPoolMemberEntrySchema>;
