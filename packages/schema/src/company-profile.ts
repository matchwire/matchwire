import { z } from "zod";
import { TRIMMED_NON_EMPTY_PATTERN } from "./candidate";
import { writtenBy } from "./text-author";
import { schemaVersionV2Schema } from "./version";

/**
 * Company profile — the canonical company profile contract.
 *
 * What lives here is ONLY what stays constant across every job posting the organization publishes: an intro (one
 * Markdown block), facts (one line each: label + value), and links (public URLs used by agents when speaking
 * about the company). The organization's legal title deliberately does NOT appear in this contract — the
 * `organizations` row stays its single source, and the posting's hiring-organization field keeps reading it through the
 * existing chokes.
 *
 * Structured narrative sections and per-job matter (what the work is, how selection proceeds) stay OUT because
 * they belong to the job posting's own description, never here.
 */

/**
 * Engineering validation ceiling for short text fields (label / value /
 * link label). Never surfaced as a "limit" in UI or error copy.
 * Exported so the employer-import length tables share the schema's own
 * constant instead of restating the number.
 */
export const COMPANY_SHORT_TEXT_MAX_LENGTH = 200;
const SHORT_TEXT_MAX = COMPANY_SHORT_TEXT_MAX_LENGTH;

/**
 * Engineering ceiling for the company intro — a deliberate ADR-0153
 * deviation above the LONG tier: the intro is a whole Markdown document,
 * the same rank as the job description. Exported so generation lanes
 * (rewrite) pin their output cap to the write boundary's.
 */
export const COMPANY_INTRO_MAX_LENGTH = 20_000;

/**
 * One company fact: a free label/value row and nothing else. The row carries
 * no provenance (D-156): where a fact came from is the import tray's
 * draft attribute, never the confirmed fact's — the candidate side's
 * certifications and awards have the same two-field shape.
 */
export const companyFactSchema = z
  .strictObject({
    label: writtenBy(
      "company",
      z.string().regex(TRIMMED_NON_EMPTY_PATTERN).max(SHORT_TEXT_MAX),
    ).describe("What this fact says. Enter a nonempty value after trimming spaces."),
    value: writtenBy(
      "company",
      z.string().regex(TRIMMED_NON_EMPTY_PATTERN).max(SHORT_TEXT_MAX),
    ).describe("The stated value, exactly as the company words it (trimmed, non-empty)."),
  })
  .describe("A company fact with a label and a value.");
export type CompanyFact = z.infer<typeof companyFactSchema>;

export const companyLinkSchema = z
  .strictObject({
    label: writtenBy(
      "company",
      z.string().regex(TRIMMED_NON_EMPTY_PATTERN).max(SHORT_TEXT_MAX),
    ).describe("Display label for the link (trimmed, non-empty)."),
    url: writtenBy("company", z.url()).describe(
      "Public URL where an agent can look the company up.",
    ),
  })
  .describe("One public company link: label + URL, in the order stated.");
export type CompanyLink = z.infer<typeof companyLinkSchema>;

/**
 * Canonical matchwire company profile (strict; unknown keys rejected).
 *
 * Stored one row per organization in `organization_profiles` and read/written
 * ONLY through the `@matchwire/db` chokes (`getCompanyProfile` /
 * `saveCompanyProfile`). The organization's legal title is deliberately
 * absent — `organizations` stays its single source.
 */
export const companyProfileSchema = z
  .strictObject({
    schemaVersion: schemaVersionV2Schema,
    intro: writtenBy(
      "company",
      z.string().regex(TRIMMED_NON_EMPTY_PATTERN).max(COMPANY_INTRO_MAX_LENGTH),
    )
      .optional()
      .describe(
        "Company intro: ONE Markdown block — facts and links alone do not convey what the " +
          "company is like. Read by candidates, in the About-the-company block of a published " +
          "posting, and by agents, as their material when speaking about the company. The " +
          "company page suggests section headings to authors, never a required structure.",
      ),
    facts: z
      .array(companyFactSchema)
      .min(1)
      // Engineering validation ceiling only — never UI copy.
      .max(50)
      .optional()
      .describe("Company facts in order, each with a label and value. Omit if empty."),
    links: z
      .array(companyLinkSchema)
      .min(1)
      // Engineering validation ceiling only — never UI copy.
      .max(20)
      .optional()
      .describe(
        "Company links: ordered public URLs. Present means non-empty — an " +
          "empty list is spelled by omitting the field (the nonempty-optional posture).",
      ),
  })
  .describe(
    "Company introduction, facts and links shared by all its postings. The legal name is separate. Use schemaVersion and omit unknown fields.",
  );
export type CompanyProfile = z.infer<typeof companyProfileSchema>;
