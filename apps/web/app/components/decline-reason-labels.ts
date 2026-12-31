import type { MatchDeclineKind } from "@matchwire/schema";
import type { TFunction } from "i18next";

/**
 * The decline kind words — one static `t()` call per closed kind so
 * the catalog extractor sees every key, and the `Record` return
 * compile-forces a word for any future kind. Shared by the acceptance
 * fields (the three reasoned kinds), the room rail's state face and the
 * re-entry annotation (every kind, the matched candidate's reason-less pass
 * included).
 */
export function declineReasonKindLabels(t: TFunction): Record<MatchDeclineKind, string> {
  return {
    company_unfit: t("staffDecisions:declineReason.kinds.company_unfit"),
    requirements_unmet: t("staffDecisions:declineReason.kinds.requirements_unmet"),
    timing_not_now: t("staffDecisions:declineReason.kinds.timing_not_now"),
    match_passed: t("staffDecisions:declineReason.kinds.match_passed"),
  };
}
