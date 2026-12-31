import { z } from "zod";

/**
 * Org membership role vocabulary (ADR-0091). The flat role model of
 * the open core: `admin` manages the organization (profile and members),
 * `member` belongs to the team, and `evaluator` is the limited-permission
 * evaluation role: route-level gating keeps them on the evaluation-request
 * surface only.
 *
 * A PLAIN ENUM with additive-only growth (the `MOBILITY_LEVELS` regime):
 * the DB stores the role as `text` and this Zod enum at the choke points is
 * the only validator — no PG enum type, so new values never need a
 * migration. Fine-grained/custom RBAC, groups, and the EE side's sign-in
 * policy and directory intake are out of the core's scope — organization-IdP
 * login (OIDC and SAML) is core and its JIT provisioning grants plain
 * `member` — the core never grows a rich model.
 */

/** The Stage1 roles. Additive-only — never remove or rename a value. */
export const ORG_MEMBER_ROLES = ["admin", "member", "evaluator"] as const;

export const orgMemberRoleSchema = z
  .enum(ORG_MEMBER_ROLES)
  .describe(
    'Org membership role: "admin" (manages org profile and members), ' +
      '"member" (belongs to the team), or "evaluator" (limited-permission evaluation seat — ' +
      "sees the evaluation-request surface only). Additive-only vocabulary.",
  );
export type OrgMemberRole = z.infer<typeof orgMemberRoleSchema>;

/** Non-empty trimmed organization display name (`renameOrganization`'s gate). */
export const organizationNameSchema = z
  .string()
  .trim()
  .min(1)
  .describe("Organization display name — non-empty after trimming.");

/**
 * `addOrgMember`'s input gate. Email identifies the person globally (one
 * person row per human, service-wide); adding a member by email IS the
 * Stage1 invite. Lowercased on the way in because every
 * `persons.email` write path normalizes, so the global find and the
 * `persons_email_unique` constraint are effectively case-insensitive.
 */
export const addOrgMemberInputSchema = z.strictObject({
  email: z.string().trim().toLowerCase().min(1),
  name: z.string().trim().min(1),
  role: orgMemberRoleSchema,
});

/**
 * Staff email shape shared by the invitation gate and the EE side's intake:
 * trimmed and lowercased (every `persons.email` write path normalizes) and
 * RFC-shaped — it becomes the staff account's login identity.
 */
export const staffEmailSchema = z.string().trim().toLowerCase().pipe(z.email());

/**
 * `createStaffInvitation`'s input gate (ADR-0098): the staff auth
 * realm is invite-only, and the invitation email must be a real address —
 * it becomes the staff account's login identity on acceptance.
 */
export const createStaffInvitationInputSchema = z.strictObject({
  email: staffEmailSchema,
  role: orgMemberRoleSchema,
  invitedByPersonId: z.uuid(),
});
