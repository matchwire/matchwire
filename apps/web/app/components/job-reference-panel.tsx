import {
  type ReactNode,
  type RefObject,
  useCallback,
  useMemo,
  useRef,
  useState,
  useEffect,
  useLayoutEffect,
} from "react";
import { useTranslation } from "react-i18next";
import { Link, useFetcher } from "react-router";
import {
  JOB_REFERENCE_BRIEF_FIELDS,
  type JobReferenceBriefField,
  type JobReferenceData,
  type JobReferenceView,
} from "../lib/job-reference";
import type { ReadFailed } from "../lib/transport-failure";
import { type KeptRead, useKeptRead } from "../lib/use-kept-read";
import { JobPostingPreview } from "./job-posting-preview";
import {
  type JobReferenceEnv,
  JobReferenceOpenerProvider,
  JobReferenceProvider,
  type JobReferenceTarget,
} from "./job-reference-env";
import { beginPanelMeasure, endPanelMeasure, usePendingGrace } from "./panel-latency";
import { cn, FOCUS_RING } from "./ui/cn";
import { Spinner } from "./ui/icons";
import { resolveOverlayOpenFocusTarget } from "./ui/overlay-open-focus";
import { ReadFailedBanner } from "./ui/read-failed-banner";
import { SlideOver, SlideOverContent, SlideOverHeader, SlideOverTitle } from "./ui/slide-over";

/**
 * The parallel reference: the job's brief and published posting as
 * a SECOND SlideOver stacked over the surface that is judging a candidate.
 * One step narrower than the decision panel (`max-w-xl` over `max-w-2xl`)
 * so the first layer stays visible behind it — the stack reads as depth,
 * not as a page switch. Read-only; closing is the only way back and the
 * host's DOM never moves (portal rendering keeps scroll, disclosure and
 * form state structurally intact).
 *
 * A read that never reached the server's answer arrives as `ReadFailed` (the
 * wire's `clientLoader`) and is never drawn as content (D-295). Opened with
 * nothing to show, the panel stays open and says so where the brief goes,
 * with the one hand that reads again — neither the progress mark nor the
 * not-found sentence stands in for it. A read nobody asked for — the warm-up
 * before any open, the router's re-read behind a write on the page — fails
 * in silence, and the next opening reads once more. Content that arrived
 * stays as it is when a later re-read fails, and nothing is said: this face
 * shows the job as it last arrived and offers no hand that depends on it.
 */

/**
 * The host-held read of one job's reference (`useKeptRead`): keyed by job, so
 * what arrived survives close/reopen and same-job walks, and can never leak
 * across jobs — another job is another read. `warmUp` starts it before any
 * open, once; a failed answer is an answer too, so it is not started again
 * until the panel is opened.
 */
function useJobReferenceRead(
  jobId: string | null,
  open: boolean,
  warmUp: boolean,
): { read: KeptRead<JobReferenceData>; panelRef: RefObject<HTMLDivElement | null> } {
  const readKey = jobId === null ? "job-reference:none" : `job-reference:${jobId}`;
  const fetcher = useFetcher<JobReferenceData | ReadFailed>({ key: readKey });
  const panelRef = useRef<HTMLDivElement | null>(null);
  const start = () => void fetcher.load(`/jobs/${jobId}/reference`);
  const read = useKeptRead<JobReferenceData>(fetcher, {
    readKey,
    open,
    read: jobId === null ? null : start,
    // Where an opening puts the focus (D-245: Close), unless the person
    // moved it meanwhile — or the jump landing just put it on its section.
    onReadAgain: () => {
      const panel = panelRef.current;
      if (panel === null) return;
      const focused = document.activeElement;
      if (focused !== null && focused !== document.body && focused !== panel) return;
      resolveOverlayOpenFocusTarget(panel).focus({ preventScroll: true });
    },
  });
  const started = fetcher.state !== "idle" || fetcher.data !== undefined;
  const startRef = useRef(start);
  startRef.current = start;
  useEffect(() => {
    // An opening's read is the kept read's own.
    if (jobId === null || !warmUp || open || started) return;
    startRef.current();
  }, [jobId, warmUp, open, started]);
  return { read, panelRef };
}

/** The host side: owns the open state and mounts the panel next to its body. */
export function JobReferenceHost({
  jobId,
  prefetch = false,
  children,
}: {
  /** The supplied job, or null — no supply, no trigger, no panel. */
  jobId: string | null;
  /** The host's content is ready: warm the reference read before any open. */
  prefetch?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<JobReferenceTarget | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  // R5: when the walk lands on ANOTHER job (or a job-less subject), the
  // stale reference must not survive its context — adjusted during render
  // (the sanctioned prop-change reset), so it never paints. A same-job walk
  // keeps the panel open.
  const [lastJobId, setLastJobId] = useState(jobId);
  if (lastJobId !== jobId) {
    setLastJobId(jobId);
    setOpen(false);
    setTarget(null);
  }
  // Held HERE (the host outlives open/close).
  const { read, panelRef } = useJobReferenceRead(jobId, open, prefetch);
  const warm = read.data !== undefined;
  const openReference = useCallback((next?: JobReferenceTarget) => {
    // The opener is captured at call time: Radix has no Trigger here, so
    // the close returns focus through onCloseAutoFocus (the list panel's
    // own pattern).
    openerRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    beginPanelMeasure("mw:reference:open");
    // A fresh object per press: repeating the same handle re-lands.
    setTarget(next === undefined ? null : { ...next });
    setOpen(true);
  }, []);
  const env = useMemo<JobReferenceEnv | null>(
    () => (jobId === null ? null : { jobId, open: openReference, warm }),
    [jobId, openReference, warm],
  );
  // The job-agnostic opener over THIS job only: a card inside the panel
  // names the same job the panel answers for; any other id opens nothing.
  const openJob = useCallback(
    (id: string) => {
      if (id === jobId) openReference();
    },
    [jobId, openReference],
  );
  return (
    <JobReferenceProvider value={env}>
      <JobReferenceOpenerProvider value={jobId === null ? null : openJob}>
        {children}
      </JobReferenceOpenerProvider>
      {jobId !== null ? (
        <JobReferencePanel
          jobId={jobId}
          read={read}
          panelRef={panelRef}
          open={open}
          onOpenChange={(next) => {
            setOpen(next);
            if (!next) setTarget(null);
          }}
          openerRef={openerRef}
          target={target}
          onLanded={() => setTarget(null)}
        />
      ) : null}
    </JobReferenceProvider>
  );
}

/**
 * The list-side host: a surface whose cards name MANY jobs
 * (home, the room's overview, `/org/decisions`) mounts one reference panel and
 * supplies the job-agnostic opener; the job ref-chip on any card opens the
 * reference for its own job. The read is keyed per job exactly as the
 * single-job host's, so a job opened here and later walked to inside the
 * decision panel shares one fetcher. No `JobReferenceEnv` is supplied —
 * the env is the panel's (single-job) contract, and the trigger/handles
 * stay absent on the list.
 */
export function JobReferenceListHost({ children }: { children: ReactNode }) {
  const [jobId, setJobId] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const openerRef = useRef<HTMLElement | null>(null);
  const { read, panelRef } = useJobReferenceRead(jobId, open, false);
  const openJob = useCallback((next: string) => {
    openerRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    beginPanelMeasure("mw:reference:open");
    setJobId(next);
    setOpen(true);
  }, []);
  return (
    <JobReferenceOpenerProvider value={openJob}>
      {children}
      {jobId !== null ? (
        <JobReferencePanel
          jobId={jobId}
          read={read}
          panelRef={panelRef}
          open={open}
          onOpenChange={setOpen}
          openerRef={openerRef}
          target={null}
          onLanded={() => undefined}
        />
      ) : null}
    </JobReferenceOpenerProvider>
  );
}

/** The section a criterion kind lands on (meet → criteria for meeting, decline → reasons to decline). */
const TARGET_SECTION: Record<JobReferenceTarget["kind"], JobReferenceBriefField> = {
  meet: "meetCriteria",
  decline: "declineCriteria",
};

function JobReferencePanel({
  jobId,
  read,
  panelRef,
  open,
  onOpenChange,
  openerRef,
  target,
  onLanded,
}: {
  jobId: string;
  /** The host-held read — what arrived outlives this panel's open/close. */
  read: KeptRead<JobReferenceData>;
  panelRef: RefObject<HTMLDivElement | null>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  openerRef: RefObject<HTMLElement | null>;
  /** Pending jump destination — held until `JumpLanding` reaches its section. */
  target: JobReferenceTarget | null;
  onLanded: () => void;
}) {
  const { t } = useTranslation("jobs");
  const data = read.data;
  const view = data?.view ?? null;
  // Said only where there is nothing to show: content that arrived stays as
  // it is, without a word, when a later re-read fails.
  const failure = data === undefined ? read.failure : null;
  // A cold open (prefetch not landed yet) waits under the shared budget:
  // blank within it, the Spinner only past it.
  const pendingOverdue = usePendingGrace(open && read.pending, jobId);
  // The open measure ends at the first commit that shows the answer — the
  // content, or the sentence that it could not be read.
  const answered = data !== undefined || failure !== null;
  useLayoutEffect(() => {
    if (!open || !answered) return;
    endPanelMeasure("mw:reference:open");
  }, [open, answered]);
  // The section a jump owes the opening's first focus (see `JumpLanding`).
  const openLandingRef = useRef<HTMLElement | null>(null);
  return (
    <SlideOver open={open} onOpenChange={onOpenChange}>
      <SlideOverContent
        ref={panelRef}
        className="md:max-w-xl"
        aria-describedby={undefined}
        data-testid="job-reference-panel"
        // An opening that landed names its section as the first focus; with
        // nothing owed the shared default (Close) stands.
        openFocusTarget={() => {
          const owed = openLandingRef.current;
          openLandingRef.current = null;
          return owed?.isConnected ? owed : null;
        }}
        onCloseAutoFocus={(event) => {
          // No Trigger exists (a context consumer opened us), so Radix's
          // default would drop focus on body. Return it to the opening
          // trigger/handle while it still exists.
          const opener = openerRef.current;
          if (opener?.isConnected && opener !== document.body) {
            event.preventDefault();
            opener.focus();
          }
        }}
      >
        <SlideOverHeader expandHref={`/jobs/${jobId}`}>
          <SlideOverTitle data-testid="job-reference-title">
            {/* Until the job answers — pending, not read, not found — the
                panel says what it opened. */}
            {view?.posting.title ?? t("reference.title")}
          </SlideOverTitle>
        </SlideOverHeader>
        <div
          className="flex flex-col gap-5 p-6"
          aria-busy={read.pending}
          data-testid="job-reference-body"
        >
          {failure !== null ? (
            <ReadFailedBanner
              failure={failure}
              retry={read.retry}
              busy={read.reading}
              data-testid="job-reference-read-failed"
            />
          ) : data === undefined ? (
            pendingOverdue ? (
              <p
                className="m-0 flex items-center gap-2 text-body text-fg-muted"
                data-testid="panel-pending"
              >
                <Spinner />
              </p>
            ) : null
          ) : view === null ? (
            <p className="m-0 text-body text-fg-muted" data-testid="job-reference-not-found">
              {t("reference.notFound")}
            </p>
          ) : (
            <>
              <BriefSections jobId={jobId} view={view} />
              <section className="flex flex-col gap-2" data-testid="job-reference-posting">
                <p className="m-0 text-fg-faint text-meta">{t("reference.postingScope")}</p>
                <JobPostingPreview
                  posting={view.posting}
                  organizationName={view.organizationName}
                  companyIntro={view.companyIntro}
                />
              </section>
            </>
          )}
        </div>
        <JumpLanding
          // Held while nothing answered (pending, not read): the read that
          // arrives later still lands.
          target={data === undefined ? null : target}
          hasSections={view !== null}
          openLandingRef={openLandingRef}
          onLanded={onLanded}
        />
      </SlideOverContent>
    </SlideOver>
  );
}

/**
 * Following the source link shows its criterion's section right under
 * the pinned band and puts the focus on it — scroll and focus only, no blink
 * (§13's no-entry-animation stance). The section survives an empty field (its
 * heading stays); a collapsed no-brief face lands on the brief block itself.
 *
 * It lives INSIDE the panel's content because that is where the sections are
 * guaranteed to be in the page: the content enters through a portal one
 * commit after the host learns of the press, so a landing run from the host
 * side looks for a section that is not there yet whenever the read arrived
 * before the press. The destination is given up only when it was reached, or
 * when what arrived has no sections (a job that was not found) — never
 * because a section was missing at that instant.
 *
 * An opening scrolls before the paint, so the panel's first picture already
 * shows the section. The focus depends on WHEN the landing runs. In the
 * commit that inserted the panel it is the opening's first focus, which the
 * shared open-focus moves one tick after the paint (D-245: Safari's VoiceOver
 * loses a focus move onto a node inserted in the activation's own task) — so
 * the section is handed to `openFocusTarget` instead of Close, and the focus
 * stays on the pressed handle until then. In any later commit (the read
 * arrived after the open, another handle pressed while open) the scroll and
 * the focus run together in that commit's passive pass, as they always have
 * in those orders: the read's arrival is not the press's task, and its
 * passive pass is not the task that inserted the sections.
 */
function JumpLanding({
  target,
  hasSections,
  openLandingRef,
  onLanded,
}: {
  target: JobReferenceTarget | null;
  hasSections: boolean;
  openLandingRef: RefObject<HTMLElement | null>;
  onLanded: () => void;
}) {
  // True through both effect passes of the commit that inserted the panel;
  // the cleanup re-arms it so development's doubled effect pass reads the same.
  const openingRef = useRef(true);
  const land = (opening: boolean) => {
    if (target === null) return;
    if (!hasSections) {
      onLanded();
      return;
    }
    const section =
      document.getElementById(`job-reference-section-${TARGET_SECTION[target.kind]}`) ??
      document.querySelector<HTMLElement>("[data-testid='job-reference-brief']");
    if (section === null) return;
    section.scrollIntoView({ block: "start" });
    if (opening) openLandingRef.current = section;
    else section.focus({ preventScroll: true });
    onLanded();
  };
  const landRef = useRef(land);
  landRef.current = land;
  // The opening's landing: before the paint, the focus owed to the tick.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a landing is owed per destination — `target` is its trigger, read through `landRef`.
  useLayoutEffect(() => {
    if (openingRef.current) landRef.current(true);
  }, [target, hasSections]);
  // Every later landing, whole in the passive pass: giving the destination up
  // from the layout pass would pull this pass in front of the paint, into the
  // task that inserted the sections.
  // biome-ignore lint/correctness/useExhaustiveDependencies: as above.
  useEffect(() => {
    if (!openingRef.current) landRef.current(false);
  }, [target, hasSections]);
  useEffect(() => {
    openingRef.current = false;
    return () => {
      openingRef.current = true;
      // A panel closed inside the tick owes nothing to its next opening.
      openLandingRef.current = null;
    };
  }, [openLandingRef]);
  return null;
}

/**
 * Brief section — the four UI fields in the tell editor's order, each a
 * landing container (DOM id + tabIndex) so the criteria-row jump can put
 * focus on a section even when its text is empty (the heading never
 * disappears). All four empty collapses to one sentence plus the door to
 * write the brief — the criteria table's own no-brief exit.
 */
function BriefSections({ jobId, view }: { jobId: string; view: JobReferenceView }) {
  const { t } = useTranslation("jobs");
  const { t: tCandidates } = useTranslation("candidates");
  const brief = view.brief;
  const allEmpty =
    brief === null || JOB_REFERENCE_BRIEF_FIELDS.every((field) => brief[field] === null);
  return (
    <section className="flex flex-col gap-3" data-testid="job-reference-brief" tabIndex={-1}>
      <p className="m-0 text-fg-faint text-meta">
        {t("reference.briefScope")}
        {view.briefVersion !== null ? (
          <span className="ml-2" data-testid="job-reference-brief-version">
            {tCandidates("criteria.profileVersionN", { version: view.briefVersion })}
          </span>
        ) : null}
      </p>
      {allEmpty ? (
        <p className="m-0 text-fg-faint text-sub" data-testid="job-reference-no-brief">
          {t("reference.empty")}{" "}
          <Link
            className="text-wire-text"
            data-testid="job-reference-tell-door"
            to={`/jobs/${jobId}/tell`}
          >
            {tCandidates("criteria.noBriefDoor")}
          </Link>
        </p>
      ) : (
        JOB_REFERENCE_BRIEF_FIELDS.map((field) => (
          <section
            key={field}
            id={`job-reference-section-${field}`}
            tabIndex={-1}
            // A jump landing puts the section HEADING right under the pinned
            // band: the panel's scrolling area keeps the band's height clear, and
            // the margin here is only the focus ring's own reach above the box.
            className={cn("flex scroll-mt-1 flex-col gap-1 rounded-input", FOCUS_RING)}
            data-testid={`job-reference-section-${field}`}
          >
            <h3 className="m-0 font-semibold text-body text-fg">
              {t(`tell.field.${field}.label`)}
            </h3>
            {field === "meetCriteria" || field === "salaryLatitude" ? (
              <p className="m-0 text-fg-muted text-sub">
                {field === "meetCriteria"
                  ? t("tell.field.meetCriteria.hint")
                  : t("tell.field.salaryLatitude.hint")}
              </p>
            ) : null}
            {brief[field] !== null ? (
              <p className="m-0 whitespace-pre-wrap text-body text-fg">{brief[field]}</p>
            ) : (
              <p className="m-0 text-fg-faint text-sub">{t("reference.empty")}</p>
            )}
          </section>
        ))
      )}
    </section>
  );
}
