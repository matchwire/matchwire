import type { CandidatePostingAssessment } from "@matchwire/schema";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { formatDate } from "../../lib/intl-format";
import { useDeviceTimeZone } from "../../lib/use-device-time-zone";
import { formatZonedShortDate } from "../../lib/zoned-time";
import { assessmentAxisLabels } from "../assessment-labels";
import { RequestEvaluationHand } from "../evaluation-request-hand";
import { RoomHiddenFields, useRoomFormEnv } from "./form-env";
import { pendingEvaluatorLabel } from "../evaluation-request-labels";
import { salaryLabel } from "../job-labels";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Chip } from "../ui/chip";
import { cn } from "../ui/cn";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { ChevronDownIcon } from "../ui/icons";
import { useKeptHand } from "../ui/kept-hand";
import { StateChip } from "../ui/state-chip";
import { toast } from "../ui/toast";
import {
  INTEREST_BUTTON_CLASSES,
  KICKER_CLASSES,
  NOTE_CLASSES,
  SECTION_CARD_CLASSES,
  TEXT_LINK_CLASSES,
} from "./room-classes";
import type { CandidateRoomView, RoomProposalOption, RoomProposalTermsOption } from "./types";
import { isTransportFailed, type TransportFailed } from "../../lib/transport-failure";

/**
 * Staff actions — watchlist toggle (renamed vocabulary; the entity and choke are
 * unchanged), pool add, and the evaluation-request hand. The request hand's
 * open flag is local, like the pool's `bulkOpen`.
 */
export function RoomHandsCard({ view }: { view: CandidateRoomView }) {
  const { t, i18n } = useTranslation("candidates");
  const { Form, action, sending } = useRoomFormEnv();
  const deviceTimeZone = useDeviceTimeZone();
  // The rail's request hand expands locally, like the pool's `bulkOpen`.
  const [requestOpen, setRequestOpen] = useState(false);
  const job = view.job;
  const starred = view.poolContext.watchlist.includes(view.personId);
  // The room's writes share ONE fetcher, so while any of them is in flight
  // both hands are disabled (a second submit would abort the first) and only
  // the pressed hand wears busy. Idle renders neither attribute (VRT-stable).
  const inFlight = sending !== undefined && sending !== null;
  const watchlistBusy = sending === "star" || sending === "unstar";
  const poolBusy = sending === "add-to-pool";
  // The pool is named by the item pressed, never by a standing choice: the
  // menu writes the pressed pool into the form and sends it.
  const poolFormRef = useRef<HTMLFormElement>(null);
  const poolIdRef = useRef<HTMLInputElement>(null);
  return (
    <section className={SECTION_CARD_CLASSES} data-testid="hands-card">
      <p className={KICKER_CLASSES}>{t("room.handsHeading")}</p>
      <div className="flex flex-col gap-2">
        <Form method="post" {...(action !== undefined && { action })}>
          <RoomHiddenFields />
          <input type="hidden" name="_action" value={starred ? "unstar" : "star"} />
          <Button
            type="submit"
            size="sm"
            className="min-h-11 w-full text-(length:--font-size-action)"
            data-testid={`watchlist-toggle-${view.personId}`}
            aria-pressed={starred}
            busy={watchlistBusy}
            disabled={inFlight}
          >
            {starred ? t("watchlist.remove") : t("watchlist.add")}
          </Button>
        </Form>
        <p className={NOTE_CLASSES} data-testid="watchlist-consequence">
          {t("watchlist.consequence")}
        </p>
        {view.poolContext.pools.length > 0 ? (
          <Form method="post" {...(action !== undefined && { action })} ref={poolFormRef}>
            <RoomHiddenFields />
            <input type="hidden" name="_action" value="add-to-pool" />
            <input type="hidden" name="poolId" ref={poolIdRef} />
            <DropdownMenu>
              {/* The trigger owns `disabled`: the menu's own open gesture reads it there. */}
              <DropdownMenuTrigger asChild disabled={inFlight}>
                <Button
                  type="button"
                  size="sm"
                  className="min-h-11 w-full text-(length:--font-size-action)"
                  data-testid={`pool-add-${view.personId}`}
                  busy={poolBusy}
                >
                  {t("discover.addToPool")}
                  <ChevronDownIcon className="text-fg-muted" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="start"
                className="w-(--radix-dropdown-menu-trigger-width)"
                data-testid={`pool-add-menu-${view.personId}`}
              >
                {view.poolContext.pools.map((pool) => (
                  <DropdownMenuItem
                    key={pool.id}
                    data-testid={`pool-add-item-${pool.id}`}
                    onSelect={() => {
                      if (poolIdRef.current === null) return;
                      poolIdRef.current.value = pool.id;
                      poolFormRef.current?.requestSubmit();
                    }}
                  >
                    <span className="wrap-anywhere min-w-0">{pool.name}</span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </Form>
        ) : null}
        {/* While an open request includes
          this person, the fact REPLACES the request hand (deliberate
          re-asking stays possible from the pool bulk hand). The chip
          is organization-internal — never candidate-visible. */}
        {view.openRequest !== null ? (
          <div className="flex flex-col gap-1.5" data-testid="pending-request-state">
            <p className="m-0 flex flex-wrap items-center gap-1.5">
              <Chip tier={1} data-testid="pending-request-chip">
                {t("evaluationRequests:pending.roomChip")}
              </Chip>{" "}
              <span className="text-fg-faint text-sub" data-testid="pending-request-note">
                {t("evaluationRequests:pending.roomNote", {
                  name: pendingEvaluatorLabel(
                    t,
                    view.requestForm.members,
                    view.openRequest.evaluatorPersonId,
                  ),
                  date: formatZonedShortDate(
                    new Date(view.openRequest.createdAt),
                    deviceTimeZone,
                    i18n.language,
                  ),
                })}
              </span>
            </p>
            <Link
              to="/evaluation-requests?tab=sent"
              className={TEXT_LINK_CLASSES}
              data-testid="pending-request-ledger-link"
            >
              {t("evaluationRequests:pending.ledgerLink")}
            </Link>
            {/* Right after the send both facts show together — the
              landing note and the chip state one truth twice. */}
            {view.requested ? (
              <p className={NOTE_CLASSES} data-testid="request-sent-note">
                {t("evaluationRequests:list.requested")}
              </p>
            ) : null}
          </div>
        ) : (
          <RequestEvaluationHand
            open={requestOpen}
            onToggle={() => setRequestOpen((open) => !open)}
            form={view.requestForm}
            {...(job !== null && { defaultJobId: job.jobId })}
            requested={view.requested}
          />
        )}
      </div>
    </section>
  );
}

/** One proposed job's outcome as the action reports it back to the room (the toast's material). */
export interface ProposedJobOutcome {
  jobId: string;
  state: "waiting" | "mutual";
}

/** A completed hand as the action echoes it back (the toast's material): the verb, and the pool for an add. */
export interface RoomHandOutcome {
  verb: "star" | "unstar" | "add-to-pool";
  poolId?: string;
}

/** The room's fetcher-post result: the hands' `{ ok }` with the completed hand echoed, plus the proposal's per-job outcomes and whether the terms row rode along. */
export type RoomPostData =
  | { ok: true; hand?: RoomHandOutcome; proposed?: ProposedJobOutcome[]; proposedTerms?: boolean }
  | {
      error: string;
      /** Present when the refusal belongs to one field: it renders at that field, not in the Banner (D-227). */
      field?: "detail";
    }
  /** A hand cut off before the server's verdict (the route's `clientAction`, D-248). */
  | TransportFailed;

/**
 * The proposal's success toast (product canon §3 4.): fired by the host that
 * owns the room's post fetcher once the action answers with the proposed
 * jobs — the titles come from the picker rows the host already renders, so
 * the wire carries ids only. Jobs that completed mutual on the spot get the
 * mutual wording; otherwise the proposal reaches the person's Decisions.
 */
export function useProposalToast(
  data: RoomPostData | undefined,
  options: readonly RoomProposalOption[],
  personName: string,
) {
  const { t } = useTranslation("candidates");
  // Called by the fetcher's OWNER (the standalone room, the panel kernel's
  // announcer), so a mount sees at most the answer SSR/hydration
  // already told: an answer standing at mount is treated as announced, and
  // the toast belongs to the send, never to a later render.
  const announcedRef = useRef<ProposedJobOutcome[] | null>(
    data !== undefined && "ok" in data ? (data.proposed ?? null) : null,
  );
  useEffect(() => {
    if (
      data === undefined ||
      !("ok" in data) ||
      data.proposed === undefined ||
      announcedRef.current === data.proposed
    )
      return;
    announcedRef.current = data.proposed;
    const titleOf = new Map(options.map((option) => [option.jobId, option.title]));
    // The terms row is named like a job; it always waits.
    const titles = [
      ...data.proposed.map((job) => titleOf.get(job.jobId) ?? "").filter((title) => title !== ""),
      ...(data.proposedTerms === true ? [t("room.propose.termsTitle")] : []),
    ].join(t("common:separator.list"));
    const allMutual =
      data.proposedTerms !== true && data.proposed.every((job) => job.state === "mutual");
    toast({
      title: allMutual
        ? t("room.propose.toastMutual", { titles })
        : t("room.propose.toast", { titles, name: personName }),
    });
  }, [data, options, personName, t]);
}

/**
 * The hands' completion toast (README §8, D-152): fired once per answer by
 * the host that owns the room's post fetcher, keyed on the echoed `hand`'s
 * identity like `useProposalToast` — the wire carries the verb and the pool
 * id only, and the pool's name comes from the rows the host already
 * renders. A pool the host no longer lists (deleted between the send and
 * the answer) says nothing: the write succeeded and the revalidated face
 * states the fact.
 */
export function useHandToast(
  data: RoomPostData | undefined,
  pools: readonly { id: string; name: string }[],
  personName: string,
) {
  const { t } = useTranslation("candidates");
  // Same seed as `useProposalToast`: an answer standing at mount is already told.
  const announcedRef = useRef<RoomHandOutcome | null>(
    data !== undefined && "ok" in data ? (data.hand ?? null) : null,
  );
  useEffect(() => {
    if (
      data === undefined ||
      !("ok" in data) ||
      data.hand === undefined ||
      announcedRef.current === data.hand
    )
      return;
    const hand = data.hand;
    let title: string;
    if (hand.verb === "star") {
      title = t("watchlist.addedToast", { name: personName });
    } else if (hand.verb === "unstar") {
      title = t("watchlist.removedToast", { name: personName });
    } else {
      // Unresolved stays unannounced: a host that lists the pool on a later
      // render still gets its one toast.
      const pool = pools.find((row) => row.id === hand.poolId);
      if (pool === undefined) return;
      title = t("discover.addedToPoolToast", { pool: pool.name, name: personName });
    }
    announcedRef.current = hand;
    toast({ title, variant: "success", dedupeKey: "room-hand" });
  }, [data, pools, personName, t]);
}

/** A row is checkable only when the choke would accept it: proposable, and nothing standing (or a pass). */
function isSelectable(option: RoomProposalOption): boolean {
  return option.proposable && (option.current === null || option.current.state === "passed");
}

/** The five verdicts folded into one line: inside, or the outside axes named — never a lecture. */
function FitLine({ option }: { option: RoomProposalOption }) {
  const { t } = useTranslation("candidates");
  const assessment = option.assessment;
  if (assessment === null) return null;
  const axisLabels = assessmentAxisLabels(t);
  const outside = (Object.keys(assessment) as Array<keyof CandidatePostingAssessment>).filter(
    (axis) => assessment[axis] === "outside",
  );
  return (
    <p className={cn(NOTE_CLASSES, "mt-0.5")} data-testid={`room-propose-fit-${option.jobId}`}>
      {outside.length === 0
        ? t("room.propose.fitInside")
        : t("room.propose.fitOutside", {
            axes: outside.map((axis) => axisLabels[axis]).join(t("room.propose.fitAxisSeparator")),
          })}
    </p>
  );
}

/**
 * The pair's standing state on the employer side: waiting / mutual (+ the
 * chat door) / passed (a line, never a chip). One renderer for a job row
 * (`rowKey` = the job id) and the terms row (`rowKey` = "terms").
 */
function CurrentState({
  current,
  rowKey,
  dateLabel,
}: {
  current: RoomProposalOption["current"];
  rowKey: string;
  dateLabel: (value: string | Date) => string;
}) {
  const { t } = useTranslation("candidates");
  if (current === null) return null;
  if (current.state === "waiting") {
    return (
      <p className="m-0 mt-1">
        <StateChip tone="progress" data-testid={`room-propose-waiting-${rowKey}`}>
          {t("room.propose.waiting", { date: dateLabel(current.at) })}
        </StateChip>
      </p>
    );
  }
  if (current.state === "mutual") {
    return (
      <p className="m-0 mt-1 flex flex-wrap items-center gap-2">
        <StateChip tone="active" data-testid={`room-propose-mutual-${rowKey}`}>
          {t("room.propose.mutual", { date: dateLabel(current.at) })}
        </StateChip>
        {current.threadId !== null ? (
          <Link
            to={`/messages/${current.threadId}`}
            className={TEXT_LINK_CLASSES}
            data-testid={`room-propose-chat-${rowKey}`}
          >
            {t("room.propose.openChat")}
          </Link>
        ) : null}
      </p>
    );
  }
  // A pass is the person's answer, not a decision of ours: a line of body
  // text, never a chip (D-027's grammar).
  return (
    <p className={cn(NOTE_CLASSES, "mt-1")} data-testid={`room-propose-passed-${rowKey}`}>
      {t(rowKey === "terms" ? "room.propose.passedTerms" : "room.propose.passed", {
        date: dateLabel(current.at),
      })}
    </p>
  );
}

/** The terms row is checkable while nothing stands or the person passed — the same rule as a job row, with no conditions to compare. */
function isTermsSelectable(terms: RoomProposalTermsOption): boolean {
  return terms.current === null || terms.current.state === "passed";
}

/**
 * Staff can propose any eligible published job in their organization regardless of
 * `?job=` (product canon §3 4., D-058). If the candidate's conditions exclude a job,
 * show that a proposal is unavailable without giving the reason. Pending and mutual
 * proposals disable selection. Staff can propose a passed job again.
 *
 * The last row offers terms independent of a job (D-062). It skips the job
 * conditions check but still respects the proposal state. There is no message field.
 * Hide this card for the viewer's own profile.
 */
export function RoomProposeCard({
  isSelf,
  options,
  terms,
  matchedJobId,
  onClose,
}: {
  isSelf: boolean;
  options: readonly RoomProposalOption[];
  terms: RoomProposalTermsOption | null;
  /**
   * When opened from a match, preselect and mark the matched job. Send
   * `matchedJobId` even if staff uncheck it so the action can record a pass on that
   * job.
   */
  matchedJobId?: string;
  /** Show Close only when the picker opens under a card. */
  onClose?: () => void;
}) {
  const { t, i18n } = useTranslation("candidates");
  const { Form, action, sending, answer } = useRoomFormEnv();
  const timeZone = useDeviceTimeZone();
  const [selected, setSelected] = useState<readonly string[]>(() =>
    matchedJobId === undefined ? [] : [matchedJobId],
  );
  const [termsChecked, setTermsChecked] = useState(false);
  // The room's writes share ONE fetcher (see `RoomHandsCard`): this hand spins
  // for its own send and is only disabled for a sibling's. A host that tells
  // no send (`undefined`: the no-JS leg, and the pickers that leave with their
  // send) keeps the hand as it stands.
  const told = sending !== undefined;
  const inFlight = told && sending !== null;
  // Once the send is through, the rows it proposed can no longer be chosen
  // and the hand is unavailable: the person who pressed it with the focus on
  // it keeps their place until they move on. A send cut off or refused left
  // the rows chosen and the hand available, and whatever turns it off later
  // is not that press's answer.
  const { kept, keep, release, forget } = useKeptHand<"propose">();
  const asked = useRef(false);
  useEffect(() => {
    if (!asked.current) return;
    asked.current = false;
    const refused = typeof answer === "object" && answer !== null && "error" in answer;
    if (isTransportFailed(answer) || refused) forget();
  }, [answer, forget]);
  if (isSelf) return null;
  const dateLabel = (value: string | Date) => formatDate(new Date(value), timeZone, i18n.language);
  const selectable = new Set(options.filter(isSelectable).map((option) => option.jobId));
  const chosen = selected.filter((jobId) => selectable.has(jobId));
  // A host that predates the terms row (a fixture, an older panel payload)
  // reads as "no row" — the same face as a person outside the premise.
  const termsRow = terms ?? null;
  const termsSelectable = termsRow !== null && isTermsSelectable(termsRow);
  const chosenCount = chosen.length + (termsSelectable && termsChecked ? 1 : 0);
  const toggle = (jobId: string, checked: boolean) =>
    setSelected((current) =>
      checked
        ? [...current.filter((id) => id !== jobId), jobId]
        : current.filter((id) => id !== jobId),
    );
  return (
    <section className={SECTION_CARD_CLASSES} data-testid="room-propose">
      <p className={KICKER_CLASSES}>{t("room.propose.heading")}</p>
      {options.length === 0 && termsRow === null ? (
        <p className={NOTE_CLASSES} data-testid="room-propose-none">
          {t("room.propose.none")}
        </p>
      ) : (
        <Form
          method="post"
          {...(action !== undefined && { action })}
          className="space-y-3"
          onSubmit={(event) => {
            if (!told) return;
            asked.current = true;
            keep("propose", event.currentTarget);
          }}
        >
          <RoomHiddenFields />
          <input type="hidden" name="_action" value="propose" />
          {matchedJobId !== undefined ? (
            <input type="hidden" name="matchedJobId" value={matchedJobId} />
          ) : null}
          <ul className="flex list-none flex-col gap-3 p-0" data-testid="room-propose-list">
            {options.map((option) => {
              const checkable = selectable.has(option.jobId);
              const salary = salaryLabel(t, option.facts.baseSalary, i18n.language);
              return (
                <li
                  key={option.jobId}
                  className="flex items-start gap-2"
                  data-testid={`room-propose-row-${option.jobId}`}
                >
                  <Checkbox
                    name="jobIds"
                    value={option.jobId}
                    checked={chosen.includes(option.jobId)}
                    disabled={!checkable}
                    onChange={(event) => toggle(option.jobId, event.target.checked)}
                    aria-label={option.title}
                    className="mt-1"
                    data-testid={`room-propose-check-${option.jobId}`}
                  />
                  <div className="min-w-0 flex-1">
                    <p className="m-0 flex flex-wrap items-center gap-x-2 gap-y-1 text-fg text-meta">
                      <span
                        className="wrap-anywhere font-semibold"
                        data-testid={`room-propose-title-${option.jobId}`}
                      >
                        {option.title}
                      </span>
                      <span className="text-fg-muted">{salary ?? t("room.jobUndisclosed")}</span>
                      {option.jobId === matchedJobId ? (
                        <Chip tier={2} data-testid={`room-propose-matched-${option.jobId}`}>
                          {t("room.propose.matchedJobChip")}
                        </Chip>
                      ) : null}
                      {option.origin !== undefined ? (
                        <StateChip
                          tone={option.origin.kind === "matched" ? "active" : "progress"}
                          marker={false}
                          data-testid={`room-propose-origin-${option.jobId}`}
                        >
                          {option.origin.kind === "matched"
                            ? t("room.propose.originMatched", { date: dateLabel(option.origin.at) })
                            : t("room.propose.originInterested", {
                                date: dateLabel(option.origin.at),
                              })}
                        </StateChip>
                      ) : null}
                    </p>
                    {option.proposable ? (
                      <>
                        <FitLine option={option} />
                        <CurrentState
                          current={option.current}
                          rowKey={option.jobId}
                          dateLabel={dateLabel}
                        />
                      </>
                    ) : (
                      <p
                        className={cn(NOTE_CLASSES, "mt-0.5")}
                        data-testid={`room-propose-cannot-${option.jobId}`}
                      >
                        {t("room.propose.cannot")}
                      </p>
                    )}
                  </div>
                </li>
              );
            })}
            {termsRow !== null ? (
              <li
                className={cn(
                  "flex items-start gap-2",
                  options.length > 0 && "border-border border-t pt-3",
                )}
                data-testid="room-propose-row-terms"
              >
                <Checkbox
                  name="terms"
                  value="1"
                  checked={termsSelectable && termsChecked}
                  disabled={!termsSelectable}
                  onChange={(event) => setTermsChecked(event.target.checked)}
                  aria-label={t("room.propose.termsTitle")}
                  className="mt-1"
                  data-testid="room-propose-check-terms"
                />
                <div className="min-w-0 flex-1">
                  <p className="m-0 font-semibold text-fg text-meta">
                    {t("room.propose.termsTitle")}
                  </p>
                  <p className={cn(NOTE_CLASSES, "mt-0.5")} data-testid="room-propose-terms-brief">
                    {t("room.propose.termsBrief")}
                  </p>
                  <CurrentState current={termsRow.current} rowKey="terms" dateLabel={dateLabel} />
                </div>
              </li>
            ) : null}
          </ul>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="submit"
              size="sm"
              className={INTEREST_BUTTON_CLASSES}
              busy={sending === "propose"}
              disabled={chosenCount === 0 || inFlight}
              keepsFocus={kept === "propose"}
              onBlur={(event) => release("propose", event.currentTarget)}
              data-testid="room-propose-submit"
            >
              {chosenCount === 0
                ? t("room.propose.submitEmpty")
                : t("room.propose.submit", { n: chosenCount })}
            </Button>
            {onClose !== undefined ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={onClose}
                data-testid="room-propose-close"
              >
                {t("room.propose.close")}
              </Button>
            ) : null}
          </div>
          <p className={NOTE_CLASSES} data-testid="room-propose-consequence">
            {t("room.propose.consequence")}
          </p>
        </Form>
      )}
    </section>
  );
}
