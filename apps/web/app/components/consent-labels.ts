import type { ConsentEventKind, VisibilityLevel } from "@matchwire/schema";
import type { TFunction } from "i18next";

/**
 * Client-safe labels for visibility settings. Render paths cannot import
 * server modules. Record maps make vocabulary growth without a label fail the
 * build. Values live in the `consent` catalog and builders receive `t`.
 */

/** The ordered visibility levels, deny-by-default rendered explicitly. */
export function visibilityLevelLabels(t: TFunction): Record<VisibilityLevel, string> {
  return {
    none: t("consent:visibility.none"),
    anonymous: t("consent:visibility.anonymous"),
    full: t("consent:visibility.full"),
  } satisfies Record<VisibilityLevel, string>;
}

/** Consent history verbs — the bare-verb shape an anonymous grant and the person's own withdrawal keep. */
export function consentVerbLabels(t: TFunction): Record<ConsentEventKind, string> {
  return {
    granted: t("consent:verb.granted"),
    withdrawn: t("consent:verb.withdrawn"),
  } satisfies Record<ConsentEventKind, string>;
}

/** User-facing messages for the choke point's typed refusals. */
function consentRefusalLabels(t: TFunction): Record<string, string> {
  return {
    not_self: t("consent:refusal.not_self"),
    person_not_found: t("consent:refusal.person_not_found"),
    grantee_not_found: t("consent:refusal.grantee_not_found"),
  };
}

export function consentRefusalLabel(t: TFunction, reason: string): string {
  return consentRefusalLabels(t)[reason] ?? t("consent:refusal.fallback", { reason });
}
