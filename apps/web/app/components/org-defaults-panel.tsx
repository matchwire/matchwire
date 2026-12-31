import type { JobFitReadingCounts } from "@matchwire/db";
import { useTranslation } from "react-i18next";
import { useFetcher } from "react-router";
import { DRAFT_CARD_CLASSES } from "./import-draft-parts";
import { LIST_FRAME_PROPS, watchHandPressedInSection } from "./ui/answer-leave-focus";
import { Banner } from "./ui/banner";
import { Button } from "./ui/button";

/**
 * The org-defaults recheck panel: rendered ONLY while this
 * job's pin sits behind the organization's current defaults version (no
 * standing empty state — the `BriefRevisionPanel` posture). It shows the
 * pinned→current differences as values (added / removed / revised rows,
 * current→next text side by side, wire-tint cards), annotates the changes
 * this job's overrides neutralize, and carries ONE impact line only when
 * adopting would really move the effective document. Amber marks exactly
 * the adopt button (§9 permitted context ② — the decision's executor); the
 * submitted payload is `toVersion` ONLY — the server recomputes every byte
 * from its own documents.
 */

interface OrgDefaultsChangeView {
  kind: "added" | "removed" | "revised";
  rowId: string;
  /** Server-resolved category label (one locale pass in the loader). */
  categoryLabel: string;
  currentText: string | null;
  nextText: string | null;
  /** True = this job's override keeps the row's effect unchanged after adopting. */
  unaffected: boolean;
}

export interface OrgDefaultsPanelView {
  /** The CURRENT org-defaults version adopting moves the pin to. */
  toVersion: number;
  changes: OrgDefaultsChangeView[];
  /** Whether adopting would change this job's effective document at all. */
  effectiveChanges: boolean;
  /** Judged-pair counts — present ONLY when the effective document would move. */
  impact: JobFitReadingCounts | null;
}

type AdoptData =
  | { ok: true; adoptedVersion?: number; effectiveChanged?: boolean }
  | { error: string };

export function OrgDefaultsPanel({ view }: { view: OrgDefaultsPanelView | null | undefined }) {
  const { t } = useTranslation("jobs");
  const adopt = useFetcher<AdoptData>();

  const adoptedChanged =
    adopt.data !== undefined && "ok" in adopt.data ? adopt.data.effectiveChanged : undefined;

  if (view == null) {
    // The caught-up pin has left the loader; keep only the outcome banner. It
    // stays inside the same named section the adopt hand stood in: that
    // section takes the focus the hand dropped (§12), and draws nothing.
    if (adopt.data === undefined || !("ok" in adopt.data)) return null;
    const adoptOutcome =
      adoptedChanged === true
        ? t("brief.orgDefaults.adopted")
        : t("brief.orgDefaults.adoptedPinOnly");
    return (
      <section
        aria-label={t("brief.orgDefaults.panelTitle")}
        {...LIST_FRAME_PROPS}
        className="outline-none"
      >
        <Banner variant="success" data-testid="org-defaults-adopted">
          {adoptOutcome}
        </Banner>
      </section>
    );
  }

  const busy = adopt.state !== "idle";
  const error = adopt.data !== undefined && "error" in adopt.data ? adopt.data.error : undefined;
  const submitAdopt = () => {
    watchHandPressedInSection();
    adopt.submit(
      { _action: "adopt-org-defaults", toVersion: String(view.toVersion) },
      { method: "post" },
    );
  };

  return (
    <section
      aria-label={t("brief.orgDefaults.panelTitle")}
      {...LIST_FRAME_PROPS}
      data-testid="org-defaults-panel"
      className="flex flex-col outline-none gap-3 rounded-card border border-border-soft bg-surface p-5 shadow-card"
    >
      <h2 className="m-0 font-semibold text-body text-fg">{t("brief.orgDefaults.panelTitle")}</h2>
      {/* The semantics line (R11): what changed, and why nothing moved yet. */}
      <p className="m-0 text-fg-muted text-sub">{t("brief.orgDefaults.head")}</p>
      {view.impact !== null ? (
        <p className="m-0 text-fg-muted text-sub" data-testid="org-defaults-impact">
          {t("brief.orgDefaults.impact", {
            total: String(view.impact.total),
            positive: String(view.impact.positive),
            even: String(view.impact.even),
            weak: String(view.impact.weak),
          })}
        </p>
      ) : null}
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {view.changes.map((change) => (
          <li key={change.rowId} data-testid={`org-defaults-change-${change.rowId}`}>
            <div className={DRAFT_CARD_CLASSES}>
              <span className="font-semibold text-fg text-sub">
                {t(`brief.orgDefaults.kind.${change.kind}`)}
                <span className="ml-2 font-normal text-fg-muted text-meta">
                  {change.categoryLabel}
                </span>
              </span>
              {change.currentText !== null ? (
                <span className="text-fg text-sub">
                  <span className="mr-1 text-fg-muted text-meta">
                    {t("brief.orgDefaults.currentLabel")}
                  </span>
                  {change.currentText}
                </span>
              ) : null}
              {change.nextText !== null ? (
                <span className="text-fg text-sub">
                  <span className="mr-1 text-fg-muted text-meta">
                    {t("brief.orgDefaults.nextLabel")}
                  </span>
                  {change.nextText}
                </span>
              ) : null}
              {change.unaffected ? (
                <span
                  className="text-fg-faint text-meta"
                  data-testid={`org-defaults-unaffected-${change.rowId}`}
                >
                  {t("brief.orgDefaults.unaffected")}
                </span>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
      {error !== undefined ? (
        <Banner variant="error" data-testid="org-defaults-error">
          {error}
        </Banner>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          intent="human-decision"
          busy={busy}
          disabled={busy}
          onClick={submitAdopt}
          data-testid="org-defaults-adopt"
        >
          {t("brief.orgDefaults.adopt")}
        </Button>
      </div>
    </section>
  );
}
