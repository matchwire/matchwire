import type { EndedCandidacyState } from "@matchwire/db";
import type { CandidacyState } from "@matchwire/schema";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useLocation, useSearchParams } from "react-router";
import { useInPageTabMove } from "../lib/in-page-move";
import { formatDate } from "../lib/intl-format";
import { pageCountOf } from "../lib/page-param";
import { useDeviceTimeZone } from "../lib/use-device-time-zone";
import type { PipelineReadings } from "../pipeline.server";
import { candidacyStateLabel } from "./candidacy-labels";
import { InPageLens } from "./in-page-lens";
import { MaterialStatusChip, type MaterialStatusSummary } from "./material-status-chip";
import { PairOriginChip, type PairOriginView } from "./pair-origin-chip";
import { panelOpenHref } from "./panel-params";
import { CANDIDACY_MACHINE_ORDER } from "./pipeline-labels";
import { cn, FOCUS_RING, STANDALONE_LINK_CLASSES } from "./ui/cn";
import { Disclosure, DisclosureContent, DisclosureTrigger } from "./ui/disclosure";
import { EmptyState } from "./ui/empty-state";
import { Pagination, PaginationRange } from "./ui/pagination";
import { SECTION_HEADING_CLASSES } from "./ui/section-heading";
import { StateChip } from "./ui/state-chip";

/**
 * The job's pipeline facts: the mutual band, the active-stage
 * groups, and the ended-history lens — the section that moved out of the job
 * room into the pipeline tab (keep lists that grow with headcount off the overview). Rows keep
 * the room's grammar: each is a door to its candidacy room, identified mutual
 * counterparts get a panel door over the HOST page (`basePath`).
 */

/** Current pipeline shows only non-terminal candidacy states. */
export const ACTIVE_PIPELINE_STATES: readonly CandidacyState[] = CANDIDACY_MACHINE_ORDER.filter(
  (state) => state !== "withdrawn" && state !== "declined" && state !== "converted",
);

const LINK_CLASSES = cn(STANDALONE_LINK_CLASSES, "text-body");

// The stage row is one link that wraps its chip: a flex box already, so it
// wears the coarse hit box alone (D-212) and `items-center` seats the chip.
const ROW_LINK_CLASSES = cn(
  "wrap-anywhere inline-link coarse-hit-target flex flex-wrap items-center gap-2 rounded-input text-body text-fg",
  FOCUS_RING,
);

/** Serialization-tolerant row shapes: only what the section renders. */
interface JobPipelineEntry {
  candidacyId: string;
  personId: string;
  personName: string;
  state: CandidacyState;
}

interface JobPipelineMutualRow {
  personToken: string;
  person:
    | { kind: "identified"; personId: string; name: string }
    | { kind: "anonymous"; personId: string; handle: string };
  mutualAt: string | Date;
  threadId: string | null;
  /** The pair's origin on this job — the band's chip (D-066); absent on a historical mutual formed by employer verbs alone. */
  origin?: PairOriginView;
}

interface JobPipelineEndedRow {
  candidacyId: string;
  personId: string;
  personName: string;
  endState: EndedCandidacyState;
  endedAt: string | Date;
}

export interface JobPipelineSectionData {
  entries: readonly JobPipelineEntry[];
  pipelineMaterialStatuses: Record<string, MaterialStatusSummary>;
  mutualBand: readonly JobPipelineMutualRow[];
  readings: PipelineReadings;
  ended: {
    entries: readonly JobPipelineEndedRow[];
    total: number;
    /** 1-based, already rounded by the loader. */
    page: number;
    pageSize: number;
  };
}

/**
 * Render the deciding factor in full even on narrow screens because the destination omits
 * it. Derive the evaluation the same way as the report so readers can verify the count.
 */
function RowReadings({
  candidacyId,
  personId,
  readings,
  testPrefix,
}: {
  candidacyId: string;
  personId: string;
  readings: PipelineReadings;
  testPrefix: string;
}) {
  const { t } = useTranslation("jobs");
  const note = readings.decisionNotes[candidacyId];
  const answer = readings.evalAnswers[personId];
  if (note === undefined && answer === undefined) return null;
  return (
    <>
      {note !== undefined ? (
        <span
          className="w-full break-words text-fg-muted text-meta"
          data-testid={`${testPrefix}-note-${candidacyId}`}
        >
          {t("room.pipeline.decisiveNote", { note })}
        </span>
      ) : null}
      {answer !== undefined ? (
        // The testid keys on candidacyId like every other ROW artifact
        // (room-stage-row-/room-ended-row-): the row is a candidacy, while
        // the DATA lookup above keys on personId (a person's agreed answer
        // is candidacy-independent). Two axes by design, not a mismatch.
        <span
          className="w-full break-words text-fg-muted text-meta"
          data-testid={`${testPrefix}-eval-${candidacyId}`}
        >
          {t("room.pipeline.evalAnswer", { aspect: answer.aspect, answer: answer.answer })}
        </span>
      ) : null}
    </>
  );
}

export interface JobPipelineSectionProps {
  data: JobPipelineSectionData;
  jobId: string;
  /** The hosting page's path — panel doors open over it (`?panel=`). */
  basePath: string;
}

export function JobPipelineSection({ data, jobId, basePath }: JobPipelineSectionProps) {
  const { t } = useTranslation("jobs");
  return (
    <section data-testid="room-pipeline">
      <h2 className={SECTION_HEADING_CLASSES}>{t("room.pipeline.heading")}</h2>
      <MutualBand data={data} basePath={basePath} />
      <PipelineNow data={data} jobId={jobId} />
      <JobEndedLens data={data} jobId={jobId} />
    </section>
  );
}

/**
 * The pipeline zone's leading band: mutual pairs still waiting for a first
 * voice (ADR-0142 — no candidacy, no spoken thread), in the stage-row
 * grammar — a read-only fact list. Zero rows render nothing at all (the
 * no results story belongs to the section-level empty state). Only
 * every counterpart gets a door to their room — an anonymous row doors
 * into the anonymous card under its pseudonymous handle (ADR-0200/0143).
 * Rows whose conversation is already open also carry the conversation
 * door.
 */
function MutualBand({ data, basePath }: { data: JobPipelineSectionData; basePath: string }) {
  const { t, i18n } = useTranslation("jobs");
  const timeZone = useDeviceTimeZone();
  const [searchParams] = useSearchParams();
  const rows = data.mutualBand;
  if (rows.length === 0) return null;
  return (
    <div className="mb-4" data-testid="room-mutual-band">
      <h3 className="m-0 mb-1.5 font-semibold text-fg-muted text-meta">
        {t("room.mutualBand.heading", { n: String(rows.length) })}
      </h3>
      <ul className="m-0 flex list-none flex-col gap-1 p-0">
        {rows.map((row) => (
          <li
            key={row.personToken}
            className="flex flex-wrap items-center gap-2 text-body text-fg"
            data-testid={`room-mutual-${row.personToken}`}
          >
            <Link
              to={panelOpenHref(basePath, searchParams, row.person.personId)}
              preventScrollReset
              className={LINK_CLASSES}
              data-testid={`room-mutual-door-${row.personToken}`}
            >
              {row.person.kind === "identified"
                ? t("room.decisions.person", { name: row.person.name })
                : t("room.matches.anonymousName", { handle: row.person.handle })}
            </Link>
            {/* The origin only: the band's name says the current state
                (mutual interest), so no second chip repeats it (D-053, D-066). */}
            {row.origin !== undefined ? (
              <PairOriginChip
                origin={row.origin}
                data-testid={`room-mutual-origin-${row.personToken}`}
              />
            ) : null}
            <span className="text-fg-muted text-meta">
              {t("room.mutualBand.date", {
                date: formatDate(new Date(row.mutualAt), timeZone, i18n.language),
              })}
            </span>
            {row.threadId !== null ? (
              <Link
                to={`/messages/${row.threadId}`}
                className={LINK_CLASSES}
                data-testid={`room-mutual-thread-${row.personToken}`}
              >
                {t("room.mutualBand.conversationDoor")}
              </Link>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Groups active stages as read-only facts. Each row is the door to its
 * candidacy room (the ended-lens row grammar) — this link keeps every ACTIVE
 * candidacy reachable from the pipeline tab.
 */
function PipelineNow({ data, jobId }: { data: JobPipelineSectionData; jobId: string }) {
  const { t } = useTranslation("jobs");
  const active = data.entries.filter((entry) => ACTIVE_PIPELINE_STATES.includes(entry.state));
  if (active.length === 0) {
    return (
      <EmptyState
        title={t("room.pipeline.empty")}
        description={t("room.pipeline.emptyNote")}
        // empty-action-none: use the match band on Overview one tab away
        action={null}
        data-testid="room-pipeline-empty"
      />
    );
  }
  return (
    <div className="flex flex-col gap-4">
      {ACTIVE_PIPELINE_STATES.map((state) => {
        const rows = active.filter((entry) => entry.state === state);
        if (rows.length === 0) return null;
        return (
          <div key={state} data-testid={`room-stage-${state}`}>
            <h3 className="m-0 mb-1.5 font-semibold text-fg-muted text-meta">
              {t("room.pipeline.stage", {
                stage: candidacyStateLabel(t, state),
                n: String(rows.length),
              })}
            </h3>
            <ul className="m-0 flex list-none flex-col gap-1 p-0">
              {rows.map((entry) => (
                <li key={entry.candidacyId} className="flex flex-col gap-0.5">
                  <Link
                    to={`/jobs/${jobId}/pipeline/${entry.candidacyId}`}
                    className={ROW_LINK_CLASSES}
                    data-testid={`room-stage-row-${entry.candidacyId}`}
                  >
                    {t("room.decisions.person", { name: entry.personName })}
                    <MaterialStatusChip
                      summary={data.pipelineMaterialStatuses[entry.personId]}
                      personId={entry.personId}
                    />
                  </Link>
                  <RowReadings
                    candidacyId={entry.candidacyId}
                    personId={entry.personId}
                    readings={data.readings}
                    testPrefix="room-stage"
                  />
                </li>
              ))}
            </ul>
          </div>
        );
      })}
    </div>
  );
}

/**
 * The ended-history lens: the job's terminal candidacies (hired, withdrawn or declined) in
 * a default-collapsed Disclosure below the current pipeline. Zero history
 * renders nothing at all (a collapsed door onto zero rows is pure noise). The heading count
 * and the range line read the page read's own
 * total; rows are one page, each a door to the candidacy room. The pager is
 * the numbered one (D-181) over `?endedPage=N`, and a page in the URL opens
 * the lens and is remembered, so the link back to page 1 — the parameter's
 * absence — never re-collapses it. A page turn keeps the viewport off the
 * top and brings the lens's heading under the sticky header instead: the
 * lens sits below the whole active pipeline, so the router's scroll to the
 * top would carry it out of view (D-181). The faces whose list IS the page
 * keep the top.
 */
/** The ended lens's page parameter — named, because the tab holds other lists. */
export const ENDED_PAGE_PARAM = "endedPage";

function JobEndedLens({ data, jobId }: { data: JobPipelineSectionData; jobId: string }) {
  const { t, i18n } = useTranslation("jobs");
  const timeZone = useDeviceTimeZone();
  const [searchParams] = useSearchParams();
  const { pathname } = useLocation();
  const paged = searchParams.has(ENDED_PAGE_PARAM);
  const [userOpen, setUserOpen] = useState(paged);
  useEffect(() => {
    if (paged) setUserOpen(true);
  }, [paged]);
  const ended = data.ended;
  // A page turn of the lens is an in-page move (D-242): the root scrim stays
  // away and the lens's own content wears the wait — the read re-runs the
  // whole tab's loader, but only this page of rows changes, so the band and
  // the active pipeline above are not covered. The pager is the one move on
  // this route that carries the marker, so the resolver names the one lens.
  const move = useInPageTabMove(() => "ended");
  const rootRef = useRef<HTMLDivElement>(null);
  // The page the lens last drew: a turn is told apart from the mount (SSR
  // hydration and a bookmark landing included) and from a same-page move
  // (`?panel=`, a count change) — only a CHANGED page moves the viewport.
  const drawnPage = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    const previous = drawnPage.current;
    drawnPage.current = ended.page;
    if (previous === undefined || previous === ended.page) return;
    // Before paint, paired with the pager's `preventScrollReset`: the root's
    // ScrollRestoration layout effect runs AFTER this child's and would
    // otherwise scroll to the top. The document keeps the shell bar's height
    // clear, and the root's own margin (`page-jump-target`) is the air under
    // it; a short last page stops at the document's end with the lens whole
    // in view.
    rootRef.current?.scrollIntoView({ block: "start" });
  }, [ended.page]);
  if (ended.total === 0) return null;
  const hrefFor = (target: number) => {
    const next = new URLSearchParams(searchParams);
    next.delete(ENDED_PAGE_PARAM);
    if (target > 1) next.set(ENDED_PAGE_PARAM, String(target));
    const query = next.toString();
    return query === "" ? pathname : `${pathname}?${query}`;
  };
  return (
    <Disclosure
      ref={rootRef}
      className="page-jump-target mt-4"
      data-testid="room-ended"
      open={paged || userOpen}
      // A page in the URL holds the lens open, so a toggle there is no close
      // to remember — the link back to page 1 must find it open.
      onOpenChange={(next) => setUserOpen(paged || next)}
    >
      <DisclosureTrigger
        className="rounded-input font-semibold text-fg-faint text-sub"
        data-testid="room-ended-toggle"
      >
        {t("room.ended.heading", { n: String(ended.total) })}
      </DisclosureTrigger>
      <DisclosureContent>
        <InPageLens move={move} className="mt-2" data-testid="room-ended-lens">
          <PaginationRange
            total={ended.total}
            pageSize={ended.pageSize}
            page={ended.page}
            shownCount={ended.entries.length}
            className="mb-3"
          />
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {ended.entries.map((entry) => (
              <li key={entry.candidacyId} className="flex flex-col gap-0.5">
                <Link
                  to={`/jobs/${jobId}/pipeline/${entry.candidacyId}`}
                  className={ROW_LINK_CLASSES}
                  data-testid={`room-ended-row-${entry.candidacyId}`}
                >
                  {t("room.decisions.person", { name: entry.personName })}
                  <StateChip
                    state={entry.endState}
                    data-testid={`room-ended-state-${entry.candidacyId}`}
                  />
                  <span className="text-fg-muted text-meta">
                    {t("room.ended.date", {
                      date: formatDate(new Date(entry.endedAt), timeZone, i18n.language),
                    })}
                  </span>
                </Link>
                <RowReadings
                  candidacyId={entry.candidacyId}
                  personId={entry.personId}
                  readings={data.readings}
                  testPrefix="room-ended"
                />
              </li>
            ))}
          </ul>
          <Pagination
            page={ended.page}
            pageCount={pageCountOf(ended.total, ended.pageSize)}
            hrefFor={hrefFor}
            preventScrollReset
            inPageMove
            className="mt-4"
          />
        </InPageLens>
      </DisclosureContent>
    </Disclosure>
  );
}
