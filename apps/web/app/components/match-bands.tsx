import type { AssessmentReading, CandidatePostingAssessment } from "@matchwire/schema";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import type { FitLineView } from "../lib/job-fit-view";
import { unconfirmedConditionsCount } from "../lib/job-fit-view";
import { cn } from "./ui/cn";

/**
 * Both perspectives: two SEPARATE one-line bands over the same pair —
 * band A for fit with the job (the stored criteria judgment fold) and
 * band B for fit with the candidate's conditions (the live four-axis conditions fold). Never
 * folded into one number: two questions, two bands, each wearing its
 * viewpoint label, its reading word (the existing three text tones) and
 * neutral counts. A band is a plain line on its card: no frame, no ground of
 * its own, no Meter, no new hue, no score anywhere. A band whose material is absent simply does not render
 * (silent degrade — the callers decide).
 */

/** The summary word per band — the ONE origin of the band reading vocabulary. */
function matchBandReadingLabels(t: TFunction): Record<AssessmentReading, string> {
  return {
    positive: t("candidates:matchBand.reading.positive"),
    even: t("candidates:matchBand.reading.even"),
    weak: t("candidates:matchBand.reading.weak"),
  };
}

/** Reading → the existing three verdict text tones (word + color, never color alone). */
const READING_TONE_CLASSES: Record<AssessmentReading, string> = {
  positive: "text-success-text",
  even: "text-fg-muted",
  weak: "text-error-text",
};

const BAND_CLASSES = "m-0 flex flex-wrap items-baseline gap-x-2 gap-y-0.5";

/**
 * How a band-B value came to be: every conditions-side value
 * is `declared` today — loaders emit nothing else, pinned by a sweep — and
 * an `inferred` one can ONLY render behind the inferred marker, so a future
 * inference feature cannot ship unmarked.
 */
export type ConditionsProvenance = "declared" | "inferred";

function BandShell({
  testId,
  label,
  reading,
  readingWord,
  counts,
  scope,
}: {
  testId: string;
  label: string;
  reading: AssessmentReading;
  readingWord: string;
  counts: string;
  scope?: string;
}) {
  return (
    <div className={BAND_CLASSES} data-testid={testId}>
      <span className="text-fg-faint text-sub">{label}</span>
      <span className={cn("text-meta", READING_TONE_CLASSES[reading])}>{readingWord}</span>
      <span className="text-fg-faint text-sub">{counts}</span>
      {scope !== undefined ? (
        <span className="w-full text-fg-faint text-sub" data-testid={`${testId}-scope`}>
          {scope}
        </span>
      ) : null}
    </div>
  );
}

/** band A: the stored criteria-judgment fold — reading word + counts of supporting points and items to check. */
export function MatchBandFit({ fit }: { fit: FitLineView }) {
  const { t } = useTranslation("candidates");
  return (
    <BandShell
      testId="match-band-fit"
      label={t("matchBand.fitLabel")}
      reading={fit.reading}
      readingWord={matchBandReadingLabels(t)[fit.reading]}
      counts={t("matchBand.fitCounts", {
        supports: String(fit.supports),
        unknown: String(fit.unknown),
      })}
    />
  );
}

/**
 * band B: the live conditions fold — reading word + count of items to check (the
 * declared-only scope line rides every render). `provenance` is `declared`
 * from every current loader; an `inferred` value renders ONLY with the
 * inferred marker in front of its reading word.
 */
export function MatchBandConditions({
  assessment,
  reading,
  provenance = "declared",
}: {
  assessment: CandidatePostingAssessment;
  reading: AssessmentReading;
  provenance?: ConditionsProvenance;
}) {
  const { t } = useTranslation("candidates");
  const word = matchBandReadingLabels(t)[reading];
  return (
    <BandShell
      testId="match-band-conditions"
      label={t("matchBand.conditionsLabel")}
      reading={reading}
      readingWord={provenance === "inferred" ? `${t("matchBand.inferredMarker")}${word}` : word}
      counts={t("matchBand.conditionsCounts", {
        total: String(unconfirmedConditionsCount(assessment)),
      })}
      scope={t("matchBand.scope")}
    />
  );
}
