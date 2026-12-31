import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useFetcher } from "react-router";
import type { EvaluationCandidateView } from "../evaluation-requests.server";
import { formatDate } from "../lib/intl-format";
import { isTransportFailed, type ReadFailed } from "../lib/transport-failure";
import { useDeviceTimeZone } from "../lib/use-device-time-zone";
import { useKeptRead } from "../lib/use-kept-read";
import { useSendFailedInPlace } from "../lib/use-send-failed";
import type { action as CandidateAction } from "../routes/evaluation-request-candidate";
import { SkillChip } from "./skill-chip";
import { Button } from "./ui/button";
import { cn, STANDALONE_LINK_CLASSES } from "./ui/cn";
import { resolveOverlayOpenFocusTarget } from "./ui/overlay-open-focus";
import { ReadFailedBanner } from "./ui/read-failed-banner";
import { SendFailedBanner } from "./ui/send-failed-banner";
import { SlideOver, SlideOverContent, SlideOverHeader, SlideOverTitle } from "./ui/slide-over";
import { toast } from "./ui/toast";

/**
 * The evaluation page's candidate details SlideOver: the blind
 * projection of one requested candidate, pulled through the resource route
 * (`/evaluation-requests/:id/candidates/:personId`) when `?open=<personId>`
 * is set. The page owns the URL; this panel reads the view, renders summary
 * → skills → work history → résumés, and files the pair's résumé ask
 * through the same route's action — the button is drawn only where the read
 * says this viewer's ask would be filed; a viewer it would not be filed for
 * reads who can ask instead (D-382). Header: Close only — the panel has no
 * standalone page, so no expand action. Escape and the close
 * button hand the URL back; focus returns to the button that opened it.
 *
 * The read lives only while the panel is open: every opening is a read of
 * its own (one open = one impression, ADR-0072), and closing lets go of it —
 * nothing of a closed panel is re-read behind a write on the page, and
 * another person's opening never shows the last person's name or content.
 * A résumé ask that went through is a write on the page, and the router
 * re-reads the open panel behind it: the panel starts no read of its own, so
 * the ask is followed by one read and one impression.
 * A read that never reached the server's answer arrives as `ReadFailed` (the
 * wire's `clientLoader`) and is said where the content goes, under the title
 * the page already knows, with the one hand that reads again (D-295).
 * Content already shown stays when the re-read behind a résumé ask fails —
 * the ask went through, and the row still offers it — and the Banner is then
 * said in the header's notice seat, pinned with Close, so the person who
 * pressed the ask at the foot of the panel sees it (D-334).
 */

const SECTION_HEADING = "m-0 mb-2 font-semibold text-fg text-meta";

export interface EvaluationCandidatePanelProps {
  requestId: string;
  /** The `?open=` person, or null when closed. */
  openPersonId: string | null;
  /** The name the page already knows (the title renders before the wire answers). */
  openName: string | null;
  onClose: () => void;
  /** The element to focus on close (the opening button). */
  returnFocusTo: { current: HTMLElement | null };
}

export function EvaluationCandidatePanel({
  requestId,
  openPersonId,
  openName,
  onClose,
  returnFocusTo,
}: EvaluationCandidatePanelProps) {
  const { t, i18n } = useTranslation("evaluationRequests");
  const { t: tMaterials } = useTranslation("materialRequests");
  const { t: tCandidates } = useTranslation("candidates");
  const deviceTimeZone = useDeviceTimeZone();
  // One read per opening: the same person opened again is another read.
  const [opening, setOpening] = useState({ personId: openPersonId, count: 0 });
  if (opening.personId !== openPersonId) {
    setOpening({ personId: openPersonId, count: opening.count + 1 });
  }
  const wire =
    openPersonId === null ? null : `/evaluation-requests/${requestId}/candidates/${openPersonId}`;
  const readKey =
    wire === null ? "evaluation-candidate:none" : `evaluation-candidate:${wire}:${opening.count}`;
  const viewFetcher = useFetcher<EvaluationCandidateView | ReadFailed>({ key: readKey });
  const askFetcher = useFetcher<typeof CandidateAction>();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const load = wire === null ? null : () => void viewFetcher.load(wire);
  const read = useKeptRead<EvaluationCandidateView>(viewFetcher, {
    readKey,
    open: wire !== null,
    read: load,
    // Where an opening puts the focus (D-245: Close), unless the person moved it meanwhile.
    onReadAgain: () => {
      const panel = panelRef.current;
      if (panel === null) return;
      const focused = document.activeElement;
      if (focused !== null && focused !== document.body && focused !== panel) return;
      resolveOverlayOpenFocusTarget(panel).focus({ preventScroll: true });
    },
  });
  // The ask's outcome: a toast on success, the refusal as an error toast.
  // After submission the router reloads the row to show the pending request.
  const askArmed = useRef(false);
  useEffect(() => {
    if (askFetcher.state !== "idle" || askFetcher.data === undefined) return;
    if (!askArmed.current) return;
    askArmed.current = false;
    // Cut off before the verdict: the panel's Banner says so (D-248) — no
    // toast claims an ask that never reached the server.
    if (isTransportFailed(askFetcher.data)) return;
    if ("error" in askFetcher.data) {
      toast({ title: askFetcher.data.error, variant: "error" });
      return;
    }
    toast({ title: t("panel.requestedToast"), variant: "success" });
  }, [askFetcher.state, askFetcher.data, t]);
  // The ask's cut-off send says so under its own button, the retry (D-248).
  const askSendFailed = useSendFailedInPlace(
    askFetcher.state === "idle" ? askFetcher.data : undefined,
  );
  const view = read.data;
  const name = view?.name ?? openName ?? "";
  const resumeStateLabels: Record<"fulfilled" | "declined", string> = {
    fulfilled: tMaterials("state.fulfilled"),
    declined: tMaterials("state.declined"),
  };
  const dateLabel = (value: string) => formatDate(new Date(value), deviceTimeZone, i18n.language);
  const readFailed =
    read.failure === null ? null : (
      <ReadFailedBanner
        failure={read.failure}
        retry={read.retry}
        busy={read.reading}
        data-testid="evaluation-candidate-read-failed"
      />
    );
  return (
    <SlideOver
      open={openPersonId !== null}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <SlideOverContent
        ref={panelRef}
        data-testid="evaluation-candidate-panel"
        // No trigger element — land on the close button, not the scrim.
        openFocusTarget={(container) =>
          container.querySelector<HTMLElement>("[data-testid='slide-over-close']")
        }
        onCloseAutoFocus={(event) => {
          // Back to the row's door while it is on the page. Opened with no
          // door (a link or a URL landed here with the panel open), the
          // shared default decides.
          const door = returnFocusTo.current;
          if (door?.isConnected) {
            event.preventDefault();
            door.focus();
          }
        }}
      >
        <SlideOverHeader notice={view === undefined ? null : readFailed}>
          <SlideOverTitle data-testid="evaluation-candidate-title">
            {t("panel.title", { name })}
          </SlideOverTitle>
        </SlideOverHeader>
        <div className="flex flex-col gap-5 px-6 py-5">
          {view === undefined ? readFailed : null}
          {view === undefined ? (
            read.pending ? (
              <p className="m-0 text-fg-muted text-meta" data-testid="evaluation-candidate-loading">
                {t("panel.loading")}
              </p>
            ) : null
          ) : (
            <>
              <section>
                <h3 className={SECTION_HEADING}>{t("panel.summaryHeading")}</h3>
                <p
                  className="m-0 whitespace-pre-wrap text-fg text-meta"
                  data-testid="evaluation-candidate-summary"
                >
                  {view.summary ?? "—"}
                </p>
              </section>
              <section>
                <h3 className={SECTION_HEADING}>{t("panel.skillsHeading")}</h3>
                {view.skills.length === 0 ? (
                  <p className="m-0 text-fg-muted text-meta">—</p>
                ) : (
                  <ul
                    className="m-0 flex list-none flex-wrap gap-1.5 p-0"
                    data-testid="evaluation-candidate-skills"
                  >
                    {view.skills.map((skill) => (
                      <li key={skill.name}>
                        <SkillChip name={skill.name} proficiencyLevel={skill.proficiencyLevel} />
                      </li>
                    ))}
                  </ul>
                )}
              </section>
              <section>
                <h3 className={SECTION_HEADING}>{t("panel.workHeading")}</h3>
                {view.work.length === 0 ? (
                  <p className="m-0 text-fg-muted text-meta">—</p>
                ) : (
                  <ul
                    className="m-0 flex list-none flex-col gap-3 p-0"
                    data-testid="evaluation-candidate-work"
                  >
                    {view.work.map((entry) => (
                      <li
                        key={`${entry.name}|${entry.position}|${entry.startDate ?? ""}|${entry.endDate ?? ""}`}
                        className="border-border-soft border-b pb-3 last:border-b-0 last:pb-0"
                        data-testid="evaluation-candidate-work-entry"
                      >
                        <p className="m-0 font-semibold text-fg text-meta">
                          {entry.name} · {entry.position}
                        </p>
                        {entry.startDate !== undefined || entry.endDate !== undefined ? (
                          <p className="m-0 text-fg-muted text-sub">
                            {entry.startDate ?? ""}
                            {t("profile:editor.period.rangeSeparator")}
                            {entry.endDate ?? t("panel.present")}
                          </p>
                        ) : null}
                        {entry.summary !== undefined && entry.summary !== "" ? (
                          <p className="m-0 mt-1 whitespace-pre-wrap text-fg text-meta">
                            {entry.summary}
                          </p>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
              <section data-testid="evaluation-candidate-materials">
                <h3 className={SECTION_HEADING}>{t("panel.materialsHeading")}</h3>
                {view.materials.length > 0 ? (
                  <ul className="m-0 flex list-none flex-col gap-2 p-0">
                    {view.materials.map((material) => (
                      <li
                        key={material.id}
                        className="flex flex-wrap items-center gap-x-3 gap-y-1"
                        data-testid={`evaluation-candidate-material-${material.id}`}
                      >
                        <span
                          className="wrap-anywhere flex-1 text-fg text-meta"
                          data-testid={`evaluation-candidate-material-name-${material.id}`}
                        >
                          {material.label}
                        </span>
                        {material.openHref !== null ? (
                          <a
                            href={material.openHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            className={cn(STANDALONE_LINK_CLASSES, "text-meta")}
                            aria-label={`${tCandidates("candidateDetail.materials.open")}: ${material.label}`}
                            data-testid={`evaluation-candidate-material-open-${material.id}`}
                          >
                            {tCandidates("candidateDetail.materials.open")}
                          </a>
                        ) : null}
                        {material.downloadHref !== null ? (
                          <a
                            href={material.downloadHref}
                            className={cn(STANDALONE_LINK_CLASSES, "text-meta")}
                            aria-label={`${tCandidates("candidateDetail.materials.download")}: ${material.label}`}
                            data-testid={`evaluation-candidate-material-download-${material.id}`}
                          >
                            {tCandidates("candidateDetail.materials.download")}
                          </a>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <div className="flex flex-col gap-2">
                    <p
                      className="m-0 text-fg-muted text-meta"
                      data-testid="evaluation-candidate-no-materials"
                    >
                      {t("panel.noMaterials")}
                    </p>
                    {view.resumeRequest.state !== "none" ? (
                      <p
                        className="m-0 text-fg text-meta"
                        data-testid="evaluation-candidate-resume-state"
                      >
                        {view.resumeRequest.state === "open"
                          ? t("panel.requested", {
                              date:
                                view.resumeRequest.requestedAt === null
                                  ? ""
                                  : dateLabel(view.resumeRequest.requestedAt),
                            })
                          : resumeStateLabels[view.resumeRequest.state]}
                      </p>
                    ) : view.resumeAsk === "available" ? (
                      <askFetcher.Form
                        method="post"
                        action={wire ?? undefined}
                        onSubmit={() => {
                          askArmed.current = true;
                        }}
                      >
                        <input type="hidden" name="_action" value="request-resume" />
                        <Button
                          type="submit"
                          busy={askFetcher.state !== "idle"}
                          disabled={askFetcher.state !== "idle"}
                          data-testid="evaluation-candidate-request-resume"
                        >
                          {t("panel.requestResume")}
                        </Button>
                        {askSendFailed ? (
                          <SendFailedBanner
                            failed={askFetcher.data}
                            className="mt-2"
                            data-testid="evaluation-candidate-send-failed"
                          />
                        ) : null}
                      </askFetcher.Form>
                    ) : null}
                    {view.resumeRequest.state !== "none" || view.resumeAsk === "available" ? (
                      <p className="m-0 text-fg-faint text-sub">{t("panel.requestNote")}</p>
                    ) : view.resumeAsk === "not_you" ? (
                      <p
                        className="m-0 text-fg-faint text-sub"
                        data-testid="evaluation-candidate-request-by-requester"
                      >
                        {t("panel.requestByRequester")}
                      </p>
                    ) : null}
                  </div>
                )}
              </section>
            </>
          )}
        </div>
      </SlideOverContent>
    </SlideOver>
  );
}
