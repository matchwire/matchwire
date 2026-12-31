import { z } from "zod";
import { isoDatetimeSchema } from "./iso-datetime";
import { STRING_SHORT_MAX_LENGTH } from "./string-limits";

export const jobExternalPublicationModeSchema = z.enum(["market-only", "indexable"]);
export type JobExternalPublicationMode = z.infer<typeof jobExternalPublicationModeSchema>;

export const JOB_EXTERNAL_PUBLICATION_POLICY_VERSION = 1;
export const jobExternalPublicationPolicyVersionSchema = z.literal(
  JOB_EXTERNAL_PUBLICATION_POLICY_VERSION,
);
export type JobExternalPublicationPolicyVersion = z.infer<
  typeof jobExternalPublicationPolicyVersionSchema
>;

const POSTGRES_INTEGER_MAX = 2147483647;

export const jobExternalPublicationPermissionVersionSchema = z
  .number()
  .int()
  .min(0)
  .max(POSTGRES_INTEGER_MAX);
export const jobExternalPublicationPostingVersionSchema = z
  .number()
  .int()
  .min(1)
  .max(POSTGRES_INTEGER_MAX);

const jobIdSchema = z.uuid().max(STRING_SHORT_MAX_LENGTH);
const publicationInstantSchema = isoDatetimeSchema({ offset: true })
  .max(STRING_SHORT_MAX_LENGTH)
  .refine((value) => Number.isFinite(Date.parse(value)), "Must represent a finite instant");

// Zod strictObject strips an own __proto__ key; inspect the original keys first.
function publicationInput<Shape extends z.ZodRawShape>(shape: Shape) {
  const keys = new Set(Object.keys(shape));
  return z.preprocess((value, ctx) => {
    if (value !== null && typeof value === "object") {
      const unknownKeys = Object.keys(value).filter((key) => !keys.has(key));
      if (unknownKeys.length > 0) {
        ctx.addIssue({ code: "unrecognized_keys", keys: unknownKeys });
      }
    }
    return value;
  }, z.strictObject(shape));
}

/** Syntax only: authorization, expiry and date ordering belong to the server operation. */
export const grantJobExternalPublicationInputSchema = publicationInput({
  jobId: jobIdSchema,
  expectedPermissionVersion: jobExternalPublicationPermissionVersionSchema,
  expectedPostingVersion: jobExternalPublicationPostingVersionSchema,
  policyVersion: jobExternalPublicationPolicyVersionSchema,
  originalPublishedAt: publicationInstantSchema,
  validThrough: publicationInstantSchema,
});
export type GrantJobExternalPublicationInput = z.infer<
  typeof grantJobExternalPublicationInputSchema
>;

export const withdrawJobExternalPublicationInputSchema = publicationInput({
  jobId: jobIdSchema,
  expectedPermissionVersion: jobExternalPublicationPermissionVersionSchema,
});
export type WithdrawJobExternalPublicationInput = z.infer<
  typeof withdrawJobExternalPublicationInputSchema
>;

/**
 * The publication outbox's two event kinds: what a job's public URL IS
 * right now, never a state name — `updated` (the URL is public; deliver
 * its current content) or `removed` (it is not; ask for its removal). An
 * adapter maps either onto its one verb pair and re-reads the current face
 * before it acts, so the ledger is a hint and the truth is the read.
 */
export const jobPublicationEventKindSchema = z.enum(["updated", "removed"]);
export type JobPublicationEventKind = z.infer<typeof jobPublicationEventKindSchema>;

/**
 * The delivery receipts' vocabulary: what one destination was told about one
 * version of one job URL. A receipt records that a destination ACCEPTED a
 * notification — a request to fetch the URL again — and nothing a destination
 * does afterwards, so no value here names a place in anyone's search results.
 */
export const jobPublicationDeliveryDestinationSchema = z.enum(["google_indexing", "indexnow"]);
export type JobPublicationDeliveryDestination = z.infer<
  typeof jobPublicationDeliveryDestinationSchema
>;

/** What a notification says about the URL — the event kinds, decided from the current read. */
export type JobPublicationDeliveryNotification = JobPublicationEventKind;

/**
 * Where a receipt stands: `pending` (waiting for its next attempt), `accepted`
 * (the destination took the notification), `unneeded` (this version holds
 * nothing to tell this destination), `superseded` (a newer version arrived
 * before this one was accepted), `failed` (given up; an operator can requeue).
 */
export const jobPublicationDeliveryStatusSchema = z.enum([
  "pending",
  "accepted",
  "unneeded",
  "superseded",
  "failed",
]);
export type JobPublicationDeliveryStatus = z.infer<typeof jobPublicationDeliveryStatusSchema>;

/**
 * What the last attempt met: the destination's answer (`accepted`,
 * `accepted_key_pending` — taken while the destination still verifies the
 * sender's key —, `rate_limited`, `server_error`, `rejected`,
 * `unauthorized`), or the sender's own refusal before any call
 * (`page_unconfirmed` — the served page did not show the state to announce —,
 * `url_refused` — the URL is not this deployment's public job page).
 */
export const jobPublicationDeliveryOutcomeSchema = z.enum([
  "accepted",
  "accepted_key_pending",
  "rate_limited",
  "server_error",
  "rejected",
  "unauthorized",
  "page_unconfirmed",
  "url_refused",
]);
export type JobPublicationDeliveryOutcome = z.infer<typeof jobPublicationDeliveryOutcomeSchema>;
