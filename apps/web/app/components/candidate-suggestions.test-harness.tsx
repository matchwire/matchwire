import type { CandidateSuggestion } from "@matchwire/schema";
import { useTranslation } from "react-i18next";
import {
  inlineAppendTarget,
  SourceLine,
  SuggestionActions,
  type SuggestionOutcome,
  type SuggestionSourceNames,
  suggestionReason,
  suggestionTitle,
} from "./candidate-suggestions";

/**
 * Test-only assembly of the living request parts (title, source line, reason,
 * the three hands) — the smallest host that lets the component tests assert
 * those parts together. No product surface renders this; the product host is
 * the `fact` decision card (`decision-card.tsx`).
 */
export function SuggestionPartsHarness({
  suggestion,
  testId,
  timeZone,
  hasWorkEntry = false,
  outcome = null,
  onResolve,
  sourceNames,
}: {
  suggestion: CandidateSuggestion;
  testId: string;
  timeZone?: string;
  hasWorkEntry?: boolean;
  outcome?: SuggestionOutcome | null;
  onResolve?: (suggestion: CandidateSuggestion, outcome: SuggestionOutcome) => void;
  sourceNames?: SuggestionSourceNames;
}) {
  const { t } = useTranslation("decisions");
  return (
    <div
      className="rounded-row border border-border-soft bg-surface px-card-tight py-4 shadow-card"
      data-testid={testId}
    >
      <h3 className="m-0 mb-1.5 font-bold text-body text-fg">
        {suggestionTitle(t, suggestion, sourceNames)}
      </h3>
      <div className="mb-2.5">
        <SourceLine
          suggestion={suggestion}
          testId={testId}
          timeZone={timeZone}
          sourceNames={sourceNames}
        />
      </div>
      <p className="m-0 mb-2.5 text-fg-muted text-meta" data-testid={`${testId}-reason`}>
        {suggestionReason(t, suggestion)}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <SuggestionActions
          suggestion={suggestion}
          testId={testId}
          inlineTarget={inlineAppendTarget(suggestion, hasWorkEntry)}
          outcome={outcome}
          onResolve={onResolve}
        />
      </div>
    </div>
  );
}
