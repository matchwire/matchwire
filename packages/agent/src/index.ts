/**
 * matchwire agent runtime — thin AI SDK seams with typed contracts. See
 * docs/decisions/0011.
 */
export { modelFor, modelIdFor } from "./model";
export {
  OCCUPATION_TERM_RESOLUTION_LIMIT,
  type ResolveOccupationsFn,
  type ResolveSkillTermsFn,
} from "./interpret-query-core";
export {
  interpretSearchQuery,
  interpretSearchQueryOutcome,
  type SearchQueryInterpretationOutcome,
} from "./interpret-search-query";
export {
  POSTING_EXCERPT_MAX_LENGTH,
  summarizeProfileForDraft,
} from "./draft-projection";
export {
  buildDraftInterestNoteInput,
  type DraftInterestNoteDeps,
  draftInterestNote,
} from "./draft-interest-note";
export {
  buildDraftProfileSummaryInput,
  type DraftProfileSummaryInput,
  draftProfileSummary,
} from "./draft-profile-summary";
export {
  type DeriveJobCriteriaDeps,
  deriveJobCriteria,
} from "./derive-job-criteria";
export {
  type JudgeJobFitDeps,
  judgeJobFit,
} from "./judge-job-fit";
export {
  buildDetectAskedProfileFactsInput,
  type DetectAskedProfileFactsDeps,
  type DetectAskedProfileFactsInput,
  detectAskedProfileFacts,
} from "./detect-asked-profile-facts";
export {
  buildDraftConversationReplyInput,
  type DraftConversationReplyInput,
  type DraftConversationReplyTextDeps,
  draftConversationReplyText,
} from "./draft-conversation-reply";
export {
  buildClassifyJobConditionInput,
  classifyJobCondition,
  classifyJobConditionOutcome,
} from "./classify-job-condition";
export {
  buildReadAvailabilityNoteInput,
  readAvailabilityNote,
  readAvailabilityNoteOutcome,
} from "./read-availability-note";
export {
  buildClassifyPrivateConditionInput,
  classifyPrivateCondition,
  classifyPrivateConditionOutcome,
  PROTECTED_CATEGORIES_SENTENCE,
} from "./classify-private-condition";
export {
  isNonTransientLlmFailure,
  type LlmFailureReason,
  llmFailureReason,
  providerFailureWord,
} from "./llm-failure";
export {
  STRUCTURED_OUTPUT_SEAMS,
  type StructuredOutputSeam,
} from "./structured-output-seams";
export {
  type ProposeBriefRevisionDeps,
  proposeBriefRevision,
  type RevisionEvidenceLine,
} from "./propose-brief-revision";
export {
  buildNormalizeOccupationsInput,
  NORMALIZE_OCCUPATIONS_MAX_ITEMS,
  type NormalizeOccupationsDeps,
  type NormalizeOccupationsInput,
  normalizeOccupations,
  OCCUPATION_TEXT_LANGS,
  type OccupationNormalization,
  type OccupationTextLang,
} from "./normalize-occupations";
