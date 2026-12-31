import {
  getDb,
  getPersonToken,
  isPersonMutualWithOrganization,
  isPersonSurfacedToStaff,
} from "@matchwire/db";
import { stageAnonymousDetail } from "../anonymous-profile-return.server";
import { candidateDetailPausedPoint } from "@matchwire/edition";
import {
  assessCandidateAgainstPosting,
  assessmentReading,
  claimPathSchema,
  EVALUATION_NOTE_MAX_LENGTH,
  jobLocationsOf,
  STRICT_UUID_PATTERN,
} from "@matchwire/schema";
import { useTranslation } from "react-i18next";
import type { ShouldRevalidateFunction } from "react-router";
import { data, redirect, useFetcher, useNavigate, useSearchParams } from "react-router";
import {
  fileRoomMaterialRequest,
  listCandidateDeclines,
  loadCandidateRoom,
  loadRoomMaterialDeclarations,
  loadRoomMaterials,
  loadRoomMaterialRequests,
  loadConcurrentCandidacyNote,
  loadStaffPersonIds,
  releaseCandidateDecline,
} from "../candidates.server";
import { CandidateAvatar } from "../components/candidate-avatar";
import { RoomBodySections } from "../components/candidate-room/body-sections";
import { RoomFormEnvProvider, roomSending } from "../components/candidate-room/form-env";
import { RoomDeclinesCard } from "../components/candidate-room/declines-card";
import {
  type RoomHandOutcome,
  RoomHandsCard,
  type RoomPostData,
  RoomProposeCard,
  useHandToast,
  useProposalToast,
} from "../components/candidate-room/hands-card";
import { RoomJobPrompt, RoomMatchCard } from "../components/candidate-room/match-card";
import type {
  CandidateRoomPausedView,
  CandidateRoomView,
  RoomJobContext,
} from "../components/candidate-room/types";
import { DecisionFrame } from "../components/decision-frame";
import { FragmentPoint } from "../components/fragment-point";
import { JobReferenceHost } from "../components/job-reference-panel";
import { evaluationRefusalLabel } from "../components/evaluation-labels";
import { changedEvaluationFields, parseEvaluationForm } from "../components/evaluation-panel";
import { isPanelRead, panelCanonicalHref } from "../components/panel-params";
import { evaluationRequestRefusalLabel } from "../components/evaluation-request-labels";
import { proposalRefusalMessage } from "../proposal-refusal.server";
import { poolRefusalLabel } from "../components/talent-pool-labels";
import { Banner } from "../components/ui/banner";
import { Chip } from "../components/ui/chip";
import { ErrorFace } from "../components/shell/route-error";
import { PageHeader } from "../components/ui/page-header";
import { STAFF_HOME_HREF } from "../lib/staff-home";
import { StateChip } from "../components/ui/state-chip";
import { verificationRefusalLabel } from "../components/verification-labels";
import {
  createEvaluationRequest,
  loadEvaluationRequestForm,
  loadOpenEvaluationRequests,
} from "../evaluation-requests.server";
import { loadEvaluation, loadItemEvaluations, saveEvaluation } from "../evaluations.server";
import { getInstance, getLocale } from "../i18n/i18next.server";
import {
  listFormedPairJobOptions,
  loadProposalOptionsForPerson,
  loadProposalTermsOptionForPerson,
  proposeJobsForPerson,
  selectionGpc,
  proposeJobsFromMatchedCandidate,
} from "../intent.server";
import { loadJobConditionRowViews } from "../job-conditions.server";
import { loadJobFitViewState } from "../job-fit.server";
import { formatDate } from "../lib/intl-format";
import {
  shouldRevalidateAfterWrite,
  shouldRevalidateResidentRead,
} from "../lib/selection-revalidate";
import { shouldRevalidateIgnoringSettings } from "../lib/settings-revalidate";
import { useDeviceTimeZone } from "../lib/use-device-time-zone";
import { isNewMatchingPaused } from "../matching-pause.server";
import { loadJobPosting } from "../jobs.server";
import { displayOccupations } from "../occupation-names.server";
import { requireFullStaff } from "../org.server";
import { addMember, loadDiscoveryPoolContext, toggleWatchlist } from "../pools.server";
import { signOutStaffHeaders } from "../staff-session.server";
import { loadCandidateVerificationPanel, verifyClaim } from "../verification.server";
import { useSendFailed } from "../lib/use-send-failed";
import type { Route } from "./+types/candidate-detail";
import { SendFailedBanner } from "../components/ui/send-failed-banner";
import {
  guardRead,
  guardTransport,
  isTransportFailed,
  pageLoaderData,
} from "../lib/transport-failure";

export function meta({ loaderData }: Route.MetaArgs) {
  // A panel read that did not arrive names no document.
  return [
    {
      title:
        loaderData !== undefined && "metaTitle" in loaderData ? loaderData.metaTitle : "matchwire",
    },
  ];
}

/**
 * The employer-facing candidate room: the canonical profile as the body
 * (facts) and a sidebar to compare fit, save the candidate, request an evaluation or propose terms.
 * Nonexistent and cross-organization ids, and every person other than the
 * viewer who never surfaced to the organization through a job this staff
 * member can see (a match card, a job-stamped exposure, the person's own
 * interest or the organization's proposal — `isPersonSurfacedToStaff`),
 * produce the same not-found (no existence oracle) — returned as a
 * status-404 `view: null` and rendered in-page, so a host reading this
 * loader through a fetcher keeps its own page intact; intent AND
 * preferences render ONLY while the
 * candidate's openToWork is on (ADR-0084/EE18 — gated loader-side, off the
 * wire when off); no protected attributes exist to render (structurally
 * absent from the canonical schema). This route logs NO impression
 * (deliberate navigation, not ranked exposure) — the `?job=` posting read
 * adds none either.
 */
export async function loader({ request, params, context }: Route.LoaderArgs) {
  const session = await requireFullStaff(request, context);
  const { t } = getInstance(context);
  const orgContext = { organizationId: session.organizationId };
  // The indistinguishable not-found: status 404 with a null view, rendered
  // in-page (never a thrown boundary — a panel host must not lose its list).
  const notFound = () =>
    data({ metaTitle: t("common:notFound.metaTitle"), view: null }, { status: 404 });
  const locale = getLocale(context);
  const isSelf = params.personId === session.personId;
  // Judged in this order: the person exists (the token read — no profile),
  // the person surfaced to this staff member, and then the zero-credit fold
  // (ADR-0133, D-136 (2)): the organization's new matching is paused and the
  // pair is not mutual (the credit engine's own definition: a
  // `mutual_interest` row). Then the page is the paused sentence alone, at
  // 200, with only the way back on the wire; one's own page and every mutual
  // person keep today's room. A missing, malformed or never-surfaced id is
  // the not-found before any pause read.
  if (!isSelf) {
    const personToken = STRICT_UUID_PATTERN.test(params.personId)
      ? await getPersonToken(getDb(), params.personId)
      : null;
    if (personToken === null) return notFound();
    if (
      !(await isPersonSurfacedToStaff(
        getDb(),
        orgContext,
        { personId: session.personId },
        params.personId,
      ))
    ) {
      return notFound();
    }
    if (
      (await isNewMatchingPaused(session.organizationId)) &&
      !(await isPersonMutualWithOrganization(getDb(), {
        organizationId: session.organizationId,
        personToken,
      }))
    ) {
      const pausedJobParam = new URL(request.url).searchParams.get("job") ?? "";
      const pausedRecord =
        pausedJobParam === ""
          ? null
          : await loadJobPosting(orgContext, session.personId, pausedJobParam);
      const view: CandidateRoomPausedView = {
        kind: "paused",
        job:
          pausedRecord !== null && pausedRecord.publishedAt !== null
            ? { jobId: pausedRecord.jobId, title: pausedRecord.posting.title }
            : null,
      };
      return { metaTitle: t("candidates:candidateDetail.profileHeading"), view };
    }
  }
  const room = await loadCandidateRoom(orgContext, params.personId, locale);
  if (room === null) {
    return notFound();
  }
  // The rail's inline request form reads the same bounded organization pair the
  // pool bulk form does — loaded unconditionally, in parallel. The
  // pending evaluation status rides along: while an open request includes this
  // person, the hands card shows the fact instead of the request hand.
  const [poolContext, requestForm, openRequests, declines, itemEvaluations] = await Promise.all([
    loadDiscoveryPoolContext(orgContext, session.personId),
    loadEvaluationRequestForm(orgContext, session.personId),
    loadOpenEvaluationRequests(orgContext, [params.personId], session.personId),
    // The rail's decline state face — active rows, bounded.
    listCandidateDeclines(orgContext, session.personId, params.personId),
    // The team evaluation rollup: the request path's saved
    // evaluations, read under this viewer's job visibility.
    loadItemEvaluations(orgContext, params.personId, session.personId),
  ]);
  // Evaluations are organization-shared; null means the candidate has never been evaluated.
  const evaluation = await loadEvaluation(
    orgContext,
    { personId: session.personId },
    params.personId,
  );
  // Verification controls render only for org members; the write choke point
  // independently enforces the same restriction.
  const verification = await loadCandidateVerificationPanel(
    orgContext,
    params.personId,
    session.personId,
  );
  if (verification === null) {
    return notFound();
  }
  // ADR-0159 disclosed materials: the gate composes inside the choke; the
  // room passes its surface level (full). Zero rows hide the section.
  const materials = await loadRoomMaterials(orgContext, params.personId);
  // Mark staff candidates, and suppress the interest card on one's own page.
  const isStaff = (await loadStaffPersonIds(orgContext, [params.personId])).length > 0;

  // R3 `?job=` context: organization-scoped read + published gate. Missing,
  // malformed, unknown, unpublished, and cross-organization ids all degrade to the
  // SAME contextless state (no existence oracle).
  const url = new URL(request.url);
  const jobParam = url.searchParams.get("job") ?? "";
  const record =
    jobParam === "" ? null : await loadJobPosting(orgContext, session.personId, jobParam);
  let job: RoomJobContext | null = null;
  if (record !== null && record.publishedAt !== null) {
    const posting = record.posting;
    // Verdicts come from the SAME predicate the search count runs, computed
    // here so the raw profile stays server-side — and only for an openToWork
    // candidate (preference-derived bits stay off the wire for a closed one,
    // matching the table's absence).
    // The fold's anonymous projection omits `basics` and the intent
    // fields, none of which the assessment (or the registered-condition
    // read) reads — an empty basics block satisfies the parameter type
    // without inventing identity.
    const roomProfile = "basics" in room.profile ? room.profile : { ...room.profile, basics: {} };
    const assessment =
      room.view.preferences === undefined
        ? null
        : assessCandidateAgainstPosting(roomProfile, posting);
    const isClosedCandidate = assessment === null;
    const [concurrent, fit, jobConditions] = await Promise.all([
      // The context line (ADR-0136): a bounded (organization × person) read;
      // non-null only while this job's candidacy AND another same-organization
      // candidacy are both ACTIVE.
      loadConcurrentCandidacyNote(orgContext, {
        personId: params.personId,
        jobId: record.jobId,
        viewerPersonId: session.personId,
      }),
      // Fit summary and verdict table: the stored criteria-fit state for this pair —
      // read-only; generation happens in the nightly scan.
      loadJobFitViewState(orgContext, {
        personId: params.personId,
        jobId: record.jobId,
      }),
      // Saved job conditions: the job's rows read against the SAME profile
      // expression the assessment folds, under the same openToWork gate — a
      // closed candidate's wire carries no preference-derived bit.
      isClosedCandidate
        ? Promise.resolve(null)
        : loadJobConditionRowViews(orgContext, session.personId, record.jobId, roomProfile),
    ]);
    job = {
      jobId: record.jobId,
      title: posting.title,
      assessment,
      fit,
      ...(jobConditions !== null && { jobConditions }),
      // Return verdicts with the summary so every panel shows the same assessment.
      reading: isClosedCandidate ? null : assessmentReading(assessment),
      conditions: {
        occupations: (await displayOccupations(locale, posting.occupations ?? [])).map(
          (entry) => entry.name,
        ),
        anywhere: posting.remote === "full" && posting.applicantLocation?.type === "anywhere",
        ...(jobLocationsOf(posting).length > 0 && { jobLocations: jobLocationsOf(posting) }),
        ...(posting.remote !== undefined && { remote: posting.remote }),
        ...(posting.baseSalary !== undefined && { baseSalary: posting.baseSalary }),
        ...(posting.officeFrequency !== undefined && { officeFrequency: posting.officeFrequency }),
        ...(posting.employmentType !== undefined && { employmentType: posting.employmentType }),
      },
      ...(concurrent !== null && { concurrent }),
    };
    // The decline context line: an active job-scoped decline on a
    // DIFFERENT same-organization job — latest one only, derived from the
    // rail's already-loaded bounded read. While an org-wide company_unfit is
    // active the rail face owns the story and this line stays absent. A
    // decline on the agreed terms is a record, not another job's suppression
    // (ADR-0229): it lists on the rail and never raises this line.
    if (!declines.some((entry) => entry.kind === "company_unfit")) {
      const elsewhere = declines.find(
        (entry) =>
          entry.kind !== "company_unfit" && entry.jobId !== null && entry.jobId !== record.jobId,
      );
      // A job seat always titles (CASCADE FK) — the null arm is the type's, not a case.
      if (elsewhere !== undefined && elsewhere.jobTitle !== null) {
        job.declinedElsewhere = { otherJobTitle: elsewhere.jobTitle };
      }
    }
  }
  // Without a `?job=` context there is nothing to compare — the selector
  // picks the comparison table's context, and choosing one navigates to `?job=`. The
  // options are the FORMED pairs only (ADR-0143).
  const jobOptions =
    job === null
      ? await listFormedPairJobOptions(orgContext, session.personId, { personId: params.personId })
      : [];
  // The proposal picker (product canon §3 4., D-058): every published job of
  // the organization, independent of the `?job=` context; the row's fit
  // fold rides only while the candidate is open (the table's own gate).
  // Never on one's own page — the write refuses a self pair too.
  const proposal = isSelf
    ? []
    : await loadProposalOptionsForPerson(orgContext, session.personId, {
        personId: params.personId,
        profile:
          room.view.preferences === undefined
            ? null
            : "basics" in room.profile
              ? room.profile
              : { ...room.profile, basics: {} },
      });
  // The picker's terms row: the pair's standing agreement record,
  // always proposable — never on one's own page either.
  const proposalTerms = isSelf
    ? null
    : await loadProposalTermsOptionForPerson(orgContext, session.personId, {
        personId: params.personId,
      });

  // The pair's material asks: only with a job context, and only
  // when the pair has a relationship container to ask under (null hides the
  // section AND the hand — the filing choke's own no_relationship gate).
  const materialRequests =
    job === null
      ? null
      : await loadRoomMaterialRequests(orgContext, {
          personId: params.personId,
          jobId: job.jobId,
        });
  // The posting's declarations still ahead of the pair: the ask
  // schedule renders only beside the request list (the same job-context +
  // relationship gates), composed from the already-loaded posting.
  const materialDeclarations =
    record === null || job === null || materialRequests === null
      ? null
      : await loadRoomMaterialDeclarations(orgContext, {
          personId: params.personId,
          requirements: record.posting.materialRequirements ?? [],
          requests: materialRequests,
        });
  const materialAskedParam = url.searchParams.get("materialAsked");

  const view: CandidateRoomView = {
    ...room.view,
    poolContext,
    evaluation,
    itemEvaluations,
    // The verification panel is full-only (ADR-0200): the anonymous arm
    // renders the room without it.
    verification: verification === "anonymous" ? null : verification,
    isStaff,
    isSelf,
    job,
    jobOptions,
    proposal,
    proposalTerms,
    requestForm,
    openRequest: openRequests[params.personId] ?? null,
    declines,
    // The send's landing note (`?requested=1`) — the room stays the surface.
    requested: url.searchParams.get("requested") === "1",
    materials,
    materialRequests,
    materialDeclarations,
    materialAsked:
      materialAskedParam === "sent" || materialAskedParam === "auto" ? materialAskedParam : null,
  };
  if (!isSelf && view.kind === "anonymous")
    stageAnonymousDetail(
      context,
      { ...orgContext, surface: "candidate-detail", personId: view.personId },
      view,
    );
  return {
    metaTitle: t("candidates:candidateDetail.metaTitle", {
      name:
        room.view.kind === "identified"
          ? room.view.name
          : t("candidates:candidateDetail.anonymousName", { handle: room.view.handle }),
    }),
    view,
  };
}

// STRICT_UUID_PATTERN (not the lax UUID_PATTERN): this gate fronts z.uuid()
// parses in the choke points, so it must be at least as strict — a UUID-shaped
// id with a bad version nibble would otherwise still 500 (unlike the laxer
// sites that front PG queries, where any hex is a harmless not-found).

export async function action({ request, params, context }: Route.ActionArgs) {
  const session = await requireFullStaff(request, context);
  const { t } = getInstance(context);
  // Same posture as the loader (and search-job.tsx): a malformed id must not
  // surface as a Postgres uuid-cast error (or a Zod 500) — it is a not-found.
  if (!STRICT_UUID_PATTERN.test(params.personId)) {
    throw data(t("candidates:candidateDetail.notFound"), { status: 404 });
  }
  const orgContext = { organizationId: session.organizationId };
  // Every hand answers a person who never surfaced to this staff member with
  // the same not-found as a malformed id, before reading which hand it is, so
  // no hand writes for them and no hand's answer tells them apart from a
  // person who does not exist. One's own room keeps its hands.
  if (
    params.personId !== session.personId &&
    !(await isPersonSurfacedToStaff(
      getDb(),
      orgContext,
      { personId: session.personId },
      params.personId,
    ))
  ) {
    throw data(t("candidates:candidateDetail.notFound"), { status: 404 });
  }
  const form = await request.formData();
  const intent = form.get("_action");
  const personId = params.personId;
  // Preserve the `?job=` context across the POST/redirect round-trip.
  const jobParam = new URL(request.url).searchParams.get("job") ?? "";
  const hasNoJobContext = jobParam === "";
  const backTo = `/candidates/${personId}${hasNoJobContext ? "" : `?job=${encodeURIComponent(jobParam)}`}`;
  // `_panel=1` marks a fetcher post — the panel hosts and the standalone
  // room's own hands both carry it: the action answers JSON instead of the
  // PRG redirect, completion revalidates the reads in place, and
  // `useNavigation` never moves (no scrim fuel). Marker-less posts (no-JS)
  // keep the redirect round-trip. Sign-out redirects stay redirects in
  // both modes — a dead session must leave the page.
  const panelMode = form.get("_panel") === "1";
  // A completed hand echoes its verb (and the pool for an add) so the host
  // that owns the fetcher can say what finished — the wire carries ids only.
  const done = (hand?: RoomHandOutcome): { ok: true; hand?: RoomHandOutcome } => {
    if (panelMode) return hand === undefined ? { ok: true } : { ok: true, hand };
    throw redirect(backTo);
  };

  // Persist the grade and the note the person changed since the form was
  // drawn through the single evaluation writer; an unchanged field is not
  // passed, so what someone else saved to it in the meantime stays. A post
  // that changed nothing still reaches the writer: it writes nothing over a
  // saved evaluation, and gives a never-evaluated candidate a row with no grade
  // (D-221). Typed refusals become form errors. The writer owns the
  // 300-character changed-note limit; this boundary guards the wider
  // structural read ceiling against forged input.
  if (intent === "save-evaluation") {
    const parsed = parseEvaluationForm(form);
    if (parsed === null) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    if (parsed.note.length > EVALUATION_NOTE_MAX_LENGTH) {
      return data({ error: t("candidates:candidateDetail.commentTooLong") }, { status: 400 });
    }
    const changed = changedEvaluationFields(form, parsed);
    if (changed === null) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const result = await saveEvaluation(
      orgContext,
      { personId: session.personId },
      { personId, ...changed },
    );
    if ("refused" in result) {
      return data({ error: evaluationRefusalLabel(t, result.refused) }, { status: 400 });
    }
    return done();
  }

  // Verification and dispute share the `recordVerification` choke. Typed
  // refusals map to zero-write form errors, including forged non-member input.
  if (intent === "verify-claim") {
    const claimPath = form.get("claimPath");
    const state = form.get("state");
    // A forged claimPath outside the RFC 6901 grammar must 400 here, never
    // reach the seam as a raw ZodError (a valid-but-unresolvable path stays
    // the choke point's claim_not_found refusal).
    if (
      typeof claimPath !== "string" ||
      !claimPathSchema.safeParse(claimPath).success ||
      (state !== "verified" && state !== "disputed")
    ) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const result = await verifyClaim(orgContext, {
      personId,
      claimPath,
      state,
      viewerPersonId: session.personId,
    });
    if ("signedOut" in result) {
      throw redirect("/org/signin", { headers: await signOutStaffHeaders(request) });
    }
    if ("refused" in result) {
      return data({ error: verificationRefusalLabel(t, result.refused) }, { status: 400 });
    }
    return done();
  }

  if (intent === "star" || intent === "unstar") {
    const result = await toggleWatchlist(orgContext, { personId, on: intent === "star" });
    if ("refused" in result) {
      return data({ error: poolRefusalLabel(t, result.refused) }, { status: 400 });
    }
    return done({ verb: intent });
  }

  // Release one reasoned decline: a compensating verb through the
  // single release choke — the pair may re-enter the next serve, annotated.
  if (intent === "release-decline") {
    const declineId = form.get("declineId");
    if (typeof declineId !== "string" || declineId === "") {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const result = await releaseCandidateDecline(orgContext, {
      declineId,
      releasedBy: session.personId,
    });
    if ("refused" in result) {
      return data({ error: t("candidates:room.declineReleaseNotFound") }, { status: 400 });
    }
    return done();
  }

  if (intent === "add-to-pool") {
    const poolId = form.get("poolId");
    if (typeof poolId !== "string" || poolId === "") {
      return data({ error: t("candidates:discover.selectPoolRequired") }, { status: 400 });
    }
    const result = await addMember(orgContext, { poolId, personId });
    if ("refused" in result) {
      return data({ error: poolRefusalLabel(t, result.refused) }, { status: 400 });
    }
    return done({ verb: "add-to-pool", poolId });
  }

  // One inline evaluation request through the single `createEvaluationRequest` seam.
  if (intent === "request-evaluation") {
    const evaluatorPersonId = form.get("evaluatorPersonId");
    if (typeof evaluatorPersonId !== "string" || !STRICT_UUID_PATTERN.test(evaluatorPersonId)) {
      return data({ error: t("evaluationRequests:form.evaluatorRequired") }, { status: 400 });
    }
    const jobId = form.get("jobId");
    if (typeof jobId !== "string" || !STRICT_UUID_PATTERN.test(jobId)) {
      return data({ error: t("evaluationRequests:form.jobRequired") }, { status: 400 });
    }
    const result = await createEvaluationRequest(orgContext, {
      requesterPersonId: session.personId,
      evaluatorPersonId,
      jobId,
      personIds: [personId],
    });
    if ("refused" in result) {
      return data({ error: evaluationRequestRefusalLabel(t, result.refused) }, { status: 400 });
    }
    if (panelMode) return { ok: true };
    // Land back in the room (the `?job=` context preserved) with the sent note.
    throw redirect(`${backTo}${hasNoJobContext ? "?" : "&"}requested=1`);
  }

  // The material-request hand: one filing through the
  // `fileMaterialRequest` choke — the within-delegation ask lands
  // born-answered and the landing note says so honestly.
  if (intent === "file-material-request") {
    const jobId = form.get("jobId");
    if (typeof jobId !== "string" || !STRICT_UUID_PATTERN.test(jobId)) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const kind = form.get("kind");
    const rawDetail = form.get("detail");
    const detail = typeof rawDetail === "string" ? rawDetail.trim() : "";
    const rawNote = form.get("note");
    const note = typeof rawNote === "string" ? rawNote.trim() : "";
    if (typeof kind !== "string") {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    // The empty detail check for the "other" reason before the choke (D-216 (g), D-227):
    // the field's own refusal, where the choke's would be the shapeless
    // `invalid`. The choke keeps the same rule as every other caller's floor.
    if (kind === "other" && detail === "") {
      return data(
        { error: t("materialRequests:hand.detailRequired"), field: "detail" as const },
        { status: 400 },
      );
    }
    const result = await fileRoomMaterialRequest(
      orgContext,
      {
        jobId,
        personId,
        kind,
        ...(detail !== "" && { detail }),
        ...(note !== "" && { note }),
      },
      session.personId,
    );
    if ("refused" in result) {
      return data(
        {
          error:
            result.refused === "already_open"
              ? t("materialRequests:hand.error.already_open")
              : t("materialRequests:hand.error.invalid"),
        },
        { status: 400 },
      );
    }
    if (panelMode) return { ok: true as const };
    throw redirect(
      `${backTo}${hasNoJobContext ? "?" : "&"}materialAsked=${result.autoAnswered ? "auto" : "sent"}`,
    );
  }

  // The employer's one move inside a match (product canon §3 4.): propose
  // one or several published jobs — no message, all jobs or none. The
  // `?job=` context is irrelevant to the write: the checked rows name the
  // jobs, and the choke's own gates (premise, conditions, standing state,
  // the edition's one question with its inbound exemption) decide.
  if (intent === "propose") {
    const jobIds = form
      .getAll("jobIds")
      .filter((value): value is string => typeof value === "string");
    // The terms row: checked alone or beside jobs.
    const terms = form.get("terms") === "1";
    // The matched candidate's card or band row sent the picker: the job the pair stands on rides
    // along, and leaving it unchecked
    // records the pass on it in the proposal's transaction.
    const matchedJobIdRaw = form.get("matchedJobId");
    const matchedJobId =
      typeof matchedJobIdRaw === "string" && matchedJobIdRaw !== "" ? matchedJobIdRaw : null;
    if (
      (jobIds.length === 0 && !terms) ||
      new Set(jobIds).size !== jobIds.length ||
      jobIds.some((jobId) => !STRICT_UUID_PATTERN.test(jobId)) ||
      (matchedJobId !== null && !STRICT_UUID_PATTERN.test(matchedJobId))
    ) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    // The room hides the card on one's own page; the write refuses it too, so a
    // forged post cannot fold a pair with itself.
    if (personId === session.personId) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const proposal = {
      gpc: selectionGpc(request),
      actorPersonId: session.personId,
      personId,
      jobIds,
      terms,
    };
    const result =
      matchedJobId === null
        ? await proposeJobsForPerson(orgContext, proposal)
        : await proposeJobsFromMatchedCandidate(orgContext, { ...proposal, matchedJobId });
    if ("refused" in result) {
      // A refusal the one question relayed is 409, its sentence the module's
      // to say through the text point; the core's own refusals are 400.
      return data(
        { error: proposalRefusalMessage(t, result) },
        { status: result.relayed === true ? 409 : 400 },
      );
    }
    if (panelMode) {
      return {
        ok: true as const,
        proposed: result.jobs,
        // The terms row rode along — named in the toast like a job.
        ...(result.terms !== null && { proposedTerms: true }),
      };
    }
    throw redirect(backTo);
  }

  return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
}

/**
 * The in-page not-found: shell chrome intact, list hosts
 * unaffected, drawn as the one error face — the title in the h1, the
 * sentence below it, and the ways back (the saved candidates list and home). A missing
 * id and another organization's person stay indistinguishable.
 */
function RoomNotFound() {
  const { t } = useTranslation(["candidates", "common"]);
  return (
    <ErrorFace
      heading={t("candidateDetail.notFoundTitle")}
      message={t("candidateDetail.notFoundBody")}
      messageTestId="candidate-room-not-found"
      links={[
        { to: "/pools", label: t("candidateDetail.backToPools"), testId: "back-to-candidates" },
        { to: STAFF_HOME_HREF, label: t("common:error.backHome") },
      ]}
    />
  );
}

/**
 * The zero-credit fold (ADR-0133, D-136 (2)): the not-found's frame with the
 * profile heading, the way back by today's rule, and the paused sentence
 * where the room would be — no name, no chip, no rail.
 */
function RoomPaused({ job }: { job: CandidateRoomPausedView["job"] }) {
  const { t } = useTranslation("candidates");
  return (
    <main className="mx-auto w-full max-w-shell p-6">
      <div className="mx-auto w-full max-w-shell">
        <PageHeader
          className="mb-5"
          breadcrumbs={[
            job !== null
              ? { label: job.title, href: `/jobs/${job.jobId}`, testId: "back-to-candidates" }
              : { label: t("pools.title"), href: "/pools", testId: "back-to-candidates" },
            { label: t("candidateDetail.profileHeading") },
          ]}
          title={t("candidateDetail.profileHeading")}
        />
        <FragmentPoint point={candidateDetailPausedPoint} testId="candidate-room-paused" />
      </div>
    </main>
  );
}

export default function CandidateDetailPage({
  loaderData: routeData,
  actionData,
  params,
}: Route.ComponentProps) {
  const loaderData = pageLoaderData(routeData);
  const { t, i18n } = useTranslation("candidates");
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  // The room's hands post through a fetcher to the room's own URL with the
  // fetcher-post marker: the action answers JSON instead of the PRG
  // redirect, completion revalidates in place, and `useNavigation` never
  // moves — scroll and DOM state (disclosures, drafts) stay put. The
  // marker-less redirect leg remains for no-JS posts.
  const postFetcher = useFetcher<RoomPostData>();
  const deviceTimeZone = useDeviceTimeZone();
  const jobParam = searchParams.get("job");
  const roomAction = panelCanonicalHref(
    { kind: "candidate", personId: params.personId },
    jobParam ?? undefined,
  );
  const view = loaderData.view;
  const isRoomNotFound = view === null;
  const roomPersonName =
    isRoomNotFound || view.kind === "paused"
      ? ""
      : view.kind === "identified"
        ? view.name
        : t("candidateDetail.anonymousName", { handle: view.handle });
  useProposalToast(
    postFetcher.data,
    isRoomNotFound || view.kind === "paused" ? [] : view.proposal,
    roomPersonName,
  );
  useHandToast(
    postFetcher.data,
    isRoomNotFound || view.kind === "paused" ? [] : view.poolContext.pools,
    roomPersonName,
  );
  // A refusal that names a field is the field's (the room part reads it
  // through the env's `answer`), never the Banner's (D-227).
  const answer = postFetcher.data ?? actionData;
  // A send cut off before the verdict keeps the room, its drafts and its
  // disclosures; the pressed hand is the retry (D-248). Read before the
  // not-found and paused faces return (hook order).
  const sendFailed = useSendFailed(answer);
  const errorText =
    answer !== undefined && "error" in answer && !("field" in answer) ? answer.error : null;
  if (isRoomNotFound) {
    // Render the loader's indistinguishable status-404 result in-page.
    return <RoomNotFound />;
  }
  if (view.kind === "paused") {
    return <RoomPaused job={view.job} />;
  }
  const job = view.job;
  return (
    <main className="mx-auto w-full max-w-shell p-6">
      <div className="mx-auto w-full max-w-shell">
        {/* Identity stays before the grid even when the rail leads on narrow screens. */}
        <PageHeader
          className="mb-5"
          breadcrumbs={[
            // The way back mirrors the way in (ADR-0134): a `?job=` room came
            // from that job's room; without one, the pool list is the shelf
            // this room is reached from.
            job !== null
              ? { label: job.title, href: `/jobs/${job.jobId}`, testId: "back-to-candidates" }
              : { label: t("pools.title"), href: "/pools", testId: "back-to-candidates" },
            {
              label:
                view.kind === "identified"
                  ? view.name
                  : t("candidateDetail.anonymousName", { handle: view.handle }),
            },
          ]}
          title={
            <span className="inline-flex items-center gap-2">
              {/* Identity chip (ADR-0158): decoration beside the name — the
                name text keeps the accessible/testId contract (the avatar is
                aria-hidden, so the h1's name is the person's name alone).
                The anonymous arm has no avatar seat and renders the
                pseudonymous call-name (ADR-0200). */}
              {view.kind === "identified" ? (
                <CandidateAvatar url={view.avatarUrl} name={view.name} />
              ) : null}
              <span className="wrap-anywhere" data-testid="candidate-name">
                {view.kind === "identified"
                  ? view.name
                  : t("candidateDetail.anonymousName", { handle: view.handle })}
              </span>
            </span>
          }
          titleAside={
            <>
              {view.isStaff ? (
                <Chip tier={2} data-testid="staff-badge">
                  {t("card.staffBadge")}
                </Chip>
              ) : null}
              {/* The pair's origin (ADR-0143's two arms, D-058): how this
                person came into the organization's view — the engine's
                match, or their own interested from search — per formed
                pair, on the headline where the judgment starts. Beside the
                h1, never inside it: the heading names the person alone. */}
              {view.proposal.flatMap((option) =>
                option.origin === undefined
                  ? []
                  : [
                      <StateChip
                        key={option.jobId}
                        tone={option.origin.kind === "matched" ? "active" : "progress"}
                        marker={false}
                        className="wrap-anywhere"
                        data-testid={`room-origin-${option.jobId}`}
                      >
                        {t(
                          option.origin.kind === "matched"
                            ? "room.propose.headlineMatched"
                            : "room.propose.headlineInterested",
                          {
                            title: option.title,
                            date: formatDate(
                              new Date(option.origin.at),
                              deviceTimeZone,
                              i18n.language,
                            ),
                          },
                        )}
                      </StateChip>,
                    ],
              )}
              {/* The candidate's note (ADR-0235 §2, product canon §6): what
                they sent with their interest, read here before any proposal
                — quoted as sent, never a negative's reason (ADR-0084). */}
              {view.proposal.flatMap((option) =>
                option.note === undefined
                  ? []
                  : [
                      <span
                        key={`note-${option.jobId}`}
                        className="block w-full whitespace-pre-wrap text-fg text-meta"
                        data-testid={`room-note-${option.jobId}`}
                      >
                        {t("room.propose.noteFromCandidate", { note: option.note })}
                      </span>,
                    ],
              )}
            </>
          }
        />
        {errorText !== null ? (
          <Banner variant="error" data-testid="pool-action-error">
            {errorText}
          </Banner>
        ) : null}
        {sendFailed !== null ? <SendFailedBanner /> : null}
        {/* The accepted narrow layout keeps the hands in the first viewport. */}
        {/* A `?job=` room supplies the reference stack (no job = no supply).
          The room's content is loader-rendered (always ready), so the
          reference read warms immediately. */}
        <JobReferenceHost jobId={job?.jobId ?? null} prefetch>
          <RoomFormEnvProvider
            value={{
              Form: postFetcher.Form,
              action: roomAction,
              hiddenFields: [{ name: "_panel", value: "1" }],
              answer,
              sending: roomSending(postFetcher),
            }}
          >
            <DecisionFrame
              railLabel={t("room.railLabel")}
              bodyClassName="flex flex-col gap-3"
              rail={
                <>
                  <RoomMatchCard
                    job={job}
                    preferences={view.preferences}
                    jobPicker={
                      <RoomJobPrompt
                        jobOptions={view.jobOptions}
                        onPick={(jobId) => {
                          navigate(`?job=${encodeURIComponent(jobId)}`, {
                            preventScrollReset: true,
                          });
                        }}
                      />
                    }
                  />
                  <RoomHandsCard view={view} />
                </>
              }
              railRest={
                <>
                  <RoomProposeCard
                    isSelf={view.isSelf}
                    options={view.proposal}
                    terms={view.proposalTerms}
                  />
                  <RoomDeclinesCard entries={view.declines} />
                </>
              }
            >
              <RoomBodySections view={view} />
            </DecisionFrame>
          </RoomFormEnvProvider>
        </JobReferenceHost>
      </div>
    </main>
  );
}

/**
 * The staff settings modal opens over this route: a `?settings=`-only URL
 * move (open/close/tab switch) re-runs no loader here. The route is
 * also the candidate panel's resident read: a hosting surface's selection
 * move re-reads nothing, and the panel's freshness arrives with the armed
 * identical-URL pass, which both predicates leave to the router default. A
 * write made on the hosting surface (a hand in the panel) re-reads on its
 * answer however the walk landed in between (D-241) — the submission is
 * answered here, before the settings predicate would hand it back to the
 * router default (which a landed walk lowered through react-router 8.3.1,
 * and which the rule does not rest on).
 */
export const shouldRevalidate: ShouldRevalidateFunction = (args) => {
  // A send cut off before the verdict changed nothing on the server, and in
  // an outage the re-read would fail and replace the face (D-248).
  if (args.formMethod !== undefined && isTransportFailed(args.actionResult)) return false;
  if (args.formMethod !== undefined) return shouldRevalidateAfterWrite(args);
  if (shouldRevalidateResidentRead(args) === false) return false;
  return shouldRevalidateIgnoringSettings(args);
};

/** A send cut off before the server's verdict stays in the face (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}

/**
 * A hosting panel's read cut off before the server's answer stays in the open
 * panel (D-295). Only that read is guarded: moving to this page, and the
 * page's own re-reads, fail into the boundary as before.
 */
export async function clientLoader({ request, serverLoader }: Route.ClientLoaderArgs) {
  return isPanelRead(request) ? guardRead(serverLoader) : serverLoader();
}
