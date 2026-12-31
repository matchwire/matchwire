import {
  EVALUATION_COMMENT_MAX_LENGTH,
  type EvaluationAspectAnswerInput,
  type JobEvalAspect,
  STRICT_UUID_PATTERN,
} from "@matchwire/schema";
import { type CSSProperties, type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  data,
  redirect,
  type ShouldRevalidateFunction,
  useFetcher,
  useNavigate,
  useSearchParams,
} from "react-router";
import { EvaluationCandidatePanel } from "../components/evaluation-candidate-panel";
import { evaluationRequestRefusalLabel } from "../components/evaluation-request-labels";
import {
  type EvaluationPanelErrors,
  EvaluationRequestPanelFields,
  EvaluationRequestReadOnly,
  KICKER_CLASSES,
} from "../components/evaluation-request-panel";
import { evaluationRequestStatusLabels } from "../components/evaluation-request-labels";
import { SkillChip } from "../components/skill-chip";
import { Banner } from "../components/ui/banner";
import { Button } from "../components/ui/button";
import { Chip } from "../components/ui/chip";
import { EmptyState } from "../components/ui/empty-state";
import { FormErrorSummary } from "../components/ui/form-error-summary";
import { PageHeader } from "../components/ui/page-header";
import { PersonChip } from "../components/ui/person-chip";
import { SECTION_HEADING_CLASSES } from "../components/ui/section-heading";
import { toast } from "../components/ui/toast";
import {
  loadEvaluationRequestDetail,
  loadRequestAspects,
  saveRequestEvaluation,
} from "../evaluation-requests.server";
import { getInstance } from "../i18n/i18next.server";
import { parseAspectAnswerFields, unansweredRequiredIndices } from "../lib/aspect-answer-form";
import { pageRailHeight } from "../lib/page-rail-height";
import { useDeviceTimeZone } from "../lib/use-device-time-zone";
import { formatZonedDateTime } from "../lib/zoned-time";
import { handleRewriteField } from "../rewrite-action.server";
import { EVALUATION_DETAIL_PARAM, isOverlayOnlyMove } from "../lib/overlay-revalidate";
import { getStaffTimeZone } from "../staff-availability.server";
import { requireStaffSession, signOutStaffHeaders } from "../staff-session.server";
import { useSendFailed } from "../lib/use-send-failed";
import type { Route } from "./+types/evaluation-request-detail";
import { SendFailedBanner } from "../components/ui/send-failed-banner";
import { isTransportFailed, guardTransport } from "../lib/transport-failure";

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

/**
 * The evaluation page: the evaluator, requester, or an admin can
 * view one card per requested candidate; anyone else receives the same 404
 * with no existence oracle. The evaluator's rail carries the hand — overall
 * grade, this job's aspects, the comment with Polish — saved on the REQUEST
 * ITEM through `saveEvaluationRequestItem` (the request path's own
 * evaluation; the organization quick grade is never touched here). The
 * requester and admins see the saved evaluation read-only in the same seat.
 * Candidate data loads for the item set ONLY; every shown card is logged
 * through `recordImpressions` (exposure-or-fail, ADR-0072).
 */
export async function loader({ request, params, context }: Route.LoaderArgs) {
  const session = await requireStaffSession(request);
  const { t } = getInstance(context);
  if (!STRICT_UUID_PATTERN.test(params.requestId)) {
    throw data(t("evaluationRequests:detail.notFound"), { status: 404 });
  }
  const [detail, timeZone] = await Promise.all([
    loadEvaluationRequestDetail(
      { organizationId: session.organizationId },
      { requestId: params.requestId, viewerPersonId: session.personId },
    ),
    // Load the saved zone; the component falls back to the device zone.
    getStaffTimeZone(session.personId),
  ]);
  if (detail === null) {
    throw data(t("evaluationRequests:detail.notFound"), { status: 404 });
  }
  if ("signedOut" in detail) {
    throw redirect("/org/signin", { headers: await signOutStaffHeaders(request) });
  }
  return {
    metaTitle: t("evaluationRequests:detail.metaTitle"),
    ...detail,
    timeZone,
    saved: new URL(request.url).searchParams.get("saved") === "1",
  };
}

/**
 * Parse the hand's form against the SERVER's own lane definitions — the
 * shared `aspect:<i>` grammar (aspect-answer-form.ts): a form that names its
 * aspects is read name by name, one that does not is read by index. Per
 * definition type: choice = the picked option's text (radio; "" or
 * absent = unanswered), multi = every picked option (checkboxes; none =
 * unanswered), text = the trimmed body (empty = unanswered). `grade` is the
 * form's own required field: `gradeSelected` is false when NO radio was
 * picked (no grade is the explicit "" pick). `null` = a malformed post (forged
 * lengths/duplicates the contract would refuse) — the caller 400s.
 */
function parseRequestEvaluationForm(
  form: FormData,
  aspects: readonly JobEvalAspect[],
): {
  grade: "S" | "A" | "B" | null;
  gradeSelected: boolean;
  aspectAnswers: (EvaluationAspectAnswerInput | null)[];
  aspectLabels?: string[];
  note: string;
} | null {
  const grade = form.get("grade");
  if (grade !== null && grade !== "S" && grade !== "A" && grade !== "B" && grade !== "") {
    return null;
  }
  // The shared `aspect:<i>` field grammar (aspect-answer-form.ts) — one home
  // for this page and the doc-decision card.
  const answered = parseAspectAnswerFields(form, aspects);
  if (answered === null) return null;
  const rawNote = form.get("note");
  return {
    grade: grade === "" || grade === null ? null : grade,
    gradeSelected: grade !== null,
    ...answered,
    note: typeof rawNote === "string" ? rawNote : "",
  };
}

/** Inline evaluation saves are scoped to candidates in this request; Polish rides the same gate. */
export async function action({ request, params, context }: Route.ActionArgs) {
  const session = await requireStaffSession(request);
  const { t } = getInstance(context);
  if (!STRICT_UUID_PATTERN.test(params.requestId)) {
    throw data(t("evaluationRequests:detail.notFound"), { status: 404 });
  }
  const orgContext = { organizationId: session.organizationId };
  const form = await request.formData();
  if (form.get("_action") === "rewrite-field") {
    // The comment's Polish — behind the staff gate this route already owns
    // (ADR-0098: the handler runs only after a realm gate). Persists nothing.
    return handleRewriteField(form, {
      rateLimitKey: `${session.organizationId}:${session.personId}`,
      t,
    });
  }
  if (form.get("_action") !== "save-evaluation") {
    return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
  }
  const personId = form.get("personId");
  if (typeof personId !== "string" || !STRICT_UUID_PATTERN.test(personId)) {
    return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
  }
  // The SERVER's own lane definitions drive the parse — the client never
  // declares the form's shape (visibility = the loader's rule; 404 alike).
  const aspects = await loadRequestAspects(orgContext, {
    requestId: params.requestId,
    viewerPersonId: session.personId,
  });
  if (aspects === null) {
    throw data(t("evaluationRequests:detail.notFound"), { status: 404 });
  }
  const parsed = parseRequestEvaluationForm(form, aspects);
  if (parsed === null) {
    return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
  }
  if (parsed.note.length > EVALUATION_COMMENT_MAX_LENGTH) {
    return data({ error: t("candidates:candidateDetail.commentTooLong") }, { status: 400 });
  }
  // The form requires an overall grade choice. Only an explicit choice of
  // no grade stores NULL. Missing radio input triggers the same inline
  // field error the client check shows, forged posts included.
  if (!parsed.gradeSelected) {
    return data(
      {
        error: t("evaluationRequests:detail.overallRequiredError"),
        personId,
        missing: { grade: true },
      },
      { status: 400 },
    );
  }
  // The write gate lives in the choke: a candidate outside the request is
  // `person_not_found`, a non-evaluator is `not_evaluator` — both 400 here
  // (the visibility rule is the loader's; a write never becomes an oracle).
  const result = await saveRequestEvaluation(orgContext, {
    requestId: params.requestId,
    personId,
    actorPersonId: session.personId,
    grade: parsed.grade,
    aspectAnswers: parsed.aspectAnswers,
    ...(parsed.aspectLabels !== undefined && { aspectLabels: parsed.aspectLabels }),
    note: parsed.note,
  });
  if ("refused" in result) {
    if (result.refused === "request_not_found") {
      throw data(t("evaluationRequests:detail.notFound"), { status: 404 });
    }
    if (result.refused === "required_unanswered") {
      // The refusal names the blank indices — the page flags exactly those
      // fields inline and in the card's summary (D-215), the same seat the
      // client check uses.
      return data(
        {
          error: evaluationRequestRefusalLabel(t, result.refused),
          personId,
          missing: { aspects: result.missingIndices ?? [] },
        },
        { status: 400 },
      );
    }
    return data({ error: evaluationRequestRefusalLabel(t, result.refused) }, { status: 400 });
  }
  // A `_panel`-marked fetcher post answers JSON — no redirect, so the page's
  // URL and scroll survive, the OTHER cards' in-progress notes keep their
  // DOM state, and revalidation updates the saved card's chip and the
  // progress counter. The hidden marker rides no-JS native posts
  // too (they receive JSON); the marker-less `?saved=1`
  // redirect below stays for direct posts without the marker.
  if (form.get("_panel") === "1") return { ok: true as const };
  throw redirect(`/evaluation-requests/${params.requestId}?saved=1`);
}

const ENTRY_CLASSES = "rounded-card border border-border-soft bg-surface p-5 shadow-card";

export default function EvaluationRequestDetailPage({
  loaderData,
  actionData,
  params,
}: Route.ComponentProps) {
  const { t, i18n } = useTranslation("evaluationRequests");
  const { request, requesterName, candidates, aspects, viewerIsEvaluator } = loaderData;
  // The seat's word (ADR-0229): a request on the agreed terms names no job, so
  // the topic word stands where the job title stands (D-061's reuse); a job
  // seat whose job is gone keeps the gone-job placeholder.
  const jobTitle =
    loaderData.jobTitle ??
    (request.agreementId !== null ? t("messages:thread.topicAgreedTerms") : t("list.jobGone"));
  const deviceTimeZone = useDeviceTimeZone();
  const effectiveTimeZone = loaderData.timeZone ?? deviceTimeZone;
  const dateTimeLabel = (value: string) =>
    formatZonedDateTime(new Date(value), effectiveTimeZone, i18n.language);
  const statusLabels = evaluationRequestStatusLabels(t);
  const evaluatedCount = request.items.filter((item) => item.evaluated).length;
  const rewriteAction = `/evaluation-requests/${params.requestId}`;
  // The candidate details panel uses the URL (`?open=<personId>`): the SlideOver opens
  // on it, Escape and Close hand it back, and focus returns to the opener.
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const rawOpen = searchParams.get(EVALUATION_DETAIL_PARAM);
  const openCandidate =
    rawOpen === null ? null : (candidates.find((c) => c.personId === rawOpen) ?? null);
  const opener = useRef<HTMLElement | null>(null);
  const openDetails = (personId: string, element: HTMLElement) => {
    opener.current = element;
    const next = new URLSearchParams(searchParams);
    next.set(EVALUATION_DETAIL_PARAM, personId);
    navigate(`?${next.toString()}`, { replace: true, preventScrollReset: true });
  };
  const closeDetails = () => {
    const next = new URLSearchParams(searchParams);
    next.delete(EVALUATION_DETAIL_PARAM);
    const query = next.toString();
    navigate(query === "" ? "." : `?${query}`, { replace: true, preventScrollReset: true });
  };
  // Every card's save posts through ONE shared fetcher with the `_panel`
  // marker (the RoomFormEnv stance): no navigation, no redirect — the saved
  // card's chip and the progress counter update through revalidation while
  // the other cards' uncontrolled notes keep their DOM state. The armed ref
  // (the engagement-detail idiom) keeps stale fetcher data from re-firing
  // the toast on later revalidations.
  const saveFetcher = useFetcher<typeof action>();
  const saveArmed = useRef(false);
  // Inline field errors per candidate card — written by the client check on
  // submit and by the server's field-shaped 400s (the same shape). Every
  // write is a NEW object: the card's FormErrorSummary reads that identity
  // as the arrival that takes focus (D-215).
  const [inlineErrors, setInlineErrors] = useState<Record<string, EvaluationPanelErrors>>({});
  useEffect(() => {
    if (saveFetcher.state === "submitting" || saveFetcher.data === undefined || !saveArmed.current)
      return;
    saveArmed.current = false;
    const result = saveFetcher.data;
    // Success confirms with the existing catalog string — the one visible
    // confirmation on a re-save; `dedupeKey` keeps repeats from stacking.
    // The `?saved=1` Banner stays the marker-less leg's display.
    if ("ok" in result) {
      toast({ title: t("detail.saved"), variant: "success", dedupeKey: "evaluation-saved" });
      return;
    }
    // A field-shaped 400 (no overall grade selected / required aspects blank — the
    // forged-POST backbone) lands in the SAME inline seat the client uses.
    if ("missing" in result && "personId" in result) {
      const missing = result.missing as { grade?: boolean; aspects?: number[] };
      setInlineErrors((previous) => ({
        ...previous,
        [result.personId as string]: {
          grade: missing.grade === true,
          aspects: missing.aspects ?? [],
        },
      }));
    }
  }, [saveFetcher.state, saveFetcher.data, t]);
  // Fetcher refusals that no field owns (the comment over 300 characters, a
  // malformed post) are the page's one-sentence refusal box, which takes
  // focus on arrival (D-215 (a)); field-shaped ones render inline at their
  // own card instead. `?? actionData` keeps the marker-less leg's display
  // (the candidate-detail merge shape).
  const fetcherError =
    saveFetcher.data !== undefined &&
    "error" in saveFetcher.data &&
    !("missing" in saveFetcher.data)
      ? saveFetcher.data.error
      : null;
  const actionError =
    actionData !== undefined && "error" in actionData && !("missing" in actionData)
      ? actionData.error
      : null;
  const errorText = fetcherError ?? actionError;
  // The answer that carried the sentence is the box's arrival: pressing save
  // again and getting the same sentence back is a new answer and takes focus.
  const errorAnswer = fetcherError !== null ? saveFetcher.data : actionData;
  // A save cut off before the verdict keeps every card's grade and notes; the
  // card's own save is the retry (D-248).
  const sendFailed = useSendFailed(saveFetcher.state === "idle" ? saveFetcher.data : actionData);
  // The marker-less (no-JS) leg's field-shaped 400 arrives as actionData with
  // no fetcher effect to write state — fold it into the same inline seat so
  // the flagged fields stay visible on the full-document response too.
  // Memoised on `actionData`: the errors object's identity is the summary's
  // arrival, so one response is one arrival, not one per render.
  const actionInline = useMemo(() => {
    const isFieldShapedRefusal =
      actionData !== undefined && "missing" in actionData && "personId" in actionData;
    return isFieldShapedRefusal
      ? {
          personId: actionData.personId as string,
          errors: {
            grade: (actionData.missing as { grade?: boolean }).grade === true,
            aspects: (actionData.missing as { aspects?: number[] }).aspects ?? [],
          } satisfies EvaluationPanelErrors,
        }
      : null;
  }, [actionData]);
  const inlineErrorsFor = (personId: string): EvaluationPanelErrors | undefined =>
    inlineErrors[personId] ??
    (actionInline !== null && actionInline.personId === personId ? actionInline.errors : undefined);
  // The client-side required check: block the post and flag the fields —
  // the server refusal remains the backbone for anything that slips past.
  const handleSaveSubmit = (personId: string) => (event: FormEvent<HTMLFormElement>) => {
    const parsed = parseRequestEvaluationForm(new FormData(event.currentTarget), aspects);
    if (parsed !== null) {
      const missingAspects = unansweredRequiredIndices(aspects, parsed.aspectAnswers);
      if (!parsed.gradeSelected || missingAspects.length > 0) {
        event.preventDefault();
        setInlineErrors((previous) => ({
          ...previous,
          [personId]: { grade: !parsed.gradeSelected, aspects: missingAspects },
        }));
        return;
      }
    }
    setInlineErrors((previous) => ({ ...previous, [personId]: {} }));
    saveArmed.current = true;
  };
  // The lead line says where the request came from: the interview (the
  // workflow's request names nobody) or the colleague who asked.
  const lead =
    request.origin === "interview" && loaderData.interviewStartsAt !== null ? (
      <span data-testid="request-lead-interview">
        {t("detail.interviewLead", {
          date: dateTimeLabel(loaderData.interviewStartsAt),
          job: jobTitle,
        })}
      </span>
    ) : (
      <>
        <span data-testid="request-lead-requester">
          {request.origin === "interview"
            ? t("detail.workflowRequester")
            : t("list.requester", { name: requesterName ?? t("list.unknownMember") })}
        </span>{" "}
        <span className="text-fg-faint">
          {t("list.requestedAt", { date: dateTimeLabel(request.createdAt) })}
        </span>
      </>
    );
  return (
    <main className="mx-auto w-full max-w-shell p-6">
      <div className="mx-auto w-full max-w-shell space-y-5">
        <PageHeader
          breadcrumbs={[
            { label: t("list.title"), href: "/evaluation-requests", testId: "back-to-requests" },
            { label: t("detail.title") },
          ]}
          // Inert text — the evaluator surface never links into /jobs. The
          // state and progress chips stand beside the h1, not inside it.
          title={
            <span className="wrap-anywhere" data-testid="request-job-title">
              {jobTitle}
            </span>
          }
          titleAside={
            <>
              <Chip tier={2} data-testid="request-status">
                {statusLabels[request.status]}
              </Chip>
              <Chip tier={2} data-testid="request-progress">
                {t("list.progress", {
                  evaluated: String(evaluatedCount),
                  total: String(request.items.length),
                })}
              </Chip>
            </>
          }
          description={<span className="text-fg-muted text-meta">{lead}</span>}
        />

        {loaderData.saved ? (
          <Banner variant="success" data-testid="evaluation-saved-notice">
            {t("detail.saved")}
          </Banner>
        ) : null}
        {errorText !== null && errorAnswer !== undefined ? (
          <FormErrorSummary testId="evaluation-error" answer={errorAnswer}>
            {errorText}
          </FormErrorSummary>
        ) : null}
        {sendFailed !== null ? <SendFailedBanner /> : null}

        <section>
          <h2 className="sr-only">{t("detail.candidatesHeading")}</h2>
          <p className="m-0 mb-3 text-fg-faint text-sub" data-testid="detail-blind-note">
            {t("detail.blindNote")}
          </p>
          {candidates.length === 0 ? (
            <EmptyState
              title={t("detail.candidatesGone")}
              // empty-action-none: Evaluators cannot restore candidates removed by the person or the system.
              action={null}
              data-testid="candidates-empty"
            />
          ) : (
            <ul className="m-0 flex list-none flex-col gap-5 p-0" data-testid="request-candidates">
              {candidates.map((candidate) => {
                const requestItem = request.items.find(
                  (entry) => entry.personId === candidate.personId,
                );
                return (
                  <li
                    key={candidate.personId}
                    className="grid grid-cols-1 items-start gap-6 min-[981px]:grid-cols-(--evaluation-cols)"
                    // Evaluation layout: the wide column holds the evaluation
                    // form and the 360px sidebar holds the candidate's materials.
                    style={{ "--evaluation-cols": "minmax(0,1fr) 360px" } as CSSProperties}
                    data-testid={`candidate-${candidate.personId}`}
                  >
                    <div className="order-2 min-w-0 space-y-3 min-[981px]:order-1">
                      {/* Handoff (R5): the doc-stage note, at the head of the
                          hand — interview lane only; absent = no section. */}
                      {request.origin === "interview" && candidate.handoff !== null ? (
                        <section
                          className="rounded-card border border-border-soft bg-ink-tint p-4"
                          data-testid={`evaluation-handoff-${candidate.personId}`}
                        >
                          <p className={KICKER_CLASSES}>{t("detail.handoffKicker")}</p>
                          <p className="m-0 mt-1.5 whitespace-pre-wrap text-fg text-meta">
                            {candidate.handoff}
                          </p>
                        </section>
                      ) : null}
                      {viewerIsEvaluator ? (
                        /* Persist grade, aspects and the reason through the request item's sole writer. */
                        <saveFetcher.Form
                          method="post"
                          className={`${ENTRY_CLASSES} flex flex-col gap-4`}
                          onSubmit={handleSaveSubmit(candidate.personId)}
                          data-testid={`evaluation-form-${candidate.personId}`}
                        >
                          <h2 className={SECTION_HEADING_CLASSES}>
                            {t("detail.evaluationHeading")}
                          </h2>
                          <input type="hidden" name="_action" value="save-evaluation" />
                          <input type="hidden" name="personId" value={candidate.personId} />
                          <input type="hidden" name="_panel" value="1" />
                          <EvaluationRequestPanelFields
                            evaluation={candidate.evaluation}
                            aspects={aspects}
                            idSuffix={candidate.personId}
                            rewriteAction={rewriteAction}
                            errors={inlineErrorsFor(candidate.personId)}
                          />
                          <div>
                            <Button
                              type="submit"
                              variant="solid"
                              data-testid={`evaluation-save-${candidate.personId}`}
                            >
                              {t("common:action.save")}
                            </Button>
                          </div>
                        </saveFetcher.Form>
                      ) : (
                        <section
                          className={`${ENTRY_CLASSES} flex flex-col gap-3`}
                          data-testid={`evaluation-saved-${candidate.personId}`}
                        >
                          <h2 className={SECTION_HEADING_CLASSES}>{t("detail.savedHeading")}</h2>
                          <EvaluationRequestReadOnly
                            evaluation={candidate.evaluation}
                            idSuffix={candidate.personId}
                          />
                        </section>
                      )}
                    </div>
                    <div
                      ref={pageRailHeight}
                      className="order-1 min-w-0 min-[981px]:order-2 min-[981px]:page-rail"
                    >
                      <section className={ENTRY_CLASSES}>
                        <h2 className={SECTION_HEADING_CLASSES}>{t("detail.candidatesHeading")}</h2>
                        <div className="flex flex-wrap items-center gap-2">
                          <PersonChip
                            name={candidate.name}
                            avatarUrl={candidate.avatarUrl}
                            className="text-body text-fg"
                          />
                          <Chip tier={2} data-testid={`candidate-evaluated-${candidate.personId}`}>
                            {requestItem?.evaluated === true
                              ? t("detail.evaluatedChip")
                              : t("detail.notEvaluatedChip")}
                          </Chip>
                        </div>
                        {candidate.summary !== undefined ? (
                          <p className="mt-2 mb-0 text-fg text-meta">{candidate.summary}</p>
                        ) : null}
                        {candidate.skills.length > 0 ? (
                          <ul className="mt-2 mb-0 flex list-none flex-wrap gap-1.5 p-0">
                            {candidate.skills.slice(0, 8).map((skill) => (
                              <li key={skill.name}>
                                <SkillChip
                                  name={skill.name}
                                  proficiencyLevel={skill.proficiencyLevel}
                                />
                              </li>
                            ))}
                          </ul>
                        ) : null}
                        <div className="mt-3">
                          <Button
                            type="button"
                            size="sm"
                            onClick={(event) =>
                              openDetails(candidate.personId, event.currentTarget)
                            }
                            data-testid={`candidate-open-${candidate.personId}`}
                          >
                            {t("detail.openDetails")}
                          </Button>
                        </div>
                      </section>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
          <p className="m-0 mt-3 text-fg-faint text-sub" data-testid="detail-visibility-note">
            {t("detail.visibilityNote")}
          </p>
        </section>
      </div>
      <EvaluationCandidatePanel
        requestId={params.requestId}
        openPersonId={openCandidate?.personId ?? null}
        openName={openCandidate?.name ?? null}
        onClose={closeDetails}
        returnFocusTo={opener}
      />
    </main>
  );
}

/**
 * The staff settings modal (`?settings=`) and the candidate details
 * SlideOver (`?open=`) both live in the URL as OVERLAY state: opening or
 * closing either — or handing the panel another person — re-runs no loader
 * here, and none in the frame around the page (`isOverlayOnlyMove`, the one
 * judgement both read). A re-run would re-log the cards' exposure (ADR-0072:
 * logged ≡ shown), and with the line down it would take the page the panel
 * was opened over (D-295). Submissions and every other change keep the
 * router default.
 */
export const shouldRevalidate: ShouldRevalidateFunction = (args) => {
  // A send cut off before the verdict changed nothing on the server, and in
  // an outage the re-read would fail and replace the face (D-248).
  if (args.formMethod !== undefined && isTransportFailed(args.actionResult)) return false;
  if (args.formMethod !== undefined) return args.defaultShouldRevalidate;
  if (isOverlayOnlyMove(args.currentUrl, args.nextUrl)) return false;
  return args.defaultShouldRevalidate;
};

/** A send cut off before the server's verdict stays in the face (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
