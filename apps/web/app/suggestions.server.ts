import {
  CANDIDATE_OR_ENGINE_VIEWER,
  dismissSuggestion,
  getConversationCompanyNamesForPerson,
  getDb,
  getJobPostingsByIds,
} from "@matchwire/db";
import type {
  CandidateSuggestion,
  SuggestionAnswerKind,
  SuggestionRuleKey,
} from "@matchwire/schema";
import type { SuggestionSourceNames } from "./components/candidate-suggestions";

function collectSourceEventIds(suggestions: readonly CandidateSuggestion[]) {
  const unique = (ids: ReadonlyArray<string | null>): string[] => [
    ...new Set(ids.filter((id): id is string => id !== null)),
  ];
  const jobIds = unique(suggestions.map((suggestion) => suggestion.sourceEvent.jobId));
  const threadIds = unique(
    suggestions
      .filter((suggestion) => suggestion.sourceEvent.jobId === null)
      .map((suggestion) => suggestion.sourceEvent.threadId),
  );
  return { jobIds, threadIds };
}

/**
 * Candidate-suggestion seam: the source-name resolver every fact card reads through, and the thin wrapper
 * over the ONE dismissal writer in `@matchwire/db` (the fact seat's action). The suggestion read
 * itself rides the decision queue (`listCandidateDecisionsTop` / `loadOwnFactSeat`) and the report page. The
 * personId is always the SESSION person — never a form field.
 */

/**
 * Resolve the display names a suggestion's card renders, keyed by the suggestion's source:
 * job title + company name per source POSTING, through the bounded fail-closed keyed fetch (ADR-0100);
 * the company's name per source CHAT, read through the person's own candidate-side participation — from
 * the chat's organization, so a chat with no job names its company too. Posting-sourced facts serve only
 * published pairs, so an unresolved id is a razor-thin race; the card then degrades to the generic line.
 */
export async function resolveSuggestionSourceNames(
  personId: string,
  suggestions: readonly CandidateSuggestion[],
): Promise<SuggestionSourceNames> {
  const { jobIds, threadIds } = collectSourceEventIds(suggestions);
  const postings =
    jobIds.length === 0
      ? []
      : await getJobPostingsByIds(getDb(), null, CANDIDATE_OR_ENGINE_VIEWER, jobIds, "current");
  const companyNames =
    threadIds.length === 0
      ? {}
      : await getConversationCompanyNamesForPerson(getDb(), { personId, threadIds });
  return {
    ...Object.fromEntries(
      postings.map((record) => [
        record.jobId,
        { title: record.posting.title, companyName: record.posting.hiringOrganization.name },
      ]),
    ),
    ...Object.fromEntries(
      Object.entries(companyNames).map(([threadId, companyName]) => [threadId, { companyName }]),
    ),
  };
}

export async function recordSuggestionDismissal(input: {
  personId: string;
  ruleKey: SuggestionRuleKey;
  sourceRef: string;
  kind: SuggestionAnswerKind;
}): Promise<void> {
  await dismissSuggestion(getDb(), input);
}
