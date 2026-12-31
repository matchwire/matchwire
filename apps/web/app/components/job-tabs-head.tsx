import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import type { JobsTabFacts } from "../lib/jobs-list-lens";
import { jobHeadChipOf } from "../lib/jobs-list-lens";
import { requisitionStateLabel } from "./pipeline-labels";
import { EditingChip } from "./profile-dirty-state";
import { Chip } from "./ui/chip";
import { cn, FOCUS_RING } from "./ui/cn";
import {
  UNDERLINE_TAB_ACTIVE_CLASSES,
  UNDERLINE_TAB_LIST_CLASSES,
  UNDERLINE_TAB_TRIGGER_CLASSES,
} from "./ui/tabs";

/**
 * The job scope's shared head: h1 (page scale) + ONE state chip +
 * the five-tab underline rail. Each tab is its own route (MPA — the GitHub
 * repo-tab shape), so the rail is a `<nav>` of links with `aria-current="page"`
 * on the current location, never a Radix tablist. The links stamp the same
 * `data-state` the Radix triggers carry so both rails share one visual
 * grammar (`ui/tabs` constants). These pages carry no PageHeader — no
 * breadcrumbs, no description: the tab rail is the permanent map and says
 * where you are (v9 P18; the §2 exception in docs/design/README.md). The
 * brief and tell tabs hand their dirty scopes in, and the editing chip
 * (D-222) sits beside the state chip while any is unsaved.
 */

export const JOB_TAB_KEYS = ["overview", "pipeline", "brief", "tell", "settings"] as const;
export type JobTabKey = (typeof JOB_TAB_KEYS)[number];

export interface JobTabsHeadProps {
  jobId: string;
  /** The job's title, rendered as the page h1. */
  title: string;
  /** The ledger-shared classification facts; the chip folds through `jobsTabOfRow` (R1). */
  facts: JobsTabFacts;
  active: JobTabKey;
  /** The page's dirty scopes (`ProfileDirtyBoundary`); any unsaved one draws the editing chip. */
  editingScopes?: readonly string[];
}

export function JobTabsHead({ jobId, title, facts, active, editingScopes = [] }: JobTabsHeadProps) {
  const { t } = useTranslation("jobs");
  // Static t() per closed tab — the catalog extractor sees every key, and the
  // Record compile-forces a label for any future tab.
  const tabLabels: Record<JobTabKey, string> = {
    overview: t("tabsHead.overview"),
    pipeline: t("tabsHead.pipeline"),
    brief: t("tabsHead.brief"),
    tell: t("tabsHead.tell"),
    settings: t("tabsHead.settings"),
  };
  const chip = jobHeadChipOf(facts);
  const chipLabel =
    chip === "filled"
      ? requisitionStateLabel(t, "filled")
      : chip === "postingEnded"
        ? t("list.postingEnded")
        : chip === "open"
          ? t("status.published")
          : t("status.draft");
  return (
    <header className="mb-6" data-testid="job-tabs-head">
      <div className="mb-3.5 flex flex-wrap items-center gap-3">
        <h1
          tabIndex={-1}
          className="wrap-anywhere m-0 font-bold text-fg text-page outline-none"
          data-testid="job-tabs-title"
        >
          {title}
        </h1>
        <Chip tier={2} data-testid="job-head-state">
          {chipLabel}
        </Chip>
        <EditingChip scopes={editingScopes} testId="job-head-editing" />
      </div>
      <nav aria-label={t("tabsHead.navLabel")} className={UNDERLINE_TAB_LIST_CLASSES}>
        {JOB_TAB_KEYS.map((tab) => (
          <Link
            key={tab}
            // The existing job URLs map onto the tabs identically, with no new redirects.
            to={tab === "overview" ? `/jobs/${jobId}` : `/jobs/${jobId}/${tab}`}
            aria-current={tab === active ? "page" : undefined}
            data-state={tab === active ? "active" : "inactive"}
            data-testid={`job-tab-${tab}`}
            className={cn(
              UNDERLINE_TAB_TRIGGER_CLASSES,
              UNDERLINE_TAB_ACTIVE_CLASSES,
              "no-underline hover:text-fg",
              FOCUS_RING,
            )}
          >
            {tabLabels[tab]}
          </Link>
        ))}
      </nav>
    </header>
  );
}
