import {
  anonymousHandleOf,
  type DisclosureContext,
  type EvaluationResumeAsk,
  type MaterialDeliveryRoute,
  type MaterialDisclosureSourceKind,
  type MaterialRequestStatus,
  materialDeliveryRoute,
  type NotificationChannel,
  type Skill,
  type WorkEntry,
} from "@matchwire/schema";
import { latestDocDecisionHandoffs } from "./candidacies";
import { getCandidateProfilesByIds, getPersonToken } from "./candidate-profile";
import { resolveCandidateIdentityForOrganization } from "./candidate-visibility";
import { type EvaluationRequestRecord, getEvaluationRequest } from "./evaluation-requests";
import { sameUuid } from "./ids";
import { recordShownImpressions } from "./impressions";
import { getJobFacts } from "./job-posting";
import {
  discloseableMaterialIds,
  listDisclosedMaterialsForOrganization,
} from "./material-disclosure";
import {
  type FileMaterialRequestResult,
  fileMaterialRequest,
  listMaterialRequestsForPair,
  type PairMaterialRequestEntry,
  pairHasMaterialRelationship,
} from "./material-requests";
import { type AnyDb, withTransaction } from "./transaction";

/**
 * The evaluator's read of ONE requested candidate, and the one entrance every
 * face of it passes: the candidate details panel's read, its résumé ask and its
 * recorded open of a material row. "The row is drawn" and "the row opens" are
 * one condition written once, here — and so are "the button is drawn" and
 * "the ask is filed" ({@link EvaluationResumeAsk}).
 */

/** One candidate per read. */
const EVALUATION_CANDIDATE_RANKER_VERSION = "evaluation-request-candidate:single:1";

/**
 * One skill as the evaluator faces read it: the verbatim name and, when the
 * candidate chose one, the stored mw7 level. Content only — the blind
 * projection carries no intent, preferences, evaluation or candidacy at any
 * depth.
 */
export interface EvaluationSkill {
  name: string;
  proficiencyLevel?: number;
}

export function projectEvaluationSkills(skills: readonly Skill[] | undefined): EvaluationSkill[] {
  return (skills ?? []).map((skill) => ({
    name: skill.name,
    ...(skill.proficiency !== undefined && { proficiencyLevel: skill.proficiency.level }),
  }));
}

export interface EvaluationRequestCandidateInput {
  requestId: string;
  /** The candidate — one of the request's items. */
  personId: string;
  /** The viewing staff member — the request's requester, its evaluator, or an admin. */
  viewerPersonId: string;
}

/** The entrance's input plus the reader of the request's job, which the résumé ask's rule needs. */
export interface EvaluationResumeAskInput extends EvaluationRequestCandidateInput {
  /**
   * Who reads the request's job as a staff member (ADR-0149): the signed-in
   * person on the web, the credential's bound person — or nobody — over MCP.
   */
  jobViewer: { side: "staff"; personId: string | null };
}

/** Why a résumé ask from an evaluation request was not filed. Nothing is written. */
export type EvaluationResumeAskRefusal =
  | "not_you"
  | "no_relationship"
  | "already_open"
  | "already_resolved"
  | "already_shared";

/** The facts the résumé ask's rule reads, once. */
interface ResumeAskReading {
  jobId: string;
  /** The pair's newest résumé ask. */
  newest: PairMaterialRequestEntry | undefined;
  /** The viewer sees the job as a staff member, or is the standing request's evaluator. */
  viewerMayAsk: boolean;
  /** Why nobody asks from here now, or null. */
  closed: Exclude<EvaluationResumeAskRefusal, "not_you"> | null;
  /** The request's requester still sees the job — read only where the answer turns on it. */
  requesterMayAsk: boolean;
}

/** The reading for a request on a job's seat; null on the agreed terms, which have no room to file from. */
async function readResumeAsk(
  db: AnyDb,
  context: DisclosureContext,
  request: EvaluationRequestRecord,
  input: EvaluationResumeAskInput,
): Promise<ResumeAskReading | null> {
  const jobId = request.jobId;
  if (jobId === null) return null;
  const [asks, recordOpen, related, job] = await Promise.all([
    listMaterialRequestsForPair(db, context, { jobId, personId: input.personId }),
    // The read the seam answers "already shared" from, not the rows a face can serve.
    withTransaction(db, (tx) => discloseableMaterialIds(tx, context, input.personId)),
    pairHasMaterialRelationship(db, context, { jobId, personId: input.personId }),
    getJobFacts(db, context, input.jobViewer, jobId),
  ]);
  const newest = asks
    .filter((ask) => ask.kind === "resume")
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
  const open = recordOpen !== null && recordOpen.size > 0;
  // The request is the disclosure (ADR-0149): while it stands, its evaluator
  // asks on a job only its assignees see. A canceled request asks nobody.
  const invited =
    request.canceledAt === null && sameUuid(request.evaluatorPersonId, input.viewerPersonId);
  const viewerMayAsk = job !== null || invited;
  const closed =
    newest?.status === "open"
      ? "already_open"
      : newest?.status === "declined" || (newest !== undefined && !open)
        ? "already_resolved"
        : open
          ? "already_shared"
          : related
            ? null
            : "no_relationship";
  // "The requester can ask" is said to somebody else, and only while it is true.
  const requesterMayAsk =
    !viewerMayAsk &&
    closed === null &&
    request.requesterPersonId !== null &&
    !sameUuid(request.requesterPersonId, input.viewerPersonId) &&
    (await getJobFacts(
      db,
      context,
      { side: "staff", personId: request.requesterPersonId },
      jobId,
    )) !== null;
  return { jobId, newest, viewerMayAsk, closed, requesterMayAsk };
}

/**
 * THE rule: whether the viewer can ask this candidate for a résumé from the
 * evaluation request — the one answer the panel's button, the web send and the
 * evaluator's tool all read:
 *
 * - `available` — the ask would be filed: the viewer sees the request's job
 *   as a staff member or is the evaluator the standing request names, the
 *   job and the candidate hold no résumé ask in any state, and the
 *   candidate's record opens no material to the organization.
 * - `not_you` — nothing stands in the way but the viewer, and the request's
 *   requester can ask: the job is not the viewer's to see and the request
 *   does not ask them to evaluate (an admin reading a request on a job kept
 *   to its assignees).
 * - `not_now` — nobody asks from here: an ask already exists (waiting,
 *   declined or shared), a material is already open, the candidate holds no
 *   selection record on the job, the request is on the agreed terms, or
 *   neither the viewer nor the requester can ask.
 */
function resumeAskOf(reading: ResumeAskReading | null): EvaluationResumeAsk {
  if (reading === null || reading.closed !== null) return "not_now";
  if (reading.viewerMayAsk) return "available";
  return reading.requesterMayAsk ? "not_you" : "not_now";
}

/** The request's job when this viewer may ask from it at all, whatever its asks hold — the tool's published-job gate reads it before the handler. */
export async function evaluationResumeAskJobId(
  db: AnyDb,
  context: DisclosureContext,
  input: EvaluationResumeAskInput,
): Promise<string | null> {
  const request = await visibleEvaluationRequestOfCandidate(db, context, input);
  if (request === undefined) return null;
  const reading = await readResumeAsk(db, context, request, input);
  return reading?.viewerMayAsk === true ? reading.jobId : null;
}

export type FileEvaluationResumeRequestResult =
  | { filed: FileMaterialRequestResult }
  | { refused: EvaluationResumeAskRefusal };

/**
 * The evaluation request's résumé ask: filed through the seam
 * ({@link fileMaterialRequest}) exactly when {@link EvaluationResumeAsk} reads
 * `available`, by the viewer as its asker. `null` = the entrance's not-found
 * (the agreed terms included). A refusal writes nothing; the seam's own
 * refusals (the race loser's `already_open`) are thrown as it throws them.
 */
export async function fileEvaluationResumeRequest(
  db: AnyDb,
  context: DisclosureContext,
  input: EvaluationResumeAskInput,
  channels?: readonly NotificationChannel[],
): Promise<FileEvaluationResumeRequestResult | null> {
  const request = await visibleEvaluationRequestOfCandidate(db, context, input);
  if (request === undefined) return null;
  const reading = await readResumeAsk(db, context, request, input);
  if (reading === null) return null;
  if (!reading.viewerMayAsk) return { refused: "not_you" };
  if (reading.closed !== null) return { refused: reading.closed };
  return {
    filed: await fileMaterialRequest(
      db,
      context,
      { jobId: reading.jobId, personId: input.personId, kind: "resume" },
      input.viewerPersonId,
      channels,
    ),
  };
}

/**
 * THE entrance: the request this viewer may see ({@link getEvaluationRequest}
 * — its requester, its evaluator, or an admin, inside the caller's own
 * organization) AND the person among that request's items. `undefined` is one
 * indistinguishable not-found.
 */
export async function visibleEvaluationRequestOfCandidate(
  db: AnyDb,
  context: DisclosureContext,
  input: EvaluationRequestCandidateInput,
): Promise<EvaluationRequestRecord | undefined> {
  const request = await getEvaluationRequest(db, context, {
    requestId: input.requestId,
    viewerPersonId: input.viewerPersonId,
  });
  if (request === undefined) return undefined;
  if (!request.items.some((item) => item.personId === input.personId)) return undefined;
  return request;
}

/**
 * One material the gate opens, as a row: the stored reference and a pasted
 * body stay behind the entrance, and what crosses is whether — and how — a
 * recorded serve could deliver it.
 */
export interface EvaluationCandidateMaterial {
  id: string;
  kind: MaterialDisclosureSourceKind;
  label: string;
  createdAt: Date;
  /** Storage-blind; a face conjoins its own reachability on the stored arm. Null = nothing to hand over. */
  deliveryRoute: MaterialDeliveryRoute | null;
}

/**
 * The blind projection: what an evaluator may be shown about ONE requested
 * candidate. The type holds NO `intent`, NO `preferences` (desired salary), NO
 * organization evaluation, NO candidacy state, NO other evaluator's answer —
 * blindness is the absence of the keys, never a masked value.
 */
export interface EvaluationRequestCandidate {
  /** True under an active full grant (ADR-0200): the identity fields are the person's own. */
  identified: boolean;
  /** The person's name, or the anonymous handle while not identified. */
  name: string;
  /** Null while not identified, and when the profile states none. */
  summary: string | null;
  skills: EvaluationSkill[];
  work: WorkEntry[];
  /** What the ADR-0159 gate opens toward the organization, in registration order. */
  materials: EvaluationCandidateMaterial[];
  /** The pair's newest `resume` ask, so the same ask is never filed twice. */
  resumeRequest: { state: "none" | MaterialRequestStatus; requestedAt: Date | null };
  /** Whether this viewer's résumé ask would be filed now. */
  resumeAsk: EvaluationResumeAsk;
  /**
   * The document screening's note to the interview's evaluator: the latest
   * one the job's ledger holds for this person. Null on a request no
   * interview filed, on the agreed terms, and when none was recorded — the
   * evaluation page draws it on an interview's request only.
   */
  handoff: string | null;
}

/**
 * One requested candidate through the entrance, logged as one impression
 * (exposure-or-fail, ADR-0072: a failed write rejects and nothing is
 * returned). `null` = invisible (the entrance's not-found, or a person the
 * store no longer holds) and nothing is logged; `{ viewerGone: true }` = the
 * viewing person vanished.
 */
export async function readEvaluationRequestCandidate(
  db: AnyDb,
  context: DisclosureContext,
  input: EvaluationResumeAskInput & {
    /** Where the read was shown, e.g. `"web:evaluation-request-candidate"`. */
    surface: string;
  },
): Promise<EvaluationRequestCandidate | null | { viewerGone: true }> {
  const viewerToken = await getPersonToken(db, input.viewerPersonId);
  if (viewerToken === null) return { viewerGone: true };
  const request = await visibleEvaluationRequestOfCandidate(db, context, input);
  if (request === undefined) return null;
  const [profiles, materials, ask, handoffs] = await Promise.all([
    getCandidateProfilesByIds(db, [input.personId]),
    listDisclosedMaterialsForOrganization(db, context, { personId: input.personId, level: "full" }),
    // The pair's asks are read by job; the agreed terms keep no room ledger
    // to read here.
    readResumeAsk(db, context, request, input),
    request.jobId === null || request.origin !== "interview"
      ? Promise.resolve(new Map<string, string>())
      : latestDocDecisionHandoffs(db, context, request.jobId, [input.personId]),
  ]);
  const candidate = profiles[0];
  if (candidate === undefined) return null;
  await recordShownImpressions(db, context, {
    viewerToken,
    itemKind: "person",
    surface: input.surface,
    rankerVersion: EVALUATION_CANDIDATE_RANKER_VERSION,
    refs: [candidate.personToken],
  });
  const newestAsk = ask?.newest;
  // The consent fold (ADR-0200): identity fields only under an active full
  // grant — a withdrawn pair reads as the anonymous projection.
  const identity = await resolveCandidateIdentityForOrganization(
    db,
    context,
    candidate.personToken,
  );
  const identified = identity.level === "full";
  const profile = candidate.profile;
  return {
    identified,
    name: identified ? candidate.name : anonymousHandleOf(input.personId),
    summary: identified ? (profile.basics.summary ?? null) : null,
    skills: projectEvaluationSkills(profile.skills),
    work: profile.work ?? [],
    materials: materials.map((material) => ({
      id: material.id,
      kind: material.kind,
      label: material.label,
      createdAt: material.createdAt,
      deliveryRoute: materialDeliveryRoute(material),
    })),
    resumeRequest:
      newestAsk === undefined
        ? { state: "none", requestedAt: null }
        : { state: newestAsk.status, requestedAt: newestAsk.createdAt },
    resumeAsk: resumeAskOf(ask),
    handoff: handoffs.get(input.personId) ?? null,
  };
}
