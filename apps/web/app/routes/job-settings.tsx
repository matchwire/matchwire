import {
  displayRequisitionState,
  EVALUATION_ASPECT_MAX_LENGTH,
  EVALUATION_ASPECTS_MAX,
  EVALUATION_ASPECT_OPTIONS_MIN,
  evaluationAspectStageSchema,
  isClosedRequisitionState,
  type JobEvalAspect,
  REQUISITION_TRANSITIONS,
  type RequisitionState,
  requisitionStateSchema,
} from "@matchwire/schema";
import { type CSSProperties, useEffect, useId, useRef, useState } from "react";
import { jobSettingsPanelSeat } from "@matchwire/edition";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import {
  data,
  Link,
  type ShouldRevalidateFunction,
  useFetcher,
  useSearchParams,
} from "react-router";
import { AspectListEditor } from "../components/aspect-list-editor";
import {
  isPanelOnlyChange,
  JOB_SETTINGS_PANEL_PARAM,
  JOB_SETTINGS_PANELS,
  moduleJobSettingsPanels,
  resolveJobSettingsPanel,
} from "../components/job-settings-panels";
import { JobTabsHead } from "../components/job-tabs-head";
import { pipelineRefusalLabel, requisitionStateLabel } from "../components/pipeline-labels";
import { LIST_FRAME_PROPS, watchHandPressedInSection } from "../components/ui/answer-leave-focus";
import { Button } from "../components/ui/button";
import { Card, CardTitle } from "../components/ui/card";
import { cn } from "../components/ui/cn";
import { Confirm } from "../components/ui/confirm";
import { toast } from "../components/ui/toast";
import { editionWebTabComponents } from "../edition-web-tab-components";
import { editionWebTabKey } from "../edition-web-tab-key";
import { editionWebTabs } from "../edition-web-tab-table";
import { getInstance } from "../i18n/i18next.server";
import {
  addJobEvaluationAspect,
  loadJobEvaluationForm,
  moveJobEvaluationAspect,
  removeJobEvaluationAspect,
  updateJobEvaluationAspect,
} from "../job-evaluation-forms.server";
import { beginPostingOperation, loadJobPosting } from "../jobs.server";
import { pageRailHeight } from "../lib/page-rail-height";
import { isSettingsOnlyChange } from "../lib/settings-revalidate";
import { requireFullStaff } from "../org.server";
import { loadPipelineBoard, transitionRequisitionForJob } from "../pipeline.server";
import { useSendFailed } from "../lib/use-send-failed";
import type { Route } from "./+types/job-settings";
import { missingJobRedirect } from "../jobs-notice.server";
import { Banner } from "../components/ui/banner";
import { SendFailedBanner } from "../components/ui/send-failed-banner";
import { isTransportFailed, guardTransport } from "../lib/transport-failure";

/**
 * The job's Settings tab: the job's operational
 * settings home — GitHub's Code/Settings separation applied to the job
 * scope. A left rail of panels (`JOB_SETTINGS_PANELS`, `?panel=`) holds the
 * evaluation form's two lanes (screening and interview criteria, two
 * instances of the mock's `aspectListEditor` over the lane model)
 * and the job-level seat moves (the ADR-0066 edges, relocated from the
 * overview rail's posting card); the job's webhook endpoints (ADR-0187 —
 * the repository-webhook shape) are the EE web bundle's panel at the rail's
 * seat.
 */

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

/**
 * `?settings=`-only moves (the staff settings modal over this tab) and
 * `?panel=`-only moves (the rail) re-run no loader: the rail selects among
 * data the loader already holds.
 */
export const shouldRevalidate: ShouldRevalidateFunction = (args) => {
  // A send cut off before the verdict changed nothing on the server, and in
  // an outage the re-read would fail and replace the face (D-248).
  if (args.formMethod !== undefined && isTransportFailed(args.actionResult)) return false;
  if (
    args.formMethod === undefined &&
    args.currentUrl.href !== args.nextUrl.href &&
    (isSettingsOnlyChange(args.currentUrl, args.nextUrl) ||
      isPanelOnlyChange(args.currentUrl, args.nextUrl))
  ) {
    return false;
  }
  return true;
};

export async function loader({ request, params, context }: Route.LoaderArgs) {
  const session = await requireFullStaff(request, context);
  const { t } = getInstance(context);
  const orgContext = { organizationId: session.organizationId };
  const record = await loadJobPosting(orgContext, session.personId, params.jobId);
  if (record === null) {
    // Missing and cross-organization are indistinguishable: back to the list,
    // which says once that the job was not found.
    throw missingJobRedirect();
  }
  const [board, form] = await Promise.all([
    loadPipelineBoard(orgContext, session.personId, params.jobId),
    loadJobEvaluationForm(orgContext, session.personId, params.jobId),
  ]);
  const published = record.publishedAt !== null;
  const rawRequisitionState = board?.summary.requisitionState ?? ("open" as const);
  const hasConvertedHire = (board?.summary.counts.converted ?? 0) > 0;
  // The room's fork: a derivation-only closed job keeps republish as
  // its sole exit on the overview, so the seat controls hide here too — the
  // two verbs can never coexist.
  const displayState = displayRequisitionState({
    requisitionState: rawRequisitionState,
    published,
    hasConvertedHire,
  });
  const canRepublish =
    isClosedRequisitionState(displayState) && !isClosedRequisitionState(rawRequisitionState);
  return {
    metaTitle: t("jobs:settingsTab.metaTitle"),
    title: record.posting.title,
    published,
    requisitionState: rawRequisitionState,
    hasConvertedHire,
    canRepublish,
    // Both lanes, typed: the panels are two instances over this.
    form: form ?? { doc: [], interview: [] },
  };
}

function isEvaluationAspectIntent(intent: FormDataEntryValue | null) {
  return (
    intent === "evaluation-aspect-add" ||
    intent === "evaluation-aspect-update" ||
    intent === "evaluation-aspect-remove" ||
    intent === "evaluation-aspect-move" ||
    intent === "evaluation-aspect-restore"
  );
}

export async function action({ request, params, context }: Route.ActionArgs) {
  const session = await requireFullStaff(request, context);
  const { t } = getInstance(context);
  const orgContext = { organizationId: session.organizationId };
  const form = await request.formData();
  const intent = form.get("intent");
  // Seat moves (the ADR-0066 edges), relocated from the job room's action: the same schema parse
  // and choke; refusals keep the shared
  // pipeline vocabulary.
  if (intent === "requisition") {
    const to = requisitionStateSchema.safeParse(form.get("to"));
    if (!to.success) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const result = await transitionRequisitionForJob(orgContext, session.personId, {
      jobId: params.jobId,
      to: to.data,
      operation: beginPostingOperation(request, session),
    });
    if ("refused" in result) {
      return data({ error: pipelineRefusalLabel(t, result.refused) }, { status: 400 });
    }
    // The echoed target names the completion toast.
    return { ok: true as const, to: to.data };
  }
  // The evaluation form's verbs, the choke's lane+index grammar one to one: the server is the
  // authority on duplicates and the ceiling —
  // the client's toast only anticipates the same refusals. `restore` is the
  // undo toast's arm: the action composes the EXISTING add and
  // move verbs (add at the lane's end, move back to the removed seat) — the
  // choke keeps no undo concept.
  if (isEvaluationAspectIntent(intent)) {
    const invalid = () => data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    const stage = evaluationAspectStageSchema.safeParse(form.get("stage"));
    if (!stage.success) return invalid();
    /** A lane index field — non-negative integers only. */
    const indexAt = (name: string): number | null => {
      const raw = form.get(name);
      return typeof raw === "string" && /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : null;
    };
    // The label rides every arm: the aspect's question on add/update/restore,
    // and the toast's echo on remove (the row is ADDRESSED by index — the
    // label names it in copy only).
    const rawLabel = form.get("label");
    const label = typeof rawLabel === "string" ? rawLabel.trim() : "";
    const dispatch = async () => {
      const base = { jobId: params.jobId, stage: stage.data };
      if (intent === "evaluation-aspect-remove") {
        const index = indexAt("index");
        if (index === null) return invalid();
        return await removeJobEvaluationAspect(orgContext, session.personId, { ...base, index });
      }
      if (intent === "evaluation-aspect-move") {
        const from = indexAt("from");
        const to = indexAt("to");
        if (from === null || to === null) return invalid();
        return await moveJobEvaluationAspect(orgContext, session.personId, { ...base, from, to });
      }
      const type = form.get("type");
      const isNotAspectType = type !== "choice" && type !== "multi" && type !== "text";
      if (isNotAspectType) return invalid();
      // The named refusals the editor card anticipates client-side with the
      // SAME sentences: empty question, then the choke's
      // duplicate, then too few options for a choosing type.
      if (label === "") {
        return data({ error: t("jobs:settingsTab.evalForm.questionRequired") }, { status: 400 });
      }
      if (label.length > EVALUATION_ASPECT_MAX_LENGTH) return invalid();
      const required = form.get("required") === "on" || form.get("required") === "true";
      const options = form
        .getAll("option")
        .filter((value): value is string => typeof value === "string");
      // A text aspect carries no options KEY — the contract's strict arm.
      if (type === "text" && options.length > 0) return invalid();
      if (type !== "text" && options.length < EVALUATION_ASPECT_OPTIONS_MIN) {
        return data({ error: t("jobs:settingsTab.evalForm.optionsMin") }, { status: 400 });
      }
      const aspect: JobEvalAspect =
        type === "text" ? { type, label, required } : { type, label, required, options };
      if (intent === "evaluation-aspect-add") {
        return await addJobEvaluationAspect(orgContext, session.personId, { ...base, aspect });
      }
      if (intent === "evaluation-aspect-restore") {
        const index = indexAt("index");
        if (index === null) return invalid();
        // add + move composition (R6): add lands at the lane's end, the move
        // brings it back to the removed seat. The moved row is located by
        // RE-READING the lane and finding the restored LABEL (unique per
        // lane) — a length remembered from before the add could name a
        // concurrent writer's row instead. The two verbs are not atomic: a
        // failed move leaves the content restored, only the seat is lost,
        // and the refusal reports honestly.
        const added = await addJobEvaluationAspect(orgContext, session.personId, {
          ...base,
          aspect,
        });
        if ("refused" in added) return added;
        const current = await loadJobEvaluationForm(orgContext, session.personId, params.jobId);
        if (current === null) return added;
        const lane = current[stage.data];
        const from = lane.findIndex((row) => row.label === label);
        const to = Math.min(index, lane.length - 1);
        // A concurrent shrink can only move the row EARLIER than remembered;
        // moving it further back would overshoot the seat, so stay put.
        if (from === -1 || to >= from) return added;
        return await moveJobEvaluationAspect(orgContext, session.personId, {
          ...base,
          from,
          to,
        });
      }
      const index = indexAt("index");
      if (index === null) return invalid();
      return await updateJobEvaluationAspect(orgContext, session.personId, {
        ...base,
        index,
        aspect,
      });
    };
    const result = await dispatch();
    if ("refused" in result) {
      switch (result.refused) {
        case "aspect_duplicate":
          return data(
            { error: t("jobs:settingsTab.evalForm.duplicate", { aspect: label }) },
            { status: 400 },
          );
        case "aspects_full":
          return data(
            { error: t("jobs:settingsTab.evalForm.full", { max: String(EVALUATION_ASPECTS_MAX) }) },
            { status: 400 },
          );
        case "job_not_found":
          throw missingJobRedirect();
        default:
          return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
      }
    }
    if ("ok" in result) return { ok: true as const, intent, aspect: label };
    return result;
  }
  return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
}

/**
 * The seat moves that ask once in place before they move (D-197): the three
 * that take the job off the candidate side's acceptance. Reopening is the
 * one-press reverse — it only gives the acceptance back.
 */
const CONFIRMED_SEAT_MOVES: ReadonlySet<RequisitionState> = new Set([
  "on_hold",
  "filled",
  "closed",
]);

/** The armed face's one sentence per confirmed move — spelled out, never a built key. */
function seatQuestion(t: TFunction, to: RequisitionState, title: string): string | null {
  switch (to) {
    case "on_hold":
      return t("jobs:settingsTab.seatQuestion.on_hold", { title });
    case "filled":
      return t("jobs:settingsTab.seatQuestion.filled", { title });
    case "closed":
      return t("jobs:settingsTab.seatQuestion.closed", { title });
    default:
      return null;
  }
}

const RAIL_LINK_CLASSES = cn(
  "coarse-hit-target inline-flex items-center rounded-slot border border-transparent px-3 py-1.5 text-fg-muted text-meta no-underline hover:bg-ink-tint hover:no-underline",
  "aria-[current=page]:bg-wire-tint aria-[current=page]:font-semibold aria-[current=page]:text-wire-text",
  // Narrow: the rail folds into a chip row (the mock's 980px fold — below
  // 981, the number the column's `min-[981px]:` carries, D-260). A chip
  // that fits its row keeps one line; one wider than the row alone shrinks to
  // the row and wraps between words (D-260), never past the box.
  "max-[981px]:break-words max-[981px]:rounded-full max-[981px]:border-border-soft max-[981px]:px-3 max-[981px]:py-0.5 max-[981px]:aria-[current=page]:border-transparent",
);

export default function JobSettingsPage({ loaderData, params }: Route.ComponentProps) {
  const { t } = useTranslation("jobs");
  const seatHeadingId = useId();
  const seatFetcher = useFetcher<typeof action>();
  // The one armed seat confirmation at a time (D-197, the D-196 shape): arming
  // another move closes the first question.
  const [armedSeat, setArmedSeat] = useState<RequisitionState | null>(null);
  // The in-flight face (§8, D-253) of the seat's hands on the one fetcher:
  // while a send runs every hand is disabled and the ONE hand whose send it
  // is wears `busy` — the pressed one-press hand, or the trigger a confirmed
  // move's folded question returned to. `fetcher.Form`'s native submit
  // always sends, so the hand is remembered on submit and read only while
  // the fetcher is busy, so it clears with the answer (a cut-off send too:
  // the same button is the retry, D-248).
  const seatBusy = seatFetcher.state !== "idle";
  const [pressedSeat, setPressedSeat] = useState<RequisitionState | null>(null);
  const pressed = seatBusy ? pressedSeat : null;
  // One completion toast per response object; a refusal is the Banner below.
  // Shown only while the fetcher rests, so each refusal enters as a new alert
  // and is spoken even when its words repeat the last one (D-451, D-455).
  const seatRefusal =
    seatFetcher.state === "idle" && seatFetcher.data !== undefined && "error" in seatFetcher.data
      ? seatFetcher.data.error
      : null;
  const consumedSeat = useRef<typeof seatFetcher.data>(undefined);
  useEffect(() => {
    if (
      seatFetcher.state !== "idle" ||
      seatFetcher.data === undefined ||
      consumedSeat.current === seatFetcher.data
    ) {
      return;
    }
    consumedSeat.current = seatFetcher.data;
    if ("ok" in seatFetcher.data && "to" in seatFetcher.data && seatFetcher.data.to !== undefined) {
      toast({
        title: t("settingsTab.seatDone", {
          state: requisitionStateLabel(t, seatFetcher.data.to),
        }),
        dedupeKey: "job-seat-state",
      });
    }
  }, [seatFetcher.state, seatFetcher.data, t]);
  // A send cut off before the verdict (D-248): the seat's own button is the
  // retry; the aspect editor's rows keep their text under the panel's Banner.
  const sendFailed = useSendFailed(seatFetcher.state === "idle" ? seatFetcher.data : undefined);
  // The rail resolves from the router's location so a `?panel=` move needs
  // no loader (shouldRevalidate above); unknown values fall back to the
  // default, and the retired `eval` key lands on the interview lane.
  const [searchParams] = useSearchParams();
  // The panels an EE module added at this rail's seat go after the core
  // panels; a build without a module has none.
  const modulePanels = moduleJobSettingsPanels(editionWebTabs);
  const panel = resolveJobSettingsPanel(
    searchParams.get(JOB_SETTINGS_PANEL_PARAM),
    modulePanels.map((entry) => entry.key),
  );
  const ModulePanel = modulePanels.some((entry) => entry.key === panel)
    ? editionWebTabComponents[editionWebTabKey(jobSettingsPanelSeat.id, panel)]
    : undefined;
  // The seat's moves are exactly the ADR-0066 edges over the RAW state. A
  // derivation-only closed job hides them entirely: republish (on the
  // overview) stays its sole exit, so the two verbs can never coexist. The
  // header chip can say Filled while this card says Accepting applications. The chip
  // speaks the DERIVED display state, the card the raw seat the moves act on.
  const seatMoves = loaderData.canRepublish
    ? []
    : REQUISITION_TRANSITIONS[loaderData.requisitionState];
  const evalStage = panel === "doc-eval" ? ("doc" as const) : ("interview" as const);
  const evalCopy =
    panel === "doc-eval"
      ? {
          testId: "settings-doc-eval",
          heading: t("settingsTab.docEval.heading"),
          sub: t("settingsTab.docEval.sub"),
          empty: t("settingsTab.docEval.empty"),
          placeholder: t("settingsTab.docEval.placeholder"),
          aspects: loaderData.form.doc,
          editorTestId: "doc-aspects",
        }
      : {
          testId: "settings-interview-eval",
          heading: t("settingsTab.interviewEval.heading"),
          sub: t("settingsTab.interviewEval.sub"),
          empty: t("settingsTab.interviewEval.empty"),
          placeholder: t("settingsTab.interviewEval.placeholder"),
          aspects: loaderData.form.interview,
          editorTestId: "interview-aspects",
        };
  return (
    <main className="mx-auto w-full max-w-shell p-6">
      <div className="mx-auto w-full max-w-shell space-y-6">
        <JobTabsHead
          jobId={params.jobId}
          title={loaderData.title}
          facts={{
            requisitionState: loaderData.requisitionState,
            published: loaderData.published,
            hasConvertedHire: loaderData.hasConvertedHire,
          }}
          active="settings"
        />
        <div
          className="grid grid-cols-1 items-start gap-6 min-[981px]:grid-cols-(--settings-cols)"
          style={{ "--settings-cols": "220px minmax(0,1fr)" } as CSSProperties}
        >
          <nav
            ref={pageRailHeight}
            aria-label={t("settingsTab.navLabel")}
            className="flex flex-row flex-wrap gap-1.5 min-[981px]:page-rail min-[981px]:flex-col min-[981px]:gap-0.5"
            data-testid="settings-rail"
          >
            {JOB_SETTINGS_PANELS.map((entry) => (
              <Link
                key={entry.key}
                to={`?${JOB_SETTINGS_PANEL_PARAM}=${entry.key}`}
                aria-current={entry.key === panel ? "page" : undefined}
                className={RAIL_LINK_CLASSES}
                data-testid={`settings-panel-link-${entry.key}`}
              >
                {t(entry.labelKey)}
              </Link>
            ))}
            {modulePanels.map((entry) => (
              <Link
                key={entry.key}
                to={`?${JOB_SETTINGS_PANEL_PARAM}=${entry.key}`}
                aria-current={entry.key === panel ? "page" : undefined}
                className={RAIL_LINK_CLASSES}
                data-testid={entry.testId}
              >
                {t(entry.label)}
              </Link>
            ))}
          </nav>
          {ModulePanel !== undefined ? (
            // A module's panel is rendered with no props: it reads the job's
            // id from the route's params and what it shows through the
            // module's own routes, as the core's panels read theirs.
            <ModulePanel />
          ) : panel === "seat" ? (
            // A frame (D-410): a replaced seat hand's focus lands on this card.
            <Card
              data-testid="settings-seat"
              role="group"
              aria-labelledby={seatHeadingId}
              className="max-w-xl outline-none"
              {...LIST_FRAME_PROPS}
            >
              <CardTitle id={seatHeadingId} className="text-meta">
                {t("settingsTab.seatHeading")}
              </CardTitle>
              <p className="m-0 mt-2 text-fg-muted text-sub" data-testid="settings-seat-state">
                {t("settingsTab.seatState", {
                  state: requisitionStateLabel(t, loaderData.requisitionState),
                })}
              </p>
              {seatMoves.length > 0 ? (
                // A factual state change, so the buttons stay neutral (the
                // overview rail's grammar before the relocation).
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  {seatMoves.map((to: RequisitionState) => {
                    const label = t("settingsTab.seatTo", {
                      state: requisitionStateLabel(t, to),
                    });
                    const question = seatQuestion(t, to, loaderData.title);
                    if (!CONFIRMED_SEAT_MOVES.has(to) || question === null) {
                      // Reopening stays one press: it only gives the
                      // acceptance back to the candidate side. Its answer
                      // takes the hand off the page — accepted or refused
                      // over a state moved elsewhere, the reloaded moves no
                      // longer hold it — so its focus lands on the card
                      // (D-459); the confirmed moves' returned trigger
                      // already lands there (D-410).
                      return (
                        <seatFetcher.Form
                          key={to}
                          method="post"
                          className="inline-flex"
                          onSubmit={() => {
                            watchHandPressedInSection();
                            setPressedSeat(to);
                          }}
                        >
                          <input type="hidden" name="intent" value="requisition" />
                          <input type="hidden" name="to" value={to} />
                          <Button
                            type="submit"
                            size="sm"
                            disabled={seatBusy}
                            busy={pressed === to}
                            data-testid={`room-seat-to-${to}`}
                          >
                            {label}
                          </Button>{" "}
                        </seatFetcher.Form>
                      );
                    }
                    const armed = armedSeat === to;
                    return (
                      // A move off acceptance asks once in place before it
                      // moves (D-197 — the D-196 armed-form shape, no modal):
                      // the idle face is the verb, the armed face names the
                      // job and what the candidate side sees, on its own full
                      // row of the wrapping button line. The form submits
                      // only from the armed step, and the dispatch disarms it
                      // — the returned trigger wears the in-flight face.
                      <seatFetcher.Form
                        key={to}
                        method="post"
                        className={cn("inline-flex", armed && "basis-full")}
                        onSubmit={(event) => {
                          if (!armed) {
                            event.preventDefault();
                            return;
                          }
                          setArmedSeat(null);
                          setPressedSeat(to);
                        }}
                      >
                        <input type="hidden" name="intent" value="requisition" />
                        <input type="hidden" name="to" value={to} />
                        <Confirm
                          armed={armed}
                          onArmedChange={(next) => setArmedSeat(next ? to : null)}
                          className="w-full"
                          question={
                            <span data-testid={`room-seat-question-${to}`}>{question}</span>
                          }
                          trigger={
                            <Button
                              size="sm"
                              disabled={seatBusy}
                              busy={pressed === to}
                              data-testid={`room-seat-to-${to}`}
                            >
                              {label}
                            </Button>
                          }
                        >
                          <Button
                            type="submit"
                            size="sm"
                            disabled={seatBusy}
                            data-testid={`room-seat-confirm-${to}`}
                          >
                            {label}
                          </Button>
                        </Confirm>
                      </seatFetcher.Form>
                    );
                  })}
                </div>
              ) : null}
              {seatRefusal !== null ? (
                <Banner variant="error" className="mt-2" data-testid="room-seat-error">
                  {seatRefusal}
                </Banner>
              ) : null}
              {sendFailed === "own" ? <SendFailedBanner className="mt-2" /> : null}
            </Card>
          ) : (
            // The two aspect panels are the SAME part over different lanes — only the lane and its copy differ.
            <section aria-label={evalCopy.heading} data-testid={evalCopy.testId}>
              <h2 className="m-0 mb-1 font-bold text-fg text-title">{evalCopy.heading}</h2>
              <p className="m-0 mb-3 text-fg-muted text-meta">{evalCopy.sub}</p>
              {sendFailed === "other" ? <SendFailedBanner className="mb-3" /> : null}
              <Card className="max-w-2xl">
                <AspectListEditor
                  stage={evalStage}
                  aspects={evalCopy.aspects}
                  empty={evalCopy.empty}
                  placeholder={evalCopy.placeholder}
                  data-testid={evalCopy.editorTestId}
                />
              </Card>
            </section>
          )}
        </div>
      </div>
    </main>
  );
}

/** A send cut off before the server's verdict stays in the face (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
