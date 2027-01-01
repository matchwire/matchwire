import type { JobFitReadingCounts } from "@matchwire/db";
import { BRIEF_REVISION_QUESTION_PREFIX, type BriefRevisionKind } from "@matchwire/schema";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useFetcher } from "react-router";
import { DRAFT_CARD_CLASSES } from "./import-draft-parts";
import { LIST_FRAME_PROPS, watchHandPressedInSection } from "./ui/answer-leave-focus";
import { Banner } from "./ui/banner";
import { Button } from "./ui/button";
import { Confirm } from "./ui/confirm";
import { Disclosure, DisclosureContent, DisclosureTrigger } from "./ui/disclosure";
import { useHydrated } from "./ui/use-hydrated";

/**
 * The brief-revision proposal panel: the accumulated
 * decline/evaluation evidence, folded by the daily scan into checkable edit
 * items — diff, grounds (counts + disclosure detail), one impact line — and
 * the two human verbs. Rendered ONLY while a pending proposal exists (no
 * standing empty state); after an approval the loader's revalidation folds
 * the panel and this component keeps just the success banner. Amber marks
 * exactly the approval button (§9 permitted context ②); item cards stay wire-tint (draft
 * material, never decision
 * color). The submitted payload is ids ONLY — the server recomputes every
 * byte from the stored proposal.
 */

interface BriefRevisionEvidenceView {
  id: string;
  source: "decline" | "evaluation";
  /** Decline kind, or evaluation grade (null = ungraded). */
  label: string | null;
  note: string | null;
  /** ISO date (day precision) of the record. */
  date: string;
}

interface BriefRevisionItemView {
  id: string;
  kind: BriefRevisionKind;
  currentText: string | null;
  proposedText: string;
  rationale: string;
  evidence: {
    declineCount: number;
    evaluationCount: number;
    /** Refs whose source rows were erased — a count and nothing else. */
    missingCount: number;
    entries: BriefRevisionEvidenceView[];
  };
}

export interface BriefRevisionView {
  generationLocale: string;
  proposalId: string;
  /** The brief moved past the proposed version — approval disabled, dismissal open. */
  briefMoved: boolean;
  impact: JobFitReadingCounts;
  items: BriefRevisionItemView[];
}

type DecisionData = { ok: true; revisionVersion?: number } | { error: string };

export function BriefRevisionPanel({
  revision,
}: {
  revision: BriefRevisionView | null | undefined;
}) {
  const { t } = useTranslation("jobs");
  const ready = useHydrated();
  const approve = useFetcher<DecisionData>();
  const dismiss = useFetcher<DecisionData>();
  const [unchecked, setUnchecked] = useState<readonly string[]>([]);
  const [confirming, setConfirming] = useState(false);

  const approvedVersion =
    approve.data !== undefined && "ok" in approve.data ? approve.data.revisionVersion : undefined;

  if (revision == null) {
    // The decided proposal has left the loader; keep only the outcome banner.
    // It stays inside the same named section the approve hand stood in: that
    // section takes the focus the hand dropped (§12), and draws nothing.
    if (approvedVersion === undefined) return null;
    return (
      <section
        aria-label={t("brief.revision.panelTitle")}
        {...LIST_FRAME_PROPS}
        className="outline-none"
      >
        <Banner variant="success" data-testid="brief-revision-approved">
          {t("brief.revision.approved")}
        </Banner>
      </section>
    );
  }

  const checked = revision.items.filter((item) => !unchecked.includes(item.id));
  const busy = approve.state !== "idle" || dismiss.state !== "idle";
  const error =
    approve.data !== undefined && "error" in approve.data
      ? approve.data.error
      : dismiss.data !== undefined && "error" in dismiss.data
        ? dismiss.data.error
        : undefined;

  const submitApprove = () => {
    const form = new FormData();
    form.set("_action", "approve-brief-revision");
    form.set("proposalId", revision.proposalId);
    for (const item of checked) form.append("itemIds", item.id);
    watchHandPressedInSection();
    approve.submit(form, { method: "post" });
  };
  const submitDismiss = () => {
    setConfirming(false);
    dismiss.submit(
      { _action: "dismiss-brief-revision", proposalId: revision.proposalId },
      { method: "post" },
    );
  };

  return (
    <section
      aria-label={t("brief.revision.panelTitle")}
      {...LIST_FRAME_PROPS}
      data-testid="brief-revision-panel"
      className="flex flex-col outline-none gap-3 rounded-card border border-border-soft bg-surface p-5 shadow-card"
    >
      <h2 className="m-0 font-semibold text-body text-fg">{t("brief.revision.panelTitle")}</h2>
      <p className="m-0 text-fg-muted text-sub" data-testid="brief-revision-impact">
        {t("brief.revision.impact", {
          total: String(revision.impact.total),
          positive: String(revision.impact.positive),
          even: String(revision.impact.even),
          weak: String(revision.impact.weak),
        })}
      </p>
      {revision.briefMoved ? (
        <p className="m-0 text-fg-muted text-sub" data-testid="brief-revision-moved">
          {t("brief.revision.moved")}
        </p>
      ) : null}
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {revision.items.map((item) => (
          <li key={item.id} data-testid={`brief-revision-item-${item.id}`}>
            <label
              className={`${DRAFT_CARD_CLASSES} ${ready ? "cursor-pointer" : "cursor-not-allowed"}`}
            >
              <span className="flex items-start gap-2">
                <input
                  type="checkbox"
                  disabled={!ready}
                  className="mt-0.5"
                  checked={!unchecked.includes(item.id)}
                  onChange={(event) =>
                    setUnchecked((current) =>
                      event.target.checked
                        ? current.filter((id) => id !== item.id)
                        : [...current, item.id],
                    )
                  }
                  data-testid={`brief-revision-check-${item.id}`}
                />
                <span className="flex min-w-0 flex-col gap-1.5">
                  <span className="font-semibold text-fg text-sub">
                    {t(`brief.revision.kind.${item.kind}`)}
                  </span>
                  {item.kind === "decline_rephrase" ? (
                    <>
                      <span className="text-fg text-sub">
                        <span className="mr-1 text-fg-muted text-meta">
                          {t("brief.revision.currentLabel")}
                        </span>
                        {item.currentText}
                      </span>
                      <span className="text-fg text-sub">
                        <span className="mr-1 text-fg-muted text-meta">
                          {t("brief.revision.proposedLabel")}
                        </span>
                        <span lang={revision.generationLocale}>{item.proposedText}</span>
                      </span>
                    </>
                  ) : (
                    <span
                      lang={revision.generationLocale}
                      className="whitespace-pre-wrap text-fg text-sub"
                    >
                      {item.kind === "question_add"
                        ? `${BRIEF_REVISION_QUESTION_PREFIX}${item.proposedText}`
                        : item.proposedText}
                    </span>
                  )}
                  <span lang={revision.generationLocale} className="text-fg-muted text-meta">
                    {item.rationale}
                  </span>
                </span>
              </span>
            </label>
            <Disclosure className="mt-1 pl-6" data-testid={`brief-revision-evidence-${item.id}`}>
              <DisclosureTrigger className="rounded-input text-fg-faint text-sub">
                {t("brief.revision.evidenceSummary", {
                  declines: String(item.evidence.declineCount),
                  evaluations: String(item.evidence.evaluationCount),
                })}
              </DisclosureTrigger>
              <DisclosureContent>
                <ul className="m-0 mt-1 list-none space-y-0.5 p-0 text-fg-muted text-sub">
                  {item.evidence.entries.map((entry) => (
                    <li key={entry.id} data-testid={`brief-revision-evidence-entry-${entry.id}`}>
                      {entry.source === "decline"
                        ? t(`brief.revision.evidenceDecline.${entry.label ?? "requirements_unmet"}`)
                        : entry.label === null
                          ? t("brief.revision.evidenceEvaluationUngraded")
                          : t("brief.revision.evidenceEvaluation", { grade: entry.label })}
                      <span className="ml-1 text-fg-faint text-meta">{entry.date}</span>
                      {entry.note !== null && entry.note !== "" ? (
                        <span className="ml-1">{entry.note}</span>
                      ) : null}
                    </li>
                  ))}
                  {item.evidence.missingCount > 0 ? (
                    <li data-testid={`brief-revision-evidence-missing-${item.id}`}>
                      {t("brief.revision.evidenceMissing", {
                        n: String(item.evidence.missingCount),
                      })}
                    </li>
                  ) : null}
                </ul>
              </DisclosureContent>
            </Disclosure>
          </li>
        ))}
      </ul>
      {error !== undefined ? (
        <Banner variant="error" data-testid="brief-revision-error">
          {error}
        </Banner>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          intent="human-decision"
          busy={approve.state !== "idle"}
          disabled={busy || revision.briefMoved || checked.length === 0}
          onClick={submitApprove}
          data-testid="brief-revision-approve"
        >
          {t("brief.revision.approve")}
        </Button>
        <Confirm
          armed={confirming}
          onArmedChange={setConfirming}
          cancelLabel={t("brief.revision.dismissCancel")}
          question={t("brief.revision.dismissQuestion")}
          trigger={
            <Button variant="ghost" size="sm" disabled={busy} data-testid="brief-revision-dismiss">
              {t("brief.revision.dismiss")}
            </Button>
          }
        >
          <Button
            variant="solid"
            size="sm"
            onClick={submitDismiss}
            data-testid="brief-revision-dismiss-confirm"
          >
            {t("brief.revision.dismissConfirm")}
          </Button>
        </Confirm>
      </div>
    </section>
  );
}
