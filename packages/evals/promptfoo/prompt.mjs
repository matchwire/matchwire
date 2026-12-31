// Promptfoo prompt function. Keeps each prompt's single source of truth in
// @matchwire/prompts (build the workspace first: `pnpm build`). One function
// serves all lanes: `vars.task` selects the prompt, so the gate never drifts
// from the shipped prompt and eval:ci stays a single config. Every lane maps
// to a prompt production code calls. An unknown task throws instead of
// falling through to a default — a
// re-introduced orphan lane must be a loud error, not a quiet default.
import {
  briefGuidePrompt,
  classifyJobConditionPrompt,
  classifyPrivateConditionPrompt,
  deriveJobCriteriaPrompt,
  detectAskedProfileFactsPrompt,
  draftInterestNotePrompt,
  draftProfileSummaryPrompt,
  draftConversationReplyPrompt,
  extractCompanyImportPrompt,
  extractImportFragmentPrompt,
  extractJobImportPrompt,
  interpretSearchQueryPrompt,
  judgeJobFitPrompt,
  normalizeOccupationsPrompt,
  proposeBriefRevisionPrompt,
  readAvailabilityNotePrompt,
  renderNormalizeOccupationItems,
  rewritePrompt,
} from "@matchwire/prompts";
import { PROTECTED_CATEGORIES_SENTENCE } from "@matchwire/agent";
import {
  BASICS_SUMMARY_MAX_LENGTH,
  RESUME_ENTRY_TEXT_MAX_LENGTH,
  STRING_MEDIUM_MAX_LENGTH,
  STRING_SHORT_MAX_LENGTH,
} from "@matchwire/schema";

export default ({ vars }) => {
  if (vars.task === "rewrite") {
    // The instructed arm rides the same lane; `vars.kind` selects it.
    if (vars.kind === "instructed") {
      return rewritePrompt({
        kind: "instructed",
        text: vars.text,
        instruction: vars.instruction,
        fieldContext: vars.fieldContext,
      });
    }
    return rewritePrompt({ kind: "beautify", text: vars.text, fieldContext: vars.fieldContext });
  }
  if (vars.task === "interpret_search_query") {
    return interpretSearchQueryPrompt({ query: vars.query, locale: vars.locale });
  }
  if (vars.task === "draft_interest_note") {
    return draftInterestNotePrompt({
      jobTitle: vars.jobTitle,
      orgName: vars.orgName,
      postingExcerpt: vars.postingExcerpt,
      profileSummary: vars.profileSummary,
      locale: vars.locale,
      instruction: vars.instruction,
    });
  }
  if (vars.task === "draft_profile_summary") {
    return draftProfileSummaryPrompt({
      rawSummary: vars.rawSummary,
      profileFacts: vars.profileFacts,
    });
  }
  if (vars.task === "draft_conversation_reply") {
    // Promptfoo vars are strings: the window and the topic ride as JSON.
    return draftConversationReplyPrompt({
      messages: JSON.parse(vars.messages),
      topic: JSON.parse(vars.topic),
      orgName: vars.orgName,
      profileSummary: vars.profileSummary,
      locale: vars.locale,
    });
  }
  if (vars.task === "detect_asked_profile_facts") {
    // Promptfoo vars are strings: the messages and the sections ride as JSON.
    return detectAskedProfileFactsPrompt({
      messages: JSON.parse(vars.messages),
      sections: JSON.parse(vars.sections),
    });
  }
  if (vars.task === "classify_private_condition") {
    return classifyPrivateConditionPrompt({
      conditionText: vars.conditionText,
      protectedCategories: PROTECTED_CATEGORIES_SENTENCE,
    });
  }
  if (vars.task === "read_availability_note") {
    return readAvailabilityNotePrompt({
      noteText: vars.noteText,
      today: vars.today,
      weekdayOfToday: vars.weekdayOfToday,
    });
  }
  if (vars.task === "classify_job_condition") {
    return classifyJobConditionPrompt({
      conditionText: vars.conditionText,
      protectedCategories: PROTECTED_CATEGORIES_SENTENCE,
    });
  }
  if (vars.task === "extract_import_fragment") {
    // The shipped seam is system prompt + raw document text as the user
    // message (`@matchwire/jobs` defaultExtractFragment); the chat-message
    // array mirrors that split.
    return [
      {
        role: "system",
        content: extractImportFragmentPrompt({
          shortMax: STRING_SHORT_MAX_LENGTH,
          mediumMax: STRING_MEDIUM_MAX_LENGTH,
          entryTextMax: RESUME_ENTRY_TEXT_MAX_LENGTH,
          summaryMax: BASICS_SUMMARY_MAX_LENGTH,
        }),
      },
      { role: "user", content: vars.resumeText },
    ];
  }
  if (vars.task === "extract_company_import") {
    // The shipped seam is system prompt + raw material text as the user
    // message (`@matchwire/jobs` defaultExtractor); the chat-message array
    // mirrors that split.
    return [
      { role: "system", content: extractCompanyImportPrompt() },
      { role: "user", content: vars.sourceText },
    ];
  }
  if (vars.task === "extract_job_import") {
    // Same split as extract_company_import — the row's face picks the prompt.
    return [
      { role: "system", content: extractJobImportPrompt() },
      { role: "user", content: vars.sourceText },
    ];
  }
  if (vars.task === "derive_job_criteria") {
    return deriveJobCriteriaPrompt({
      meetCriteria: vars.meetCriteria,
      declineCriteria: vars.declineCriteria,
      maxCriteria: vars.maxCriteria,
      locale: vars.locale,
    });
  }
  if (vars.task === "judge_job_fit") {
    return judgeJobFitPrompt({
      criteria: vars.criteria,
      materials: vars.materials,
      locale: vars.locale,
    });
  }
  if (vars.task === "brief_guide") {
    return briefGuidePrompt({
      meetCriteria: vars.meetCriteria,
      declineCriteria: vars.declineCriteria,
      salaryLatitude: vars.salaryLatitude,
      talkingPoints: vars.talkingPoints,
      publicSalary: vars.publicSalary,
      locale: vars.locale,
    });
  }
  if (vars.task === "propose_brief_revision") {
    return proposeBriefRevisionPrompt({
      meetCriteria: vars.meetCriteria,
      declineCriteria: vars.declineCriteria,
      salaryLatitude: vars.salaryLatitude,
      talkingPoints: vars.talkingPoints,
      criteria: vars.criteria,
      evidence: vars.evidence,
      maxItems: vars.maxItems,
      locale: vars.locale,
    });
  }
  if (vars.task === "normalize_occupations") {
    // Promptfoo vars are strings: the batch rides as JSON, rendered through the
    // same one-object-per-line projection the worker uses.
    return normalizeOccupationsPrompt({
      items: renderNormalizeOccupationItems(JSON.parse(vars.items)),
    });
  }
  throw new Error(
    `Unknown eval lane task "${vars.task}" — every Promptfoo lane must map to a shipped prompt.`,
  );
};
