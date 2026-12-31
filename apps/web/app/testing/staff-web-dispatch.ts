/**
 * How the staff-side actions of the web app choose a branch, as far as the
 * dispatch reader (`route-dispatch.ts`) can follow it, and the named ledger
 * of the modules where it cannot. The census
 * (`staff-web-dispatch.test.ts`) holds each list identical to what the
 * reader reports, so a new way of branching arrives as a red test.
 */

/** The form fields whose value selects an action's branch. */
export const DISCRIMINANT_FIELDS = ["_action", "intent"] as const;

/**
 * Every other field a staff-side action compares with a string, by module:
 * a value inside a branch, never the choice of one. An action that starts
 * comparing a new field is red until the field is named here for its module
 * or becomes a discriminant above.
 */
export const COMPARED_VALUE_FIELDS: Record<string, string[]> = {
  "routes/api-locale.tsx": ["realm"],
  "routes/api-org-settings-security.tsx": ["passwordField"],
  "routes/api-org-settings-notifications.tsx": ["channel", "enabled"],
  "routes/candidate-detail.tsx": ["_panel", "kind", "state", "terms"],
  "routes/decisions.tsx": ["docStage", "interviewStage"],
  "routes/evaluation-request-detail.tsx": ["_panel", "grade"],
  "routes/evaluation-requests.tsx": ["_panel"],
  "routes/job-brief.tsx": ["_panel", "assigneeOnly", "enabled"],
  "routes/job-new.tsx": ["_panel", "assigneeOnly"],
  "routes/job-settings.tsx": ["required", "type"],
  "routes/job-tell.tsx": ["mode"],
  "routes/message-thread.tsx": ["terms"],
  "routes/org-auth.tsx": ["required", "type"],
  "routes/org-onboarding.tsx": ["_panel", "passwordField"],
  "routes/pool-detail.tsx": ["_panel", "grade"],
  "routes/pools.tsx": ["_panel"],
  "routes/report.tsx": ["response", "rule"],
};

export type UnreadDispatch =
  /**
   * The discriminant is also handed to the edition seam (`findRouteIntent`):
   * the core's values are read from the comparisons, the values an EE module
   * adds are not in this repository. `declaredNotCompared` are the names the
   * module reserves as its own without a comparison — the arm an unmatched
   * value falls to.
   */
  | { shape: "edition_seam"; declaredNotCompared: string[] }
  /**
   * One module registered under two ids, the arm chosen by the request's
   * path: which compared value belongs to which arm is not in the syntax.
   * `staffVocabulary` names the schema constant the staff arm's sub-dispatch
   * is built from.
   */
  | { shape: "two_arms"; ids: [string, string]; staffVocabulary: string };

/** Keyed by the module, relative to the app directory. */
export const UNREAD_DISPATCH: Record<string, UnreadDispatch> = {
  "routes/org-signin.tsx": { shape: "edition_seam", declaredNotCompared: ["password"] },
  "routes/org-auth.tsx": { shape: "edition_seam", declaredNotCompared: [] },
  "routes/org-members.tsx": { shape: "edition_seam", declaredNotCompared: [] },
  "routes/report.tsx": { shape: "edition_seam", declaredNotCompared: [] },
  "routes/decisions.tsx": {
    shape: "two_arms",
    ids: ["routes/decisions", "routes/org-decisions"],
    staffVocabulary: "EMPLOYER_DECIDE_KINDS",
  },
  "routes/decision-detail.tsx": {
    shape: "two_arms",
    ids: ["routes/decision-detail", "routes/org-decision-detail"],
    staffVocabulary: "employerDecisionKindSchema",
  },
};
