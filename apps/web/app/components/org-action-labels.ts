import type { TFunction } from "i18next";

/** Closed machine reasons returned by the org server boundary. */
export type OrgActionErrorReason =
  | "already_member"
  | "duplicate_person_email"
  | "invalid_invitation"
  | "invalid_role"
  | "invitation_not_pending"
  | "invitation_pending"
  | "invitation_url_unavailable"
  | "last_admin"
  | "member_not_found"
  | "organization_name_required"
  | "staff_account_exists"
  | "staff_email_taken";

/** Render a machine reason only at the request-bound route boundary. */
export function orgActionErrorLabel(t: TFunction, reason: OrgActionErrorReason): string {
  const labels = {
    already_member: t("org:errors.alreadyMember"),
    duplicate_person_email: t("org:errors.duplicatePersonEmail"),
    invalid_invitation: t("org:errors.invalidInvitation"),
    invalid_role: t("org:errors.invalidRole"),
    invitation_not_pending: t("org:errors.invitationNotPending"),
    invitation_pending: t("org:errors.invitationPending"),
    invitation_url_unavailable: t("org:errors.invitationUrlUnavailable"),
    last_admin: t("org:errors.lastAdmin"),
    member_not_found: t("org:errors.memberNotFound"),
    organization_name_required: t("org:errors.organizationNameRequired"),
    staff_account_exists: t("org:errors.staffAccountExists"),
    staff_email_taken: t("org:errors.staffEmailTaken"),
  } satisfies Record<OrgActionErrorReason, string>;
  return labels[reason];
}
