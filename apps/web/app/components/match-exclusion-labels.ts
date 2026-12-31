import type { MatchExclusionReason } from "@matchwire/db";
import type { TFunction } from "i18next";

/**
 * The closed reason list in display order — client-safe (the db constant
 * lives in a server-only package; a value import would drag node builtins
 * into the browser bundle). `satisfies` pins it to the choke's union, and
 * the labels record below compile-forces completeness: a reason added to
 * the choke cannot ship without a word AND a row here.
 */
export const MATCH_EXCLUSION_REASON_ORDER = [
  "active_candidacy_elsewhere",
  "closed_org_member",
  "declined",
  "self",
  "no_profile_material",
  "no_desired_locations",
  "job_rule_hit",
] as const satisfies readonly MatchExclusionReason[];

/**
 * The room-footer words for the engine's silent drops:
 * one neutral line per closed reason — counts stay `fg-faint` (§6), never a
 * semantic color, never a name. Display-only; the counts arrive from
 * `countMatchExclusions` and this module never judges.
 */
export function matchExclusionReasonLabels(t: TFunction): Record<MatchExclusionReason, string> {
  return {
    active_candidacy_elsewhere: t("jobs:room.exclusions.activeCandidacyElsewhere"),
    closed_org_member: t("jobs:room.exclusions.closedOrgMember"),
    declined: t("jobs:room.exclusions.declined"),
    self: t("jobs:room.exclusions.self"),
    no_profile_material: t("jobs:room.exclusions.noProfileMaterial"),
    no_desired_locations: t("jobs:room.exclusions.noDesiredLocations"),
    job_rule_hit: t("jobs:room.exclusions.jobRuleHit"),
  };
}
