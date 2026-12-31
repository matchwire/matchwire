/**
 * Every staff-side entrance of the web app — a route's loader, and each
 * branch of its action — placed in exactly one class of the staff-side
 * confidentiality axis (ADR-0149). The census
 * (`staff-web-entrance-classification.test.ts`) holds this table's key set
 * identical to the staff side of `STAFF_WEB_ROUTE_SIDES`, each row's loader
 * and action identical to what the module exports, and each action's branch
 * keys identical to what the dispatch reader reads, so a new route or a new
 * branch cannot ship unclassified. The classes are the employer MCP tools'
 * (`packages/mcp/src/testing/staff-entrance-classification.ts`).
 *
 * How a row is decided: a route whose path carries a job, or a record
 * hanging off one, is `reference` (or the invitation's, or the candidate
 * arm's `own`) in every row, a refusal included — the path was taken before
 * the branch was read. A loader that takes a job only sometimes (a filter in
 * the query) is `reference`. Elsewhere a branch that only refuses, and the
 * `*` arm, hold no job.
 *
 * This table says what each entrance is; it calls none of them.
 */

export type StaffWebClass =
  /** Takes a job, or a record hanging off one, by the path, the query or the form. */
  | "reference"
  /** A list, aggregate or page over the organization's jobs and their records. */
  | "set_read"
  /** The caller's own rows only; the candidate arm of a module both realms share. */
  | "own"
  /** Holds no job: the organization's settings, members and pools, sign-in, a refusal, a redirect. */
  | "no_job_axis"
  /**
   * An evaluation request is the act of disclosure itself, reached by its
   * own rule: a face a request's reference opens, and the caller's list of
   * the requests they sent or received.
   */
  | "explicit_invitation";

/**
 * One class for the entrance, or one per branch. An action's branch key is
 * `<field>=<value>` for each value the action compares a discriminant field
 * with, and `*` for a value that matches none.
 */
export type EntranceClasses = StaffWebClass | Record<string, StaffWebClass>;

export interface StaffWebEntrance {
  loader?: EntranceClasses;
  action?: EntranceClasses;
}

/** Path, query and form names that carry a job, or a record that hangs off one. */
export const JOB_REFERENCE_NAMES = [
  "job",
  "jobId",
  "jobIds",
  "sourceJobId",
  "matchedJobId",
  "candidacyId",
  "slotId",
  "cancelSlotId",
  "chooseSlotId",
  "respondSlotId",
  "declineSlotIds",
  "threadId",
  "agreementId",
  "proposalId",
  "itemIds",
  "requestId",
  "declineId",
  "rowId",
  "ref",
] as const;

/** Names that carry a person — never a job's record. */
export const PERSON_NAMES = ["personId", "personIds", "evaluatorPersonId"] as const;

/**
 * Id-shaped names that are neither: a pool, an invitation, a sign-in
 * provider and a connection are the organization's or the caller's; a
 * `sourceId` is a material or an import source, whose job, if it has one,
 * comes from the route.
 */
export const AXIS_FREE_ID_NAMES = [
  "poolId",
  "invitationId",
  "organizationId",
  "sourceId",
  "importSourceId",
  "knownNameId",
  "clientId",
  "entraTenantId",
  "id",
  "setupToken",
  "token",
] as const;

/**
 * Entrances that read a job-reference name and hold no `reference` or
 * `explicit_invitation` row: the names each reads, and why they are not a
 * job's there. An entry that lists no name is the candidate arm of a module
 * both realms share — every row of it is the caller's own, whatever the
 * module reads. Keyed `<route id> loader` or `<route id> action`.
 */
export const REFERENCE_NAMES_READ_ELSEWHERE: Record<string, { reads: string[]; why: string }> = {
  "routes/company-tell action": {
    reads: ["rowId"],
    why: "a row of the organization's own brief defaults",
  },
  "routes/decision-detail action": {
    reads: [],
    why: "the candidate arm: the person answers their own card",
  },
  "routes/decisions action": {
    reads: [],
    why: "the candidate arm: the person answers their own cards",
  },
  "routes/org-calendar action": {
    reads: ["slotId"],
    why: "the staff member's own availability slot",
  },
};

const REFERENCE: StaffWebClass = "reference";
const SET_READ: StaffWebClass = "set_read";
const OWN: StaffWebClass = "own";
const NO_JOB_AXIS: StaffWebClass = "no_job_axis";
const EXPLICIT_INVITATION: StaffWebClass = "explicit_invitation";

export const STAFF_WEB_ENTRANCES: Record<string, StaffWebEntrance> = {
  "routes/home": { loader: OWN },
  "routes/api-org-auth": { loader: NO_JOB_AXIS, action: NO_JOB_AXIS },
  "routes/org-signin": {
    loader: NO_JOB_AXIS,
    action: {
      "intent=backup-code": NO_JOB_AXIS,
      "intent=identify": NO_JOB_AXIS,
      "intent=totp": NO_JOB_AXIS,
      "*": NO_JOB_AXIS,
    },
  },
  "routes/org-signout": { loader: NO_JOB_AXIS, action: NO_JOB_AXIS },
  "routes/org-invite": { loader: NO_JOB_AXIS, action: NO_JOB_AXIS },
  "routes/org-invite-url": { action: NO_JOB_AXIS },
  "routes/org-signup": { loader: NO_JOB_AXIS, action: NO_JOB_AXIS },
  "routes/org-signup-verify": { loader: NO_JOB_AXIS, action: NO_JOB_AXIS },
  "routes/org-onboarding": {
    loader: OWN,
    action: {
      "intent=activate-2fa": OWN,
      "intent=change-password": OWN,
      "intent=enable-2fa": OWN,
      "intent=waive-2fa-requirement": NO_JOB_AXIS,
      "*": NO_JOB_AXIS,
    },
  },
  "routes/org-legal-notice": { loader: OWN, action: OWN },
  "routes/org-oauth-consent": {
    loader: NO_JOB_AXIS,
    action: {
      "_action=accept": NO_JOB_AXIS,
      "*": NO_JOB_AXIS,
    },
  },
  "routes/org-oauth-authorize": { loader: NO_JOB_AXIS },
  "routes/decisions": {
    loader: OWN,
    action: {
      "_action=decide": OWN,
      "_action=redraft": OWN,
      "_action=rewrite-field": OWN,
      "*": OWN,
    },
  },
  "routes/decision-detail": {
    loader: OWN,
    action: {
      "_action=fact-append": OWN,
      "_action=fact-later": OWN,
      "_action=fact-none": OWN,
      "_action=frame-dismiss": OWN,
      "_action=frame-interest": OWN,
      "_action=frame-revisit": OWN,
      "*": OWN,
    },
  },
  "routes/org-decisions": {
    loader: SET_READ,
    action: {
      "_action=decide": REFERENCE,
      "_action=redraft": NO_JOB_AXIS,
      "_action=rewrite-field": NO_JOB_AXIS,
      "*": NO_JOB_AXIS,
    },
  },
  "routes/org-decision-detail": {
    loader: {
      "kind=schedule": REFERENCE,
      "kind=reply": REFERENCE,
      "kind=advance": REFERENCE,
      "kind=evaluate": EXPLICIT_INVITATION,
      "kind=matched": REFERENCE,
    },
    action: {
      "_action=fact-append": REFERENCE,
      "_action=fact-later": REFERENCE,
      "_action=fact-none": REFERENCE,
      "_action=frame-dismiss": REFERENCE,
      "_action=frame-interest": REFERENCE,
      "_action=frame-revisit": REFERENCE,
      "*": REFERENCE,
    },
  },
  "layouts/staff-shell": { loader: SET_READ },
  "routes/candidate-detail": {
    loader: REFERENCE,
    action: {
      "_action=add-to-pool": NO_JOB_AXIS,
      "_action=file-material-request": REFERENCE,
      "_action=propose": REFERENCE,
      "_action=release-decline": REFERENCE,
      "_action=request-evaluation": REFERENCE,
      "_action=save-evaluation": NO_JOB_AXIS,
      "_action=star": NO_JOB_AXIS,
      "_action=unstar": NO_JOB_AXIS,
      "_action=verify-claim": NO_JOB_AXIS,
      "*": NO_JOB_AXIS,
    },
  },
  "routes/candidate-request-evaluation": { loader: NO_JOB_AXIS, action: NO_JOB_AXIS },
  "routes/pools": {
    loader: SET_READ,
    action: {
      "_action=create-pool": REFERENCE,
      "_action=delete-pool": NO_JOB_AXIS,
      "*": NO_JOB_AXIS,
    },
  },
  "routes/pool-detail": {
    loader: SET_READ,
    action: {
      "_action=evaluate-grade": NO_JOB_AXIS,
      "_action=remove-member": NO_JOB_AXIS,
      "_action=request-evaluation": REFERENCE,
      "_action=undo-remove-member": NO_JOB_AXIS,
      "*": NO_JOB_AXIS,
    },
  },
  "routes/messages": { loader: SET_READ },
  "routes/message-thread": {
    loader: REFERENCE,
    action: {
      "_action=assign": REFERENCE,
      "_action=cancel-slot": REFERENCE,
      "_action=confirm-slot": REFERENCE,
      "_action=end-agreed-terms": REFERENCE,
      "_action=end-job-selection": REFERENCE,
      "_action=propose": REFERENCE,
      "_action=propose-slot": REFERENCE,
      "_action=record-agreement": REFERENCE,
      "_action=record-verdict": REFERENCE,
      "_action=reply": REFERENCE,
      "_action=set-status": REFERENCE,
      "_action=unassign": REFERENCE,
      "*": REFERENCE,
    },
  },
  "routes/message-thread-window": { loader: REFERENCE, action: REFERENCE },
  "routes/report": {
    loader: REFERENCE,
    action: {
      "_action=ask-respond": REFERENCE,
      "*": NO_JOB_AXIS,
    },
  },
  "routes/evaluation-requests": {
    loader: EXPLICIT_INVITATION,
    action: {
      "_action=cancel": EXPLICIT_INVITATION,
      "*": NO_JOB_AXIS,
    },
  },
  "routes/evaluation-request-detail": {
    loader: EXPLICIT_INVITATION,
    action: {
      "_action=rewrite-field": EXPLICIT_INVITATION,
      "_action=save-evaluation": EXPLICIT_INVITATION,
      "*": EXPLICIT_INVITATION,
    },
  },
  "routes/evaluation-request-candidate": {
    loader: EXPLICIT_INVITATION,
    action: {
      "_action=request-resume": EXPLICIT_INVITATION,
      "*": EXPLICIT_INVITATION,
    },
  },
  "routes/evaluation-request-material-open": { loader: EXPLICIT_INVITATION },
  "routes/org-home": { loader: SET_READ },
  "routes/org-profile": {
    loader: NO_JOB_AXIS,
    action: {
      "intent=set-request-stage": NO_JOB_AXIS,
      "*": NO_JOB_AXIS,
    },
  },
  "routes/org-calendar": {
    loader: SET_READ,
    action: {
      "_action=add-slots": OWN,
      "_action=delete-slot": OWN,
      "_action=move-slot": OWN,
      "*": NO_JOB_AXIS,
    },
  },
  "routes/org-calendar-window": { loader: SET_READ, action: NO_JOB_AXIS },
  "routes/org-slot-fit": { loader: REFERENCE, action: NO_JOB_AXIS },
  "routes/org-availability": { loader: NO_JOB_AXIS, action: NO_JOB_AXIS },
  "routes/org-ready": { loader: NO_JOB_AXIS, action: OWN },
  "routes/org-members": {
    loader: NO_JOB_AXIS,
    action: {
      "intent=bulkInvite": NO_JOB_AXIS,
      "intent=changeRole": NO_JOB_AXIS,
      "intent=remove": NO_JOB_AXIS,
      "intent=replaceInvite": NO_JOB_AXIS,
      "intent=resendInvite": NO_JOB_AXIS,
      "intent=revokeInvite": NO_JOB_AXIS,
      "*": NO_JOB_AXIS,
    },
  },
  "routes/org-security": { loader: NO_JOB_AXIS, action: NO_JOB_AXIS },
  "routes/org-auth": {
    loader: NO_JOB_AXIS,
    action: {
      "intent=delete": NO_JOB_AXIS,
      "intent=register": NO_JOB_AXIS,
      "intent=set-2fa-policy": NO_JOB_AXIS,
      "*": NO_JOB_AXIS,
    },
  },
  "routes/org-sso": { loader: NO_JOB_AXIS, action: NO_JOB_AXIS },
  "routes/org-connections": { loader: NO_JOB_AXIS, action: NO_JOB_AXIS },
  "routes/org-connections-callback": { loader: NO_JOB_AXIS },
  "routes/company": {
    loader: NO_JOB_AXIS,
    action: {
      "intent=add-fact": NO_JOB_AXIS,
      "intent=add-known-name": NO_JOB_AXIS,
      "intent=add-link": NO_JOB_AXIS,
      "intent=apply-import-entries": NO_JOB_AXIS,
      "intent=delete-fact": NO_JOB_AXIS,
      "intent=delete-import-source": NO_JOB_AXIS,
      "intent=delete-link": NO_JOB_AXIS,
      "intent=dismiss-import-entries": NO_JOB_AXIS,
      "intent=register-imports": NO_JOB_AXIS,
      "intent=remove-known-name": NO_JOB_AXIS,
      "intent=rename": NO_JOB_AXIS,
      "intent=restore-fact": NO_JOB_AXIS,
      "intent=retry-import-source": NO_JOB_AXIS,
      "intent=rewrite-field": NO_JOB_AXIS,
      "intent=save-intro": NO_JOB_AXIS,
      "intent=update-fact": NO_JOB_AXIS,
      "*": NO_JOB_AXIS,
    },
  },
  "routes/company-tell": {
    loader: NO_JOB_AXIS,
    action: {
      "intent=add-row": NO_JOB_AXIS,
      "intent=delete-row": NO_JOB_AXIS,
      "intent=update-row": NO_JOB_AXIS,
      "*": NO_JOB_AXIS,
    },
  },
  "routes/jobs": { loader: SET_READ },
  "routes/job-new": {
    loader: SET_READ,
    action: {
      "_action=connector-search": NO_JOB_AXIS,
      "_action=duplicate-job": REFERENCE,
      "_action=register-imports": NO_JOB_AXIS,
      "intent=create": NO_JOB_AXIS,
      "intent=create-publish": NO_JOB_AXIS,
      "*": NO_JOB_AXIS,
    },
  },
  "routes/job-room": {
    loader: REFERENCE,
    action: {
      "intent=republish": REFERENCE,
      "*": REFERENCE,
    },
  },
  "routes/job-brief": {
    loader: REFERENCE,
    action: {
      "_action=add-job-condition": REFERENCE,
      "_action=adopt-org-defaults": REFERENCE,
      "_action=apply-brief-import": REFERENCE,
      "_action=approve-brief-revision": REFERENCE,
      "_action=connector-search": REFERENCE,
      "_action=delete-import-source": REFERENCE,
      "_action=delete-job-condition": REFERENCE,
      "_action=dismiss-brief-revision": REFERENCE,
      "_action=register-imports": REFERENCE,
      "_action=resolve-import-entries": REFERENCE,
      "_action=restore-job-condition": REFERENCE,
      "_action=retry-import-source": REFERENCE,
      "_action=rewrite-field": REFERENCE,
      "_action=toggle-job-condition": REFERENCE,
      "intent=discard-draft": REFERENCE,
      "intent=external-grant": REFERENCE,
      "intent=external-withdraw": REFERENCE,
      "intent=publish": REFERENCE,
      "intent=save": REFERENCE,
      "intent=unpublish": REFERENCE,
      "*": REFERENCE,
    },
  },
  "routes/job-public-preview": { loader: REFERENCE },
  "routes/job-tell": {
    loader: REFERENCE,
    action: {
      "_action=brief-guide": REFERENCE,
      "_action=rewrite-field": REFERENCE,
      "_action=save-org-override": REFERENCE,
      "*": REFERENCE,
    },
  },
  "routes/job-pipeline": { loader: REFERENCE },
  "routes/pipeline-candidacy": {
    loader: REFERENCE,
    action: {
      "_action=cancel-slot": REFERENCE,
      "_action=confirm-slot": REFERENCE,
      "_action=propose-slot": REFERENCE,
      "_action=record-verdict": REFERENCE,
      "_action=register-hire": REFERENCE,
      "_action=transition": REFERENCE,
      "*": REFERENCE,
    },
  },
  "routes/job-settings": {
    loader: REFERENCE,
    action: {
      "intent=evaluation-aspect-add": REFERENCE,
      "intent=evaluation-aspect-move": REFERENCE,
      "intent=evaluation-aspect-remove": REFERENCE,
      "intent=evaluation-aspect-restore": REFERENCE,
      "intent=evaluation-aspect-update": REFERENCE,
      "intent=requisition": REFERENCE,
      "*": REFERENCE,
    },
  },
  "routes/job-interest": { loader: REFERENCE, action: REFERENCE },
  "routes/api-locale": { loader: NO_JOB_AXIS, action: OWN },
  "routes/api-occupations": { loader: NO_JOB_AXIS, action: NO_JOB_AXIS },
  "routes/api-occupation-suggestions": { loader: NO_JOB_AXIS, action: NO_JOB_AXIS },
  "routes/api-skills": { loader: NO_JOB_AXIS, action: NO_JOB_AXIS },
  "routes/api-job-skills": { loader: NO_JOB_AXIS, action: NO_JOB_AXIS },
  "routes/api-companies": { loader: NO_JOB_AXIS, action: NO_JOB_AXIS },
  "routes/api-certifications": { loader: NO_JOB_AXIS, action: NO_JOB_AXIS },
  "routes/api-organizations": { loader: NO_JOB_AXIS, action: NO_JOB_AXIS },
  "routes/api-job-switcher": { loader: SET_READ, action: NO_JOB_AXIS },
  "routes/api-favicon": { loader: NO_JOB_AXIS, action: NO_JOB_AXIS },
  "routes/api-org-settings-security": {
    loader: OWN,
    action: {
      "intent=activate-2fa": OWN,
      "intent=change-password": OWN,
      "intent=delete-passkey": OWN,
      "intent=disable-2fa": OWN,
      "intent=enable-2fa": OWN,
      "intent=reissue-backup-codes": OWN,
      "*": NO_JOB_AXIS,
    },
  },
  "routes/api-org-settings-account": {
    loader: OWN,
    action: {
      "_action=delete-avatar": OWN,
      "_action=save-name": OWN,
      "_action=save-time-zone": OWN,
      "_action=upload-avatar": OWN,
      "*": NO_JOB_AXIS,
    },
  },
  "routes/api-org-settings-data": {
    loader: OWN,
    action: {
      "_action=erase": OWN,
      "_action=erase-person": OWN,
      "*": NO_JOB_AXIS,
    },
  },
  "routes/api-org-settings-notifications": {
    loader: OWN,
    action: {
      "_action=set": OWN,
      "_action=subscribe": OWN,
      "_action=unsubscribe": OWN,
      "*": NO_JOB_AXIS,
    },
  },
  "routes/api-org-settings-connections": {
    loader: OWN,
    action: {
      "_action=calendar-disconnect": OWN,
      "_action=connector-disconnect": NO_JOB_AXIS,
      "*": NO_JOB_AXIS,
    },
  },
  "routes/api-org-settings-ai": {
    loader: OWN,
    action: {
      "_action=revoke-oauth": OWN,
      "*": NO_JOB_AXIS,
    },
  },
  "routes/org-settings-connector-start": { loader: NO_JOB_AXIS, action: NO_JOB_AXIS },
  "routes/org-settings-connections-google-calendar-start": { loader: NO_JOB_AXIS, action: OWN },
  "routes/org-settings-connections-google-calendar-callback": { loader: OWN },
  "routes/api-org-availability-busy": { loader: OWN, action: NO_JOB_AXIS },
  "routes/well-known-oauth-authorization-server-org": { loader: NO_JOB_AXIS },
  "routes/interview-slot-ics": { loader: REFERENCE, action: REFERENCE },
  "routes/candidates-count": { loader: NO_JOB_AXIS },
  "routes/candidate-material-open": { loader: NO_JOB_AXIS },
  "routes/candidate-proposal-options": { loader: SET_READ },
  "routes/job-jsonld": { loader: REFERENCE },
  "routes/job-reference": { loader: REFERENCE },
};
