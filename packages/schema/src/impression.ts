import { z } from "zod";
import { provenanceSchema } from "./capture";

/**
 * Boundary gate for `impressions` rows: what a writer supplies to
 * `recordImpressions` in `@matchwire/db` —
 * the single choke point that appends the exposure log. `organizationId` comes from
 * the `DisclosureContext`, `createdAt` from the database; everything here is
 * the locked capture format (append-only, PII-free — humans only as tokens).
 */
export const impressionInputSchema = z.strictObject({
  viewerToken: z.uuid().describe("The viewing person's subject_token (never persons.id)."),
  itemKind: z.enum(["person", "job"]).describe("What kind of item was shown."),
  itemRef: z
    .uuid()
    .describe("The shown job's id, or the shown person's subject_token (never persons.id)."),
  surface: z.string().min(1).describe('Where the item was shown (e.g. "match").'),
  rank: z.int().min(0).describe("0-based position in the returned list."),
  setHash: z.string().min(1).describe("Hash of the full ordered result set the item appeared in."),
  rankerVersion: z.string().min(1).describe("Identifier of the ranking pipeline that produced it."),
  score: z.number().optional().describe("The ranker's score for the item, if any."),
  context: z
    .record(z.string(), z.unknown())
    .optional()
    .describe("PII-free structured ranking context."),
  provenance: provenanceSchema,
  occurredAt: z.date().describe("When the exposure happened."),
});
export type ImpressionInput = z.infer<typeof impressionInputSchema>;
