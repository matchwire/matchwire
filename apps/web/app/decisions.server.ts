import {
  AgreementRefusedError,
  answerAgreement,
  passMatchCard,
  answerProposal,
  type CandidateAgreementDetail,
  type CandidateDecisionsTopRead,
  getAgreementForPerson,
  CANDIDATE_OR_ENGINE_VIEWER,
  type CandidateProposalDetail,
  declineMaterialRequest,
  dismissFrameConsultation,
  type FrameConsultationJobRow,
  fulfillContactRequestByGrant,
  fulfillIdentityRequestByGrant,
  fulfillMaterialRequestByGrant,
  getCandidateContinueDecisionForPerson,
  getCandidateProposalForPerson,
  type CandidateSlotDecisionSupply,
  getCandidateSlotDecisionForPerson,
  getDb,
  getDisclosureBoundaryForPerson,
  getEffectiveDraftingInstructions,
  getDisclosurePoliciesForPerson,
  getJobFacts,
  getJobPosting,
  getRequisitionState,
  getPhoneState,
  getMaterialRequestForPerson,
  getPersonToken,
  InterestRefusedError,
  jobCounterpartOrganizationId,
  type InterestRefusalReason,
  canRenewInterest,
  listCandidateDecisionsPage,
  listCandidateDecisionsTop,
  listCandidateSuggestions,
  listDecidedRecordsPage,
  listFrameConsultationJobs,
  ASSESSMENT_RUN_LOCALE,
  listImportSources,
  listPersonInterests,
  listPersonMatchCards,
  listWithdrawnSelections,
  type MaterialRequestRefusalReason,
  MaterialRequestRefusedError,
  recordShownImpressions,
  setInterestNoteDraft,
  setMatchCardDraft,
  undoMatchCardAnswer,
  isInterviewStarted,
} from "@matchwire/db";
import { jobPostingSchema } from "@matchwire/schema";
import { expressInterest, ownInterestReason, selectionGpc } from "./intent.server";
import { loadProfile } from "./profile.server";
import {
  checkRewriteRateLimit,
  type DraftMatchNoteDeps,
  draftMatchNoteText,
} from "./rewrite.server";
import {
  type AgreementAnswer,
  type CandidateContinueDecision,
  type CandidateDecisionKind,
  type CandidateDecisionsPage,
  type CandidateFactDecision,
  candidateFactDecisionSchema,
  type CandidateFrameDecision,
  type DecidedRecord,
  type DecidedRecordsPage,
  DISCLOSURE_POLICY_DEFAULTS,
  type DisclosurePolicy,
  type DisclosureSubject,
  type InterviewSlotCandidateVerdict,
  type InterviewSlotResponse,
  isMaterialDisclosureSourceKind,
  isDeliverableMaterial,
  isMaterialRequestSubjectKind,
  type JobFrameAxis,
  type MaterialDisclosureSourceKind,
  type MaterialMilestone,
} from "@matchwire/schema";
import type { SuggestionSourceNames } from "./components/candidate-suggestions";
import { resolveLocale } from "./i18n/locale";
import { isJobExcluded, isNewMatchingPaused } from "./matching-pause.server";
import { type DisplayedJobFacts, withOccupationNames } from "./occupation-names.server";
import type { StagedImportFile } from "./lib/import-documents";
import { displayPhone } from "./lib/display-phone";
import { resolveSuggestionSourceNames } from "./suggestions.server";
import { allowedPhoneCountries } from "./phone.server";
import {
  type CandidateVerdictRefusalReason,
  recordCandidateVerdictForPerson,
  respondToSlotForPerson,
  type SlotResponseRefusalReason,
  type InterviewCancelRefusalReason,
  cancelInterviewForPerson,
} from "./applications.server";
import {
  type AnswerFileRefusal,
  canAnswerWithFile,
  registerAnswerFile,
} from "./import-tray.server";
import type { ConversationActionRefusalReason } from "./conversations.server";
import { requireCandidateSession } from "./session.server";

/**
 * Server-side decision access for the candidate realm (ADR-0108/0077): the
 * decision-queue read model and the home/decision UI consume this module;
 * it has no route of its own.
 *
 * The web tier adds NO second gate and NO second writer: the existing
 * domain verbs own the structural authorization. This module's job is
 * identity only — the person is resolved SERVER-SIDE from the candidate
 * session (`requireCandidateSession` → `personId`), never from a form value.
 */

/**
 * Why a queued decision was refused: the union of the deciding verbs'
 * web-tier vocabularies, passed through unchanged as stable codes. The UI
 * owns their copy, and a refusal writes nothing.
 */
export type CandidateDecisionRefusalReason =
  | ConversationActionRefusalReason
  | SlotResponseRefusalReason
  /** The person's cancel of a confirmed interview (D-139): started, still proposed, and the response refusals. */
  | InterviewCancelRefusalReason
  | CandidateVerdictRefusalReason
  | MaterialRequestRefusalReason
  /** The uploaded file was refused by the shelf's registration gate; the result's `uploadRefusal` says why. */
  | "material_upload_failed"
  /** The proposal answer: the pair holds no open proposal from this company. */
  | "no_open_proposal"
  /** The agreement answer: no record of this person by that id awaits an answer. */
  | "no_open_agreement"
  /** The person refuses this company (their own non-matching list) — an interested answer cannot land. */
  | "refused_organization"
  /** The match card's pass or undo (ADR-0235 §2): no card of this job stands (or nothing is left to undo). */
  | "no_open_card"
  /** The match card's interest verb speaks the interest choke's own refusals (the recruitment gate, an unpublished job, the mutual terminal). */
  | InterestRefusalReason;

/** One queued decision's dispatch input; the kind picks the deciding verb. */
export type CandidateDecisionInput =
  /**
   * The proposal answer (product canon §3 4.): one company's
   * proposal of terms independent of any job posting — its terms row
   * (`agreementId`) — interested or pass. A proposal on a job is
   * answered on that pair's match card (`kind: "match"`).
   */
  | {
      kind: "proposal";
      organizationId: string;
      agreementId: string;
      answer: "interested" | "pass";
    }
  /** The agreement answer (product canon §3 6.): one company's record, proceed or decline. */
  | { kind: "agreement"; agreementId: string; answer: AgreementAnswer }
  /** The slot response; `availabilityNote` (declined only) is the person's time bands, converted once. */
  | { kind: "slot"; slotId: string; response: InterviewSlotResponse; availabilityNote?: string }
  /**
   * The person's cancel of their confirmed interview before it starts
   * (D-139) — terminal, no undo; `availabilityNote` is the optional
   * line of the time bands that suit them, converted once in the same call.
   */
  | { kind: "interviewCancel"; slotId: string; availabilityNote?: string }
  | { kind: "continue"; slotId: string; verdict: InterviewSlotCandidateVerdict }
  /**
   * The share answer: the request row's own `kind` picks the verb — a
   * subject row (the name, a contact channel) is answered by
   * the person's explicit grant on the subject's own ledger and carries no
   * material; a material row shares a shelf row or the staged file.
   */
  | {
      kind: "material";
      requestId: string;
      decision: "approved";
      /** An existing shelf material to share; absent = `file` registers a new one first. */
      sourceId?: string;
      /** The upload-and-share-in-one-operation file (the `registerImports` shape). */
      file?: StagedImportFile;
    }
  | { kind: "material"; requestId: string; decision: "rejected" }
  /**
   * The match card's answers (ADR-0235 §2): interested — through the one
   * interest choke, with the person's note — folds the card; passed writes the
   * card's own answer and nothing else; undo names the answer its toast is
   * undoing and reopens the card only when that is the pair's latest answer,
   * appending `withdrawn` first when it was interest (ADR-0138's table).
   */
  | { kind: "match"; jobId: string; answer: "interested"; note?: string }
  | { kind: "match"; jobId: string; answer: "passed" }
  | { kind: "match"; jobId: string; answer: "undo"; undone: "interested" | "passed" };

/**
 * The decide ack. A proposal row answered interested carries the pair's chat
 * (`threadId`) so the card can keep the door on screen when that answer
 * settles the whole item — the seat leaves the queue on the next read
 * (D-059), and the ack is the ONE source of the door until then.
 * A match card's answer says what it settled: `mutual` when the interest
 * completed mutual interest with the company's open proposal, `final` when
 * the answer has no undo (that, and a pass that answered a proposal — D-059).
 * The toast reads the ack, never the card as it was drawn: a proposal may
 * arrive between the draw and the press.
 */
export type CandidateDecisionResult =
  | { ok: true; threadId?: string; mutual?: true; final?: true }
  | {
      refused: CandidateDecisionRefusalReason;
      /** With `material_upload_failed` only: why the registration gate turned the file away. */
      uploadRefusal?: AnswerFileRefusal;
    };

/**
 * The kind → decision-verb dispatch is the single place the queue's kinds map onto their EXISTING deciding
 * verbs — `slot` → `respondToSlotForPerson` (latest-wins, so undo = respond again), `continue` →
 * `recordCandidateVerdictForPerson` (no undo — the opposite is terminal), `material` → the request
 * choke's answer verbs.
 * The web tier adds NO second gate and NO second writer (ADR-0077/0108): identity is the candidate session,
 * resolved server-side, never a form value; every refusal is a stable code and writes nothing.
 */
export async function decideCandidateDecision(
  request: Request,
  input: CandidateDecisionInput,
): Promise<CandidateDecisionResult> {
  switch (input.kind) {
    case "proposal": {
      // The proposal answer: `answerProposal` is the ONE writer —
      // interested folds the pair mutual (the chat opens or re-topics),
      // pass adds nothing to history and notifies nobody. No undo.
      const session = await requireCandidateSession(request);
      const db = getDb();
      const personToken = await getPersonToken(db, session.personId);
      if (personToken === null) return { refused: "no_open_proposal" };
      try {
        // The terms row: the agreement seam's answer — interested
        // opens the chat with the agreed terms as its topic from the start.
        const answered = await answerProposal(db, {
          personToken,
          organizationId: input.organizationId,
          agreementId: input.agreementId,
          answer: input.answer,
          // An interested answer is a new relationship (ADR-0133): the seam
          // is read for the proposing organization on `interested` alone and
          // the choke refuses with the seat's reason; a pass never reads it.
          ...(input.answer === "interested" && {
            organizationMatchingPaused: await isNewMatchingPaused(input.organizationId),
          }),
        });
        // The chat door rides the ack of an interested answer (a pass opens nothing).
        return answered.threadId === null
          ? { ok: true }
          : { ok: true, threadId: answered.threadId };
      } catch (error) {
        if (error instanceof InterestRefusedError) {
          // The organization's stop keeps its own reason: the proposal IS
          // open, so saying it no longer awaits a reply would be false — the job
          // page's sentence for `job_not_accepting` is the one every face
          // speaks (`decisionRefusalLabel` falls through to it).
          const reason = ownInterestReason(error);
          return {
            refused:
              reason === "refused_organization" || reason === "job_not_accepting"
                ? reason
                : "no_open_proposal",
          };
        }
        throw error;
      }
    }
    case "agreement": {
      // The agreement answer (ADR-0229): `answerAgreement` is the ONE
      // writer — proceed re-topics the chat to the agreement in the same
      // transaction and notifies the company; decline writes the answer and
      // nothing else. Written once: no undo.
      const session = await requireCandidateSession(request);
      const db = getDb();
      const personToken = await getPersonToken(db, session.personId);
      if (personToken === null) return { refused: "no_open_agreement" };
      try {
        await answerAgreement(db, {
          personToken,
          agreementId: input.agreementId,
          answer: input.answer,
        });
        return { ok: true };
      } catch (error) {
        if (error instanceof AgreementRefusedError) {
          return {
            refused: error.reason === "thread_closed" ? "thread_closed" : "no_open_agreement",
          };
        }
        throw error;
      }
    }
    case "slot": {
      const session = await requireCandidateSession(request);
      return await respondToSlotForPerson({
        personId: session.personId,
        slotId: input.slotId,
        response: input.response,
        ...(input.availabilityNote !== undefined && { availabilityNote: input.availabilityNote }),
      });
    }
    case "interviewCancel": {
      // The person's own cancel (D-139): `cancelInterviewSlotForPerson` is
      // the ONE writer; the words become registered availability in the
      // same request, the decline's twin.
      const session = await requireCandidateSession(request);
      return await cancelInterviewForPerson({
        personId: session.personId,
        slotId: input.slotId,
        ...(input.availabilityNote !== undefined && { availabilityNote: input.availabilityNote }),
      });
    }
    case "continue": {
      // The continue seat: continue/withdraw through the ONE verdict
      // verb (withdraw composes the terminal transition inside the seam).
      const session = await requireCandidateSession(request);
      return await recordCandidateVerdictForPerson({
        gpc: selectionGpc(request),
        personId: session.personId,
        slotId: input.slotId,
        verdict: input.verdict,
      });
    }
    case "material": {
      // The material answer: decline flips the request row only;
      // share lands the ordinary company_granted through the request choke
      // (`fulfillMaterialRequestByGrant`). Upload-and-share is TWO sequential
      // writes on purpose — registration first, then the grant; a grant
      // failure after a successful registration leaves the request OPEN (and
      // the file on the shelf), so the answer stays retryable (safe side).
      const session = await requireCandidateSession(request);
      const db = getDb();
      try {
        if (input.decision === "rejected") {
          await declineMaterialRequest(db, {
            requestId: input.requestId,
            actorPersonId: session.personId,
          });
          return { ok: true };
        }
        // The row's recorded `kind` picks the share verb — never a form value,
        // so the lane can never disagree with the row (the choke's lane check
        // is a caller-bug guard, not a refusal). A missing or foreign id is
        // the choke's own `request_not_found`, read here without a write.
        const row = await getMaterialRequestForPerson(db, {
          requestId: input.requestId,
          personId: session.personId,
        });
        if (row === null) return { refused: "request_not_found" };
        if (isMaterialRequestSubjectKind(row.kind)) {
          // A subject is not a shelf row: the answer IS the person's explicit
          // grant on the subject's own ledger, written by the subject's verb
          // — the name's consent row, or a contact channel's share row.
          const answer = { requestId: input.requestId, actorPersonId: session.personId };
          if (row.kind === "identity") await fulfillIdentityRequestByGrant(db, answer);
          else await fulfillContactRequestByGrant(db, answer);
          return { ok: true };
        }
        let sourceId = input.sourceId;
        if (sourceId === undefined) {
          if (input.file === undefined) return { refused: "material_not_found" };
          // A file sent as an answer is registered or refused whole: a
          // refusal writes no shelf row and carries its reason back to the
          // card, and the request stays open for another file.
          const registered = await registerAnswerFile(session.personId, input.file);
          if (!registered.ok) {
            return { refused: "material_upload_failed", uploadRefusal: registered.error };
          }
          sourceId = registered.id;
        }
        await fulfillMaterialRequestByGrant(db, {
          requestId: input.requestId,
          actorPersonId: session.personId,
          sourceId,
        });
        return { ok: true };
      } catch (error) {
        if (error instanceof MaterialRequestRefusedError) {
          return { refused: error.reason };
        }
        throw error;
      }
    }
    case "match": {
      // The match card (ADR-0235 §2): interest rides the ONE interest choke
      // (`expressInterest` → `recordInterest`, which stamps the card in its
      // own transaction); the pass is the one pass every door calls
      // (`passMatchCard`: the card's answer column, plus the person's pass on
      // an open proposal); the undo
      // forks on the answer the toast names, and only when that is the
      // pair's latest answer.
      const session = await requireCandidateSession(request);
      const db = getDb();
      if (input.answer === "interested") {
        const result = await expressInterest({
          actorPersonId: session.personId,
          direction: "person_to_job",
          kind: "interested",
          jobId: input.jobId,
          ...(input.note !== undefined && { note: input.note }),
        });
        if ("refused" in result) return { refused: result.refused };
        return result.mutual ? { ok: true, mutual: true, final: true } : { ok: true };
      }
      if (input.answer === "passed") {
        const passed = await passMatchCard(db, {
          personId: session.personId,
          jobId: input.jobId,
        });
        if (passed === null) return { refused: "no_open_card" };
        return passed.proposalPassed ? { ok: true, final: true } : { ok: true };
      }
      const actorToken = await getPersonToken(db, session.personId);
      if (actorToken === null) return { refused: "person_not_found" };
      try {
        const undone = await undoMatchCardAnswer(db, {
          actorToken,
          jobId: input.jobId,
          expect: input.undone,
        });
        return undone === null ? { refused: "no_open_card" } : { ok: true };
      } catch (error) {
        if (error instanceof InterestRefusedError) return { refused: ownInterestReason(error) };
        throw error;
      }
    }
  }
}

/** Injectable seam of {@link redraftMatchNote} — tests inject the generator. */
export interface RedraftMatchNoteDeps {
  draft?: DraftMatchNoteDeps;
}

/**
 * Create a draft (ADR-0235 §2 and §4, D-087, D-115): write matchwire's draft of
 * the person's note to the company for ONE job, with the same generator the
 * round's preparation uses, under the person's instruction as it stands at
 * the moment the button is pressed (a saved instruction reaches a draft only
 * through this press — saving prepares nothing), and keep it.
 *
 * Two scenes, one entrance. While a card of the job STANDS for the person
 * the scene is answering a match: the `match` instruction, written through
 * the card's one draft writer — or, for a card that stands only because the
 * company proposed the job (no card row to hold a draft), kept per
 * (person, job) through `setInterestNoteDraft`, where that card's box reads
 * it. With no standing card the scene is reaching
 * out to a job the person found — open only to a caller that says
 * so (`outreach: true`, the job page; `/decisions` has cards only and keeps
 * refusing `no_open_card`): the `outreach` instruction, kept per (person, job)
 * through `setInterestNoteDraft`. That arm answers only the face that shows
 * the box — a published job whose seat is open and on which the person's
 * interest does not stand, or stands over a selection they withdrew from and
 * can answer with a new interest; everything else is one `not_available`, so the
 * refusal is no existence oracle for an unpublished job.
 *
 * A generator that yields nothing leaves the kept draft as it was and
 * answers `null` (the box keeps the person's text and a toast says so).
 * Synchronous by design — the person is waiting — under the rewrite seam's
 * rate limit (`rate_limited`), held HERE so every route that offers the
 * press pays it. This is the ONLY caller of either draft writer on a
 * person's press; opening the page or reading over MCP generates nothing
 * (D-052). Nothing here is sent: the draft is the box's text.
 */
export async function redraftMatchNote(
  session: { personId: string },
  input: { jobId: string; outreach?: boolean },
  deps: RedraftMatchNoteDeps = {},
): Promise<
  { draft: string | null } | { refused: "no_open_card" | "rate_limited" | "not_available" }
> {
  const db = getDb();
  const card = (await listPersonMatchCards(db, { personId: session.personId })).find(
    (each) => each.jobId === input.jobId,
  );
  if (card === undefined && input.outreach !== true) return { refused: "no_open_card" };
  const scene = card ?? (await readOutreachScene(session.personId, input.jobId));
  if (scene === null) return { refused: "not_available" };
  if (!(await checkRewriteRateLimit(`candidate:${session.personId}`))) {
    return { refused: "rate_limited" };
  }
  const posting = jobPostingSchema.safeParse(scene.posting);
  const profile = await loadProfile(session.personId);
  if (!posting.success || profile === null) return { draft: null };
  const moment = card === undefined ? "outreach" : "match";
  const { instruction } = (
    await getEffectiveDraftingInstructions(db, session.personId, ASSESSMENT_RUN_LOCALE)
  )[moment];
  const draft = await draftMatchNoteText(
    {
      jobTitle: scene.jobTitle,
      orgName: scene.companyName,
      postingDescription: posting.data.description,
      profile: profile.resume,
      locale: ASSESSMENT_RUN_LOCALE,
      instruction,
    },
    deps.draft,
  );
  if (draft === null) return { draft: null };
  if (card?.origin === "round") {
    await setMatchCardDraft(db, { personId: session.personId, jobId: input.jobId, draft });
    return { draft };
  }
  // The writer answers `false` when the job left the market between the read
  // and the write — nothing was kept, so the box is told nothing was drafted.
  const kept = await setInterestNoteDraft(db, {
    personId: session.personId,
    jobId: input.jobId,
    body: draft,
  });
  return { draft: kept ? draft : null };
}

/**
 * The outreach scene of {@link redraftMatchNote}: the job as the job page
 * shows it to the person WITH the note box — published (`published_at`, the
 * market's one visibility fact), its seat open, and the person's own
 * `interested` not standing, or open to be shown again after a withdrawal.
 * Anything else is `null`.
 */
async function readOutreachScene(
  personId: string,
  jobId: string,
): Promise<{ jobTitle: string; companyName: string; posting: unknown } | null> {
  const db = getDb();
  const organizationId = await jobCounterpartOrganizationId(db, jobId);
  if (organizationId === null) return null;
  const context = { organizationId };
  const record = await getJobPosting(db, context, CANDIDATE_OR_ENGINE_VIEWER, jobId, "current");
  if (
    record === null ||
    record.publishedAt === null ||
    (await getRequisitionState(db, context, jobId)) !== "open"
  )
    return null;
  const mine = (await listPersonInterests(db, personId)).find((pair) => pair.jobId === jobId);
  if (mine?.mine.strong === "interested") {
    const [withdrawn] = await listWithdrawnSelections(db, {
      personIds: [personId],
      jobIds: [jobId],
    });
    if (!canRenewInterest(withdrawn, mine.mutual)) return null;
  }
  return {
    jobTitle: record.posting.title,
    companyName: record.posting.hiringOrganization.name,
    posting: record.posting,
  };
}

/** One shelf material the material card's picker offers (id/label/kind — never contents). */
interface MaterialShelfEntry {
  id: string;
  label: string;
  kind: MaterialDisclosureSourceKind;
}

/**
 * What a contact ask would hand over: the sign-in email, and the
 * account's number in display form with its contact-use bit — the phone
 * row's answer face branches on it (no number → the registration link,
 * auth-only → the promotion link, contact-use → the share verb).
 */
export interface ContactAnswerMaterial {
  email: string | null;
  phone: { display: string; contactUse: boolean } | null;
}

/** The material cards' one-read bundle: the picker's shelf + the "why" lines' policies + the contact faces. */
export interface MaterialAnswerMaterial {
  shelf: MaterialShelfEntry[];
  /** The delegation boundary (ADR-0163) — null = nothing delegated (the private "why" variant). */
  boundary: MaterialMilestone | null;
  /** The person's folded per-subject policies — the subject cards' "why" lines. */
  policies: Record<DisclosureSubject, DisclosurePolicy>;
  contact: ContactAnswerMaterial;
  /**
   * Whether a new file can answer a request here: only where object storage
   * is configured, since a file's original has nowhere else to be kept.
   * Absent (a payload from before the field existed) reads as true — the
   * card keeps its file input and the answer gate judges.
   */
  canAnswerWithFile?: boolean;
}

/** Folded policies with the defaults applied; `null` (a vanished person) reads the defaults. */
export function policiesWithDefaults(
  policies: Record<DisclosureSubject, DisclosurePolicy> | null,
): Record<DisclosureSubject, DisclosurePolicy> {
  return policies ?? { ...DISCLOSURE_POLICY_DEFAULTS };
}

/** The contact faces' one read — the account's email and number state (the settings loader's shape). */
export async function loadContactAnswerMaterial(session: {
  personId: string;
  email: string;
}): Promise<ContactAnswerMaterial> {
  const state = await getPhoneState(getDb(), session.personId);
  return {
    email: session.email,
    phone:
      state.phone === null
        ? null
        : {
            display: displayPhone(state.phone, allowedPhoneCountries()),
            contactUse: state.contactUse,
          },
  };
}

/**
 * The material decision cards' shared material, loaded once per
 * page WHEN a material card is present: the person's own shelf rows that can
 * answer a request (the closed ADR-0159 kind set — URL/LAPRAS rows never
 * appear — with something to hand over, `isDeliverableMaterial`: the answer
 * gate turns every other row away), the delegation boundary that words the card's "why are you
 * asked" line, and whether this deployment can take a new file as an answer.
 */
export async function loadMaterialAnswerMaterial(
  request: Request,
): Promise<MaterialAnswerMaterial> {
  const session = await requireCandidateSession(request);
  const db = getDb();
  // The cards span employers, so the "why are you asked" line words
  // the person's OWN standing policy — the per-company boundary belongs to the
  // pair-anchored room, where the job names the counterpart.
  const [rows, boundary, policies, contact] = await Promise.all([
    listImportSources(db, session.personId),
    getDisclosureBoundaryForPerson(db, session.personId),
    getDisclosurePoliciesForPerson(db, session.personId),
    loadContactAnswerMaterial(session),
  ]);
  return {
    shelf: rows.flatMap((row) =>
      isMaterialDisclosureSourceKind(row.kind) && isDeliverableMaterial(row)
        ? [{ id: row.id, label: row.label, kind: row.kind }]
        : [],
    ),
    boundary,
    policies: policiesWithDefaults(policies),
    contact,
    canAnswerWithFile: canAnswerWithFile(),
  };
}

/**
 * The session person's flat decision queue, oldest first;
 * the `/decisions` loader's read. A stale session (erased person) reads one
 * indistinguishable empty page.
 */
export async function listOwnDecisionsPage(
  request: Request,
  input: { offset?: number; limit?: number; kind?: CandidateDecisionKind } = {},
): Promise<CandidateDecisionsPage> {
  const session = await requireCandidateSession(request);
  return await listCandidateDecisionsPage(getDb(), {
    personId: session.personId,
    ...input,
    matchDraw: { isJobExcluded },
  });
}

/** The session person's per-kind oldest top entries and totals for the home loader. */
export async function listOwnDecisionsTop(
  request: Request,
  input: { perKind?: number } = {},
): Promise<CandidateDecisionsTopRead> {
  const session = await requireCandidateSession(request);
  return await listCandidateDecisionsTop(getDb(), {
    personId: session.personId,
    ...input,
    // The draw's edition seam (ADR-0133): a job the one question refuses stays in the reserve.
    matchDraw: { isJobExcluded },
  });
}

/**
 * One of the session person's own open `continue` decisions by candidacy id — the decision
 * detail's read, EXACTLY the queue arm's
 * predicates. Nonexistent, answered, someone else's, terminal, and garbage
 * ids are one indistinguishable `null`.
 */
export async function loadOwnContinueDecision(
  request: Request,
  input: { candidacyId: string },
): Promise<CandidateContinueDecision | null> {
  const session = await requireCandidateSession(request);
  return await getCandidateContinueDecisionForPerson(getDb(), {
    personId: session.personId,
    candidacyId: input.candidacyId,
  });
}

/**
 * One job's key facts for decision detail (comparison table + job-information card) —
 * the shared `JobFacts` fragment through the ADR-0082 read choke point (`getJobFacts`). The market is one
 * pool (ADR-0070), so the read states no organization; `null` = the job is gone.
 */
export async function loadDecisionJobFacts(
  request: Request,
  jobId: string,
): Promise<DisplayedJobFacts | null> {
  await requireCandidateSession(request);
  return await withOccupationNames(
    resolveLocale(request),
    await getJobFacts(getDb(), null, CANDIDATE_OR_ENGINE_VIEWER, jobId),
  );
}

/**
 * One company's proposal as the seat page reads it: open (the
 * terms row awaiting the person's answer) or answered (the seat shows the
 * answered fold). Null for a company that proposed no terms, a garbage id,
 * or an erased person — one indistinguishable 404.
 */
export async function loadOwnProposalSeat(
  request: Request,
  organizationId: string,
): Promise<CandidateProposalDetail | null> {
  const session = await requireCandidateSession(request);
  return await getCandidateProposalForPerson(getDb(), {
    personId: session.personId,
    organizationId,
  });
}

/**
 * One candidacy's slot decision as the seat page reads it: the
 * list's own supply — the same slots, the same arrival and the same company
 * the queue's entry carries, by the `slot` arm's predicate. Null when
 * nothing is left to answer (the seat folds on the candidacy itself), for
 * someone else's candidacy, garbage, or an erased person.
 */
export async function loadOwnSlotSeat(
  request: Request,
  candidacyId: string,
): Promise<CandidateSlotDecisionSupply | null> {
  const session = await requireCandidateSession(request);
  return await getCandidateSlotDecisionForPerson(getDb(), {
    personId: session.personId,
    candidacyId,
  });
}

/**
 * One agreement record as the seat page reads it: open (awaiting
 * the person's answer) or answered (the seat shows the answered fold). Null
 * for another person's record, a garbage id, or an erased person — one
 * indistinguishable 404.
 */
export async function loadOwnAgreementSeat(
  request: Request,
  agreementId: string,
): Promise<CandidateAgreementDetail | null> {
  const session = await requireCandidateSession(request);
  return await getAgreementForPerson(getDb(), { personId: session.personId, agreementId });
}

/** Where the frame-consultation list logs its exposure (ADR-0072 observed-exposure). */
export const FRAME_CONSULT_SURFACE = "web:frame-consult";

/** The frame seat's material: the derived card plus the axis's kept-out jobs. */
export interface FrameConsultationSeat {
  decision: CandidateFrameDecision;
  jobs: FrameConsultationJobRow[];
}

/**
 * The frame seat's read: the jobs exactly this axis keeps out,
 * with the shown list logged through the impressions choke —
 * exposure-or-fail, because every row is match-derived exposure (ADR-0072):
 * a failed write rejects and the list is never returned. An axis hiding
 * nothing answers `null` (the seat has nothing to consult). `admittedCount`
 * derives from the same list the person sees, so the seat and its claim can
 * never disagree; `waitingSince` is the scanned snapshot's `computedAt` —
 * the same instant the queue's card carries.
 */
export async function loadOwnFrameConsultationSeat(
  request: Request,
  input: { axis: JobFrameAxis },
): Promise<FrameConsultationSeat | null> {
  const session = await requireCandidateSession(request);
  return await loadFrameConsultationSeatForPerson(session.personId, input.axis);
}

async function loadFrameConsultationSeatForPerson(
  personId: string,
  axis: JobFrameAxis,
): Promise<FrameConsultationSeat | null> {
  const db = getDb();
  const seat = await listFrameConsultationJobs(db, { personId, axis });
  const firstJob = seat?.jobs[0];
  if (seat === null || firstJob === undefined) return null;
  const jobs = seat.jobs;
  const viewerToken = await getPersonToken(db, personId);
  if (viewerToken === null) return null;
  await recordShownImpressions(db, null, {
    viewerToken,
    itemKind: "job",
    surface: FRAME_CONSULT_SURFACE,
    rankerVersion: firstJob.rankerVersion,
    refs: jobs.map((job) => job.jobId),
  });
  return {
    decision: {
      kind: "frame",
      ref: axis,
      waitingSince: seat.computedAt,
      subject: { companyName: "", jobTitle: null },
      admittedCount: jobs.length,
    },
    jobs,
  };
}

/**
 * The frame card's one persisted answer: passing and both exits
 * write this same row, so an answered card never re-asks before its
 * cooldown. The axis re-derives naturally afterwards — only while the
 * threshold still holds.
 */
export async function dismissOwnFrameConsultation(
  request: Request,
  input: { axis: JobFrameAxis },
): Promise<void> {
  const session = await requireCandidateSession(request);
  await dismissFrameConsultation(getDb(), { personId: session.personId, axis: input.axis });
}

/** The fact seat's material: the standing fact as its queue decision, plus the card's source names. */
export interface FactSeat {
  decision: CandidateFactDecision;
  sourceNames: SuggestionSourceNames;
}

/**
 * The fact seat's read: the ONE standing
 * suggestion whose identifier is `ref`, lifted into its queue decision. A
 * fact that no longer stands (written, denied, snoozed, its source
 * gone) and a token no fact spells answer the same `null` — the seat has
 * nothing to ask. The suggestion read is the queue's own derivation, so the
 * seat and the queue can never disagree about what stands.
 */
export async function loadOwnFactSeat(
  request: Request,
  input: { ref: string },
): Promise<FactSeat | null> {
  const session = await requireCandidateSession(request);
  return await loadFactSeatForPerson(session.personId, input.ref);
}

async function loadFactSeatForPerson(personId: string, ref: string): Promise<FactSeat | null> {
  const suggestions = await listCandidateSuggestions(getDb(), { personId });
  const suggestion = suggestions.find((candidate) => candidate.sourceRef === ref);
  if (suggestion === undefined) return null;
  const decision = candidateFactDecisionSchema.parse({
    kind: "fact",
    ref: suggestion.sourceRef,
    waitingSince: suggestion.sourceEvent.occurredAt,
    subject: { companyName: "", jobTitle: null },
    suggestion,
  });
  return { decision, sourceNames: await resolveSuggestionSourceNames(personId, [suggestion]) };
}

/** The session person's decision log, newest first, for the decisions page's second tab. */
/**
 * A decided record with the page's own reading of `started` — the shared
 * INTERVIEW_STARTED predicate (`isInterviewStarted`) over the slot
 * line's start, the company's `StaffDecidedRecord` twin. Only a `slot` line
 * whose slot is still `confirmed` can be started; every other line is false.
 * The row's hand follows it (D-139): the cancel until the start, one sentence
 * after it.
 */
export type OwnDecidedRecord = DecidedRecord & { started: boolean };

export interface OwnDecidedRecordsPage extends Omit<DecidedRecordsPage, "entries"> {
  entries: OwnDecidedRecord[];
}

export async function listOwnDecidedRecordsPage(
  request: Request,
  input: { offset?: number; limit?: number } = {},
): Promise<OwnDecidedRecordsPage> {
  const session = await requireCandidateSession(request);
  const page = await listDecidedRecordsPage(getDb(), {
    personId: session.personId,
    ...input,
  });
  return {
    ...page,
    entries: page.entries.map((entry) => ({
      ...entry,
      started:
        entry.recordType === "slot" &&
        entry.slotStatus === "confirmed" &&
        isInterviewStarted({ status: "confirmed", startsAt: entry.interviewStartsAt }),
    })),
  };
}
