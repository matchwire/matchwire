import { z } from "zod";
import { supportedLocaleSchema } from "./person-settings";
import { organizationNameSchema } from "./org-membership";

/**
 * `createOrgSignupRequest`'s input gate (ADR-0120): the self-serve org
 * signup application. Email verification is the ONLY gate — the address
 * must be a real, reachable mailbox because the verification link goes
 * there and it becomes the founder's staff login identity. Deliberately
 * NO domain policy: free-mail providers, N organizations per domain, and
 * duplicate company names are all allowed (marketplace posture, PRD
 * org-self-serve-signup). Lowercased on the way in because every
 * `persons.email` / `staff_auth_users.email` write path normalizes.
 */
export const orgSignupRequestInputSchema = z.strictObject({
  // Bounded on this pre-auth surface (multi-MB strings must not reach the
  // ledger); the shared organizationNameSchema itself stays unbounded for
  // its authenticated rename caller.
  companyName: organizationNameSchema.pipe(z.string().max(200)),
  founderName: z.string().trim().min(1).max(200),
  email: z.string().trim().toLowerCase().pipe(z.email()),
  /** Locale the verification MAIL renders in (the completion page itself renders in the request locale). */
  locale: supportedLocaleSchema,
});
