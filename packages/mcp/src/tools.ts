import { hasProfileBody } from "./anonymous-profile-return";
import { callerOrganization, employerViewer } from "./employer-viewer";
import {
  assertAcceptsNewRelationshipForJob,
  assertJobRecruiting,
  assertNewMatchingNotPaused,
  isNewMatchingPaused,
} from "./matching-pause";
import { getJobPosting } from "@matchwire/db";
import {
  matchDegradation,
  matchJobsForPerson,
  matchPersonsForJob,
  QueryEmbeddingUnavailableError,
  search,
  searchJobsForViewer,
} from "@matchwire/rag";
import {
  jobSearchFacetsSchema,
  jobSearchHitSchema,
  matchDegradationSchema,
  matchProposalSchema,
  type SearchHit,
  searchHitSchema,
  STRING_SHORT_MAX_LENGTH,
  writtenBy,
} from "@matchwire/schema";
import { z } from "zod";
import { getEmployerActivitySummaryTool, listJobFunnelSummariesTool } from "./analytics-tools";
import { getSelectionTool, listSelectionsTool, withdrawFromSelectionTool } from "./selection-tools";
import {
  deleteAvailabilityTool,
  getPersonTimeZoneTool,
  listAvailabilityTool,
  saveAvailabilityTool,
  setPersonInterviewLeadTimeTool,
  setPersonTimeZoneTool,
} from "./availability-tools";
import {
  countJobsInFrameTool,
  listJobsInFrameTool,
  saveConditionsTool,
  searchOccupationsTool,
} from "./conditions-tools";
import {
  addPrivateConditionsTool,
  deletePrivateConditionTool,
  getPrivateConditionsTool,
  setPrivateConditionEnabledTool,
} from "./private-conditions-tools";
import {
  addJobConditionsTool,
  deleteJobConditionTool,
  getJobConditionsTool,
  setJobConditionEnabledTool,
} from "./job-conditions-tools";
import {
  cancelConfirmedInterviewTool,
  recordInterviewIntentTool,
  respondInterviewSlotTool,
} from "./candidate-slot-tools";
import { getCandidateReportTool } from "./candidate-report-tools";
import { dismissSuggestionTool, listCandidateSuggestionsTool } from "./candidate-suggestion-tools";
import { dismissFrameConsultationTool } from "./frame-consultation-tools";
import { getCompanyProfileTool, saveCompanyProfileTool } from "./company-profile-tools";
import {
  getEmployerReportEventsTool,
  getEmployerReportFlowTool,
  getEmployerReportMarketTool,
  getEmployerReportTrendTool,
} from "./employer-report-tools";
import {
  getEmployerThreadTool,
  listEmployerThreadsTool,
  replyToCandidateTool,
  saveThreadWorkstateTool,
} from "./employer-thread-tools";
import {
  addRefusalTool,
  getDisclosureLedgerTool,
  getDisclosurePoliciesTool,
  listRefusalsTool,
  setDisclosurePolicyTool,
} from "./disclosure-tools";
import {
  grantMaterialShareTool,
  listMaterialDisclosureEventsTool,
  listMaterialDisclosuresTool,
  setMaterialDisclosurePolicyTool,
  withdrawMaterialShareTool,
} from "./material-disclosure-tools";
import {
  declineMaterialRequestTool,
  listMaterialRequestsTool,
  requestMaterialTool,
  shareMaterialTool,
} from "./material-request-tools";
import {
  listMaterialsTool,
  registerMaterialTool,
  retryMaterialImportTool,
} from "./material-shelf-tools";
import {
  cancelEvaluationRequestTool,
  getEvaluationRequestTool,
  listEvaluationRequestsTool,
  requestEvaluationTool,
  getEvaluationRequestCandidateTool,
  requestEvaluationResumeTool,
  saveEvaluationRequestItemTool,
} from "./evaluation-request-tools";
import {
  annotateInterestTool,
  expressInterestTool,
  passMatchCardTool,
  listJobInterestsTool,
  listPersonInterestsTool,
  saveIntentTool,
} from "./interest-tools";
import { answerAgreementTool, getAgreementTool, recordAgreementTool } from "./agreement-tools";
import { listMatchedCandidatesTool, passMatchedCandidateTool } from "./matched-candidate-tools";
import { requestProposalTool } from "./proposal-request-tools";
import {
  applyJobBriefRevisionProposalTool,
  dismissJobBriefRevisionProposalTool,
  getJobBriefRevisionProposalTool,
} from "./job-brief-revision-tools";
import { getJobBriefTool, saveJobBriefTool } from "./job-brief-tools";
import {
  adoptOrgBriefDefaultsTool,
  getJobBriefOrgDefaultsTool,
  getOrgBriefDefaultsTool,
  saveJobBriefOrgOverrideTool,
  saveOrgBriefDefaultsTool,
} from "./org-brief-defaults-tools";
import {
  answerProposalTool,
  getProposalTool,
  listProposalOptionsTool,
  proposeJobsTool,
} from "./proposal-tools";
import {
  getNotificationPreferencesTool,
  setNotificationPreferenceTool,
} from "./notification-preference-tools";
import {
  getDraftingInstructionsTool,
  setDraftingInstructionTool,
} from "./drafting-instruction-tools";
import { getInterestNoteDraftTool } from "./interest-note-draft-tools";
import { getReplyDraftSettingTool, setReplyDraftSettingTool } from "./reply-draft-setting-tools";
import { getPublishedJobPostingTool } from "./published-job-posting-tools";
import { listNotificationDeliveriesTool } from "./notification-tools";
import { getPatrolDigestTool } from "./patrol-tools";
import {
  getJobExternalPublicationTool,
  grantJobExternalPublicationTool,
  withdrawJobExternalPublicationTool,
} from "./job-external-publication-tools";
import {
  createJobPostingTool,
  getJobPostingTool,
  listJobPostingsTool,
  publishJobPostingTool,
  staffJobViewer,
  unpublishJobPostingTool,
  updateJobPostingTool,
} from "./job-posting-tools";
import { getJobPeopleTool } from "./job-staff-tools";
import {
  cancelInterviewSlotTool,
  confirmInterviewSlotTool,
  convertCandidacyTool,
  getPipelineCandidacyTool,
  listJobPipelinesTool,
  listPipelineCandidaciesTool,
  proposeInterviewSlotTool,
  recordInterviewVerdictTool,
  transitionCandidacyTool,
  transitionRequisitionTool,
} from "./pipeline-tools";
import {
  getCandidateProfileTool,
  importResumeTool,
  updateCandidateProfileTool,
} from "./profile-tools";
import { proposeConversationInterviewSlotTool } from "./conversation-slot-tools";
import {
  getConversationTool,
  listConversationsTool,
  replyToConversationTool,
} from "./conversation-tools";
import {
  addTalentPoolMemberTool,
  getCandidateEvaluationTool,
  listTalentPoolMembersTool,
  listTalentPoolsTool,
  removeTalentPoolMemberTool,
  saveCandidateEvaluationTool,
} from "./talent-pool-tools";
import {
  createPersonWebhookEndpointTool,
  deletePersonWebhookEndpointTool,
  listPersonWebhookDeliveriesTool,
  listPersonWebhookEndpointsTool,
  rotatePersonWebhookEndpointSecretTool,
  updatePersonWebhookEndpointTool,
} from "./person-webhook-tools";
import { assertRealmServesArm } from "./realm-arm";
import {
  CONNECTED_PERSON_ID,
  type AnyToolDefinition,
  defineTool,
  NO_SUBJECT,
  type ToolContext,
  ToolRefusedError,
} from "./tool";
import {
  fillOccupations,
  nameProposalOccupations,
  OCCUPATION_ID_SENTENCE,
  occupationNamer,
  readerLocale,
} from "./occupation-display";
import { toolErrorPayloadFromDbError } from "./tool-error";
import { renderDegradation } from "./tool-text";

/**
 * The product tool registry. Every product tool uses the `defineTool`
 * foundation; never call `server.registerTool` directly.
 */

/**
 * The job the employer arm of `match` serves (ADR-0149): the id itself while
 * the staff caller can see the job; otherwise an id no row holds, so every
 * read keyed by it — the relationship gate, the stored ranking, the
 * degradation probe — answers exactly as it does for a job that does not
 * exist.
 */
async function staffServedJobId(ctx: ToolContext, jobId: string): Promise<string> {
  const visible = await getJobPosting(
    ctx.db,
    employerViewer(ctx.viewer),
    staffJobViewer(ctx),
    jobId,
  );
  return visible === null ? crypto.randomUUID() : jobId;
}

/** Exactly one of `personId` / `jobId` — both or neither is a caller bug. */
const matchInputSchema = z
  .strictObject({
    personId: z.uuid().optional(),
    jobId: z.uuid().optional(),
    limit: z.number().int().positive().max(50).optional(),
  })
  .refine((input) => (input.personId === undefined) !== (input.jobId === undefined), {
    message: "exactly one of personId or jobId is required",
  });

/**
 * Stable, non-leaky degradation notice: the embedder being down is a
 * temporary condition an agent can act on — retry, or fall back to the
 * embedding-free `list_job_postings` — not a caller bug, so it must be
 * distinguishable from the generic `"<tool> failed"` fallback. Both
 * free-text reads over postings (`search`, `search_job_postings`) answer
 * with it.
 */
const JOB_SEARCH_UNAVAILABLE =
  "free-word job search is temporarily unavailable; retry later or use list_job_postings";

function jobSearchUnavailable(err: QueryEmbeddingUnavailableError): ToolRefusedError {
  return new ToolRefusedError(JOB_SEARCH_UNAVAILABLE, toolErrorPayloadFromDbError(err), {
    key: "search_unavailable",
    values: { surface: "jobs" },
  });
}

export const searchTool = defineTool({
  kind: "read",
  name: "search",
  scope: "search",
  realm: "both",
  subject: NO_SUBJECT,
  title: "Search matchwire chunks",
  description:
    "Semantic search over job-posting chunks; returns the top matching chunks " +
    "of the postings in the shared marketplace, best first. " +
    "Every returned hit is logged as an impression. " +
    "The read is the same for every connection: a company reaches a person only " +
    "through its own postings (match, and the interest candidates send).",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    // min(1): same shape as the EE edition's REST `SearchQuery` (its OpenAPI source) —
    // an empty query is refused by input validation on both surfaces.
    query: z
      .string()
      .min(1)
      .max(STRING_SHORT_MAX_LENGTH)
      .describe("Natural-language search query."),
    // One value only, kept as a field so a caller that names the kind keeps
    // its byte-identical call; omitted means the same thing. Any other kind is
    // refused by input validation before the handler runs: the
    // company's representative AI cannot search people in free text
    // (docs/product-canon.md §2, §6), so there is no other arm to select.
    source: z
      .enum(["job"])
      .optional()
      .describe('The document kind; "job" (the default) is the only kind.'),
    limit: z.number().int().positive().max(50).optional(),
  },
  outputSchema: {
    results: z
      .array(
        searchHitSchema.extend({
          ownerId: searchHitSchema.shape.ownerId.describe("Job ID for this search result."),
        }),
      )
      .describe("The top matching chunks, best first."),
  },
  async handler({ query, limit }, ctx) {
    // The annotation pins @matchwire/rag's SearchHit to the canonical
    // searchHitSchema shape at compile time (the schema package cannot
    // depend on rag, so the pin lives at this consumer). The seam owns
    // organization scoping and exposure-or-fail impression logging (ADR-0072);
    // failures ride the registry's non-leaky mapping. The seam reads an
    // undefined `source` as BOTH kinds, so the job lane is named here rather
    // than threaded from the input — a job impression belongs to the
    // POSTING's owner, which the seam resolves for itself, and that is why
    // this one arm needs no realm fork (`realm-arm.ts`).
    try {
      const hits: SearchHit[] = await search(ctx.db, callerOrganization(ctx.viewer), {
        query,
        source: "job",
        limit,
        viewerToken: ctx.viewer.viewerToken,
        surface: "mcp:search",
      });
      return { results: hits };
    } catch (err) {
      if (err instanceof QueryEmbeddingUnavailableError) throw jobSearchUnavailable(err);
      throw err;
    }
  },
});

/**
 * Non-leaky localized in-band degradation notices: an empty proposal
 * set with a pending index is a temporary condition an agent can act on —
 * retry, or fall back to the embedding-free `list_job_postings` — but it is
 * not an error because an empty answer is legitimate. It rides inside the
 * envelope as an optional `degradation` field instead of using
 * `ToolRefusedError`. Backend detail (TEI/OpenAI/exception text) never
 * appears (ADR-0073).
 */
export const matchTool = defineTool({
  kind: "read",
  name: "match",
  scope: "search",
  realm: "both",
  subject: {
    field: "personId",
    binding: "ifBound",
    // A call with neither id is the person's own on a candidate connection.
    // On an employer connection the person arm is not served, so the same
    // call stays the input error it is.
    fillWhen: (input, credential) => credential.realm === "candidate" && input.jobId === undefined,
  },
  title: "Match candidates and jobs",
  description:
    "Match a person to jobs across the market or a company's job to candidates, ranked by " +
    "content. A person supplies no id or their own personId and sees their full document. A " +
    "company supplies only jobId. Its staff appear only if open to a move. Without a full " +
    "disclosure grant the company sees an anonymous document without basics. Each result " +
    "records an impression. " +
    OCCUPATION_ID_SENTENCE,
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    personId: z
      .uuid()
      .optional()
      .describe(
        "Candidates can omit both IDs to match jobs for themselves. The connection supplies the person ID. No lookup is needed.",
      ),
    jobId: z
      .uuid()
      .optional()
      .describe(
        "For companies, use the job ID from list_job_pipelines pipelines[].jobId to match candidates.",
      ),
    limit: z.number().int().positive().max(50).optional(),
  },
  outputSchema: {
    proposals: z.array(matchProposalSchema).describe("Ranked match proposals, best first."),
    degradation: matchDegradationSchema
      .optional()
      .describe(
        "Present only for a temporary empty result while the matching index or ranking is being prepared. Omitted when there are no matches.",
      ),
  },
  refineInput: (input) => matchInputSchema.parse(input),
  async handler(input, ctx) {
    // job→persons is org-side candidate discovery; person→jobs ranks the
    // market for the person, as the person.
    assertRealmServesArm(ctx, input.personId === undefined ? "employer" : "candidate");
    // The refine guarantees jobId when personId is absent.
    let jobId = input.jobId as string;
    if (input.personId === undefined) {
      const organizationId = employerViewer(ctx.viewer).organizationId;
      jobId = await staffServedJobId(ctx, jobId);
      await assertJobRecruiting(ctx.db, organizationId, jobId);
      await assertNewMatchingNotPaused(organizationId);
      // The job's arm of the one question stops only this job's discovery,
      // in the module's words.
      await assertAcceptsNewRelationshipForJob(organizationId, jobId);
    }
    const options = {
      viewerToken: ctx.viewer.viewerToken,
      surface: "mcp:match",
      limit: input.limit,
    };
    const proposals = await nameProposalOccupations(
      ctx,
      await readerLocale(ctx, { personId: input.personId }),
      input.personId !== undefined
        ? // No disclosure organization: the caller is the person, reading
          // their own raw document (ADR-0200) — the arm guard admits only the
          // candidate realm, and the persona check pins personId to it.
          await matchJobsForPerson(ctx.db, null, {
            personId: input.personId,
            ...options,
          })
        : await matchPersonsForJob(ctx.db, employerViewer(ctx.viewer), {
            jobId,
            ...options,
            // The persons direction drops closed org members like
            // its web twin (no `excludePersonId` — an API credential
            // carries no person axis, ADR-0073).
            excludeClosedOrgMembers: true,
          }),
    );
    if (ctx.stageProfile && input.personId === undefined)
      for (const { candidate, itemRef } of proposals)
        if (itemRef && !("basics" in candidate) && hasProfileBody(candidate))
          ctx.stageProfile({ surface: "match", personToken: itemRef });
    if (proposals.length === 0) {
      // Probe only after an empty result so the non-empty path is untouched.
      // The probe reads only viewer-visible facts — no existence oracle for foreign ids.
      const signal = await matchDegradation(
        ctx.db,
        input.personId !== undefined
          ? { personId: input.personId }
          : // The employer arm states its own organization: a job is
            // its organization's, a person's market is the whole install.
            { organizationId: employerViewer(ctx.viewer).organizationId, jobId },
      );
      if (signal !== undefined) {
        // The copy key follows the reason (typed: both spellings are
        // DEGRADATION_KEYS members), so a new reason cannot ride an old message.
        return {
          proposals,
          degradation: {
            reason: signal.reason,
            message: renderDegradation(ctx.locale, `match_${signal.reason}`),
          },
        };
      }
    }
    return { proposals };
  },
});

export const searchJobPostingsTool = defineTool({
  kind: "read",
  name: "search_job_postings",
  scope: "search",
  realm: "both",
  subject: NO_SUBJECT,
  title: "Search job postings",
  description:
    "Search published jobs by phrase and filters, ranked by relevance. Start with this for " +
    "free text. A whole company name puts its jobs first, allowing spelling and legal form " +
    "variants. A declared name returns matchedName. Employment type and occupation filters " +
    "exclude missing values. Get occupation ids from search_occupations. Location includes " +
    "fully remote jobs accepting the region's country. The annual pay floor compares only " +
    "its currency, keeping hourly, undisclosed and other currencies. Office frequency keeps " +
    "unknown modes. Every skill must match exactly after normalization. On a person's " +
    "connection, companies taking no new relationships are omitted. On a person's " +
    "connection, use list_jobs_in_frame for saved preferences without a query. Each hit " +
    "records an impression. " +
    OCCUPATION_ID_SENTENCE,
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    query: z
      .string()
      .min(1)
      .max(STRING_SHORT_MAX_LENGTH)
      .describe("Free-word search query (natural language)."),
    facets: jobSearchFacetsSchema.optional(),
    limit: z.number().int().positive().max(50).optional(),
  },
  outputSchema: {
    // A market read: the postings are any company's, so a company's
    // connection reads another party's text here too.
    hits: writtenBy("either", z.array(jobSearchHitSchema)).describe(
      "Ranked published postings, best first.",
    ),
  },
  async handler({ query, facets, limit }, ctx) {
    try {
      // The seam owns ranking, published-only visibility, facets-before-cut,
      // and exposure-or-fail impression logging (ADR-0072/0082) — one call,
      // nothing re-implemented here.
      const hits = await searchJobsForViewer(ctx.db, {
        query,
        viewerToken: ctx.viewer.viewerToken,
        surface: "mcp:job-search",
        limit,
        facets,
        // The candidate face (ADR-0133): the postings of an organization not
        // taking new relationships now leave the result before the cut and
        // the log, through the same seam the web search passes.
        ...(ctx.credential.realm === "candidate" && {
          isOrganizationExcluded: isNewMatchingPaused,
        }),
      });
      const name = await occupationNamer(
        ctx,
        await readerLocale(ctx),
        hits.map((hit) => hit.job.occupations),
      );
      return { hits: hits.map((hit) => ({ ...hit, job: fillOccupations(hit.job, name) })) };
    } catch (err) {
      if (err instanceof QueryEmbeddingUnavailableError) throw jobSearchUnavailable(err);
      throw err;
    }
  },
});

export const recommendJobsTool = defineTool({
  kind: "read",
  name: "recommend_jobs",
  scope: "search",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "Recommend jobs for a person",
  description:
    "Find published jobs by similarity to the person's profile text. Start with this for " +
    "ranked results with explanations and the person's full document. Preferences are not " +
    "filters. Use search_job_postings for filters or list_jobs_in_frame for saved " +
    "preferences. An indexed profile, work or education and a desired location are required " +
    "for results. Refusals, private conditions, the current employer and running selections " +
    "exclude jobs. Each result records an impression. " +
    OCCUPATION_ID_SENTENCE,
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
    limit: z.number().int().positive().max(50).optional(),
  },
  outputSchema: {
    proposals: z.array(matchProposalSchema).describe("Ranked match proposals, best first."),
    degradation: matchDegradationSchema
      .optional()
      .describe(
        "Present only for a temporary empty result while the matching index or ranking is being prepared. Omitted when there are no matches.",
      ),
  },
  async handler({ personId, limit }, ctx) {
    // The engine logs its own impressions (MATCH_RANKER_VERSION) and returns
    // [] for a chunk-less / unknown person — one indistinguishable empty
    // answer, no existence oracle. The market is one shared pool (ADR-0070),
    // and no disclosure organization is stated: the caller is the person,
    // reading their own raw document (ADR-0200).
    const proposals = await nameProposalOccupations(
      ctx,
      await readerLocale(ctx, { personId }),
      await matchJobsForPerson(ctx.db, null, {
        personId,
        viewerToken: ctx.viewer.viewerToken,
        surface: "mcp:job-recommend",
        limit,
      }),
    );
    if (proposals.length === 0) {
      // The empty-only probe's source signal fires only for a person the
      // viewer can already see — an unknown / cross-organization id keeps yielding
      // exactly what a corpus-only probe yields (no existence oracle).
      const signal = await matchDegradation(ctx.db, { personId });
      if (signal !== undefined) {
        return {
          proposals,
          degradation: {
            reason: signal.reason,
            message: renderDegradation(ctx.locale, `recommend_jobs_${signal.reason}`),
          },
        };
      }
    }
    return { proposals };
  },
});

/** Every tool the product MCP server serves, in registration order. */
export const productTools: readonly AnyToolDefinition[] = [
  searchTool,
  matchTool,
  searchJobPostingsTool,
  recommendJobsTool,
  getCandidateProfileTool,
  updateCandidateProfileTool,
  importResumeTool,
  // "Requests for you" beside the profile write they are answered with: the
  // read of the deterministic engine, and the no/later that turns one
  // down. Answering WITH a fact has no verb of its own — that is
  // update_candidate_profile, above.
  listCandidateSuggestionsTool,
  dismissSuggestionTool,
  // The candidate can set the card aside temporarily. The other choices
  // use save_conditions and express_interest below.
  dismissFrameConsultationTool,
  // The person's own windowed activity report, beside the
  // suggestions whose source jobs steer its highlight selection.
  getCandidateReportTool,
  // Desired-condition tools: section-merge conditions write,
  // occupation-vocabulary search, and the saved-frame market count.
  saveConditionsTool,
  searchOccupationsTool,
  countJobsInFrameTool,
  // The count's listing twin: the saved-frame browse read.
  listJobsInFrameTool,
  // Private-condition rows: the compile-lane row list — the web section's four verbs.
  getPrivateConditionsTool,
  addPrivateConditionsTool,
  deletePrivateConditionTool,
  setPrivateConditionEnabledTool,
  getJobPostingTool,
  listJobPostingsTool,
  createJobPostingTool,
  updateJobPostingTool,
  publishJobPostingTool,
  unpublishJobPostingTool,
  // The internet listing beside market publication (ADR-0082): the job details
  // tab's section over the same choke points.
  getJobExternalPublicationTool,
  grantJobExternalPublicationTool,
  withdrawJobExternalPublicationTool,
  getJobBriefTool,
  saveJobBriefTool,
  // The nightly scan's brief-revision proposal: the same read /
  // approve / dismiss the job room's panel has, over the same choke.
  getJobBriefRevisionProposalTool,
  applyJobBriefRevisionProposalTool,
  dismissJobBriefRevisionProposalTool,
  // The organization-wide brief defaults and one job's inheritance of them: the /company/tell editor and the job room's adoption panel and
  // row overrides, over the same chokes.
  getOrgBriefDefaultsTool,
  saveOrgBriefDefaultsTool,
  getJobBriefOrgDefaultsTool,
  adoptOrgBriefDefaultsTool,
  saveJobBriefOrgOverrideTool,
  // Job-condition rows: the hiring team's own conditions for one job — the employer-side
  // mirror of the private-condition verbs above, over the job-conditions choke.
  getJobConditionsTool,
  addJobConditionsTool,
  deleteJobConditionTool,
  setJobConditionEnabledTool,
  getCompanyProfileTool,
  saveCompanyProfileTool,
  getJobPeopleTool,
  expressInterestTool,
  // The match card's pass (ADR-0235 §2): the person passes through
  // the connected AI — the card's own answer column, no interest row.
  passMatchCardTool,
  annotateInterestTool,
  saveIntentTool,
  listPersonInterestsTool,
  listJobInterestsTool,
  // The proposal flow (product canon §3 4.): the employer's move and the
  // candidate's answer to its terms row, over the same choke points as the screens.
  listProposalOptionsTool,
  proposeJobsTool,
  // The company's matched candidates (ADR-0235 §5): the read the
  // home, Decisions and the job room share, and the card's reason-less pass.
  listMatchedCandidatesTool,
  passMatchedCandidateTool,
  getProposalTool,
  answerProposalTool,
  // The candidate's "please propose another job" from the chat (product canon
  // §3 6., ADR-0231): closed by the company's next propose_jobs, no answer verb.
  requestProposalTool,
  // Terms agreed independently of any job posting (product canon §3 6.,
  // ADR-0229): the company's record in the chat and the candidate's answer.
  recordAgreementTool,
  getAgreementTool,
  answerAgreementTool,
  saveAvailabilityTool,
  listAvailabilityTool,
  deleteAvailabilityTool,
  // The person time-zone setting, next to availability.
  getPersonTimeZoneTool,
  setPersonTimeZoneTool,
  // The short-notice period's write twin, the setting list_availability reads.
  setPersonInterviewLeadTimeTool,
  withdrawFromSelectionTool,
  listSelectionsTool,
  getSelectionTool,
  respondInterviewSlotTool,
  // The person's own cancel of a confirmed interview (D-139): the candidate
  // side of the company's cancel_interview_slot, the same scope as the response.
  cancelConfirmedInterviewTool,
  recordInterviewIntentTool,
  listConversationsTool,
  getConversationTool,
  replyToConversationTool,
  proposeConversationInterviewSlotTool,
  listEmployerThreadsTool,
  getEmployerThreadTool,
  replyToCandidateTool,
  saveThreadWorkstateTool,
  // Material-request lifecycle (ADR-0163): the employer asks under the
  // engagement pair; the candidate lists the requests and answers with an explicit
  // grant (share) or a refusal (decline).
  requestMaterialTool,
  listMaterialRequestsTool,
  shareMaterialTool,
  declineMaterialRequestTool,
  // The candidate's own material shelf: the read that makes
  // share_material's materialId discoverable, plus the two byteless private
  // writes. Deletion and the original bytes have no tool name at all —
  // absence is the refusal (ADR-0171).
  listMaterialsTool,
  registerMaterialTool,
  retryMaterialImportTool,
  // The shelf read's declared complement: the per-material disclosure state
  // (policy in force, how many organizations the gate opens right now) and
  // the receipt stream behind it (the person's own consent acts folded with
  // the recorded organization accesses), plus the per-material policy write
  // (the privacy page's ladder, same choke, non-retroactive), and
  // the per-company grant and withdrawal (the room's "share now"
  // and the shelf's "stop sharing", same chokes).
  listMaterialDisclosuresTool,
  listMaterialDisclosureEventsTool,
  setMaterialDisclosurePolicyTool,
  grantMaterialShareTool,
  withdrawMaterialShareTool,
  // The whole-profile complement of the two per-material reads above: the consent ledger — grantees, receipt history, and the
  // "how do I read right now" counts — plus the refusal rows the ledger only
  // counts. The disclosure scope carries two writes: the narrowing
  // company exclusion (add_refusal) and the
  // person-level disclosure setting (set_disclosure_policy — the
  // privacy page's ladder, same choke), read back by get_disclosure_policies.
  // The designation's removal still has no tool name.
  getDisclosureLedgerTool,
  addRefusalTool,
  listRefusalsTool,
  getDisclosurePoliciesTool,
  setDisclosurePolicyTool,
  // The patrol entrance: one client-clock-driven read returning the
  // since-last-cursor digest in three bundles; the server still starts
  // nothing on its own (ADR-0048).
  getPatrolDigestTool,
  listJobPipelinesTool,
  listPipelineCandidaciesTool,
  getPipelineCandidacyTool,
  transitionCandidacyTool,
  convertCandidacyTool,
  proposeInterviewSlotTool,
  confirmInterviewSlotTool,
  cancelInterviewSlotTool,
  recordInterviewVerdictTool,
  transitionRequisitionTool,
  getEmployerActivitySummaryTool,
  listJobFunnelSummariesTool,
  getEmployerReportMarketTool,
  getEmployerReportFlowTool,
  getEmployerReportTrendTool,
  getEmployerReportEventsTool,
  listTalentPoolsTool,
  listTalentPoolMembersTool,
  addTalentPoolMemberTool,
  removeTalentPoolMemberTool,
  getCandidateEvaluationTool,
  saveCandidateEvaluationTool,
  requestEvaluationTool,
  listEvaluationRequestsTool,
  getEvaluationRequestTool,
  cancelEvaluationRequestTool,
  saveEvaluationRequestItemTool,
  getEvaluationRequestCandidateTool,
  requestEvaluationResumeTool,
  listNotificationDeliveriesTool,
  // The person's own notification settings, the candidate face of the same
  // category: the delivery log says what was sent, this says what may be.
  getNotificationPreferencesTool,
  setNotificationPreferenceTool,
  // The person's own drafting instructions (ADR-0235 §4): how matchwire
  // drafts the note a match card carries, per moment — the settings tab
  // for drafting instructions over MCP.
  getDraftingInstructionsTool,
  setDraftingInstructionTool,
  // The person's consent to reply drafts (ADR-0281): the settings switch
  // over MCP, with the notice the consent is to.
  getReplyDraftSettingTool,
  setReplyDraftSettingTool,
  // matchwire's draft of the note for ONE job: the card's while the
  // job stands as a match, else the one the person's own press kept for
  // a job they found — the job page's box over MCP. A read; nothing generates.
  getInterestNoteDraftTool,
  // One published posting by id, read as the person: the job page
  // over MCP — the same visibility gate, the same one refusal, no impression.
  getPublishedJobPostingTool,
  // The person-axis webhook mirror: the candidate's own endpoint
  // management — every write decided by the credential's scope and persona
  // binding alone — and the person-pinned attempt-log read.
  createPersonWebhookEndpointTool,
  listPersonWebhookEndpointsTool,
  updatePersonWebhookEndpointTool,
  rotatePersonWebhookEndpointSecretTool,
  deletePersonWebhookEndpointTool,
  listPersonWebhookDeliveriesTool,
];
