import { candidateLabels } from "./screen-labels";
import { isoDatetimeSchema, writtenBy } from "@matchwire/schema";
import { listCandidateDecisionsTop, listDelegationConsumptionsForPersonSince } from "@matchwire/db";
import {
  CANDIDATE_DECISION_KIND_DELEGABLE_VERB,
  CANDIDATE_DECISION_KINDS,
  type CandidateDecisionKind,
  candidateSuggestionSchema,
  type DelegationVerb,
  delegationVerbSchema,
  type SuggestionRuleKey,
  JOB_FRAME_AXES,
  type MatchFitByAxis,
  publicWebOrigin,
  matchFitByAxisSchema,
  suggestionRuleKeySchema,
} from "@matchwire/schema";
import { z } from "zod";
import { FIRST_MOVE_ANCHOR } from "./guidance";
import { isJobExcluded } from "./matching-pause";
import { DEFAULT_LIST_LIMIT, LIST_LIMIT_MAX, listCursorInput, listLimitInput } from "./pagination";
import { CONNECTED_PERSON_ID, defineTool, type ToolContext } from "./tool";

/**
 * Keep the opaque cursor on each client so conversations and devices can poll
 * independently. The client chooses when to check for updates (ADR-0204). The server
 * must never initiate contact with another agent (ADR-0048). Separate
 * interview responses that the coordinator already sent within the person's availability
 * from decisions that still require the person. A connected AI acts as that person within
 * the granted scopes. It has no delegation of its own, so the delegation bundle stays
 * empty. Notifications and decision pages remain available without polling.
 */

/**
 * The seat link for one open item — absolute when the web origin is configured, app-relative otherwise.
 * The ref is URL-encoded: a fact's identifier may carry a colon, spaces or non-ASCII, and the
 * web route decodes the segment back. The seat is a bare path: `/decisions/:kind/:ref` is the
 * candidate's by path (ADR-0240), and a seat URL returned earlier with the old `?realm=` pin still arrives
 * through the web's 301. It spells the same path as `apps/web/app/lib/candidate-home.ts` (and the
 * candidate landings in `packages/jobs/src/notification-landing.ts`).
 */
function seatUrlFor(ctx: ToolContext, kind: CandidateDecisionKind, ref: string): string {
  // A match's page is the job page (ADR-0235 §2): no seat under Decisions.
  const path =
    kind === "match" ? `/search/${ref}` : `/decisions/${kind}/${encodeURIComponent(ref)}`;
  return (publicWebOrigin(ctx.publicWebUrl) ?? "") + path;
}

const behalfEntryShape = z.strictObject({
  occurredAt: isoDatetimeSchema().describe("When the move happened (ISO 8601, UTC). Oldest first."),
  verb: delegationVerbSchema
    .nullable()
    .describe("Action carried out on your behalf, null if permission no longer exists."),
  // unbounded-string: server-derived OUTPUT read from stored rows, never a caller input — no boundary ceiling to enforce (ADR-0153).
  toolName: writtenBy("matchwire", z.string()).describe(
    "The move made. matchwire's coordinator makes one kind: respond_interview_slot, the answer to an interview slot.",
  ),
  // unbounded-string: server-derived OUTPUT read from stored rows, never a caller input — no boundary ceiling to enforce (ADR-0153).
  organizationName: writtenBy("company", z.string())
    .nullable()
    .describe("The company the move reached, when it still resolves."),
  // unbounded-string: server-derived OUTPUT read from stored rows, never a caller input — no boundary ceiling to enforce (ADR-0153).
  jobTitle: writtenBy("company", z.string())
    .nullable()
    .describe("The job the move named, when it still resolves."),
});

/**
 * The fact item's ref: the suggestion's own `sourceRef` (a section id or
 * `proficiency:<normalized skill>`) — the same
 * ceiling `list_candidate_suggestions` publishes, so a patrol entry and the
 * read it names agree on the key.
 */
const factRefShape = candidateSuggestionSchema.shape.sourceRef.describe(
  "A profile fact's identifier (kind fact) — pass it to dismiss_suggestion as sourceRef.",
);

/** How many open items per kind a bundle lists when the caller does not say. */
export const PATROL_DEFAULT_PER_KIND = 3;
/** The most open items per kind one call lists (the bounded read of ADR-0100). */
export const PATROL_PER_KIND_MAX = 50;

/** Every tool that answers an open item as the person: the names `answerWith` may hold. */
const PATROL_ANSWERING_TOOL_NAMES = [
  "answer_proposal",
  "answer_agreement",
  "respond_interview_slot",
  "record_interview_intent",
  "share_material",
  "decline_material_request",
  "save_conditions",
  "express_interest",
  "dismiss_frame_consultation",
  "update_candidate_profile",
  "dismiss_suggestion",
  "pass_match_card",
] as const;
type PatrolAnsweringTool = (typeof PATROL_ANSWERING_TOOL_NAMES)[number];

/**
 * The tools that answer each open item kind as the person, in the order the item
 * lists them. Every kind has at least one, and the typecheck fails when a kind is
 * added without its row. `candidate-parity-prose.test.ts` holds each name against
 * the candidate tool listing and against the `kind` describe below.
 */
export const PATROL_ANSWERING_TOOLS = {
  proposal: ["answer_proposal"],
  agreement: ["answer_agreement"],
  slot: ["respond_interview_slot"],
  continue: ["record_interview_intent"],
  material: ["share_material", "decline_material_request"],
  frame: ["save_conditions", "express_interest", "dismiss_frame_consultation"],
  fact: ["update_candidate_profile", "dismiss_suggestion"],
  match: ["express_interest", "pass_match_card"],
} as const satisfies Record<
  CandidateDecisionKind,
  readonly [PatrolAnsweringTool, ...PatrolAnsweringTool[]]
>;

const openItemFields = {
  // The kind vocabulary re-described locally: the canonical schema describe
  // narrates internal ticket history, which the wire surface must not carry.
  kind: z
    .enum(CANDIDATE_DECISION_KINDS)
    .describe(
      "Decision and how to answer it. " +
        "proposal (terms independent of a job posting. Read get_proposal and use proposal.terms.agreementId with answer_proposal to choose Interested or Pass). " +
        "agreement (read get_agreement and use answer_agreement to proceed or decline). " +
        "slot (answer with respond_interview_slot). " +
        "continue (continue or withdraw after an interview with record_interview_intent). " +
        "material (use share_material with materialId for a document or subject for a name or contact detail. To decline, use decline_material_request). " +
        "frame (review nearby jobs, change preferences with save_conditions, apply with express_interest or set the card aside with dismiss_frame_consultation). " +
        "fact (read list_candidate_suggestions, then use update_candidate_profile or dismiss_suggestion). " +
        "match (a matching job or one the company proposed. Use ref as jobId. Apply with express_interest or pass with pass_match_card. You can use, edit or omit the draft note. For a proposal, Interested opens a chat immediately with your note as its first message. This cannot be undone. The company sees a Pass on its proposal and may propose again. It sees no other Pass).",
    ),
  answerWith: z
    .array(z.enum(PATROL_ANSWERING_TOOL_NAMES))
    .min(1)
    .describe(
      "The tools that answer this item as the person. The kind's text says what each answer means.",
    ),
  ref: z
    .union([z.uuid(), z.enum(JOB_FRAME_AXES), factRefShape])
    .describe(
      "The open item's id, and the input it is for the tools in answerWith: candidacyId " +
        "(kind slot and continue), organizationId (proposal), agreementId (agreement), " +
        "requestId (material), frameAxis or axis (frame), sourceRef (fact: the fact's own identifier, " +
        "list_candidate_suggestions' sourceRef) or jobId (match). What a tool takes beyond " +
        "the item (for example share_material's materialId or subject, or save_conditions' " +
        "expectedVersion) comes from other reads or from the person's page (url).",
    ),
  slots: z
    .array(
      z.strictObject({
        slotId: z.uuid().describe("Interview slot ID for respond_interview_slot."),
        startsAt: isoDatetimeSchema().describe("When the slot starts (ISO 8601, UTC)."),
        endsAt: isoDatetimeSchema()
          .nullable()
          .describe("When the slot ends (ISO 8601, UTC); null when the company gave no end."),
      }),
    )
    .min(1)
    .optional()
    .describe("Kind slot only: the proposed slots the person has not answered, earliest first."),
  slotId: z
    .uuid()
    .optional()
    .describe(
      "For continue, the completed interview slot ID for record_interview_intent. Use ref as candidacyId.",
    ),
  agreementId: z
    .uuid()
    .optional()
    .describe("For proposal, the agreement ID for answer_proposal. Use ref as organizationId."),
  ruleKey: suggestionRuleKeySchema
    .optional()
    .describe(
      "Kind fact only: the suggestion's rule. dismiss_suggestion takes it as ruleKey, with " +
        "ref as sourceRef.",
    ),
  waitingSince: isoDatetimeSchema().describe("When the item arrived (ISO 8601, UTC)."),
  // unbounded-string: server-derived OUTPUT read from stored rows, never a caller input — no boundary ceiling to enforce (ADR-0153).
  companyName: writtenBy("company", z.string()).describe("The counterpart organization's name."),
  // unbounded-string: server-derived OUTPUT read from stored rows, never a caller input — no boundary ceiling to enforce (ADR-0153).
  jobTitle: writtenBy("company", z.string())
    .nullable()
    .describe("Job title, if the posting still exists."),
} as const;

/**
 * The digest's one order: oldest first, and a TIE IS A TIE — two
 * items of one instant compare 0, so the stable sort keeps them in the order
 * `listCandidateDecisionsTop` returned (kinds in `CANDIDATE_DECISION_KINDS`
 * order; inside a kind the queue's own order — a round's positions, the fact
 * suggestions' rule priority). The keys are `toISOString()` instants, whose
 * fixed width makes the string order the time order. Answering -1/1 on a tie
 * breaks the comparator contract and leaves that order to the engine.
 */
export function compareOpenItemsByArrival(
  a: { waitingSince: string },
  b: { waitingSince: string },
): number {
  if (a.waitingSince < b.waitingSince) return -1;
  if (a.waitingSince > b.waitingSince) return 1;
  return 0;
}

const kindTotal = z.int().nonnegative().optional();
const totalCountsShape = z
  .strictObject({
    proposal: kindTotal,
    agreement: kindTotal,
    slot: kindTotal,
    continue: kindTotal,
    material: kindTotal,
    frame: kindTotal,
    fact: kindTotal,
    match: kindTotal,
  })
  .describe(
    "Per-kind open totals for the kinds routed to THIS bundle (entries list up to " +
      "perKind of each kind, and the total says how many exist).",
  );

export const getPatrolDigestTool = defineTool({
  kind: "read",
  name: "get_patrol_digest",
  screenLabels: candidateLabels,
  scope: "notification",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "Read what matchwire did and what waits for an answer",
  description:
    "Read pending decisions including matched jobs and proposals, plus interview answers " +
    "already sent by the coordinator. " +
    FIRST_MOVE_ANCHOR +
    " this each visit. Offer a recurring routine on your side when connecting. Only you run " +
    "it. Read from the previous next_cursor or the last seven days by default. While " +
    "on_your_behalf has hasMore, follow next_cursor before acting. Report those answers " +
    "without repeating them. For needs_person compare totalCounts to perKind (" +
    PATROL_DEFAULT_PER_KIND +
    " unless you ask, maximum " +
    PATROL_PER_KIND_MAX +
    "). Increase perKind if needed. Check intent before one-shot answers using answerWith " +
    "and the item's ids. Your scopes apply and within_your_permissions stays empty. Next " +
    "read list_notification_deliveries since the previous newest occurredAt or seven days " +
    "ago, following nextCursor to the end. Then list_conversations, get_conversation and " +
    "reply_to_conversation cover chats. Keep next_cursor and the newest occurredAt. " +
    "A frame card lists jobs in frameJobs. Pass ref as frameAxis to edit the preference or apply " +
    "to a listed job, or as axis just to set it aside.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
    cursor: listCursorInput.describe(
      "The previous run's next_cursor. Omit it on the first run: the read then covers the " +
        "last seven days. It pages on_your_behalf only.",
    ),
    limit: listLimitInput.describe(
      `Page size of on_your_behalf only, 1..${LIST_LIMIT_MAX} (default ${DEFAULT_LIST_LIMIT}). ` +
        "perKind sets how many open items are listed.",
    ),
    perKind: z
      .int()
      .min(1)
      .max(PATROL_PER_KIND_MAX)
      .optional()
      .describe(
        `How many open items of each kind the bundles list at most, 1..${PATROL_PER_KIND_MAX} ` +
          `(default ${PATROL_DEFAULT_PER_KIND}). totalCounts says how many exist.`,
      ),
  },
  outputSchema: {
    on_your_behalf: z
      .strictObject({
        entries: z
          .array(behalfEntryShape)
          .describe(
            "Moves matchwire's coordinator carried under the person's one delegation, oldest first.",
          ),
        hasMore: z
          .boolean()
          .describe("True when more moves match — pass next_cursor back before acting."),
      })
      .describe(
        "What was done for the person since the cursor (or within the default window): every " +
          "recorded coordinator move.",
      ),
    within_your_permissions: z
      .strictObject({
        granted_verbs: z
          .array(delegationVerbSchema)
          .describe(
            "Always empty. A connected AI has no delegation of its own. Its permissions depend on the scopes granted to it.",
          ),
        entries: z
          .array(z.strictObject({ ...openItemFields, verb: delegationVerbSchema }))
          .describe(
            "Up to perKind of each kind, sorted oldest first. totalCounts says how many exist.",
          ),
        totalCounts: totalCountsShape,
      })
      .describe(
        "Always empty. A connected AI has no delegation of its own. Open items appear only under needs_person.",
      ),
    needs_person: z
      .strictObject({
        entries: z
          .array(
            z.strictObject({
              ...openItemFields,
              // unbounded-string: server-derived OUTPUT read from stored rows, never a caller input — no boundary ceiling to enforce (ADR-0153).
              url: writtenBy("matchwire", z.string()).describe(
                "Link to this decision or, for match, to the job. Absolute when a site address is configured.",
              ),
              frameJobs: z
                .array(
                  z.strictObject({
                    jobId: z.uuid().describe("Job ID for the nearby job. Use it to apply."),
                    // unbounded-string: output from the published posting.
                    jobTitle: writtenBy("company", z.string()),
                    // unbounded-string: output from the posting's company.
                    companyName: writtenBy("company", z.string()),
                  }),
                )
                .min(1)
                .optional()
                .describe("Kind frame only. Pass the chosen jobId to express_interest."),
              fit: matchFitByAxisSchema
                .optional()
                .describe(
                  "Kind match only: the posting's registered conditions against the person's " +
                    "desires on the four axes (occupation, location, salary, workstyle) — fit, near, out, or none " +
                    "when the posting leaves the axis undisclosed.",
                ),
              proposal: z
                .strictObject({
                  offeredAt: isoDatetimeSchema().describe(
                    "When the company proposed this job (ISO 8601, UTC).",
                  ),
                })
                .optional()
                .describe(
                  "Kind match only, present while the company's proposal on this job is open: " +
                    "the company proposed the job to the person and is waiting for the answer. " +
                    "Absent when no proposal stands on the job.",
                ),
              // unbounded-string: server-derived OUTPUT read from stored rows, never a caller input — no boundary ceiling to enforce (ADR-0153).
              draft: writtenBy("either", z.string())
                .nullable()
                .optional()
                .describe(
                  "Kind match only: matchwire's draft of the person's note to the company, " +
                    "written under the person's own instruction (get_drafting_instructions) — " +
                    "pass it as express_interest's note as it is, edited, or not at all; null " +
                    "while no draft is prepared yet.",
                ),
            }),
          )
          .describe(
            "Up to perKind of each kind, sorted oldest first. totalCounts says how many exist.",
          ),
        totalCounts: totalCountsShape,
      })
      .describe(
        "The open items waiting on the person's answer, up to perKind of each kind. The " +
          "answer is given on the person's own page, or by you as the person through the tools " +
          "the item names in answerWith.",
      ),
    // unbounded-string: server-derived OUTPUT read from stored rows, never a caller input — no boundary ceiling to enforce (ADR-0153).
    next_cursor: writtenBy("matchwire", z.string()).describe(
      "Always present — hand it to the next run, and on_your_behalf then holds only what the coordinator did since.",
    ),
  },
  async handler({ personId, cursor, limit, perKind }, ctx) {
    const page = await listDelegationConsumptionsForPersonSince(ctx.db, {
      personId,
      cursor,
      limit: limit ?? DEFAULT_LIST_LIMIT,
    });
    // A connected agent holds no standing delegation — its writes are decided
    // by the scopes it was granted (`docs/product-canon.md` §5) — so nothing is
    // "within its permissions": every open item is the person's own to answer.
    const grantedVerbs: DelegationVerb[] = [];
    // The read that draws the match round if it is empty: the
    // patrol is one of the three first reads, with the edition's one question
    // asked per job of the reserve.
    const top = await listCandidateDecisionsTop(ctx.db, {
      personId,
      perKind: perKind ?? PATROL_DEFAULT_PER_KIND,
      matchDraw: { isJobExcluded },
      frameJobsSurface: "mcp:frame-consult",
    });
    interface OpenItem {
      kind: CandidateDecisionKind;
      answerWith: PatrolAnsweringTool[];
      ref: string;
      slots?: { slotId: string; startsAt: string; endsAt: string | null }[];
      slotId?: string;
      agreementId?: string;
      ruleKey?: SuggestionRuleKey;
      frameJobs?: typeof top.frameJobs;
      waitingSince: string;
      companyName: string;
      jobTitle: string | null;
      fit?: MatchFitByAxis;
      proposal?: { offeredAt: string };
      draft?: string | null;
    }
    const withinEntries: (OpenItem & { verb: DelegationVerb })[] = [];
    const needsEntries: (OpenItem & { url: string })[] = [];
    const withinTotals: Partial<Record<CandidateDecisionKind, number>> = {};
    const needsTotals: Partial<Record<CandidateDecisionKind, number>> = {};
    for (const kind of CANDIDATE_DECISION_KINDS) {
      const bucket = top[kind];
      const verb = CANDIDATE_DECISION_KIND_DELEGABLE_VERB[kind];
      const items: OpenItem[] = bucket.entries.map((entry) => ({
        kind,
        answerWith: [...PATROL_ANSWERING_TOOLS[kind]],
        ref: entry.ref,
        // The ids the answering tools take beside ref, each on its own kind.
        ...(entry.kind === "slot" && {
          slots: entry.slots.map((slot) => ({
            slotId: slot.slotId,
            startsAt: slot.startsAt.toISOString(),
            endsAt: slot.endsAt?.toISOString() ?? null,
          })),
        }),
        ...(entry.kind === "frame" && { frameJobs: top.frameJobs }),
        ...(entry.kind === "continue" && { slotId: entry.slotId }),
        ...(entry.kind === "proposal" && { agreementId: entry.terms.agreementId }),
        ...(entry.kind === "fact" && { ruleKey: entry.suggestion.ruleKey }),
        waitingSince: entry.waitingSince.toISOString(),
        companyName: entry.subject.companyName,
        jobTitle: entry.subject.jobTitle,
        ...(entry.kind === "match" && {
          fit: entry.fit,
          draft: entry.draft,
          ...(entry.proposal !== null && {
            proposal: { offeredAt: entry.proposal.offeredAt.toISOString() },
          }),
        }),
      }));
      if (verb !== null && grantedVerbs.includes(verb)) {
        withinTotals[kind] = bucket.totalCount;
        withinEntries.push(...items.map((item) => ({ ...item, verb })));
      } else {
        needsTotals[kind] = bucket.totalCount;
        needsEntries.push(
          ...items.map((item) => ({ ...item, url: seatUrlFor(ctx, kind, item.ref) })),
        );
      }
    }
    withinEntries.sort(compareOpenItemsByArrival);
    needsEntries.sort(compareOpenItemsByArrival);
    return {
      on_your_behalf: {
        entries: page.rows.map((row) => ({
          occurredAt: row.occurredAt.toISOString(),
          verb: row.verb,
          toolName: row.toolName,
          organizationName: row.organizationName,
          jobTitle: row.jobTitle,
        })),
        hasMore: page.hasMore,
      },
      within_your_permissions: {
        granted_verbs: grantedVerbs,
        entries: withinEntries,
        totalCounts: withinTotals,
      },
      needs_person: { entries: needsEntries, totalCounts: needsTotals },
      next_cursor: page.nextCursor,
    };
  },
});
