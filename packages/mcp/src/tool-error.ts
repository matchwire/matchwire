import {
  AgreementRefusedError,
  AvailabilitySlotDateOrderError,
  AvailabilitySlotRefusedError,
  BriefRevisionRefusedError,
  CandidacyNotActiveError,
  CandidacyRefusedError,
  CandidateRefusalRefusedError,
  CompanyProfileRefusedError,
  ConfirmedSlotConflictError,
  DisclosurePolicyRefusedError,
  EmploymentConflictError,
  FrameConsultationNotFoundError,
  EvaluationRefusedError,
  EvaluationRequestRefusedError,
  IntentOpenToWorkConflictError,
  InterestPairNotMutualError,
  InterestRefusedError,
  InterviewNotDoneError,
  InterviewSlotCancelledError,
  InterviewSlotConfirmedError,
  InterviewSlotContactInvalidError,
  InterviewSlotDateOrderError,
  InterviewSlotDeclinedError,
  InterviewSlotInPastError,
  InterviewSlotNotConfirmedError,
  InterviewSlotNoteNotAllowedError,
  InterviewSlotNotFoundError,
  InterviewStartedError,
  InvalidCandidacyTransitionError,
  JobBriefProhibitedError,
  JobBriefRefusedError,
  JobExternalPublicationAuthorityError,
  JobExternalPublicationConflictError,
  JobExternalPublicationRefusedError,
  InvalidCursorError,
  InvalidInterviewSlotTransitionError,
  InvalidRequisitionTransitionError,
  JobPostingNotPublishableError,
  JobPostingRefusedError,
  JobPostingVersionConflictError,
  MaterialConsentRefusedError,
  MaterialRequestRefusedError,
  MessagingRefusedError,
  OccupationUnknownError,
  OrgBriefDefaultsProhibitedError,
  OrgBriefDefaultsRefusedError,
  PersonWebhookEndpointRefusedError,
  ProposalRequestRefusedError,
  ReplyAssistConsentRefusedError,
  ProfileSectionsInvalidError,
  ProfileVersionConflictError,
  ConversationEngagementNotFoundError,
  TalentPoolRefusedError,
  ThreadWorkstateRefusedError,
  UrlGuardError,
} from "@matchwire/db";
import { QueryEmbeddingUnavailableError } from "@matchwire/rag";
import type { ToolErrorPayload } from "./tool-error-envelope";

/**
 * The envelope itself — its closed code vocabulary, schema and reader — lives
 * in `./tool-error-envelope` (the package's zod-only subpath) and is
 * re-exported here, so a tool file takes the envelope and the mapping from one
 * module.
 * What stays in THIS file is the db-typed-error → envelope mapping,
 * {@link toolErrorPayloadFromDbError} — the single table (ADR-0073); tool
 * files call it in their catch arms and never duplicate the mapping.
 */
export {
  TOOL_ERROR_CODES,
  type ToolErrorCode,
  type ToolErrorEnvelope,
  type ToolErrorPayload,
  toolErrorEnvelopeOf,
  toolErrorEnvelopeSchema,
} from "./tool-error-envelope";

/**
 * The db-typed-error → envelope table: one place, called by
 * every tool-file catch arm — `new ToolRefusedError(text,
 * toolErrorPayloadFromDbError(error))`. The text is retained for internal
 * diagnostics only; the registry renders wire prose from the payload or an
 * explicit typed display override and never falls back to raw Error.message.
 * Returns `undefined` for an unknown error, which the wrapper's safety valve maps to plain
 * `code: "refused"` — so a new db error class degrades gracefully instead of
 * forcing a lockstep edit here.
 */
export function toolErrorPayloadFromDbError(error: unknown): ToolErrorPayload | undefined {
  if (error instanceof FrameConsultationNotFoundError) return { code: "not_found" };
  if (
    error instanceof JobPostingVersionConflictError ||
    error instanceof ProfileVersionConflictError
  ) {
    return {
      code: "version_conflict",
      details: { expectedVersion: error.expectedVersion, latestVersion: error.latestVersion },
    };
  }
  if (
    // The reason-carrying refusal classes: the discriminator passes through
    // verbatim (additive-only on the db side too).
    error instanceof CandidacyRefusedError ||
    error instanceof MessagingRefusedError ||
    error instanceof ThreadWorkstateRefusedError ||
    error instanceof TalentPoolRefusedError ||
    error instanceof EvaluationRefusedError ||
    error instanceof InterestRefusedError ||
    error instanceof CandidacyNotActiveError ||
    error instanceof InterviewNotDoneError ||
    // The start-time gate on cancelling a confirmed slot: the
    // slot is the caller's own, so the refusal is a state fact, not an oracle.
    error instanceof InterviewStartedError ||
    // A confirmed slot takes no response (D-139): the person's verb there is
    // the interview cancel — the slot is the caller's own, a state fact.
    error instanceof InterviewSlotConfirmedError ||
    // The person's cancel verb on a still-proposed slot (D-139): the
    // proposal is answered declined, never cancelled — a state fact.
    error instanceof InterviewSlotNotConfirmedError ||
    // Excluding a company from matching: both reasons
    // pass through verbatim — org identity is public (the directory lists
    // it), and the bound subject makes person_not_found a caller-state fact,
    // so neither is an oracle (the EvaluationRequestRefusedError posture).
    error instanceof CandidateRefusalRefusedError ||
    // The person-level disclosure-policy choke: `person_not_found`
    // is the one arm a persona-bound tool can reach (`not_self` needs
    // actor ≠ subject, which the binding rules out), and the bound subject
    // makes it a caller-state fact, not an oracle.
    error instanceof DisclosurePolicyRefusedError ||
    // The reply assistance consent choke: `stale_notice` answers the caller's
    // own input against a constant, and the bound subject makes
    // `person_not_found` a caller-state fact, so neither is an oracle.
    error instanceof ReplyAssistConsentRefusedError ||
    // The agreement seam (ADR-0229): the thread reasons are the messaging
    // seam's own words, `no_open_agreement` folds another person's record, an
    // answered one and a garbage id into one answer over the bound person —
    // a caller-state fact, not an oracle.
    error instanceof AgreementRefusedError ||
    // The proposal request seam (ADR-0231): `no_open_thread` folds a missing,
    // foreign and closed chat into one answer over the bound person — a
    // caller-state fact, not an oracle; `already_requested` is the screens'
    // own chip.
    error instanceof ProposalRequestRefusedError ||
    // The material consent choke: `material_not_found` folds
    // garbage, foreign, deleted and non-gate kinds into one answer over the
    // bound person's own shelf, so it is a caller-state fact, not an oracle.
    error instanceof MaterialConsentRefusedError ||
    // The company-profile choke's optimistic lock: `profile_moved`
    // is a `refused` reason rather than `version_conflict` because the
    // caller's `expectedVersion` is optional — the `defaults_moved` stance;
    // the versions ride `details` so the caller can re-read and re-apply.
    error instanceof CompanyProfileRefusedError
  ) {
    return {
      code: "refused",
      reason: error.reason,
      ...(error instanceof CandidacyNotActiveError ? { details: { state: error.state } } : {}),
      ...(error instanceof CompanyProfileRefusedError
        ? {
            details: { expectedVersion: error.expectedVersion, latestVersion: error.latestVersion },
          }
        : {}),
    };
  }
  if (error instanceof IntentOpenToWorkConflictError) {
    // The deprecated explicit openToWork input
    // contradicts the value derived from mobility. `details` carries the
    // caller's own inputs plus the derived value it must match.
    return {
      code: "refused",
      reason: "open_to_work_derived",
      details: {
        ...(error.mobility === undefined ? {} : { mobility: error.mobility }),
        openToWork: error.openToWork,
        derivedOpenToWork: error.derivedOpenToWork,
      },
    };
  }
  if (error instanceof InvalidCandidacyTransitionError) {
    return {
      code: "refused",
      reason: "invalid_candidacy_transition",
      details: { from: error.from, to: error.to },
    };
  }
  if (error instanceof InvalidRequisitionTransitionError) {
    return {
      code: "refused",
      reason: "invalid_requisition_transition",
      details: { from: error.from, to: error.to },
    };
  }
  if (error instanceof InvalidInterviewSlotTransitionError) {
    return {
      code: "refused",
      reason: "invalid_interview_slot_transition",
      details: { from: error.from, to: error.to },
    };
  }
  if (error instanceof ConfirmedSlotConflictError) {
    return {
      code: "refused",
      reason: "confirmed_slot_conflict",
      ...(error.confirmedSlotId === undefined
        ? {}
        : { details: { confirmedSlotId: error.confirmedSlotId } }),
    };
  }
  if (error instanceof InterviewSlotDeclinedError) {
    return { code: "refused", reason: "interview_slot_declined" };
  }
  if (error instanceof InterviewSlotCancelledError) {
    // A dead slot takes no response and is terminal for this slot;
    // re-read via get_selection and pick a live one.
    return { code: "refused", reason: "interview_slot_cancelled" };
  }
  if (error instanceof InterviewSlotNoteNotAllowedError) {
    // The words about the times that suit the person ride a declined
    // response only; the class's own slug is the interest note's twin, so
    // the wire slug names the slot.
    return { code: "refused", reason: "interview_slot_note_not_allowed" };
  }
  if (error instanceof EmploymentConflictError) {
    return { code: "refused", reason: "employment_conflict" };
  }
  if (error instanceof InterviewSlotDateOrderError) {
    return { code: "refused", reason: "interview_slot_date_order" };
  }
  if (error instanceof InterviewSlotInPastError) {
    // A start at or before now: the caller's own instant, so the refusal is
    // an input fact — pick a later start and retry.
    return { code: "refused", reason: "interview_slot_in_past" };
  }
  if (error instanceof InterviewSlotContactInvalidError) {
    return { code: "refused", reason: "interview_slot_contact_invalid" };
  }
  if (error instanceof OccupationUnknownError) {
    // The save chokes' row check (ADR-0237): an occupation number that names
    // no row refuses the whole save. `details.ids` lists the caller's own
    // numbers — take ids from search_occupations hits or from what a
    // { name } element returned.
    return { code: "refused", reason: "occupation_unknown", details: { ids: [...error.ids] } };
  }
  if (error instanceof ProfileSectionsInvalidError) {
    // The merged section document failed the canonical re-parse, which is a
    // caller bug. `save_conditions` keeps its historical `invalid_conditions`
    // reason at its own call site; this table's slug is the generic one.
    return { code: "refused", reason: "invalid_profile" };
  }
  if (error instanceof JobPostingNotPublishableError) {
    return {
      code: "refused",
      reason: "not_publishable",
      details: { unmetItems: error.unmetItems },
    };
  }
  if (error instanceof InvalidCursorError) {
    return { code: "refused", reason: "invalid_cursor" };
  }
  if (error instanceof EvaluationRequestRefusedError) {
    // request_not_found keeps the no-existence-oracle posture (not_found:
    // nonexistent, cross-organization, and not-visible are ONE shape); the domain
    // refusals pass their discriminator through as refused/<reason>, and
    // required_unanswered carries WHICH form indices were left blank so the
    // caller can fill exactly those and retry.
    if (error.reason === "request_not_found") return { code: "not_found" };
    return {
      code: "refused",
      reason: error.reason,
      ...(error.missingIndices !== undefined && {
        details: { missingIndices: [...error.missingIndices] },
      }),
    };
  }
  if (error instanceof MaterialRequestRefusedError) {
    // The four existence axes keep the no-existence-oracle posture
    // (not_found: nonexistent, cross-organization, foreign, and garbage ids
    // are ONE shape per axis), and the domain refusals pass their
    // discriminator through as refused/<reason>.
    const isExistenceAxisReason =
      error.reason === "job_not_found" ||
      error.reason === "person_not_found" ||
      error.reason === "request_not_found" ||
      error.reason === "material_not_found";
    if (isExistenceAxisReason) {
      return { code: "not_found" };
    }
    return { code: "refused", reason: error.reason };
  }
  if (error instanceof PersonWebhookEndpointRefusedError) {
    // The person-axis mirror: endpoint_not_found keeps the same
    // no-existence-oracle posture (nonexistent, another person's, and
    // garbage ids are ONE shape); duplicate_endpoint_url / empty_patch are
    // caller bugs passed through as refused/<reason>.
    return error.reason === "endpoint_not_found"
      ? { code: "not_found" }
      : { code: "refused", reason: error.reason };
  }
  if (error instanceof UrlGuardError) {
    // The SSRF guard's discriminator is safe and actionable (the caller's
    // own URL was refused): malformed_url / not_https / private_address.
    return { code: "refused", reason: "invalid_url", details: { urlGuard: error.reason } };
  }
  if (error instanceof InterviewSlotNotFoundError) {
    return { code: "not_found" };
  }
  if (error instanceof ConversationEngagementNotFoundError) {
    // The conversation lane's no-existence-oracle posture: no thread, cross-organization,
    // nonexistent, and garbage pairs are ONE not_found.
    return { code: "not_found" };
  }
  if (error instanceof InterestPairNotMutualError) {
    // The conversation-room scheduling refusals: the discriminator passes
    // through verbatim (pair_not_mutual / candidate_withdrawn).
    return { code: "refused", reason: error.reason };
  }
  if (error instanceof JobExternalPublicationConflictError) {
    // The external-publication permission has TWO version axes (ADR-0082):
    // the permission's own and the posting's. `axis` names which one moved,
    // so the agent re-reads the right record before retrying.
    return {
      code: "version_conflict",
      details: {
        axis: error.axis,
        expectedVersion: error.expectedVersion,
        latestVersion: error.latestVersion,
      },
    };
  }
  if (error instanceof JobExternalPublicationRefusedError) {
    // `job_not_found` folds nonexistent, cross-organization and
    // assignee-only-invisible into one answer (the choke's own posture); the
    // tools translate it into the read path's stable not_found before it
    // reaches here, so this arm carries only the four caller-state reasons.
    return error.reason === "job_not_found"
      ? { code: "not_found" }
      : { code: "refused", reason: error.reason };
  }
  if (error instanceof JobExternalPublicationAuthorityError) {
    // ONE opaque answer for every authority failure inside the write
    // transaction (revoked key, expired token, lost seat, missing scope):
    // the choke deliberately does not say which, and neither does this.
    return { code: "refused", reason: error.reason };
  }
  if (error instanceof JobPostingRefusedError) {
    // `job_closed` only ever fires on a job already visible to the
    // caller's organization (the guard runs after the row lock), so the
    // discriminator passes through as refused/<reason>.
    return { code: "refused", reason: error.reason };
  }
  if (error instanceof JobBriefProhibitedError) {
    // The save-time legal gate (ADR-0146): terminal for THIS document —
    // rewrite the flagged expressions and retry. `details.violations` is the
    // typed list verbatim; every value is the caller's own text, never a
    // counterparty's.
    return {
      code: "refused",
      reason: "prohibited_criteria",
      details: { violations: error.violations },
    };
  }
  if (error instanceof OrgBriefDefaultsProhibitedError) {
    // The same ADR-0146 gate over the organization's brief defaults: terminal
    // for THIS document; `details.violations` names the caller's own rows
    // (rowId + category + the matched expression), never another party's text.
    return {
      code: "refused",
      reason: "prohibited_criteria",
      details: { violations: error.violations },
    };
  }
  if (error instanceof OrgBriefDefaultsRefusedError) {
    // The org-defaults save choke's own reason (`defaults_moved`): a
    // caller-state fact about the caller's own organization's document —
    // re-read it and retry on top of the current version.
    return { code: "refused", reason: error.reason };
  }
  if (error instanceof BriefRevisionRefusedError) {
    // The brief-revision choke: job_not_found and proposal_not_found keep
    // the no-existence-oracle posture (nonexistent, another job's, another
    // organization's, already-decided and garbage ids are ONE not_found);
    // brief_moved and items_empty are caller-state facts on a proposal the
    // caller already read, passed through as refused/<reason>.
    return error.reason === "job_not_found" || error.reason === "proposal_not_found"
      ? { code: "not_found" }
      : { code: "refused", reason: error.reason };
  }
  if (error instanceof JobBriefRefusedError) {
    // job_not_found keeps the no-existence-oracle posture (not_found:
    // nonexistent, cross-organization, and garbage ids are ONE shape); job_closed
    // only fires on a job already visible to the caller's organization, so its
    // discriminator passes through as refused/<reason>.
    return error.reason === "job_not_found"
      ? { code: "not_found" }
      : { code: "refused", reason: error.reason };
  }
  if (error instanceof AvailabilitySlotRefusedError) {
    // Both reasons preserve the seam's no-existence-oracle posture:
    // nonexistent, cross-organization, and someone else's row are ONE not_found.
    return { code: "not_found" };
  }
  if (error instanceof AvailabilitySlotDateOrderError) {
    return { code: "refused", reason: "availability_slot_date_order" };
  }
  if (error instanceof QueryEmbeddingUnavailableError) {
    return { code: "unavailable" };
  }
  return undefined;
}
