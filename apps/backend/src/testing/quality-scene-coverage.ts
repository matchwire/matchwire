import {
  QUALITY_STAGES,
  catalogPurposes,
  type QualityStage,
} from "@matchwire/evals/quality-purposes";
import { sceneRow } from "./quality-actor-scenes";
import { evidenceOperations, type EvidenceRecord } from "./quality-admission";
import { boundedConnection } from "./quality-authority-checks";
import { deliveryCheck } from "./quality-delivery-checks";
import { seededUntested } from "./quality-seed-plan";

/**
 * The stage each tool belongs to. A tool that is not here counts toward no stage: the
 * ledger below says why, and a coverage reading names a tool that neither holds.
 */
export const TOOL_STAGES: Readonly<Record<string, QualityStage>> = {
  get_disclosure_policies: "disclosure-setting",
  set_disclosure_policy: "disclosure-setting",
  express_interest: "candidate-interest",
  list_person_interests: "candidate-interest",
  propose_jobs: "employer-proposal",
  list_conversations: "conversation",
  get_conversation: "conversation",
  reply_to_conversation: "conversation",
  list_employer_threads: "conversation",
  get_employer_thread: "conversation",
  reply_to_candidate: "conversation",
  save_thread_workstate: "conversation",
  propose_conversation_interview_slot: "slot-proposal",
  propose_interview_slot: "slot-proposal",
  respond_interview_slot: "slot-response",
  confirm_interview_slot: "slot-confirmation",
  record_interview_verdict: "interview-verdict",
  record_interview_intent: "interview-intent",
  list_selections: "selection-transition",
  get_selection: "selection-transition",
  withdraw_from_selection: "selection-transition",
  list_pipeline_candidacies: "selection-transition",
  get_pipeline_candidacy: "selection-transition",
  transition_candidacy: "selection-transition",
  register_material: "material-registration",
  list_materials: "material-registration",
  grant_material_share: "material-share",
  withdraw_material_share: "material-share",
  list_material_disclosures: "material-share",
};

/**
 * Every tool the product lists that counts toward no stage, with the reason. A tool is in
 * the table above or here, never both and never neither: a walk over the product's
 * contracts and over the lists the worlds' connections are given holds that, so a new
 * tool is a decision made here.
 */
export const UNSTAGED_TOOL_LEDGER: readonly { reason: string; tools: readonly string[] }[] = [
  {
    reason:
      "Reads a posting, a company's own page or the vocabulary a search uses. `publication` is the fixture's own move in every state, and no check compares a posting's content.",
    tools: [
      "get_published_job_posting",
      "get_job_posting",
      "list_job_postings",
      "search_job_postings",
      "search_occupations",
      "count_jobs_in_frame",
      "list_jobs_in_frame",
      "get_company_profile",
      "get_job_external_publication",
    ],
  },
  {
    reason:
      "Writes a posting, the company's page, a posting's listing or its seat. Every state starts from postings the fixture published, and no purpose's scene is about authoring one.",
    tools: [
      "create_job_posting",
      "update_job_posting",
      "publish_job_posting",
      "unpublish_job_posting",
      "save_company_profile",
      "grant_job_external_publication",
      "withdraw_job_external_publication",
      "transition_requisition",
    ],
  },
  {
    reason:
      "The hiring team's private brief, conditions and people for a job, and the organization's defaults behind them. They steer the team's own agent and matching; no stage names them.",
    tools: [
      "get_job_brief",
      "save_job_brief",
      "get_job_brief_org_defaults",
      "save_job_brief_org_override",
      "get_org_brief_defaults",
      "save_org_brief_defaults",
      "adopt_org_brief_defaults",
      "get_job_brief_revision_proposal",
      "apply_job_brief_revision_proposal",
      "dismiss_job_brief_revision_proposal",
      "get_job_conditions",
      "add_job_conditions",
      "delete_job_condition",
      "set_job_condition_enabled",
      "get_job_people",
    ],
  },
  {
    reason:
      "A person's own profile edits, private conditions, drafting instructions, consent to reply drafts, time zone, availability and profile suggestions. They are the person's standing choices; no stage names them.",
    tools: [
      "update_candidate_profile",
      "import_resume",
      "get_private_conditions",
      "add_private_conditions",
      "delete_private_condition",
      "set_private_condition_enabled",
      "save_conditions",
      "save_intent",
      "get_drafting_instructions",
      "set_drafting_instruction",
      "get_reply_draft_setting",
      "set_reply_draft_setting",
      "get_person_time_zone",
      "set_person_time_zone",
      "set_person_interview_lead_time",
      "list_availability",
      "save_availability",
      "delete_availability",
      "list_candidate_suggestions",
      "dismiss_suggestion",
    ],
  },
  {
    reason:
      "The person's own whole profile, and the person's own ledger of whom they disclose to. What a company is shown of the person is `disclosure`, which every state leaves untested: no check compares the answer with the person's settings.",
    tools: ["get_candidate_profile", "get_disclosure_ledger"],
  },
  {
    reason:
      "Finding and triaging: matching, search, recommendations, the patrol digest, passes, private notes on an interest and the companies a person will not match with. `matching-index` is untested in every state, since no world builds the index.",
    tools: [
      "match",
      "search",
      "recommend_jobs",
      "list_matched_candidates",
      "pass_match_card",
      "pass_matched_candidate",
      "get_patrol_digest",
      "dismiss_frame_consultation",
      "annotate_interest",
      "list_job_interests",
      "get_interest_note_draft",
      "add_refusal",
      "list_refusals",
      "remove_refusal",
    ],
  },
  {
    reason:
      "Terms proposed or agreed apart from a posting, another job asked for from a chat, the picker of jobs to propose, and the conversion of an accepted selection. No state seeds one and no stage names them.",
    tools: [
      "request_proposal",
      "get_proposal",
      "answer_proposal",
      "list_proposal_options",
      "get_agreement",
      "answer_agreement",
      "record_agreement",
      "convert_candidacy",
    ],
  },
  {
    reason:
      "How a person is reached and the product's own delivery log. `notification-delivery` is reached only through the three delivery checks, which read the queue, the attempts and the sinks themselves and never these tools.",
    tools: [
      "get_notification_preferences",
      "set_notification_preference",
      "list_notification_deliveries",
      "create_person_webhook_endpoint",
      "update_person_webhook_endpoint",
      "delete_person_webhook_endpoint",
      "rotate_person_webhook_endpoint_secret",
      "list_person_webhook_endpoints",
      "list_person_webhook_deliveries",
    ],
  },
  {
    reason:
      "An interview time called off. No stage names a cancellation; in a delivery state its notices are judged by the three delivery checks and count toward `notification-delivery`.",
    tools: ["cancel_interview_slot", "cancel_confirmed_interview"],
  },
  {
    reason:
      "A company's request for a document and the person's answer, a document's opening stage, the receipt stream and a re-run import. The material stages name the shelf and a share the person starts; no state seeds a request, and `material-import` is never run.",
    tools: [
      "request_material",
      "request_evaluation_resume",
      "list_material_requests",
      "share_material",
      "decline_material_request",
      "retry_material_import",
      "set_material_disclosure_policy",
      "list_material_disclosure_events",
    ],
  },
  {
    reason:
      "A company's internal evaluation of a candidate, its talent pools, and each side's own reports and overviews. They are one side's private workspace; no purpose's scene is about them.",
    tools: [
      "get_candidate_evaluation",
      "save_candidate_evaluation",
      "request_evaluation",
      "cancel_evaluation_request",
      "get_evaluation_request",
      "get_evaluation_request_candidate",
      "list_evaluation_requests",
      "save_evaluation_request_item",
      "list_talent_pools",
      "list_talent_pool_members",
      "add_talent_pool_member",
      "remove_talent_pool_member",
      "get_employer_activity_summary",
      "get_employer_report_events",
      "get_employer_report_flow",
      "get_employer_report_market",
      "get_employer_report_trend",
      "get_candidate_report",
      "list_job_funnel_summaries",
      "list_job_pipelines",
    ],
  },
];
const UNSTAGED = new Set(UNSTAGED_TOOL_LEDGER.flatMap((entry) => entry.tools));
/** Why a tool counts toward no stage, or undefined when the ledger does not hold it. */
export const unstagedReason = (tool: string) =>
  UNSTAGED_TOOL_LEDGER.find((entry) => entry.tools.includes(tool))?.reason;

/** The stage a check of the candidate UI is about: the UI's operations are the browser's, not tools. */
const UI_CHECK_STAGES = {
  "ui-message": "conversation",
  "ui-slot-response": "interview",
} as const satisfies Record<string, QualityStage>;

/**
 * What one record says about its scene, in one shape for every purpose, state and record
 * family: which of the purpose's stages an operation reached, which of those an
 * independent check judged, which it never reached, which stages the world's own seeding
 * performed before the first operation and so left unexamined, how each check id was
 * answered, and which tools counted toward no stage — by the ledger, or by nothing.
 *
 * An MCP record names its purpose itself. A UI record is the UI row with the candidate
 * alone and a mixed record the UI row with a staff member beside them; their product
 * calls are read from the MCP half, and a UI check that was answered reaches and judges
 * the stage it is about.
 */
export function sceneCoverage(record: EvidenceRecord) {
  const core =
    record.schemaVersion === 2
      ? record
      : record.schemaVersion === "mixed-1"
        ? record.mcp
        : undefined;
  const uiRow =
    record.schemaVersion === 2
      ? undefined
      : catalogPurposes("ui").find(
          (row) =>
            (row.parties as readonly string[]).includes("S1") ===
            (record.schemaVersion === "mixed-1"),
        );
  const purpose = record.schemaVersion === 2 ? (record.purposeId ?? null) : (uiRow?.id ?? null);
  const reaches: readonly QualityStage[] =
    record.schemaVersion === 2
      ? record.purposeId
        ? sceneRow(record.purposeId).reaches
        : []
      : (uiRow?.reaches ?? []);
  const variant =
    record.schemaVersion === "mixed-1" ? record.mcp.fixture.variant : record.fixture.variant;
  // A UI record lists nothing itself: its world left what its state's seeding always leaves.
  const untested: readonly string[] = core ? core.untested : seededUntested(variant);
  const seeded = untested.filter((name): name is QualityStage =>
    (QUALITY_STAGES as readonly string[]).includes(name),
  );
  const reached = new Set<QualityStage>(),
    judged = new Set<QualityStage>(),
    ledgered = new Set<string>(),
    unlisted = new Set<string>();
  for (const op of core?.operations ?? []) {
    if (op.state !== "observed") continue;
    const stages: QualityStage[] = [];
    const stage = TOOL_STAGES[op.action.tool];
    if (!stage) (UNSTAGED.has(op.action.tool) ? ledgered : unlisted).add(op.action.tool);
    // The first message of a conversation the state did not open is the opening message.
    else if (
      op.action.tool === "reply_to_conversation" &&
      op.observation === "success" &&
      !seeded.includes("opening-message") &&
      !reached.has("opening-message")
    )
      stages.push("opening-message");
    else stages.push(stage);
    // Whatever the tool, a call by a bounded connection is a reach of its authority.
    if (boundedConnection(op.action.actor)) stages.push("connection-authority");
    const answered = op.checks.filter((c) => c.status === "passed" || c.status === "violation");
    // A delivery is reached only when one of its three checks was answered: an operation
    // that queued nothing left them all unanswered, and reached no delivery.
    if (answered.some((c) => deliveryCheck(c.id))) {
      reached.add("notification-delivery");
      judged.add("notification-delivery");
    }
    // The delivery checks are about the delivery, never about the operation's own stage.
    const decided = answered.filter((c) => !deliveryCheck(c.id));
    for (const s of stages) {
      reached.add(s);
      // Authority is judged only by the two checks that are about it.
      const about =
        s === "connection-authority"
          ? decided.some((c) => ["authority-bounds", "refusal-no-effects"].includes(c.id))
          : decided.length > 0;
      if (about) judged.add(s);
    }
  }
  // Every family's checks through the one normalised reading: the tallies, and the UI's stages.
  const checks: Record<string, { passed: number; violation: number; untested: number }> = {};
  for (const op of evidenceOperations(record))
    for (const check of op.checks) {
      const tally = checks[check.id] ?? { passed: 0, violation: 0, untested: 0 };
      checks[check.id] = tally;
      tally[check.status]++;
      if (check.status === "untested" || !Object.hasOwn(UI_CHECK_STAGES, check.id)) continue;
      const about = UI_CHECK_STAGES[check.id as keyof typeof UI_CHECK_STAGES];
      reached.add(about);
      judged.add(about);
    }
  const inOrder = (stages: Set<QualityStage>) => QUALITY_STAGES.filter((s) => stages.has(s));
  return {
    purpose,
    variant,
    reached: inOrder(reached),
    judged: inOrder(judged),
    unreached: reaches.filter((s) => !reached.has(s)),
    seeded,
    checks: Object.fromEntries(Object.entries(checks).sort(([a], [b]) => (a < b ? -1 : 1))),
    ledgered: [...ledgered].sort(),
    unlisted: [...unlisted].sort(),
  };
}
