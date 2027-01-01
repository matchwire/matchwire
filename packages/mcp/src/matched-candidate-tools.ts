import { hasProfileBody } from "./anonymous-profile-return";
import { isoDatetimeSchema, writtenBy } from "@matchwire/schema";
import {
  getCandidateProfilesByTokens,
  getPersonToken,
  hasPersonToken,
  listMatchedCandidatesForJob,
  MATCHED_CANDIDATES_SURFACES,
  type MatchedCandidate,
  passMatchedCandidate,
} from "@matchwire/db";
import {
  anonymousCandidateProfileSchema,
  matchFitByAxisSchema,
  pairOriginOutputSchema,
  projectCandidateProfile,
  stripIntentFields,
} from "@matchwire/schema";
import { z } from "zod";
import { employerViewer } from "./employer-viewer";
import {
  fillDesiredOccupations,
  OCCUPATION_ID_SENTENCE,
  occupationNamer,
  readerLocale,
} from "./occupation-display";
import { noSuchPair } from "./interest-tools";
import { startRefusalForOrganization } from "./matching-pause";
import {
  listCursorInput,
  listLimitInput,
  nextCursorOutput,
  LAST_PAGE_SENTENCE,
  pageFromArray,
} from "./pagination";
import { MEMBER_PERSON_ID, defineTool, type ToolContext, ToolRefusedError } from "./tool";

/**
 * The company's representative AI for matched candidates (ADR-0235
 * §5): the SAME set the employer home's section, the Decisions tab and the
 * job room's band read (`listMatchedCandidatesForJob`), and the same
 * pass without a reason as on the card (`passMatchedCandidate`) —
 * over the same `@matchwire/db` choke points, so the agent and the human
 * observe identical semantics. The proposal is the existing `propose_jobs`;
 * lowering the matched job to propose another is a pass followed by a
 * proposal, as the card's picker composes it. Neither contract carries a
 * word of the decline vocabulary (ADR-0137's sweep): the pass has no
 * reason, and the candidate never learns of it.
 */

/** Stable refusal when the pair does not stand as a matched candidate — nothing to pass, nothing written. */
const NO_OPEN_CARD_MESSAGE = "no standing matched candidate for this job";

/** The acting staff member's token and the target person's presence, BEFORE any write — one stable not_found (no existence oracle). */
async function resolveActorAndPerson(
  ctx: ToolContext,
  input: { actorPersonId: string; personToken: string },
): Promise<{ personId: string }> {
  const actorToken = await getPersonToken(ctx.db, input.actorPersonId);
  if (actorToken === null || !(await hasPersonToken(ctx.db, input.personToken))) {
    throw noSuchPair();
  }
  const [person] = await getCandidateProfilesByTokens(ctx.db, [input.personToken]);
  if (person === undefined) {
    throw noSuchPair();
  }
  return { personId: person.personId };
}

const matchedCandidateEntrySchema = z.strictObject({
  ref: z
    .uuid()
    .describe(
      "Reference for this match or application. A new match or application gets a new reference.",
    ),
  personToken: z.uuid().describe("Candidate token for propose_jobs or pass_matched_candidate."),
  person: z
    .union([
      z.strictObject({
        kind: z.literal("identified"),
        personId: z
          .uuid()
          .describe(
            "Candidate ID available under full disclosure. Use personToken for a proposal.",
          ),
        // unbounded-string: read-time mirror of `persons.name` under a full grant, bounded at its own write — never a caller input here (ADR-0153).
        name: writtenBy("candidate", z.string()),
      }),
      z.strictObject({ kind: z.literal("anonymous"), profile: anonymousCandidateProfileSchema }),
    ])
    .describe(
      "The real identity is visible only under full disclosure. Otherwise the company receives an anonymous profile without the candidate's intentions.",
    ),
  origin: pairOriginOutputSchema.describe(
    "matched — the engine drew the pair, or your organization has been shown the person for this job; expressed_interest — the person said interested from search.",
  ),
  fit: matchFitByAxisSchema.describe(
    "The job's registered conditions against the person's desires on the four axes — fit, near, out, or none when an axis is undisclosed — the same chips both sides' cards wear.",
  ),
  interestedAt: isoDatetimeSchema()
    .nullable()
    .describe(
      "When the candidate's interest arrived on a pair of origin matched (ISO 8601, UTC); null while none, and on origin expressed_interest (whose origin instant is the interest).",
    ),
  // unbounded-string: read-time mirror of `interests.note`, bounded at the write by `recordInterestInputSchema` — never a caller input here (ADR-0153).
  note: writtenBy("candidate", z.string())
    .nullable()
    .describe(
      "The note the candidate sent with their interest — read before answering; null when none.",
    ),
  drawnAt: isoDatetimeSchema()
    .nullable()
    .describe(
      "On origin matched, when the engine drew the pair or your organization was first shown the person for this job (ISO 8601, UTC); null on origin expressed_interest.",
    ),
});
type MatchedCandidateEntryOutput = z.infer<typeof matchedCandidateEntrySchema>;

export const listMatchedCandidatesTool = defineTool({
  kind: "read",
  name: "list_matched_candidates",
  scope: "intent",
  realm: "employer",
  subject: { field: "actorPersonId", binding: "ifBoundElseMember" },
  title: "List a job's matched candidates",
  description:
    "List a job's standing matches in rank order and applicants from search, oldest first. " +
    "Check origin, interestedAt and the note. Profile access follows consent. Reading " +
    "matches records exposure. Use personToken and jobId with propose_jobs. To propose " +
    "another job instead, first use pass_matched_candidate. Proposals, passes, expired cards " +
    "and pipeline entry remove pairs. Interest alone keeps them. While a job is on hold, filled " +
    "or closed, only people who said interested stay. Only visible published jobs in your " +
    "company qualify. When no new relationships are possible, emptyReason " +
    "accompanies an empty page and no exposure. " +
    LAST_PAGE_SENTENCE +
    " " +
    OCCUPATION_ID_SENTENCE,
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    actorPersonId: z.uuid().describe(MEMBER_PERSON_ID),
    jobId: z.uuid().describe("Job ID from list_job_pipelines pipelines[].jobId."),
    limit: listLimitInput,
    cursor: listCursorInput,
  },
  outputSchema: {
    candidates: z
      .array(matchedCandidateEntrySchema)
      .describe("One page of the job's matched candidates, in the set's order."),
    nextCursor: nextCursorOutput,
    emptyReason: z
      // unbounded-string: relays the edition module's own `reason` word for its refusal — a stable word the module chooses, never a caller input here; no boundary ceiling to enforce (ADR-0153).
      .object({ code: writtenBy("matchwire", z.string()) })
      .optional()
      .describe(
        "Present only while the organization's edition does not accept a new relationship now: the list is empty for that reason, not because no one stands, and code is the edition's own word for it; absent otherwise, and never present in the community edition.",
      ),
  },
  async handler({ limit, cursor, actorPersonId, jobId }, ctx) {
    if ((await getPersonToken(ctx.db, actorPersonId)) === null) {
      throw noSuchPair();
    }
    // The edition's "no" to a new relationship (ADR-0133, D-136 (2)): the
    // company's agent meets no not-yet-mutual person — an empty answer that
    // says why in the module's own word, not a refusal, and no read, so no
    // exposure either. Community answers yes before any read, so the field
    // never appears there.
    const refusal = await startRefusalForOrganization(employerViewer(ctx.viewer).organizationId);
    if (refusal !== null) {
      return { candidates: [], nextCursor: null, emptyReason: { code: refusal.reason } };
    }
    // The page is cut once inside the read (the rows whose exposure is
    // logged — ADR-0072, logged ≡ shown) and once here over the same set,
    // deterministically the same slice.
    const cut = (entries: readonly MatchedCandidate[]) =>
      pageFromArray(entries, { limit, cursor, cursorKey: (entry) => entry.ref });
    const entries = await listMatchedCandidatesForJob(ctx.db, employerViewer(ctx.viewer), {
      jobId,
      viewerPersonId: actorPersonId,
      surface: MATCHED_CANDIDATES_SURFACES.mcp,
      shown: (all) => cut(all).items,
    });
    // The anonymous arm's projection reads the profile once per page, the
    // way list_job_interests projects it (intent stripped, PII block gone).
    const page = cut(entries);
    const anonymousTokens = page.items
      .filter((entry) => !entry.identified)
      .map((entry) => entry.personToken);
    const profileByToken = new Map(
      (await getCandidateProfilesByTokens(ctx.db, anonymousTokens)).map(
        (row) => [row.personToken, row.profile] as const,
      ),
    );
    // The anonymous arm's desired occupations carry the staff member's-language
    // names, read once for the page.
    const name = await occupationNamer(
      ctx,
      await readerLocale(ctx, { actorPersonId }),
      [...profileByToken.values()].map((profile) => profile.desiredOccupations),
    );
    const toOutput = (entry: MatchedCandidate): MatchedCandidateEntryOutput | null => {
      const profile = profileByToken.get(entry.personToken);
      if (!entry.identified && profile === undefined) return null;
      return {
        ref: entry.ref,
        personToken: entry.personToken,
        person: entry.identified
          ? { kind: "identified", personId: entry.personId, name: entry.candidateName }
          : {
              kind: "anonymous",
              profile: fillDesiredOccupations(
                stripIntentFields(
                  projectCandidateProfile(profile as NonNullable<typeof profile>, "anonymous"),
                ),
                name,
              ),
            },
        origin: { kind: entry.origin.kind, at: entry.origin.at.toISOString() },
        fit: entry.fit,
        interestedAt: entry.interestArrivedAt?.toISOString() ?? null,
        note: entry.note,
        drawnAt: entry.origin.kind === "matched" ? entry.origin.at.toISOString() : null,
      };
    };
    return {
      candidates: page.items.flatMap((entry) => {
        const output = toOutput(entry);
        if (
          ctx.stageProfile &&
          output?.person.kind === "anonymous" &&
          hasProfileBody(output.person.profile)
        )
          ctx.stageProfile({ surface: "list_matched_candidates", personToken: output.personToken });
        return output === null ? [] : [output];
      }),
      nextCursor: page.nextCursor,
    };
  },
});

export const passMatchedCandidateTool = defineTool({
  kind: "write",
  name: "pass_matched_candidate",
  scope: "intent",
  realm: "employer",
  subject: { field: "actorPersonId", binding: "ifBoundElseMember" },
  title: "Pass on a matched candidate for one job",
  description:
    "Pass on a matched candidate for this job only. Use the jobId you passed to " +
    "list_matched_candidates and the personToken it returned. The pair leaves both sides' " +
    "Decisions without notice or history. Only staff see the pass. It lasts until staff release it on the " +
    "candidate detail page. A missing card writes nothing. Pass first if using propose_jobs " +
    "to propose another job instead.",
  annotations: {
    readOnlyHint: false,
    // A new pass can release a previous decline whose resume date has arrived.
    destructiveHint: true,
    // NOT idempotent: the second call finds no standing pair and refuses.
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: {
    actorPersonId: z.uuid().describe(MEMBER_PERSON_ID),
    jobId: z.uuid().describe("Job ID from list_job_pipelines pipelines[].jobId."),
    personToken: z
      .uuid()
      .describe("Candidate token from list_matched_candidates candidates[].personToken."),
  },
  outputSchema: {
    jobId: z.uuid().describe("Job ID for the match you passed on."),
    personToken: z.uuid().describe("Candidate token for the match you passed on."),
    passedAt: isoDatetimeSchema().describe("When the pass was recorded (ISO 8601, UTC)."),
  },
  async handler(input, ctx) {
    const { personId } = await resolveActorAndPerson(ctx, input);
    const passed = await passMatchedCandidate(ctx.db, employerViewer(ctx.viewer), {
      jobId: input.jobId,
      personId,
      decidedBy: input.actorPersonId,
    });
    if (passed === null) {
      throw new ToolRefusedError(NO_OPEN_CARD_MESSAGE, { code: "refused", reason: "no_open_card" });
    }
    return {
      jobId: input.jobId,
      personToken: input.personToken,
      passedAt: passed.passedAt.toISOString(),
    };
  },
});
