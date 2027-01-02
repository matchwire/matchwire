import type { CandidatePostingAssessment, DesiredSalaryRow } from "@matchwire/schema";
import type { TFunction } from "i18next";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  ASSESSMENT_VERDICT_KEYS as VERDICT_KEYS,
  type AssessmentVerdictKey,
  assessmentAxisLabels,
  assessmentVerdictLabels,
} from "../assessment-labels";
import { CriteriaList } from "../criteria-list";
import { remoteWorkOptions, salaryLabel } from "../job-labels";
import { JobConditionList } from "../job-condition-list";
import { JobReferenceTrigger } from "../job-reference-env";
import { locationPreferenceLabel } from "../location-labels";
import { MatchBandConditions, MatchBandFit } from "../match-bands";
import { MatchList, type MatchListRow } from "../match-list";
import { profileEmploymentTypeLabels } from "../profile-labels";
import { salaryRangeLabel } from "../salary-labels";
import { cn } from "../ui/cn";
import { officeFrequencyRangeLabel } from "../ui/office-frequency-range";
import { Select } from "../ui/select";
import {
  DT_CLASSES,
  DD_CLASSES,
  KICKER_CLASSES,
  NOTE_CLASSES,
  SECTION_CARD_CLASSES,
} from "./room-classes";
import type { CandidateOpenPreferences, RoomJobContext, RoomJobOption } from "./types";

const VERDICT_TONE: Record<AssessmentVerdictKey, "within" | "outside" | "neutral"> = {
  match: "within",
  inside: "within",
  overlap: "within",
  outside: "outside",
  noOverlap: "outside",
  noCondition: "neutral",
  noRowForCurrency: "neutral",
  notDeclared: "neutral",
};

function desiredSalary(t: TFunction, locale: string, preferences: CandidateOpenPreferences) {
  return preferences.desiredSalaryRows
    .map((entry: DesiredSalaryRow) => salaryRangeLabel(t, locale, entry))
    .join(t("common:separator.list"));
}

function BriefNotes({
  notes,
  preferences,
}: {
  notes: NonNullable<RoomJobContext["briefNotes"]>;
  preferences: CandidateOpenPreferences | undefined;
}) {
  const { t, i18n } = useTranslation("candidates");
  const { version, salaryLatitude, talkingPoints } = notes;
  // Keep the brief's order, with one heading per run of related notes.
  const groups: typeof talkingPoints = [];
  for (const point of talkingPoints) {
    const last = groups.at(-1);
    if (last?.kind === point.kind) last.text += `\n\n${point.text}`;
    else groups.push({ ...point });
  }
  return (
    <div className="min-w-0 wrap-anywhere" data-testid="brief-notes">
      <p className={KICKER_CLASSES}>{t("room.briefNotes.heading", { version })}</p>
      <dl className="m-0 flex flex-col gap-2">
        {salaryLatitude !== null ? (
          <>
            {preferences !== undefined && preferences.desiredSalaryRows.length > 0 ? (
              <div>
                <dt className={DT_CLASSES}>{t("room.prefSalary")}</dt>
                <dd className={DD_CLASSES}>{desiredSalary(t, i18n.language, preferences)}</dd>
              </div>
            ) : null}
            <div>
              <dt className={DT_CLASSES}>{t("jobs:tell.field.salaryLatitude.label")}</dt>
              <dd className={cn(DD_CLASSES, "whitespace-pre-wrap wrap-anywhere")}>
                {salaryLatitude}
              </dd>
            </div>
          </>
        ) : null}
        {groups.map(({ kind, text }, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: These read-only notes can repeat and have no public identifier.
          <div key={index}>
            <dt className={DT_CLASSES}>
              {kind === "avoid"
                ? t("company:companyTell.category.avoid")
                : t("room.briefNotes.talking")}
            </dt>
            <dd className={cn(DD_CLASSES, "whitespace-pre-wrap wrap-anywhere")}>{text}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

/**
 * Display rows only: the verdicts arrive from the loader (the
 * `assessCandidateAgainstPosting` fold — the same predicate family the
 * search count runs); this builder formats what the two sides said. The
 * verdict WORDS come from the shared assessment-labels mapping — the same
 * words the employer decision surfaces render for the same fold.
 */
function buildRoomMatchRows(
  t: TFunction,
  locale: string,
  job: RoomJobContext,
  assessment: CandidatePostingAssessment,
  preferences: CandidateOpenPreferences,
): MatchListRow[] {
  const sep = t("common:separator.list");
  const remoteLabels = new Map(remoteWorkOptions(t));
  const verdictLabels = assessmentVerdictLabels(t);
  const itemLabels = assessmentAxisLabels(t);
  const jobLabel = t("candidates:room.matchHeader.job");
  const mineLabel = t("candidates:room.matchHeader.mine");
  const row = (
    key: keyof typeof itemLabels,
    jobSide: string,
    mine: string,
    verdictKey: AssessmentVerdictKey,
  ): MatchListRow => ({
    key,
    item: itemLabels[key],
    verdict: verdictLabels[verdictKey],
    tone: VERDICT_TONE[verdictKey],
    sides: [
      { label: jobLabel, value: jobSide },
      { label: mineLabel, value: mine },
    ],
  });
  const { conditions } = job;

  const occupationJob =
    conditions.occupations.length === 0
      ? t("candidates:room.jobUnclassified")
      : conditions.occupations.join(sep);
  const occupationMine =
    preferences.desiredOccupations.length === 0
      ? t("candidates:room.noPreference")
      : preferences.desiredOccupations.join(sep);

  const locationJob = conditions.anywhere
    ? t("candidates:room.jobAnywhere")
    : conditions.jobLocations !== undefined && conditions.jobLocations.length > 0
      ? conditions.jobLocations
          .map((value) => locationPreferenceLabel(t, locale, value))
          .join(sep) + (conditions.remote === "full" ? t("candidates:room.fullRemoteSuffix") : "")
      : t("candidates:room.jobUndisclosed");
  const locationMine =
    preferences.desiredLocations === undefined || preferences.desiredLocations.length === 0
      ? t("candidates:room.noPreference")
      : preferences.desiredLocations
          .map((value) => locationPreferenceLabel(t, locale, value))
          .join(sep);

  const salaryJob =
    salaryLabel(t, conditions.baseSalary, locale) ?? t("candidates:room.jobUndisclosed");
  const salaryMine =
    preferences.desiredSalaryRows.length === 0
      ? t("candidates:room.noPreference")
      : desiredSalary(t, locale, preferences);

  const workstyleJob =
    conditions.officeFrequency !== undefined
      ? t("candidates:room.officeActual", {
          range: officeFrequencyRangeLabel(t, conditions.officeFrequency),
        })
      : conditions.remote !== undefined
        ? (remoteLabels.get(conditions.remote) ?? conditions.remote)
        : t("candidates:room.jobUndisclosed");
  const workstyleMine =
    preferences.desiredOfficeFrequency === undefined
      ? t("candidates:room.noPreference")
      : t("candidates:room.officeAccept", {
          range: officeFrequencyRangeLabel(t, preferences.desiredOfficeFrequency),
        });

  // Role-reversed axis: the JOB side is the declarer here, so its
  // absent employmentType wears the same undisclosed line the other job cells
  // use, while an absent or empty candidate list permits any type
  // because the wire drops empty lists.
  const employmentLabels = profileEmploymentTypeLabels(t);
  const employmentJob =
    conditions.employmentType !== undefined
      ? employmentLabels[conditions.employmentType]
      : t("candidates:room.jobUndisclosed");
  const employmentMine =
    preferences.desiredEmploymentTypes === undefined ||
    preferences.desiredEmploymentTypes.length === 0
      ? t("candidates:room.noPreference")
      : preferences.desiredEmploymentTypes.map((value) => employmentLabels[value]).join(sep);

  return [
    row(
      "occupation",
      occupationJob,
      occupationMine,
      VERDICT_KEYS.occupation[assessment.occupation],
    ),
    row("location", locationJob, locationMine, VERDICT_KEYS.location[assessment.location]),
    row("salary", salaryJob, salaryMine, VERDICT_KEYS.salary[assessment.salary]),
    row("workstyle", workstyleJob, workstyleMine, VERDICT_KEYS.workstyle[assessment.workstyle]),
    row(
      "employment",
      employmentJob,
      employmentMine,
      VERDICT_KEYS.employment[assessment.employment],
    ),
  ];
}

/**
 * Comparison stack: per axis, the item + the shared-predicate verdict lead,
 * then the job's condition and the candidate's preference as labelled value
 * lines. Rendered only while the candidate is openToWork.
 */
function RoomMatchList({
  job,
  assessment,
  preferences,
}: {
  job: RoomJobContext;
  assessment: CandidatePostingAssessment;
  preferences: CandidateOpenPreferences;
}) {
  const { t, i18n } = useTranslation("candidates");
  const rows = buildRoomMatchRows(t, i18n.language, job, assessment, preferences);
  return <MatchList rows={rows} testId="room-match-list" />;
}

/**
 * The contextless room's `?job=` picker — the standalone page supplies the
 * navigation (`onPick` → `?job=` URL move); a panel host omits the picker
 * entirely (the surface decides the context). The options are
 * the candidate's FORMED pairs only (ADR-0143); with none, the picker's
 * seat explains the premise instead of offering an empty control.
 */
export function RoomJobPrompt({
  jobOptions,
  onPick,
}: {
  jobOptions: readonly RoomJobOption[];
  onPick: (jobId: string) => void;
}) {
  const { t } = useTranslation("candidates");
  if (jobOptions.length === 0) {
    return (
      <div data-testid="job-prompt">
        <p className={KICKER_CLASSES}>{t("room.jobPrompt")}</p>
        <p className={NOTE_CLASSES} data-testid="job-prompt-empty">
          {t("room.jobPromptEmpty")}
        </p>
      </div>
    );
  }
  return (
    <div data-testid="job-prompt">
      <p className={KICKER_CLASSES}>{t("room.jobPrompt")}</p>
      <Select
        aria-label={t("room.jobPromptLabel")}
        value=""
        onChange={(event) => {
          if (event.target.value === "") return;
          onPick(event.target.value);
        }}
        data-testid="job-prompt-select"
      >
        <option value="">{t("room.jobPromptPlaceholder")}</option>
        {jobOptions.map((option) => (
          <option key={option.jobId} value={option.jobId}>
            {option.title}
          </option>
        ))}
      </Select>
      <p className={cn(NOTE_CLASSES, "mt-2")}>{t("room.jobPromptNote")}</p>
    </div>
  );
}

/**
 * Compare the job selected by ?job= or ask staff to pick one. Without a context a
 * host that supplies no `jobPicker` renders nothing (there is nothing to
 * compare and no navigation to offer).
 *
 * The card leads with the inspection block — job fit with
 * the criteria table under it, then the candidate's preferences above their
 * own five-axis comparison. Each piece degrades silently when its material is absent.
 */
export function RoomMatchCard({
  job,
  preferences,
  jobPicker,
}: {
  job: RoomJobContext | null;
  preferences: CandidateOpenPreferences | undefined;
  jobPicker?: ReactNode;
}) {
  const { t } = useTranslation("candidates");
  if (job === null && jobPicker === undefined) return null;
  return (
    <section className={SECTION_CARD_CLASSES} data-testid="match-card">
      {job !== null ? (
        <>
          <p className={KICKER_CLASSES}>
            {t("room.matchHeading", { title: job.title })}
            {/* The reference stack's door — renders only under a
                host's supply, so supply-less surfaces keep identical DOM. */}
            <JobReferenceTrigger className="ml-2 align-middle" />
          </p>
          <div className="mb-2 flex flex-col gap-2">
            {job.fit.kind === "ready" ? (
              <MatchBandFit
                fit={{
                  reading: job.fit.fit.reading,
                  supports: job.fit.fit.supports,
                  unknown: job.fit.fit.unknown,
                }}
              />
            ) : null}
            <CriteriaList state={job.fit} briefHref={`/jobs/${job.jobId}/tell`} />
            {job.briefNotes !== undefined ? (
              <BriefNotes
                notes={job.briefNotes}
                preferences={job.assessment === null ? undefined : preferences}
              />
            ) : null}
            {job.assessment !== null && job.reading !== null ? (
              <MatchBandConditions assessment={job.assessment} reading={job.reading} />
            ) : null}
          </div>
          {preferences !== undefined && job.assessment !== null ? (
            <>
              <RoomMatchList job={job} assessment={job.assessment} preferences={preferences} />
              {/* Show registered job conditions below the five axes when available
                  (D-068). */}
              <JobConditionList
                rows={job.jobConditions ?? []}
                testId="room-condition-list"
                className="mt-3"
              />
            </>
          ) : (
            // EE18 hides the entire comparison when preferences are undisclosed.
            <p className={NOTE_CLASSES} data-testid="match-closed-note">
              {t("room.matchClosed")}
            </p>
          )}
          {/* Mention concurrent applications at this organization in plain text
              (ADR-0136). */}
          {job.concurrent !== undefined ? (
            <p className={cn(NOTE_CLASSES, "mt-2")} data-testid="room-concurrent-note">
              {t("room.concurrentNote", { title: job.concurrent.otherJobTitle })}
            </p>
          ) : null}
          {/* Mention only the latest decline on another job at this organization,
              without links or status colors. */}
          {job.declinedElsewhere !== undefined ? (
            <p className={cn(NOTE_CLASSES, "mt-2")} data-testid="room-decline-elsewhere-note">
              {t("room.declineElsewhereNote", { title: job.declinedElsewhere.otherJobTitle })}
            </p>
          ) : null}
        </>
      ) : (
        jobPicker
      )}
    </section>
  );
}
