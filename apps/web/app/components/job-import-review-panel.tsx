import type {
  JobBriefLintViolation,
  JobImportConflict,
  JobImportOpenQuestion,
  JobImportPublicFact,
  JobImportReview,
} from "@matchwire/schema";
import { useId } from "react";
import { useTranslation } from "react-i18next";
import { useFetcher, useFetchers } from "react-router";
import { DRAFT_CARD_CLASSES, DraftActs, DraftSourceLine } from "./import-draft-parts";
import { Markdown } from "./markdown";
import { LIST_FRAME_PROPS, watchAnswerPressed } from "./ui/answer-leave-focus";
import { Banner } from "./ui/banner";
import { Button } from "./ui/button";
import { Chip } from "./ui/chip";
import { EmptyState } from "./ui/empty-state";

/**
 * The four sections of the review under the import rail: public facts fill
 * the posting form client-side (the save button stays the only posting
 * write), private criteria and unresolved items apply server-side through the brief choke
 * (`_action=apply-brief-import`, keys only — values recompute from stored
 * drafts), and potential conflicts write NOTHING until the human picks a side. Field
 * draft chips were absorbed here — one place to decide, never two.
 *
 * Conflict and mode chips stay neutral: amber belongs to decision buttons
 * elsewhere, never to draft material (§9).
 *
 * One send closes every hand of the review, and only the pressed one spins and
 * keeps the focus (§8 inline progress). Which hand that is, is read from the send in
 * flight — the panel's own, or the page's `resolve-import-entries` — so
 * nothing is remembered that an answer could fail to clear. The card that
 * leaves with the answer is watched from the pressed hand: the focus it owed
 * goes to its section, and to the review when the section left with it (§12).
 */

interface EntryRef {
  sourceId: string;
  entryKey: string;
}

export function JobImportReviewPanel({
  review,
  busy,
  onApplyPublicFact,
  onTakeConflict,
  onDismiss,
}: {
  review: JobImportReview;
  /** The workspace's own submit-in-flight state; the panel adds its own fetcher's. */
  busy: boolean;
  /** Fill the client form with a public fact (focus = edit-and-apply). */
  onApplyPublicFact: (entry: JobImportPublicFact, focus: boolean) => void;
  /** Replace the client field with the imported value (the human chose the import side). */
  onTakeConflict: (entry: JobImportConflict) => void;
  /** Consume an entry without applying (exclude or keep the current value). */
  onDismiss: (entry: EntryRef) => void;
}) {
  const { t } = useTranslation("import");
  const { t: tj } = useTranslation("jobs");
  const apply = useFetcher<{ ok?: boolean; error?: string }>();
  const applying = apply.state !== "idle";
  // The page's send for excluding, keeping the current value or replacing it with the import.
  const resolving = useFetchers().find(
    (fetcher) =>
      fetcher.state !== "idle" && fetcher.formData?.get("_action") === "resolve-import-entries",
  )?.formData;
  const disabled = busy || applying || resolving !== undefined;
  const headingId = useId();

  /** What a hand wears: the one whose send is in flight spins, the others are only closed. */
  const handFace = (
    entry: EntryRef,
    hand: "apply" | "applied" | "dismissed",
    unavailable = false,
  ) => {
    const sent = hand === "apply" ? (applying ? apply.formData : undefined) : resolving;
    const pressed =
      sent !== undefined &&
      sent.get("sourceId") === entry.sourceId &&
      sent.get("entryKey") === entry.entryKey &&
      (hand === "apply" || sent.get("resolution") === hand);
    return { busy: pressed, disabled: disabled || unavailable || pressed };
  };

  const applyBrief = (entry: EntryRef) => {
    watchAnswerPressed();
    apply.submit(
      { _action: "apply-brief-import", sourceId: entry.sourceId, entryKey: entry.entryKey },
      { method: "post" },
    );
  };
  const dismiss = (entry: EntryRef) => {
    watchAnswerPressed();
    onDismiss(entry);
  };

  const total =
    review.publicFacts.length +
    review.briefMaterials.length +
    review.openQuestions.length +
    review.conflicts.length;

  const laneNames = (names: readonly string[]) => names.join(tj("brief.listSeparator"));

  // Warning about prohibited criteria (ADR-0146): the candidate itself matches the lexicon, so
  // apply is structurally unavailable and only exclusion remains — the note
  // quotes the flagged expressions in the same vocabulary as the save
  // refusal. Neutral text: this is a fact statement, not a decision prompt.
  const prohibitedNote = (entry: {
    entryKey: string;
    prohibited?: readonly JobBriefLintViolation[];
  }) => {
    if (entry.prohibited === undefined) return null;
    const expressions = [...new Set(entry.prohibited.map((violation) => violation.expression))];
    return (
      <p
        className="m-0 text-fg-muted text-meta"
        data-testid={`review-prohibited-${entry.entryKey}`}
      >
        {t("review.prohibited", {
          expressions: expressions
            .map((expression) => t("review.prohibitedItem", { expression }))
            .join(t("review.prohibitedJoiner")),
        })}
      </p>
    );
  };

  const publicFactCard = (entry: JobImportPublicFact) => (
    <li
      key={entry.entryKey}
      className={DRAFT_CARD_CLASSES}
      data-testid={`review-fact-${entry.entryKey}`}
    >
      {entry.field === "description" ? (
        <Markdown text={entry.value} />
      ) : (
        <p className="m-0 text-sub">{laneNames(entry.value)}</p>
      )}
      <DraftSourceLine text={tj("brief.import.sourceLine", { source: entry.sourceLabel })} />
      <DraftActs
        entryKey={entry.entryKey}
        busy={disabled}
        pressed={handFace(entry, "dismissed").busy ? "dismiss" : undefined}
        onApply={() => {
          watchAnswerPressed();
          onApplyPublicFact(entry, false);
        }}
        {...(entry.field === "description" ? { onEdit: () => onApplyPublicFact(entry, true) } : {})}
        onDismiss={() => dismiss(entry)}
      />
    </li>
  );

  const questionCard = (entry: JobImportOpenQuestion) => (
    <li
      key={entry.entryKey}
      className={DRAFT_CARD_CLASSES}
      data-testid={`review-question-${entry.entryKey}`}
    >
      <p className="m-0 text-sub">{entry.text}</p>
      {prohibitedNote(entry)}
      <DraftSourceLine text={tj("brief.import.sourceLine", { source: entry.sourceLabel })} />
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="solid"
          size="sm"
          {...handFace(entry, "apply", entry.prohibited !== undefined)}
          onClick={() => applyBrief(entry)}
          data-testid={`import-apply-${entry.entryKey}`}
        >
          {t("review.appendToMeetCriteria")}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          {...handFace(entry, "dismissed")}
          onClick={() => dismiss(entry)}
          data-testid={`import-dismiss-${entry.entryKey}`}
        >
          {t("review.dismiss")}
        </Button>
      </div>
    </li>
  );

  const conflictCard = (entry: JobImportConflict) => (
    <li
      key={entry.entryKey}
      className={DRAFT_CARD_CLASSES}
      data-testid={`review-conflict-${entry.entryKey}`}
    >
      <p className="m-0 font-semibold text-sub">{t(`review.postingField.${entry.field}`)}</p>
      <p className="m-0 text-sub">
        <span className="mr-1 text-fg-muted text-meta">{t("review.currentValue")}</span>
        {entry.field === "description" ? entry.currentValue : laneNames(entry.currentValue)}
      </p>
      <p className="m-0 text-sub">
        <span className="mr-1 text-fg-muted text-meta">{t("review.draftValue")}</span>
        {entry.field === "description" ? entry.draftValue : laneNames(entry.draftValue)}
      </p>
      <DraftSourceLine text={tj("brief.import.sourceLine", { source: entry.sourceLabel })} />
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          {...handFace(entry, "dismissed")}
          onClick={() => dismiss(entry)}
          data-testid={`import-keep-${entry.entryKey}`}
        >
          {t("review.keepCurrent")}
        </Button>
        <Button
          variant="solid"
          size="sm"
          {...handFace(entry, "applied")}
          onClick={() => {
            watchAnswerPressed();
            onTakeConflict(entry);
          }}
          data-testid={`import-take-${entry.entryKey}`}
        >
          {t("review.takeImport")}
        </Button>
      </div>
    </li>
  );

  /** A section's box: a group named by its heading, and a frame a focus lands on. */
  const sectionFrame = (testId: string) => ({
    role: "group",
    "aria-labelledby": `${headingId}-${testId}`,
    className: "flex flex-col gap-2 outline-none",
    "data-testid": testId,
    ...LIST_FRAME_PROPS,
  });
  const section = (heading: string, testId: string, cards: React.ReactNode[]) =>
    cards.length === 0 ? null : (
      <div {...sectionFrame(testId)}>
        <h3 id={`${headingId}-${testId}`} className="m-0 text-fg-muted text-sub">
          {heading}
        </h3>
        <ul className="m-0 flex list-none flex-col gap-2 p-0">{cards}</ul>
      </div>
    );

  return (
    <section
      aria-label={t("review.panelTitle")}
      data-testid="brief-import-review"
      className="mt-2 flex flex-col gap-3 rounded-card border border-border-soft bg-surface p-5 shadow-card outline-none"
      {...LIST_FRAME_PROPS}
    >
      <p className="m-0 font-normal text-fg-faint text-sub tracking-kicker">
        {t("review.panelTitle")}
      </p>
      {apply.data?.error !== undefined && !applying ? (
        <Banner variant="error" data-testid="brief-import-review-error">
          {apply.data.error}
        </Banner>
      ) : null}
      {total === 0 ? (
        <EmptyState
          frame={false}
          title={t("review.empty.title")}
          description={t("review.empty.description")}
          // empty-action-none: retry via the import form on this page
          action={null}
          data-testid="brief-import-review-empty"
        />
      ) : (
        <>
          {section(
            t("review.publicFactsHeading", { sectionCount: String(review.publicFacts.length) }),
            "review-section-public-facts",
            review.publicFacts.map(publicFactCard),
          )}
          {section(
            t("review.briefMaterialsHeading", {
              sectionCount: String(review.briefMaterials.length),
            }),
            "review-section-brief-materials",
            review.briefMaterials.map((entry) => (
              <li
                key={entry.entryKey}
                className={DRAFT_CARD_CLASSES}
                data-testid={`review-material-${entry.entryKey}`}
              >
                <p className="m-0 flex flex-wrap items-center gap-1.5 font-semibold text-sub">
                  {t(`review.briefField.${entry.field}`)}
                  <Chip tier="quiet">
                    {entry.mode === "fill" ? t("review.modeFill") : t("review.modeAppend")}
                  </Chip>
                </p>
                <p className="m-0 whitespace-pre-wrap text-sub">{entry.value}</p>
                {prohibitedNote(entry)}
                <DraftSourceLine
                  text={tj("brief.import.sourceLine", { source: entry.sourceLabel })}
                />
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="solid"
                    size="sm"
                    {...handFace(entry, "apply", entry.prohibited !== undefined)}
                    onClick={() => applyBrief(entry)}
                    data-testid={`import-apply-${entry.entryKey}`}
                  >
                    {entry.mode === "fill" ? t("review.applyAsIs") : t("review.modeAppend")}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    {...handFace(entry, "dismissed")}
                    onClick={() => dismiss(entry)}
                    data-testid={`import-dismiss-${entry.entryKey}`}
                  >
                    {t("review.dismiss")}
                  </Button>
                </div>
              </li>
            )),
          )}
          {section(
            t("review.openQuestionsHeading", { sectionCount: String(review.openQuestions.length) }),
            "review-section-open-questions",
            review.openQuestions.map(questionCard),
          )}
          {section(
            t("review.conflictsHeading", { sectionCount: String(review.conflicts.length) }),
            "review-section-conflicts",
            review.conflicts.map(conflictCard),
          )}
        </>
      )}
    </section>
  );
}
