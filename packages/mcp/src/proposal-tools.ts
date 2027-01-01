import {
  answerProposal,
  getCandidateProposalForPerson,
  getEmployerThread,
  getPersonToken,
  hasPersonToken,
  InterestRefusedError,
  loadProposalOptions,
  loadProposalTermsOption,
  type ProposalOption,
  proposeJobs,
  staffInboxViewer,
} from "@matchwire/db";
import {
  type CandidateProposalOutput,
  candidateProposalOutputSchema,
  type ProposalOptionOutput,
  proposalOptionOutputSchema,
  proposalTermsOptionOutputSchema,
} from "@matchwire/schema";
import { z } from "zod";
import { employerViewer } from "./employer-viewer";
import {
  fillOccupations,
  OCCUPATION_ID_SENTENCE,
  type OccupationNamer,
  occupationNamer,
  readerLocale,
} from "./occupation-display";
import { FIRST_MOVE_ANCHOR } from "./guidance";
import { CANDIDATE_TOKEN_SOURCE, noSuchPair } from "./interest-tools";
import { staffJobViewer } from "./job-posting-tools";
import {
  isNewMatchingPaused,
  proposalJobRefusalFor,
  proposalOrganizationRefusalFor,
} from "./matching-pause";
import {
  listCursorInput,
  listLimitInput,
  nextCursorOutput,
  LAST_PAGE_SENTENCE,
  pageFromArray,
} from "./pagination";
import { requireKnownPerson } from "./profile-tools";
import {
  MEMBER_PERSON_ID,
  CONNECTED_PERSON_ID,
  defineTool,
  type ToolContext,
  ToolRefusedError,
} from "./tool";
import { toolErrorPayloadFromDbError } from "./tool-error";

/**
 * The proposal tools — the employer's one move inside a match and the
 * candidate's answer to it, over the SAME `@matchwire/db` choke points the
 * candidate detail page and the Decisions seat call (`proposeJobs` /
 * `answerProposal` / `loadProposalOptions` / `getCandidateProposalForPerson`),
 * so agents and humans observe identical semantics (product canon §3 4., §5;
 * ADR-0135, ADR-0143):
 *
 * - **The employer proposes one or several of its published jobs** to a
 *   candidate inside the proposal's premise as the acting member holds it
 *   (ADR-0143, ADR-0149), with no message attached. The
 *   picker read (`list_proposal_options`) is the read-only mirror of the
 *   write's gates — a job it marks `proposable: false` is one the matching
 *   engine would not show this person's pair, refused with no reason, or one
 *   that is not recruiting, refused with `not_accepting`.
 * - **The candidate answers a proposal of terms independent of any job
 *   posting** — interested (mutual with no job; the pair's chat opens on the
 *   agreed terms, or turns to them) or pass (nothing enters history)
 *   on the one item per company the seat read
 *   (`get_proposal`) returns. A proposal on a job is answered on the pair's
 *   match card (`express_interest` / `pass_match_card`).
 * - **Actor = the human principal** on both faces, exactly like the interest
 *   tools: the employer arm names the staff member, the candidate arm the
 *   person; the credential's `viewerToken` is never the actor.
 */

const NO_PROPOSAL_MESSAGE = "no proposal from this organization for this person";

/** ISO-string mirror of one picker row (compile pin: db type in, schema type out); `name` is the answer's one occupation-name read. */
function toProposalOptionOutput(
  option: ProposalOption,
  name: OccupationNamer,
): ProposalOptionOutput {
  return {
    jobId: option.jobId,
    title: option.title,
    proposable: option.proposable,
    ...(option.origin !== undefined && {
      origin: { kind: option.origin.kind, at: option.origin.at.toISOString() },
    }),
    ...(option.note !== undefined && { note: option.note }),
    current:
      option.current === null
        ? null
        : {
            state: option.current.state,
            at: option.current.at.toISOString(),
            ...(option.current.state === "mutual" && { threadId: option.current.threadId }),
          },
    facts: fillOccupations(option.facts, name),
  };
}

const TARGET_GUIDANCE =
  "Pass exactly one of personToken or threadId. Get personToken from list_matched_candidates " +
  "or list_job_interests. Use the threadId of an open chat whose current topic you can see. " +
  "Take it from list_employer_threads, get_employer_thread or a non-null threadId in get_pipeline_candidacy. ";

const proposalTarget = {
  personToken: z.uuid().optional().describe(CANDIDATE_TOKEN_SOURCE),
  threadId: z
    .uuid()
    .optional()
    .describe(
      "Open chat ID from list_employer_threads threads[].threadId. Omit personToken if using it.",
    ),
};

type ProposalTarget = z.infer<z.ZodObject<typeof proposalTarget>>;

function requireOneTarget(input: ProposalTarget) {
  if ((input.personToken === undefined) === (input.threadId === undefined)) {
    throw new z.ZodError([
      {
        code: "custom",
        path: ["personToken"],
        message: "pass exactly one of personToken or threadId",
      },
    ]);
  }
}

/** Resolve the chat afresh on each call. Proposal eligibility is independent of who can reply. */
async function resolveEmployerPair(
  ctx: ToolContext,
  input: ProposalTarget & { actorPersonId: string },
): Promise<{ actorToken: string; personToken: string }> {
  const actorToken = await getPersonToken(ctx.db, input.actorPersonId);
  if (actorToken === null) throw noSuchPair();
  if (input.threadId === undefined) {
    if (input.personToken === undefined || !(await hasPersonToken(ctx.db, input.personToken))) {
      throw noSuchPair();
    }
    return { actorToken, personToken: input.personToken };
  }
  const thread = await getEmployerThread(
    ctx.db,
    employerViewer(ctx.viewer),
    staffInboxViewer(ctx.credential.personId),
    input.threadId,
  );
  if (thread === null || thread.closedAt !== null || thread.candidatePersonId === null)
    throw noSuchPair();
  const personToken = await getPersonToken(ctx.db, thread.candidatePersonId);
  if (personToken === null) throw noSuchPair();
  return { actorToken, personToken };
}

/**
 * Map the choke's typed refusal to the wire envelope, carrying the per-job
 * ids when the refusal names them. A missing person or job (a draft, another
 * organization's, an assignee-only job the credential cannot see) is the ONE
 * indistinguishable not_found the interest tools answer — no existence oracle.
 */
function refusedProposal(error: unknown): never {
  if (error instanceof InterestRefusedError) {
    if (error.reason === "job_not_found" || error.reason === "person_not_found") {
      throw noSuchPair();
    }
    const payload = toolErrorPayloadFromDbError(error);
    // The rows a refusal names: the job ids, and `terms: true` when the
    // terms row is among them.
    const details = {
      ...(error.jobIds !== undefined && { jobIds: [...error.jobIds] }),
      ...(error.terms === true && { terms: true }),
    };
    throw new ToolRefusedError(
      error.message,
      payload === undefined
        ? undefined
        : { ...payload, ...(Object.keys(details).length > 0 && { details }) },
    );
  }
  throw error;
}

export const listProposalOptionsTool = defineTool({
  kind: "read",
  name: "list_proposal_options",
  scope: "intent",
  realm: "employer",
  subject: { field: "actorPersonId", binding: "ifBoundElseMember" },
  title: "List the jobs you may propose to a candidate",
  description:
    "List the visible published jobs and independent terms the company could propose to one " +
    "candidate. " +
    TARGET_GUIDANCE +
    "Unbound keys exclude assignee-only jobs. Check origin and current.state. A passed " +
    "job may be proposed again. When proposable is false, propose_jobs refuses. A " +
    "job on hold, filled or closed gives not_accepting. Any other job gives no reason. " +
    "Terms have no flag. When selection on the latest visible terms ends, terms.current is null. " +
    "A pass does not guarantee eligibility. cannot_propose names details.terms only for terms " +
    "alone. Without a match, current application or earlier proposal on a visible job the " +
    "result is empty and proposing returns pair_not_formed. " +
    LAST_PAGE_SENTENCE +
    " " +
    OCCUPATION_ID_SENTENCE,
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    actorPersonId: z.uuid().describe(MEMBER_PERSON_ID),
    ...proposalTarget,
    limit: listLimitInput,
    cursor: listCursorInput,
  },
  outputSchema: {
    jobs: z
      .array(proposalOptionOutputSchema)
      .describe(
        "One page of visible published jobs in posting order. Check proposable for each job. If no published job is visible, jobs can be empty even when terms is available.",
      ),
    terms: proposalTermsOptionOutputSchema
      .nullable()
      .describe(
        "To propose terms, call propose_jobs with terms true. The option appears on every page if, for any visible job, the company was shown the candidate, the candidate has a current application or a proposal is waiting, mutual or passed. Otherwise terms is null and jobs is empty. A withdrawn application alone does not count.",
      ),
    nextCursor: nextCursorOutput,
  },
  refineInput(input) {
    requireOneTarget(input);
    return input;
  },
  async handler({ limit, cursor, ...input }, ctx) {
    const { personToken } = await resolveEmployerPair(ctx, input);
    const context = employerViewer(ctx.viewer);
    const options = await loadProposalOptions(ctx.db, context, staffJobViewer(ctx), {
      personToken,
    });
    const terms = await loadProposalTermsOption(ctx.db, context, staffJobViewer(ctx), {
      personToken,
    });
    const page = pageFromArray(options, { limit, cursor, cursorKey: (row) => row.jobId });
    const name = await occupationNamer(
      ctx,
      await readerLocale(ctx, { actorPersonId: input.actorPersonId }),
      page.items.map((option) => option.facts.occupations),
    );
    return {
      jobs: page.items.map((option) => toProposalOptionOutput(option, name)),
      terms:
        terms === null
          ? null
          : {
              current:
                terms.current === null
                  ? null
                  : {
                      state: terms.current.state,
                      at: terms.current.at.toISOString(),
                      ...(terms.current.state === "mutual" && {
                        threadId: terms.current.threadId,
                      }),
                    },
            },
      nextCursor: page.nextCursor,
    };
  },
});

export const proposeJobsTool = defineTool({
  kind: "write",
  name: "propose_jobs",
  scope: "intent",
  realm: "employer",
  subject: { field: "actorPersonId", binding: "ifBoundElseMember" },
  title: "Propose published jobs, or terms independent of any job, to a candidate",
  description:
    "Propose one or more published jobs or independent terms to an eligible candidate " +
    "without a message. " +
    TARGET_GUIDANCE +
    "Require a match, current application or earlier proposal on a visible job. " +
    "Pass the matched job with " +
    "pass_matched_candidate first to substitute another job. Only visible jobs of this " +
    "company qualify. Unbound keys exclude assignee-only jobs. Include terms with terms " +
    "true, alone or alongside jobs. All proposals succeed together. cannot_propose " +
    "identifies rejected jobs without reasons, and names terms only when they are proposed " +
    "alone. already_proposed covers pending or mutual jobs, unanswered terms and " +
    "ongoing selection on the current terms. " +
    "Passed jobs can be proposed again. An existing application makes interest mutual immediately. " +
    "Otherwise the candidate answers each item in Decisions. Mutual interest opens chat or changes " +
    "its topic. Later proposals appear in chat without duplicating answers.",
  annotations: {
    readOnlyHint: false,
    // Mutual interest in another job can change the topic of an open chat.
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: {
    actorPersonId: z.uuid().describe(MEMBER_PERSON_ID),
    ...proposalTarget,
    jobIds: z
      .array(z.uuid())
      .max(50)
      .optional()
      .describe(
        "Distinct published job IDs from list_proposal_options jobs[].jobId. Provide at least one unless terms is true.",
      ),
    terms: z
      .boolean()
      .optional()
      .describe(
        "true to propose terms independent of any job posting (with or without jobs) — an item of its own in the person's Decisions; nothing of the terms is recorded.",
      ),
  },
  outputSchema: {
    jobs: z
      .array(
        z.strictObject({
          jobId: z.uuid().describe("Job ID for this proposal."),
          interestId: z.uuid().describe("ID of the proposal for this job."),
          state: z
            .enum(["waiting", "mutual"])
            .describe(
              '"waiting" (awaiting the person\'s answer) or "mutual" (the person already said interested).',
            ),
        }),
      )
      .describe(
        "One entry per proposed job, in input order; empty when terms were proposed alone.",
      ),
    terms: z
      .strictObject({
        agreementId: z.uuid().describe("Agreement ID for answering the proposed terms."),
        state: z
          .literal("waiting")
          .describe(
            "Always awaiting the person's answer: terms never complete mutual on the spot.",
          ),
      })
      .nullable()
      .describe("Terms included in this proposal, null if none."),
    threadId: z
      .uuid()
      .nullable()
      .describe("Chat ID when this call opened a chat through mutual interest, otherwise null."),
    notificationsPublished: z
      .boolean()
      .describe("False if notification failed. The proposal was saved."),
  },
  refineInput(input) {
    requireOneTarget(input);
    const jobIds = input.jobIds ?? [];
    if (new Set(jobIds).size !== jobIds.length) {
      throw new z.ZodError([
        {
          code: "custom",
          path: ["jobIds"],
          message: "jobIds must be distinct",
          input: jobIds,
        },
      ]);
    }
    if (jobIds.length === 0 && input.terms !== true) {
      throw new z.ZodError([
        {
          code: "custom",
          path: ["jobIds"],
          message: "propose at least one job (jobIds) or the terms (terms: true)",
          input: jobIds,
        },
      ]);
    }
    return input;
  },
  async handler(input, ctx) {
    const { actorToken, personToken } = await resolveEmployerPair(ctx, input);
    const context = employerViewer(ctx.viewer);
    try {
      const result = await proposeJobs(ctx.db, context, {
        gpc: ctx.profileGpc,
        actorToken,
        personToken,
        jobIds: input.jobIds ?? [],
        ...(input.terms !== undefined && { terms: input.terms }),
        // ADR-0149: an assignee-only job is invisible to a non-assignee credential.
        viewer: staffJobViewer(ctx),
        // Both arms of the one question are handed over here, because the
        // interest spine reads no edition. The writer asks them in its own
        // transaction and relays the answers verbatim.
        organizationRefusal: proposalOrganizationRefusalFor(context.organizationId),
        jobRefusal: proposalJobRefusalFor(context.organizationId),
      });
      return {
        jobs: result.jobs,
        terms: result.terms,
        threadId: result.openedThread?.id ?? null,
        notificationsPublished: result.notificationsPublished,
      };
    } catch (error) {
      return refusedProposal(error);
    }
  },
});

type CandidateProposalDetail = NonNullable<
  Awaited<ReturnType<typeof getCandidateProposalForPerson>>
>;

/** Compile pin: the db detail satisfies the schema mirror once its dates are ISO strings. */
function toProposalOutput(detail: CandidateProposalDetail): CandidateProposalOutput {
  const terms = detail.terms;
  return {
    companyName: detail.companyName,
    open: detail.open,
    waitingSince: detail.waitingSince?.toISOString() ?? null,
    terms: {
      agreementId: terms.agreementId,
      offeredAt: terms.offeredAt.toISOString(),
      answer:
        terms.answer === null
          ? null
          : {
              kind: terms.answer.kind,
              at: terms.answer.at.toISOString(),
              threadId: terms.answer.threadId,
            },
    },
  };
}

export const getProposalTool = defineTool({
  kind: "read",
  name: "get_proposal",
  scope: "intent",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "Read one company's proposal",
  description:
    "Read a company's proposal of terms independent of any posting and the person's answer. " +
    FIRST_MOVE_ANCHOR +
    " get_patrol_digest for the organization. Discuss terms in chat. Answer with " +
    "answer_proposal using agreementId while the answer is null. For job proposals use the " +
    "match items in get_patrol_digest and respond with express_interest or pass_match_card. " +
    "Without a terms proposal this returns not_found.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
    organizationId: z.uuid().describe("Company ID from get_patrol_digest ref for a proposal."),
  },
  outputSchema: {
    proposal: candidateProposalOutputSchema,
  },
  async handler(input, ctx) {
    await requireKnownPerson(ctx, input.personId);
    const detail = await getCandidateProposalForPerson(ctx.db, input);
    if (detail === null) {
      throw new ToolRefusedError(
        NO_PROPOSAL_MESSAGE,
        { code: "not_found" },
        { key: "not_found", values: { resource: "proposal" } },
      );
    }
    return { proposal: toProposalOutput(detail) };
  },
});

export const answerProposalTool = defineTool({
  kind: "write",
  name: "answer_proposal",
  scope: "intent",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "Answer a company's proposal of terms independent of any job posting",
  description:
    "Answer open terms proposals with proposal.terms.agreementId from get_proposal. For " +
    "jobs use express_interest or pass_match_card on a get_patrol_digest match. Interested " +
    "requires the company to accept new relationships. As for jobs, an exclusion blocks " +
    "interested with refused_organization and leaves the proposal open. Otherwise interest " +
    "becomes mutual, chat opens or switches to agreed terms and the company is notified. " +
    "History records only independence from a job. The name opens by default subject to " +
    "settings and prior choices. Pass still works without notice or history. No reason is sent.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
    organizationId: z.uuid().describe("Company ID from get_patrol_digest ref for a proposal."),
    agreementId: z.uuid().describe("Agreement ID from get_proposal proposal.terms.agreementId."),
    answer: z.enum(["interested", "pass"]).describe('"interested" or "pass".'),
  },
  outputSchema: {
    mutual: z
      .boolean()
      .describe("true iff the answer made the pair mutual — mutual interest that holds no job."),
    threadId: z
      .uuid()
      .nullable()
      .describe(
        "ID of the new or existing chat after an Interested response. The proposed terms become the topic.",
      ),
    notificationsPublished: z
      .boolean()
      .describe("False if notification failed. The proposal was saved."),
  },
  async handler(input, ctx) {
    const personToken = await getPersonToken(ctx.db, input.personId);
    if (personToken === null) {
      throw noSuchPair();
    }
    try {
      const result = await answerProposal(ctx.db, {
        personToken,
        organizationId: input.organizationId,
        agreementId: input.agreementId,
        answer: input.answer,
        // An interested answer is a new relationship (ADR-0133): the seam is
        // read for the proposing organization on `interested` alone, and the
        // choke refuses with the seat's reason; a pass never reads it.
        ...(input.answer === "interested" && {
          organizationMatchingPaused: await isNewMatchingPaused(input.organizationId),
        }),
      });
      return {
        mutual: result.mutual,
        threadId: result.threadId,
        notificationsPublished: result.notificationsPublished,
      };
    } catch (error) {
      return refusedProposal(error);
    }
  },
});
