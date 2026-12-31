import type { TFunction } from "i18next";

/**
 * Client-safe labels for the unified excluded companies list
 * (ADR-0137), backed by the `settings` catalog.
 */

/** User-facing messages for the choke point's typed refusals. */
function candidateRefusalRefusalLabels(t: TFunction): Record<string, string> {
  return {
    person_not_found: t("settings:refusals.refusal.person_not_found"),
    refused_org_not_found: t("settings:refusals.refusal.refused_org_not_found"),
  };
}

export function candidateRefusalRefusalLabel(t: TFunction, reason: string): string {
  const typedRefusalLabel = candidateRefusalRefusalLabels(t)[reason];
  return typedRefusalLabel ?? t("settings:refusals.refusal.fallback", { reason });
}
