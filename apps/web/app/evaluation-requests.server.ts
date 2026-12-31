import {
  CANDIDATE_OR_ENGINE_VIEWER,
  aspectsForEvaluationRequest,
  cancelEvaluationRequest,
  type EvaluationRequestRecord,
  evaluationStageForOrigin,
  type EvaluationRequestRefusalReason,
  EvaluationRequestRefusedError,
  getCandidateProfilesByIds,
  resolveCandidateIdentitiesByPersonIds,
  getDb,
  getEvaluationRequest,
  getInterviewSlotCalendarFacts,
  getPersonToken,
  countEvaluationRequests,
  latestDocDecisionHandoffs,
  listEvaluationRequestsPage,
  listJobPostingSelectors,
  listOrgMembers,
  openEvaluationRequestsFor,
  type EvaluationSkill,
  fileEvaluationResumeRequest,
  MaterialRequestRefusedError,
  projectEvaluationSkills,
  readEvaluationRequestCandidate,
  recordShownImpressions,
  requestEvaluation,
  saveEvaluationRequestItemAnswers,
  visibleEvaluationRequestOfCandidate,
} from "@matchwire/db";
import type {
  DisclosureContext,
  EvaluationAspectAnswerInput,
  EvaluationGrade,
  EvaluationRequestItemEvaluation,
  EvaluationRequestStatus,
  EvaluationResumeAsk,
  JobEvalAspect,
  WorkEntry,
} from "@matchwire/schema";
import { anonymousHandleOf } from "@matchwire/schema";
import { presignPersonAvatarUrls } from "./avatar.server";
import { clampPage, pageCountOf } from "./lib/page-param";
import {
  recordAndResolveRoomMaterialTarget,
  type RoomMaterialTarget,
  type RoomMaterialView,
  servableDeliveryRoute,
} from "./candidates.server";

/**
 * Server-side evaluation-request data access (ADR-0077): the
 * `/evaluation-requests` loaders/actions and the two creation entries call
 * the choke points directly; this module adds no write path. The single
 * exposure writer for the request-detail surface lives here: the detail
 * loader logs one impression per shown candidate card through the shared
 * `recordShownImpressions` helper (exposure-or-fail, ADR-0072).
 */

/** Detail-card order is the ranker (item insertion order). */
const EVALUATION_REQUEST_RANKER_VERSION = "evaluation-request:item-order:1";

/** One numbered page of the request inbox (≤ the choke point's 50 cap). */
const EVALUATION_REQUESTS_PAGE_SIZE = 20;

/** Shared creation-form data for evaluator and job selects. */
export interface EvaluationRequestFormData {
  members: Array<{ personId: string; name: string }>;
  jobs: Array<{ jobId: string; title: string }>;
}

export async function loadEvaluationRequestForm(
  context: DisclosureContext,
  viewerPersonId: string,
): Promise<EvaluationRequestFormData> {
  const db = getDb();
  const [members, postings] = await Promise.all([
    listOrgMembers(db, context),
    // Drafts included (the pools create-form posture) — a request may
    // target a job that is not published yet. The staff viewer composes
    // (ADR-0149): a non-assignee cannot pick an assignee-only job here.
    listJobPostingSelectors(db, context, { side: "staff", personId: viewerPersonId }),
  ]);
  return {
    members: members.map((member) => ({ personId: member.personId, name: member.name })),
    jobs: postings.map((record) => ({ jobId: record.jobId, title: record.title })),
  };
}

/** One person's newest open request, serialized for loader data. */
export interface OpenEvaluationRequestEntry {
  requestId: string;
  evaluatorPersonId: string;
  createdAt: string;
}

/**
 * Pending requests where staff can ask for evaluations (the pool member rows and
 * the room's hands card): personId → the newest open request including that
 * person among those `viewerPersonId` may be told of, through the
 * `openEvaluationRequestsFor` choke read. An absent key = no open request.
 * Read-only — no impression, no write path.
 */
export async function loadOpenEvaluationRequests(
  context: DisclosureContext,
  personIds: string[],
  viewerPersonId: string,
): Promise<Record<string, OpenEvaluationRequestEntry>> {
  const open = await openEvaluationRequestsFor(getDb(), context, { personIds, viewerPersonId });
  return Object.fromEntries(
    [...open].map(([personId, ref]) => [
      personId,
      {
        requestId: ref.requestId,
        evaluatorPersonId: ref.evaluatorPersonId,
        createdAt: ref.createdAt.toISOString(),
      },
    ]),
  );
}

export type CreateEvaluationRequestResult =
  | { ok: true; requestId: string }
  | { refused: EvaluationRequestRefusalReason };

/** One request through the single writer (validation seam-owned). */
export async function createEvaluationRequest(
  context: DisclosureContext,
  input: {
    requesterPersonId: string;
    evaluatorPersonId: string;
    jobId: string;
    personIds: string[];
  },
): Promise<CreateEvaluationRequestResult> {
  try {
    const { request } = await requestEvaluation(
      getDb(),
      context,
      {
        personId: input.requesterPersonId,
      },
      {
        jobId: input.jobId,
        requesterPersonId: input.requesterPersonId,
        evaluatorPersonId: input.evaluatorPersonId,
        personIds: input.personIds,
      },
    );
    return { ok: true, requestId: request.id };
  } catch (error) {
    if (error instanceof EvaluationRequestRefusedError) return { refused: error.reason };
    throw error;
  }
}

/** One inbox row, enriched with the display names the cards render. */
export interface EvaluationRequestListRow {
  id: string;
  /** The agreement when the request sits on the agreed terms (ADR-0229); null on a job seat. */
  agreementId: string | null;
  /** The job's title; null on a gone job AND on the agreed terms — the route words the seat. */
  jobTitle: string | null;
  requesterName: string | null;
  evaluatorName: string | null;
  /** `interview` = the post-interview workflow filed it (no requester to name). */
  origin: "manual" | "interview";
  status: EvaluationRequestStatus;
  createdAt: string;
  itemCount: number;
  evaluatedCount: number;
}

export interface EvaluationRequestsInboxResult {
  entries: EvaluationRequestListRow[];
  /** 1-based, after clamping into the list's page count. */
  page: number;
  /** The list's total under the page's own predicate. */
  total: number;
  pageSize: number;
}

/**
 * One numbered page of the viewer's received or sent requests:
 * the total is read first, so the page is clamped before the one page read
 * (`rawPage` that is not a number or below 1 is the first page, past the
 * end the last). The choke point pages; job titles and member names join
 * here (title-only selector read + the members list — both bounded
 * organization reads).
 */
export async function loadEvaluationRequestsInbox(
  context: DisclosureContext,
  input: {
    direction: "received" | "sent";
    personId: string;
    /** The URL's `?page=` value, unread. */
    rawPage: string | null;
  },
): Promise<EvaluationRequestsInboxResult> {
  const db = getDb();
  const total = await countEvaluationRequests(db, context, {
    direction: input.direction,
    personId: input.personId,
  });
  const pageNumber = clampPage(input.rawPage, pageCountOf(total, EVALUATION_REQUESTS_PAGE_SIZE));
  const page = await listEvaluationRequestsPage(db, context, {
    direction: input.direction,
    personId: input.personId,
    limit: EVALUATION_REQUESTS_PAGE_SIZE,
    offset: (pageNumber - 1) * EVALUATION_REQUESTS_PAGE_SIZE,
  });
  const [postings, members] = await Promise.all([
    // explicit_invitation (ADR-0149): every row is the viewer's OWN sent or
    // received request — the request is the disclosure act, so its job title
    // resolves even for an assignee-only job the evaluator is not staff on.
    listJobPostingSelectors(db, context, CANDIDATE_OR_ENGINE_VIEWER),
    listOrgMembers(db, context),
  ]);
  const titleByJob = new Map(postings.map((record) => [record.jobId, record.title]));
  const nameByPerson = new Map(members.map((member) => [member.personId, member.name]));
  return {
    page: pageNumber,
    total,
    pageSize: EVALUATION_REQUESTS_PAGE_SIZE,
    entries: page.entries.map((entry) => ({
      id: entry.id,
      // A request about an interview on the agreed terms names no job
      // (ADR-0229): the seat's word is the route's, keyed on `agreementId`.
      agreementId: entry.agreementId,
      jobTitle: entry.jobId === null ? null : (titleByJob.get(entry.jobId) ?? null),
      requesterName:
        entry.requesterPersonId === null
          ? null
          : (nameByPerson.get(entry.requesterPersonId) ?? null),
      evaluatorName: nameByPerson.get(entry.evaluatorPersonId) ?? null,
      origin: entry.origin,
      status: entry.status,
      createdAt: entry.createdAt.toISOString(),
      itemCount: entry.itemCount,
      evaluatedCount: entry.evaluatedCount,
    })),
  };
}

export type CancelEvaluationRequestResult =
  | { ok: true }
  | { refused: EvaluationRequestRefusalReason };

/** One cancel through the single writer (requester/admin — seam-enforced). */
export async function cancelRequest(
  context: DisclosureContext,
  input: { requestId: string; actorPersonId: string },
): Promise<CancelEvaluationRequestResult> {
  try {
    await cancelEvaluationRequest(getDb(), context, input);
    return { ok: true };
  } catch (error) {
    if (error instanceof EvaluationRequestRefusedError) return { refused: error.reason };
    throw error;
  }
}

/** One candidate card of the detail page: profile summary + this request's saved evaluation. */
export interface EvaluationRequestCandidateCard {
  personId: string;
  name: string;
  /** Presigned display-raster URL for the PersonChip; null = initials. */
  avatarUrl: string | null;
  summary?: string;
  skills: EvaluationSkill[];
  /** The evaluator's saved evaluation on THIS request (null = not saved yet). */
  evaluation: EvaluationRequestItemEvaluation | null;
  /**
   * The doc-stage decision note handed over to this interview's evaluator: the latest non-null
   * note about what to check at interview
   * for this job and candidate. Null = never recorded — no section
   * renders. Read through `latestDocDecisionHandoffs`; disclosure is the
   * request's own (holding it IS the disclosure — ADR-0149).
   */
  handoff: string | null;
}

export interface EvaluationRequestDetailData {
  request: EvaluationRequestRecord;
  /** The seat's job title; null on a gone job AND on the agreed terms — the route tells them apart by `request.agreementId`. */
  jobTitle: string | null;
  requesterName: string | null;
  evaluatorName: string | null;
  /** The request lane's current typed aspects — the form the evaluator answers (empty = no aspect section). */
  aspects: JobEvalAspect[];
  /** True when the session person is the request's evaluator — the only writer. */
  viewerIsEvaluator: boolean;
  /** `origin = 'interview'`: the interview's start (ISO), for the page's lead line. */
  interviewStartsAt: string | null;
  candidates: EvaluationRequestCandidateCard[];
}

/**
 * One request's detail page, or `null` when invisible to the
 * viewer (the choke point's requester/evaluator/admin rule — the route
 * 404s). Candidate data loads ONLY for the item person-id set
 * (`getCandidateProfilesByIds` — bounded, fail-closed), and every shown
 * card is logged through `recordImpressions` (exposure-or-fail).
 * `{ signedOut: true }` = the session person vanished.
 */
export async function loadEvaluationRequestDetail(
  context: DisclosureContext,
  input: { requestId: string; viewerPersonId: string },
): Promise<EvaluationRequestDetailData | null | { signedOut: true }> {
  const db = getDb();
  const viewerToken = await getPersonToken(db, input.viewerPersonId);
  if (viewerToken === null) return { signedOut: true };
  const request = await getEvaluationRequest(db, context, input);
  if (request === undefined) return null;
  const personIds = request.items.map((item) => item.personId);
  const [profiles, postings, members, aspects, avatars, slot, handoffs] = await Promise.all([
    getCandidateProfilesByIds(db, personIds),
    // explicit_invitation (ADR-0149): the detail is the viewer's own request
    // (requester/evaluator/admin rule) — the title and the aspects resolve ungated.
    listJobPostingSelectors(db, context, CANDIDATE_OR_ENGINE_VIEWER),
    listOrgMembers(db, context),
    // The agreed terms declare no aspects and hold no doc-stage ledger: a
    // request about an interview on them (ADR-0229) skips both
    // job-keyed reads instead of asking a job that is not there.
    request.jobId === null
      ? Promise.resolve([])
      : aspectsForEvaluationRequest(
          db,
          context,
          request.jobId,
          evaluationStageForOrigin(request.origin),
        ),
    presignPersonAvatarUrls(personIds),
    request.interviewSlotId === null
      ? Promise.resolve(null)
      : getInterviewSlotCalendarFacts(db, context, request.interviewSlotId),
    // Handoff: the doc-stage ledger's latest non-null note per
    // candidate; the interview lane alone renders it, but the read is
    // lane-agnostic — the doc lane simply holds no consumers of its own.
    request.jobId === null
      ? Promise.resolve(new Map<string, string>())
      : latestDocDecisionHandoffs(db, context, request.jobId, personIds),
  ]);
  const profileById = new Map(profiles.map((profile) => [profile.personId, profile]));
  const shown = request.items.filter((item) => profileById.has(item.personId));
  // In the shared observed-exposure log, setHash/rank/occurredAt are
  // helper-owned; an empty shown set logs nothing (exposure-or-fail).
  await recordShownImpressions(db, context, {
    viewerToken,
    itemKind: "person",
    surface: "web:evaluation-request",
    rankerVersion: EVALUATION_REQUEST_RANKER_VERSION,
    refs: shown.map(
      // biome-ignore lint/style/noNonNullAssertion: filtered on profileById above.
      (item) => profileById.get(item.personId)!.personToken,
    ),
  });
  const titleByJob = new Map(postings.map((record) => [record.jobId, record.title]));
  const nameByPerson = new Map(members.map((member) => [member.personId, member.name]));
  const identities = await resolveCandidateIdentitiesByPersonIds(db, context, personIds);
  return {
    request,
    jobTitle: request.jobId === null ? null : (titleByJob.get(request.jobId) ?? null),
    requesterName:
      request.requesterPersonId === null
        ? null
        : (nameByPerson.get(request.requesterPersonId) ?? null),
    evaluatorName: nameByPerson.get(request.evaluatorPersonId) ?? null,
    aspects,
    viewerIsEvaluator: request.evaluatorPersonId === input.viewerPersonId,
    interviewStartsAt: slot?.slot.startsAt.toISOString() ?? null,
    candidates: shown.map((item) => {
      // biome-ignore lint/style/noNonNullAssertion: filtered on profileById above.
      const entry = profileById.get(item.personId)!;
      const profile = entry.profile;
      // The consent fold (ADR-0200): identity fields — name, avatar,
      // basics-derived summary — render only under an active full grant; a
      // later withdrawal returns this card to the anonymous projection with
      // no per-surface exception.
      const identified = identities.get(item.personId)?.level === "full";
      return {
        personId: item.personId,
        name: identified ? entry.name : anonymousHandleOf(item.personId),
        avatarUrl: identified ? (avatars.get(item.personId) ?? null) : null,
        ...(identified &&
          profile.basics.summary !== undefined && { summary: profile.basics.summary }),
        skills: projectEvaluationSkills(profile.skills),
        evaluation: item.evaluation,
        handoff: handoffs.get(item.personId) ?? null,
      };
    }),
  };
}

export type SaveRequestEvaluationResult =
  | { ok: true }
  | {
      refused: EvaluationRequestRefusalReason;
      /** For `required_unanswered`: the form indices of the required aspects left blank. */
      missingIndices?: number[];
    };

/**
 * The typed aspects the detail action parses the posted form against — the
 * SERVER's own lane definitions (never a client-declared shape), behind the
 * same requester/evaluator/admin visibility as the detail loader. `null` =
 * invisible (the route 404s).
 */
export async function loadRequestAspects(
  context: DisclosureContext,
  input: { requestId: string; viewerPersonId: string },
): Promise<JobEvalAspect[] | null> {
  const db = getDb();
  const request = await getEvaluationRequest(db, context, input);
  if (request === undefined) return null;
  // The agreed terms declare no aspects (ADR-0229).
  if (request.jobId === null) return [];
  return await aspectsForEvaluationRequest(
    db,
    context,
    request.jobId,
    evaluationStageForOrigin(request.origin),
  );
}

/**
 * The evaluation page's save: the evaluator's grade + typed
 * aspect answers + comment on ONE request item. The answer→aspect pairing
 * (each answer held to the aspect the page named, the saved texts read
 * server-side from the lane's current form) and the definition checks (type
 * match, known options, required answered, the lane unchanged under the
 * answers) live in the seam `saveEvaluationRequestItemAnswers`, shared with
 * the MCP write. Typed refusals map to 400s at the route —
 * `required_unanswered` carries the blank positions as the page ordered
 * them, so the page can flag exactly those fields inline.
 */
export async function saveRequestEvaluation(
  context: DisclosureContext,
  input: {
    requestId: string;
    personId: string;
    actorPersonId: string;
    grade: EvaluationGrade | null;
    /** The typed answers in form order, `aspect:<index>` as posted. */
    aspectAnswers: (EvaluationAspectAnswerInput | null)[];
    /** The names the page posted beside them, `aspect-label:<index>`. */
    aspectLabels?: string[];
    note: string;
  },
): Promise<SaveRequestEvaluationResult> {
  try {
    await saveEvaluationRequestItemAnswers(getDb(), context, input);
    return { ok: true };
  } catch (error) {
    if (error instanceof EvaluationRequestRefusedError) {
      return {
        refused: error.reason,
        ...(error.missingIndices !== undefined && { missingIndices: [...error.missingIndices] }),
      };
    }
    throw error;
  }
}

/**
 * The blind projection: what the evaluation page's SlideOver
 * may show about ONE requested candidate — the entrance's own
 * `EvaluationRequestCandidate`, drawn for this face. `materials` are the
 * résumés the ADR-0159 gate already opened toward the organization;
 * `resumeRequest` is the pair's newest `resume` ask, and `resumeAsk` is the
 * entrance's answer to whether this viewer's ask would be filed now — the
 * button is drawn on `available` alone.
 */
export interface EvaluationCandidateView {
  name: string;
  avatarUrl: string | null;
  summary: string | null;
  skills: EvaluationSkill[];
  work: WorkEntry[];
  materials: RoomMaterialView[];
  resumeRequest: {
    state: "none" | "open" | "fulfilled" | "declined";
    requestedAt: string | null;
  };
  resumeAsk: EvaluationResumeAsk;
}

/** Where a material row of the panel opens: the evaluation surface's own recorded route. */
function evaluationMaterialOpenHref(requestId: string, personId: string, sourceId: string): string {
  return `/evaluation-requests/${requestId}/candidates/${personId}/materials/${sourceId}/open`;
}

/**
 * The panel's read, through `@matchwire/db`'s entrance
 * (`readEvaluationRequestCandidate`: the request's visibility rule, the
 * person among its items, one impression per open). `null` = invisible — the
 * route 404s.
 */
export async function loadEvaluationCandidateView(
  context: DisclosureContext,
  input: { requestId: string; personId: string; viewerPersonId: string },
): Promise<(EvaluationCandidateView & { identified: boolean }) | null | { signedOut: true }> {
  const candidate = await readEvaluationRequestCandidate(getDb(), context, {
    ...input,
    jobViewer: { side: "staff", personId: input.viewerPersonId },
    surface: "web:evaluation-request-candidate",
  });
  if (candidate === null) return null;
  if ("viewerGone" in candidate) return { signedOut: true };
  const avatars = candidate.identified
    ? await presignPersonAvatarUrls([input.personId])
    : new Map<string, string>();
  return {
    identified: candidate.identified,
    name: candidate.name,
    avatarUrl: avatars.get(input.personId) ?? null,
    summary: candidate.summary,
    skills: candidate.skills,
    work: candidate.work,
    // Only the rows the room read could serve, re-addressed to this
    // surface's own open route: the room's `/candidates/…` address is a
    // hiring-team surface the evaluator seat never enters (ADR-0091).
    materials: candidate.materials
      .filter((material) => servableDeliveryRoute(material.deliveryRoute) !== null)
      .map((material) => {
        const href = evaluationMaterialOpenHref(input.requestId, input.personId, material.id);
        return {
          id: material.id,
          kind: material.kind,
          label: material.label,
          createdAt: material.createdAt.toISOString(),
          openHref: href,
          downloadHref: `${href}?download=1`,
        };
      }),
    resumeRequest: {
      state: candidate.resumeRequest.state,
      requestedAt: candidate.resumeRequest.requestedAt?.toISOString() ?? null,
    },
    resumeAsk: candidate.resumeAsk,
  };
}

/**
 * The SlideOver's résumé request: the pair's adhoc
 * `resume` ask, filed through `@matchwire/db`'s entrance exactly when the
 * panel's read answers `available` — one rule for the button and the send.
 * `null` = the request/person pair is invisible, or the request is on the
 * agreed terms (the route 404s). `already_open` is the ask still waiting;
 * `not_sent` is every other refusal, and nothing was written.
 */
export async function requestResumeForEvaluation(
  context: DisclosureContext,
  input: { requestId: string; personId: string; actorPersonId: string },
): Promise<{ ok: true; autoAnswered: boolean } | { refused: "already_open" | "not_sent" } | null> {
  try {
    const result = await fileEvaluationResumeRequest(getDb(), context, {
      requestId: input.requestId,
      personId: input.personId,
      viewerPersonId: input.actorPersonId,
      jobViewer: { side: "staff", personId: input.actorPersonId },
    });
    if (result === null) return null;
    if ("refused" in result) {
      return { refused: result.refused === "already_open" ? "already_open" : "not_sent" };
    }
    return { ok: true, autoAnswered: result.filed.autoAnswered };
  } catch (error) {
    if (error instanceof MaterialRequestRefusedError) {
      return { refused: error.reason === "already_open" ? "already_open" : "not_sent" };
    }
    throw error;
  }
}

/**
 * The recorded open/download of ONE material row of the panel.
 * The entrance is the panel's own (`visibleEvaluationRequestOfCandidate`); the
 * disclosure gate (ADR-0159, organization-scoped), the `viewed`/`downloaded`
 * row and the delivery are the room's choke, called unchanged. `null` — one
 * indistinguishable not-found, nothing recorded — whether the request is
 * invisible, the person is outside its items, or the choke refuses.
 */
export async function openEvaluationCandidateMaterial(
  context: DisclosureContext,
  input: {
    requestId: string;
    personId: string;
    sourceId: string;
    viewerPersonId: string;
    download: boolean;
  },
): Promise<RoomMaterialTarget | null> {
  const request = await visibleEvaluationRequestOfCandidate(getDb(), context, input);
  if (request === undefined) return null;
  return await recordAndResolveRoomMaterialTarget(context, {
    personId: input.personId,
    sourceId: input.sourceId,
    download: input.download,
  });
}
