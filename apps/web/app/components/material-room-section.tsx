import type { PairMaterialRequestEntry } from "@matchwire/db";
import { isMaterialRequestSubjectKind } from "@matchwire/schema";
import type {
  CandidateDecisionSubject,
  CandidateMaterialDecision,
  MaterialRequestKind,
  JobMaterialStage,
  MaterialRequestStatus,
} from "@matchwire/schema";
import type { TFunction } from "i18next";
import { useEffect, useId, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useFetcher } from "react-router";
import type { MaterialRoomView } from "../material-room.server";
import { formatDate } from "../lib/intl-format";
import { isTransportFailed, sendFailedText, type TransportFailed } from "../lib/transport-failure";
import { useDeviceTimeZone } from "../lib/use-device-time-zone";
import {
  contactAnswerFace,
  MaterialActions,
  subjectWhyLine,
  useDecideSubmission,
} from "./decision-card";
import { LIST_FRAME_PROPS, watchHandPressedInSection } from "./ui/answer-leave-focus";
import { Button } from "./ui/button";
import { cn } from "./ui/cn";
import { Confirm } from "./ui/confirm";
import { StateChip } from "./ui/state-chip";
import { toast } from "./ui/toast";

/**
 * Show the person's materials alongside this company's recorded access. Keep explicit
 * sharing behind confirmation. Reuse the decision form for open requests and leave
 * resolved requests visible so a decline remains clear.
 */

/** The employer room's section-card face, repeated verbatim (the room-classes literal). */
const SECTION_CLASSES =
  "space-y-3 rounded-card border border-border-soft bg-surface p-5 shadow-card";
/** The employer room's one-sentence note face, repeated verbatim (the room-classes literal). */
const NOTE_CLASSES = "m-0 text-fg-faint text-sub";

/** Enumerated statically so the extractor sees every closed-vocabulary key. */
function shareStateLabel(t: TFunction, state: "granted" | "withdrawn" | "none"): string {
  switch (state) {
    case "granted":
      return t("materialRequests:room.materialState.granted");
    case "withdrawn":
      return t("materialRequests:room.materialState.withdrawn");
    case "none":
      return t("materialRequests:room.materialState.none");
  }
}

export function materialKindRoomLabel(t: TFunction, kind: MaterialRequestKind): string {
  switch (kind) {
    case "work_history":
      return t("materialRequests:materialKind.work_history");
    case "resume":
      return t("materialRequests:materialKind.resume");
    case "portfolio":
      return t("materialRequests:materialKind.portfolio");
    case "other":
      return t("materialRequests:materialKind.other");
    case "identity":
      return t("materialRequests:materialKind.identity");
    case "email":
      return t("materialRequests:materialKind.email");
    case "phone":
      return t("materialRequests:materialKind.phone");
  }
}

export function requestStateLabel(t: TFunction, status: MaterialRequestStatus): string {
  switch (status) {
    case "open":
      return t("materialRequests:state.open");
    case "fulfilled":
      return t("materialRequests:state.fulfilled");
    case "declined":
      return t("materialRequests:state.declined");
  }
}

/** Declared-stage display words — the jobs editor's shipped values, transcribed (no second translation fork). */
export function materialStageRoomLabel(t: TFunction, stage: JobMaterialStage): string {
  switch (stage) {
    case "match":
      return t("materialRequests:stage.match");
    case "scheduling":
      return t("materialRequests:stage.scheduling");
    case "interview_passed":
      return t("materialRequests:stage.interview_passed");
  }
}

function askLabel(t: TFunction, entry: Pick<PairMaterialRequestEntry, "kind" | "detail">): string {
  const kindLabel = materialKindRoomLabel(t, entry.kind);
  return entry.detail === null ? kindLabel : `${kindLabel} — ${entry.detail}`;
}

/**
 * The in-context explicit share row verb — the two-warning confirm around the
 * /profile intent. The question stays open until the answer, so the
 * confirming hand wears its own send: it spins, keeps its focus and drops a
 * second press (§8). A share that went through swaps the row's state and
 * takes the hand off the page; the section around it takes the focus the
 * hand dropped (§12). A refusal or a cut send leaves the hand where it is.
 */
function ShareNowConfirm({
  sourceId,
  granteeOrganizationId,
}: {
  sourceId: string;
  granteeOrganizationId: string;
}) {
  const { t } = useTranslation(["materialRequests", "profile"]);
  const fetcher = useFetcher<{ ok?: true; error?: string } | TransportFailed>();
  const sending = fetcher.state !== "idle";
  const reported = useRef<unknown>(undefined);
  useEffect(() => {
    if (fetcher.state !== "idle" || fetcher.data === undefined || reported.current === fetcher.data)
      return;
    reported.current = fetcher.data;
    if (isTransportFailed(fetcher.data)) {
      // Cut off before the verdict: nothing was shared, so the share's toast
      // would be a false promise (§6 disclosure) — say so in the same error
      // toast, and the row's hand stays as the retry (D-248).
      toast({ title: sendFailedText(t, fetcher.data), variant: "error" });
    } else if (fetcher.data.error !== undefined) {
      toast({ title: fetcher.data.error, variant: "error" });
    } else {
      toast({ title: t("materialRequests:room.shared") });
    }
  }, [fetcher.state, fetcher.data, t]);
  return (
    <Confirm
      variant="danger"
      trigger={
        <Button size="sm" data-testid={`material-room-share-now-${sourceId}`}>
          {t("materialRequests:room.shareNow")}
        </Button>
      }
      question={
        <span className="flex flex-col gap-1">
          <span className="text-error-text">{t("profile:materials.confirm.piiWarning")}</span>
          <span className="text-error-text">{t("profile:materials.confirm.downloadWarning")}</span>
          <span>{t("materialRequests:room.shareNowQuestion")}</span>
        </span>
      }
    >
      <Button
        size="sm"
        busy={sending}
        disabled={sending}
        data-testid={`material-room-share-confirm-${sourceId}`}
        onClick={() => {
          watchHandPressedInSection();
          const form = new FormData();
          form.set("_action", "grant-material-share");
          form.set("sourceId", sourceId);
          form.set("granteeOrganizationId", granteeOrganizationId);
          fetcher.submit(form, { method: "post", action: "/profile" });
        }}
      >
        {t("materialRequests:room.shareNow")}
      </Button>
    </Confirm>
  );
}

/** One open request's response face — the decision card's own verbs on the room. */
function OpenRequestRow({
  entry,
  view,
  subject,
  roomClosed,
}: {
  entry: PairMaterialRequestEntry;
  view: MaterialRoomView;
  subject: CandidateDecisionSubject;
  /** See {@link MaterialRoomSection} — a closed pair keeps the ask, loses the answer arm. */
  roomClosed: boolean;
}) {
  const { t } = useTranslation(["materialRequests", "decisions", "profile", "settings"]);
  const decide = useDecideSubmission({});
  const subjectKind = isMaterialRequestSubjectKind(entry.kind);
  const identity = entry.kind === "identity";
  const contactValue = contactAnswerFace(entry.kind, view.contact).value;
  const decision: CandidateMaterialDecision = {
    kind: "material",
    ref: entry.id,
    waitingSince: new Date(entry.createdAt),
    subject,
    // The room is the job's: its asks sit on the job seat.
    jobId: view.jobId,
    agreementId: null,
    materialKind: entry.kind,
    detail: entry.detail,
    origin: entry.origin,
    note: entry.note,
  };
  return (
    <li
      className="border-border-soft border-b py-2.5"
      data-testid={`material-room-request-${entry.id}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="wrap-anywhere font-semibold text-fg text-meta">{askLabel(t, entry)}</span>
        <StateChip tone="progress">{requestStateLabel(t, entry.status)}</StateChip>
      </div>
      {contactValue !== null ? (
        <p className="m-0 mt-1 text-fg text-sub" data-testid="material-room-contact-value">
          {contactValue}
        </p>
      ) : null}
      {subjectKind ? (
        <p className="m-0 mt-1 text-fg-muted text-sub" data-testid="material-room-subject-why">
          {subjectWhyLine(t, decision, view.policies)}
        </p>
      ) : null}
      {entry.note !== null ? (
        <p className="m-0 mt-1 text-fg-muted text-sub">
          {t("decisions:card.materialNote", { note: entry.note })}
        </p>
      ) : entry.origin === "declaration" ? (
        <p className="m-0 mt-1 text-fg-muted text-sub">{t("decisions:card.materialDeclared")}</p>
      ) : null}
      {roomClosed ? null : (
        <>
          {identity ? (
            // The name crosses as the profile document, not a file — the
            // application confirmation's one sentence.
            <p className="m-0 mt-1 text-sub">{t("decisions:card.identityConsequence")}</p>
          ) : subjectKind ? null : (
            <p className="m-0 mt-1 flex flex-col gap-1 text-sub">
              <span className="text-error-text">{t("profile:materials.confirm.piiWarning")}</span>
              <span className="text-error-text">
                {t("profile:materials.confirm.downloadWarning")}
              </span>
            </p>
          )}
          <MaterialActions
            decision={decision}
            decide={decide}
            materialAnswer={{
              // The record list below keeps every row; the choices are the
              // rows the answer gate accepts. `!== false`: a payload from
              // before the field existed lists every row, and the gate judges.
              shelf: view.states
                .filter((state) => state.canShare !== false)
                .map((state) => ({ id: state.id, label: state.label, kind: state.kind })),
              boundary: view.boundary,
              policies: view.policies,
              contact: view.contact,
              ...(view.canAnswerWithFile !== undefined && {
                canAnswerWithFile: view.canAnswerWithFile,
              }),
            }}
          />
        </>
      )}
    </li>
  );
}

export function MaterialRoomSection({
  view,
  subject,
  roomClosed,
}: {
  view: MaterialRoomView | null | undefined;
  /** The room's counterpart facets — the decide toast's company name. */
  subject: CandidateDecisionSubject;
  /**
   * The sharing-end clock closed this pair. The RECORD stays — the
   * per-material states and the request history are the person's own account
   * of what they shared — but every share verb goes. The clock has just
   * written `company_withdrawn` for each of these materials, so a share made
   * here would be re-closed by the next hourly sweep: an explicit act taken
   * behind two warnings and silently undone within the hour. The door back is
   * a new engagement, which starts a new epoch. REQUIRED: a default would
   * fail open, so a future caller that forgets it would silently restore the
   * verbs — the compiler is the guard.
   */
  roomClosed: boolean;
}) {
  const { t, i18n } = useTranslation(["materialRequests"]);
  const timeZone = useDeviceTimeZone();
  const headingId = useId();
  // `== null` also absorbs older fixtures/panel payloads without the field.
  if (view == null) return null;
  const openRequests = view.requests.filter((entry) => entry.status === "open");
  const resolvedRequests = view.requests.filter((entry) => entry.status !== "open");
  return (
    <section
      {...LIST_FRAME_PROPS}
      aria-labelledby={headingId}
      className={cn(SECTION_CLASSES, "outline-none")}
      data-testid="material-room"
    >
      <h2 id={headingId} className="font-bold text-fg text-title">
        {t("materialRequests:room.heading")}
      </h2>
      <p className="text-fg-muted text-sub">{t("materialRequests:room.note")}</p>
      {view.states.length > 0 ? (
        <ul className="list-none p-0" data-testid="material-room-states">
          {view.states.map((state) => (
            <li
              key={state.id}
              className="flex flex-wrap items-center gap-2 border-border-soft border-b py-2"
              data-testid={`material-room-state-${state.id}`}
            >
              {/* Never cut (D-330): the row wraps, so a name the row cannot
                  hold takes a line of its own and folds within it. */}
              <span
                className="max-w-full text-fg text-meta"
                data-testid={`material-room-state-name-${state.id}`}
              >
                {state.label}
              </span>
              <StateChip tone={state.state === "granted" ? "active" : "closed"}>
                {shareStateLabel(t, state.state)}
              </StateChip>
              {!roomClosed &&
              state.canShare !== false &&
              (state.state === "none" || state.state === "withdrawn") ? (
                <span className="ml-auto">
                  <ShareNowConfirm
                    sourceId={state.id}
                    granteeOrganizationId={view.granteeOrganizationId}
                  />
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {view.requests.length > 0 ? (
        <div data-testid="material-room-requests">
          <h3 className="m-0 font-semibold text-fg text-meta">
            {t("materialRequests:room.requestsHeading")}
          </h3>
          <ul className="m-0 list-none p-0">
            {openRequests.map((entry) => (
              <OpenRequestRow
                key={entry.id}
                entry={entry}
                view={view}
                subject={subject}
                roomClosed={roomClosed}
              />
            ))}
            {resolvedRequests.map((entry) => (
              <li
                key={entry.id}
                className="border-border-soft border-b py-2"
                data-testid={`material-room-resolved-${entry.id}`}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="min-w-0 truncate text-fg text-meta">{askLabel(t, entry)}</span>
                  <StateChip tone="closed">{requestStateLabel(t, entry.status)}</StateChip>
                  {entry.resolvedAt !== null ? (
                    <span className="text-fg-faint text-sub">
                      {formatDate(new Date(entry.resolvedAt), timeZone, i18n.language)}
                    </span>
                  ) : null}
                </div>
                {/* Which material answered a grant; a deleted material keeps the id and appears as deleted. */}
                {entry.resolvedMaterialId !== null ? (
                  <p
                    className={cn(NOTE_CLASSES, "wrap-anywhere")}
                    data-testid="material-room-resolved-material"
                  >
                    {entry.resolvedMaterialLabel !== null
                      ? t("materialRequests:state.resolvedMaterial", {
                          label: entry.resolvedMaterialLabel,
                        })
                      : t("materialRequests:state.resolvedMaterialDeleted")}
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
