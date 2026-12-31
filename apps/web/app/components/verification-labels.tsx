import type { VerificationRefusalReason } from "@matchwire/db";
import type { ClaimTrustLabel, VerifiableClaim, VerificationMethod } from "@matchwire/schema";
import type { TFunction } from "i18next";

export function verificationClaimLabel(t: TFunction, claim: VerifiableClaim): string {
  switch (claim.section) {
    case "work":
      return t("candidates:verificationClaim.work", {
        position: claim.position,
        employer: claim.employer,
      });
    case "education":
      return t("candidates:verificationClaim.education", { institution: claim.value });
    case "skills":
      return t("candidates:verificationClaim.skills", { name: claim.value });
    case "certificates":
      return t("candidates:verificationClaim.certificates", { name: claim.value });
    case "languages":
      return t("candidates:verificationClaim.languages", { language: claim.value });
    case "awards":
      return t("candidates:verificationClaim.awards", { title: claim.value });
    case "currentSalary":
      return t("candidates:verificationClaim.currentSalary");
  }
}

/**
 * Derived trust-label vocabulary. Verified states use localized labels.
 * Provenance keeps established behavior: `self_reported` is localized while
 * `observed` and `inferred` remain literal provenance codes. Japanese values
 * live in the `candidates` catalog.
 */
export function trustLabels(t: TFunction): Record<ClaimTrustLabel, string> {
  return {
    verified: t("candidates:trust.verified"),
    disputed: t("candidates:trust.disputed"),
    expired: t("candidates:trust.expired"),
    self_reported: t("candidates:trust.self_reported"),
    observed: "observed",
    inferred: "inferred",
  } satisfies Record<ClaimTrustLabel, string>;
}

export function verificationMethodLabels(t: TFunction): Record<VerificationMethod, string> {
  return {
    issuer_authoritative: t("candidates:verificationMethod.issuer_authoritative"),
    vc_reference: t("candidates:verificationMethod.vc_reference"),
    document_review: t("candidates:verificationMethod.document_review"),
  } satisfies Record<VerificationMethod, string>;
}

/** Map typed choke-point refusals to user-facing form errors. */
export function verificationRefusalLabel(t: TFunction, reason: VerificationRefusalReason): string {
  const labels = {
    person_not_found: t("candidates:verificationRefusal.person_not_found"),
    self_verification: t("candidates:verificationRefusal.self_verification"),
    not_org_member: t("candidates:verificationRefusal.not_org_member"),
    claim_not_found: t("candidates:verificationRefusal.claim_not_found"),
  } satisfies Record<VerificationRefusalReason, string>;
  return labels[reason];
}
