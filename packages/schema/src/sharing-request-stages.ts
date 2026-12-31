import { z } from "zod";
import { materialMilestoneSchema, type MaterialMilestone } from "./material-disclosure";
import type { MaterialRequestSubjectKind } from "./material-request";

/**
 * The stages an organization can choose for its sharing requests (ADR-0163).
 * An organization holds one stage for the person's name and one for contact
 * details. At that stage of a selection matchwire files a sharing request for
 * the item when the person has not shared it yet. The setting only asks: it
 * opens nothing, and no posting, selection step or eligibility rule reads it.
 * `null` leaves the item to its fixed request (the name at the offer, contact
 * details at a confirmed interview).
 */

/** The stages for the name: every selection milestone. */
export const NAME_REQUEST_STAGES = [
  ...materialMilestoneSchema.options,
] as const satisfies readonly MaterialMilestone[];
export const nameRequestStageSchema = z
  .enum(NAME_REQUEST_STAGES)
  .describe(
    'Stage at which the organization asks a candidate for the name: "match", "scheduling" or "interview_passed".',
  );
export type NameRequestStage = z.infer<typeof nameRequestStageSchema>;

/**
 * The stages for contact details. A confirmed interview comes before a passed
 * interview, so a later stage would never ask before the fixed request does.
 */
export const CONTACT_REQUEST_STAGES = [
  "match",
  "scheduling",
] as const satisfies readonly MaterialMilestone[];
export const contactRequestStageSchema = z
  .enum(CONTACT_REQUEST_STAGES)
  .describe(
    'Stage at which the organization asks a candidate for contact details: "match" or "scheduling". One stage covers the email address and the phone number.',
  );
export type ContactRequestStage = z.infer<typeof contactRequestStageSchema>;

/** The two stages as an organization stores them. */
export const sharingRequestStagesSchema = z
  .strictObject({
    nameStage: nameRequestStageSchema
      .nullable()
      .describe("The stage for the name; null asks for it only at the offer."),
    contactStage: contactRequestStageSchema
      .nullable()
      .describe(
        "The stage for contact details; null asks for them only when an interview is confirmed.",
      ),
  })
  .describe("An organization's stages for its sharing requests.");
export type SharingRequestStages = z.infer<typeof sharingRequestStagesSchema>;

/** A change to the setting: a key left out keeps its stored stage. */
export const setSharingRequestStagesInputSchema = sharingRequestStagesSchema
  .partial()
  .describe("A change to an organization's stages for its sharing requests.");
export type SetSharingRequestStagesInput = z.infer<typeof setSharingRequestStagesInputSchema>;

/** The stage an organization's setting gives a requested item; null when it set none. */
export function sharingRequestStageFor(
  stages: SharingRequestStages,
  kind: MaterialRequestSubjectKind,
): MaterialMilestone | null {
  return kind === "identity" ? stages.nameStage : stages.contactStage;
}
