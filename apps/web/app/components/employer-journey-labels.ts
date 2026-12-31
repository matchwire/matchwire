import { type EmployerDecisionKind, JOB_BOARD_GROUPS, type JobBoardGroup } from "@matchwire/schema";
import type { TFunction } from "i18next";

/**
 * Single source of truth for employer-journey display labels: the decision
 * kinds and three job-board groups. Home, decision lists/details, and job
 * boards render through this module. Values live in `staffDecisions`
 * (ADR-0099). Candidacy states remain in `candidacy-labels.ts`. The canonical
 * kind order lives in schema's `EMPLOYER_DECISION_KINDS`, not here.
 */

export function employerDecisionKindLabels(t: TFunction): Record<EmployerDecisionKind, string> {
  return {
    schedule: t("staffDecisions:kind.schedule"),
    reply: t("staffDecisions:kind.reply"),
    advance: t("staffDecisions:kind.advance"),
    evaluate: t("staffDecisions:kind.evaluate"),
    matched: t("staffDecisions:kind.matched"),
  } satisfies Record<EmployerDecisionKind, string>;
}

/**
 * Display order for the three job-board groups, directly referencing schema
 * `JOB_BOARD_GROUPS`. `classifyJobBoardGroup` owns classification; this module
 * owns only order and labels.
 */
export const JOB_BOARD_GROUP_ORDER = JOB_BOARD_GROUPS;

export function jobBoardGroupLabels(t: TFunction): Record<JobBoardGroup, string> {
  return {
    attention: t("staffDecisions:boardGroup.attention"),
    moving: t("staffDecisions:boardGroup.moving"),
    preparing: t("staffDecisions:boardGroup.preparing"),
  } satisfies Record<JobBoardGroup, string>;
}
