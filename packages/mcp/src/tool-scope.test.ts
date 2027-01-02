import type { Database } from "@matchwire/db";
import type { ApiScope, ApiScopeCategory } from "@matchwire/schema";
import type { McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  type AnyToolDefinition,
  NO_SUBJECT,
  registerProductTool,
  requiredScopeForTool,
  type ToolContext,
  toolServesRealm,
} from "./tool";
import { productTools } from "./tools";

// The one database read the wrapper makes for a bound employer credential is
// its seat. The walk below answers it with a full seat, so what it observes is
// the wrapper's handling of the person and nothing about a roster.
vi.mock("@matchwire/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/db")>()),
  getOrgMembership: vi.fn(async () => ({ role: "admin" })),
}));

/**
 * The registry-wide scope/binding sweep. The expected tables are maintained
 * independently from the implementation, so a drifted declaration fails
 * here even though it compiles.
 */

/** Independently maintained assignment table: tool name → scope category. */
const EXPECTED_SCOPES: Record<string, ApiScopeCategory> = {
  search: "search",
  match: "search",
  search_job_postings: "search",
  recommend_jobs: "search",
  list_person_interests: "intent",
  list_job_interests: "intent",
  express_interest: "intent",
  annotate_interest: "intent",
  save_intent: "intent",
  // The proposal flow rides the intent category on both faces: the employer's
  // proposal and the candidate's answer are the pair's own verbs.
  list_proposal_options: "intent",
  propose_jobs: "intent",
  get_proposal: "intent",
  answer_proposal: "intent",
  // The match card's pass (ADR-0235 §2): the person's own answer on the pair.
  pass_match_card: "intent",
  list_matched_candidates: "intent",
  pass_matched_candidate: "intent",
  // The agreement (ADR-0229): the company's record rides the thread category
  // (it is a move on the chat), the candidate's read and answer the intent one.
  record_agreement: "thread",
  get_agreement: "intent",
  answer_agreement: "intent",
  // The candidate's "please propose another job" is a move on the chat (ADR-0231).
  request_proposal: "conversation",
  // Availability belongs to intent, like save_intent: both operate on the person's own availability axis and
  // do not need a separate scope category.
  save_availability: "intent",
  list_availability: "intent",
  delete_availability: "intent",
  list_selections: "application",
  get_selection: "application",
  withdraw_from_selection: "application",
  // A candidate's slot response belongs to application, like the
  // get_selection read it acts on: same pair scope and domain boundary.
  respond_interview_slot: "application",
  cancel_confirmed_interview: "application",
  record_interview_intent: "application",
  list_conversations: "conversation",
  get_conversation: "conversation",
  list_employer_threads: "thread",
  get_employer_thread: "thread",
  reply_to_conversation: "conversation",
  // The consent governs what is done with the person's chats (ADR-0281).
  get_reply_draft_setting: "conversation",
  set_reply_draft_setting: "conversation",
  propose_conversation_interview_slot: "thread",
  reply_to_candidate: "thread",
  save_thread_workstate: "thread",
  // A client can handle a selection without permission to exchange documents.
  request_material: "material",
  list_material_requests: "material",
  share_material: "material",
  decline_material_request: "material",
  list_materials: "material",
  register_material: "material",
  retry_material_import: "material",
  // The shelf read's declared complement — the state share_material's own
  // category already writes, so reading it cuts no new credential; the
  // receipt stream is the same state's history, same cut.
  list_material_disclosures: "material",
  list_material_disclosure_events: "material",
  set_material_disclosure_policy: "material",
  grant_material_share: "material",
  withdraw_material_share: "material",
  // A profile read grant must never give access to the person's disclosure history.
  get_disclosure_ledger: "disclosure",
  list_refusals: "disclosure",
  add_refusal: "disclosure",
  remove_refusal: "disclosure",
  get_disclosure_policies: "disclosure",
  set_disclosure_policy: "disclosure",
  get_candidate_profile: "profile",
  update_candidate_profile: "profile",
  import_resume: "profile",
  // Section-merge conditions belong to profile, like the whole-document
  // writes they refine: same document, same scope.
  save_conditions: "profile",
  get_private_conditions: "profile",
  // The person's own drafting instructions (ADR-0235 §4): how matchwire
  // writes for them, on the same shelf as their desired and private conditions.
  get_drafting_instructions: "profile",
  set_drafting_instruction: "profile",
  get_interest_note_draft: "intent",
  add_private_conditions: "profile",
  delete_private_condition: "profile",
  set_private_condition_enabled: "profile",
  // "Requests for you" is derived from the profile spines and answered by the
  // profile write, so both verbs sit in profile — the read needs no category
  // of its own, and the no/later answer writes no profile content at all.
  list_candidate_suggestions: "profile",
  dismiss_suggestion: "profile",
  // The frame card's set-aside exit sits beside the suggestion answer: it
  // writes a private preference row and no profile content.
  dismiss_frame_consultation: "profile",
  // Vocabulary search and the saved-frame market count belong to search,
  // like the discovery reads they serve.
  search_occupations: "search",
  count_jobs_in_frame: "search",
  // The count's listing twin belongs to search, like the neighboring
  // discovery reads.
  list_jobs_in_frame: "search",
  get_published_job_posting: "search",
  // A person's time-zone setting belongs to intent, like the neighboring availability tools on the person's own
  // convenience axis.
  get_person_time_zone: "intent",
  set_person_time_zone: "intent",
  set_person_interview_lead_time: "intent",
  get_job_posting: "posting",
  list_job_postings: "posting",
  create_job_posting: "posting",
  update_job_posting: "posting",
  publish_job_posting: "posting",
  get_job_external_publication: "posting",
  grant_job_external_publication: "posting",
  withdraw_job_external_publication: "posting",
  unpublish_job_posting: "posting",
  // The three employer domains each have their own additive
  // category mirroring the tool-file boundary. `brief` is deliberately NOT
  // `posting`: the private brief lives in a physically separate house, and
  // cutting its credential separately is part of the boundary.
  get_job_brief: "brief",
  save_job_brief: "brief",
  get_job_brief_revision_proposal: "brief",
  apply_job_brief_revision_proposal: "brief",
  dismiss_job_brief_revision_proposal: "brief",
  get_org_brief_defaults: "brief",
  save_org_brief_defaults: "brief",
  get_job_brief_org_defaults: "brief",
  adopt_org_brief_defaults: "brief",
  save_job_brief_org_override: "brief",
  get_job_conditions: "posting",
  add_job_conditions: "posting",
  delete_job_condition: "posting",
  set_job_condition_enabled: "posting",
  get_company_profile: "company",
  save_company_profile: "company",
  get_job_people: "staff",
  list_job_pipelines: "pipeline",
  list_pipeline_candidacies: "pipeline",
  get_pipeline_candidacy: "pipeline",
  transition_candidacy: "pipeline",
  convert_candidacy: "pipeline",
  propose_interview_slot: "pipeline",
  confirm_interview_slot: "pipeline",
  record_interview_verdict: "pipeline",
  cancel_interview_slot: "pipeline",
  transition_requisition: "pipeline",
  list_talent_pools: "pool",
  list_talent_pool_members: "pool",
  add_talent_pool_member: "pool",
  remove_talent_pool_member: "pool",
  // Reading an evaluation must not grant access to the whole talent pool.
  get_candidate_evaluation: "evaluation",
  save_candidate_evaluation: "evaluation",
  request_evaluation: "evaluation",
  list_evaluation_requests: "evaluation",
  get_evaluation_request: "evaluation",
  cancel_evaluation_request: "evaluation",
  save_evaluation_request_item: "evaluation",
  // The evaluation page's read of one requested candidate, and its résumé
  // ask: the ask is the same fact as `request_material`'s, so it bills the
  // same category.
  get_evaluation_request_candidate: "evaluation",
  request_evaluation_resume: "material",
  get_employer_activity_summary: "analytics",
  list_job_funnel_summaries: "analytics",
  // Employer report reads belong to analytics, like the participation report
  // beside them, and remain read-only by construction.
  get_employer_report_market: "analytics",
  get_employer_report_flow: "analytics",
  get_employer_report_trend: "analytics",
  get_employer_report_events: "analytics",
  get_candidate_report: "analytics",
  // Notification delivery reads, the person's own notification settings, and
  // webhook endpoint management share the additive `notification` category.
  list_notification_deliveries: "notification",
  get_notification_preferences: "notification",
  set_notification_preference: "notification",
  get_patrol_digest: "notification",
  create_person_webhook_endpoint: "notification",
  list_person_webhook_endpoints: "notification",
  update_person_webhook_endpoint: "notification",
  rotate_person_webhook_endpoint_secret: "notification",
  delete_person_webhook_endpoint: "notification",
  list_person_webhook_deliveries: "notification",
};

/** Candidate-subject tools that require persona binding. */
const EXPECTED_REQUIRED = [
  // Whose recommendations are being read is the whole question: `ifBound`
  // would let an unbound credential name any person.
  "recommend_jobs",
  // The person's own document and the saved conditions' frame: an employer
  // meets candidates only on the lists of people who surfaced in its
  // organization (canon §6), never by naming a person.
  "get_candidate_profile",
  "count_jobs_in_frame",
  "list_jobs_in_frame",
  "request_proposal",
  "list_person_interests",
  "get_proposal",
  "answer_proposal",
  "pass_match_card",
  "get_agreement",
  "answer_agreement",
  "save_intent",
  "save_conditions",
  "get_private_conditions",
  "add_private_conditions",
  "delete_private_condition",
  "set_private_condition_enabled",
  "save_availability",
  "list_availability",
  "delete_availability",
  "get_person_time_zone",
  "set_person_time_zone",
  "set_person_interview_lead_time",
  // The requested person must match the person bound to the credential.
  "get_patrol_digest",
  "withdraw_from_selection",
  "list_selections",
  "get_selection",
  "respond_interview_slot",
  "cancel_confirmed_interview",
  "record_interview_intent",
  "list_conversations",
  "get_conversation",
  "reply_to_conversation",
  "update_candidate_profile",
  "import_resume",
  "list_material_requests",
  "share_material",
  "decline_material_request",
  "list_materials",
  "register_material",
  "retry_material_import",
  // Whose disclosure state is being read is the whole question: `ifBound`
  // would let an unbound credential name any person as its subject.
  "list_material_disclosures",
  "list_material_disclosure_events",
  "set_material_disclosure_policy",
  "grant_material_share",
  "withdraw_material_share",
  // Whose consent ledger is being read is the same whole question, one level
  // up: the whole-profile grantee names, history, and refusal count.
  "get_disclosure_ledger",
  // …and whose refusal rows: the named organizations are the person's own
  // standing preference, invisible to employers in every representation.
  "list_refusals",
  "add_refusal",
  "remove_refusal",
  "get_disclosure_policies",
  "set_disclosure_policy",
  // A person's own nudges and their answers to them: `ifBound` would let an
  // unbound credential read whose profile is being asked about, and answer for
  // them.
  "list_candidate_suggestions",
  "dismiss_suggestion",
  // The frame card is the person's own the same way: `ifBound` would let an
  // unbound credential quiet an axis for them.
  "dismiss_frame_consultation",
  // Whose activity report is being read is the whole question: `ifBound`
  // would let an unbound credential read any person's search history rollup.
  "get_candidate_report",
  // Whose notification settings are being read — and whose are being changed —
  // is the whole question: `ifBound` would let an unbound credential name any
  // person as the subject.
  "get_notification_preferences",
  "set_notification_preference",
  "get_drafting_instructions",
  "set_drafting_instruction",
  "get_reply_draft_setting",
  "set_reply_draft_setting",
  "get_interest_note_draft",
  "create_person_webhook_endpoint",
  "list_person_webhook_endpoints",
  "update_person_webhook_endpoint",
  "rotate_person_webhook_endpoint_secret",
  "delete_person_webhook_endpoint",
  "list_person_webhook_deliveries",
].sort();

/**
 * Independently maintained FACE assignment (ADR-0171). `"employer"` is the
 * default — a tool whose subject is the organization, narrowed on
 * `ctx.viewer.organizationId`, with no candidate-side use. These two lists plus
 * {@link EXPECTED_BOTH} must partition the registry, so a new tool that skips
 * classification fails here even though it compiles.
 */
const EXPECTED_CANDIDATE_REALM = [
  // The market ranked for the person: an organization reaches candidates
  // through its own jobs (`match`'s jobId, the matched list), never by asking
  // what a person would be recommended.
  "recommend_jobs",
  // The pointed read of one published posting: an employer face
  // over it would be a door from a company's key onto the whole market, where
  // today's employer reads stay on the organization's own postings.
  "get_published_job_posting",
  // The person's own pairs, chats and selection records: every call acts as
  // the person, and a company's representative does nothing its staff member
  // cannot do (`docs/product-canon.md` §2) — the company's side of each has
  // its own tools.
  "list_person_interests",
  "list_conversations",
  "get_conversation",
  "reply_to_conversation",
  "list_selections",
  "get_selection",
  "withdraw_from_selection",
  "respond_interview_slot",
  "record_interview_intent",
  "request_proposal",
  // The person's own document and the frame of their saved conditions: an
  // employer reads a candidate's document only on the rows of the lists of
  // people who surfaced in its organization (canon §6, ADR-0134), never by
  // naming a person.
  "get_candidate_profile",
  "count_jobs_in_frame",
  "list_jobs_in_frame",
  "update_candidate_profile",
  "import_resume",
  "get_proposal",
  "answer_proposal",
  "pass_match_card",
  // The person's own cancel of a confirmed interview (D-139): the candidate
  // side of the company's cancel_interview_slot.
  "cancel_confirmed_interview",
  "get_agreement",
  "answer_agreement",
  "save_conditions",
  "get_private_conditions",
  "add_private_conditions",
  "delete_private_condition",
  "set_private_condition_enabled",
  "save_intent",
  "save_availability",
  "list_availability",
  "delete_availability",
  "get_person_time_zone",
  "set_person_time_zone",
  "set_person_interview_lead_time",
  // The digest summarizes the candidate's activity and pending decisions.
  "get_patrol_digest",
  "list_material_requests",
  "share_material",
  "decline_material_request",
  "list_materials",
  "register_material",
  "retry_material_import",
  // Disclosure state is the person's own governance record; the employer face
  // reads materials only through the gate, never the state behind it — and
  // never the receipts naming which OTHER organizations reached it.
  "list_material_disclosures",
  "list_material_disclosure_events",
  "set_material_disclosure_policy",
  "grant_material_share",
  "withdraw_material_share",
  // The whole-profile ledger is the same governance record one level up: an
  // employer face over it would name every OTHER organization the person
  // discloses to.
  "get_disclosure_ledger",
  // The refusal is invisible to employers in EVERY representation (ADR-0137)
  // — an employer face here would be that representation.
  "list_refusals",
  "add_refusal",
  "remove_refusal",
  "get_disclosure_policies",
  "set_disclosure_policy",
  // The suggestion engine reads one person's own history and the answer is
  // their own preference: no employer subject exists on either side.
  "list_candidate_suggestions",
  "dismiss_suggestion",
  // The frame card derives from one person's own conditions and ranking, and
  // the answer is their own preference: no employer subject on either side.
  "dismiss_frame_consultation",
  "get_candidate_report",
  // The settings matrix is the person's own: the delivery log has an employer
  // face (its own organization's rows), but what a person chose to receive is
  // theirs alone, and an employer face over it would read as a preference
  // oracle on the same category's scope.
  "get_notification_preferences",
  "set_notification_preference",
  "get_drafting_instructions",
  "set_drafting_instruction",
  "get_reply_draft_setting",
  "set_reply_draft_setting",
  "get_interest_note_draft",
  "create_person_webhook_endpoint",
  "list_person_webhook_endpoints",
  "update_person_webhook_endpoint",
  "rotate_person_webhook_endpoint_secret",
  "delete_person_webhook_endpoint",
  "list_person_webhook_deliveries",
].sort();

const EXPECTED_EMPLOYER_REALM = [
  "get_job_posting",
  "list_job_postings",
  "list_proposal_options",
  "propose_jobs",
  "create_job_posting",
  "update_job_posting",
  "publish_job_posting",
  "unpublish_job_posting",
  "get_job_external_publication",
  "grant_job_external_publication",
  "withdraw_job_external_publication",
  "get_job_brief",
  "save_job_brief",
  "get_job_brief_revision_proposal",
  "apply_job_brief_revision_proposal",
  "dismiss_job_brief_revision_proposal",
  "get_org_brief_defaults",
  "save_org_brief_defaults",
  "get_job_brief_org_defaults",
  "adopt_org_brief_defaults",
  "save_job_brief_org_override",
  "get_job_conditions",
  "add_job_conditions",
  "delete_job_condition",
  "set_job_condition_enabled",
  "get_company_profile",
  "save_company_profile",
  "get_job_people",
  "list_job_interests",
  "list_matched_candidates",
  "pass_matched_candidate",
  "propose_conversation_interview_slot",
  "list_employer_threads",
  "get_employer_thread",
  "record_agreement",
  "reply_to_candidate",
  "save_thread_workstate",
  "request_material",
  "list_job_pipelines",
  "list_pipeline_candidacies",
  "get_pipeline_candidacy",
  "transition_candidacy",
  "convert_candidacy",
  "propose_interview_slot",
  "confirm_interview_slot",
  "cancel_interview_slot",
  "record_interview_verdict",
  "transition_requisition",
  "get_employer_activity_summary",
  "list_job_funnel_summaries",
  "get_employer_report_market",
  "get_employer_report_flow",
  "get_employer_report_trend",
  "get_employer_report_events",
  "list_talent_pools",
  "list_talent_pool_members",
  "add_talent_pool_member",
  "remove_talent_pool_member",
  "get_candidate_evaluation",
  "save_candidate_evaluation",
  "request_evaluation",
  "list_evaluation_requests",
  "get_evaluation_request",
  "cancel_evaluation_request",
  "save_evaluation_request_item",
  "get_evaluation_request_candidate",
  "request_evaluation_resume",
].sort();

/**
 * `"both"` is the dangerous value, so every declaration names the rule that
 * ADMITS it (ADR-0171) — a `"both"` added without one fails the partition
 * assertion below:
 *
 * - **A — realm-independent**: the result turns on neither the caller's
 *   organization nor the caller's person. The organization may still be used
 *   to attribute an exposure record.
 * - **B — explicit realm fork**: the handler branches on `ctx.credential.realm`
 *   so each face is narrowed to its own subject, or — for the three tools whose face is an INPUT field —
 *   refuses the other realm's arm through `assertRealmServesArm`.
 */
const EXPECTED_BOTH: Record<string, "A" | "B"> = {
  // A — the shared market and global reference data (ADR-0070).
  search_job_postings: "A", // the seam takes no viewer/org argument
  search_occupations: "A", // global occupation reference data
  search: "A", // install-wide corpus; the viewer only attributes the impression
  // B — a fork per face.
  list_notification_deliveries: "B", // Candidates see their own deliveries. Staff see their organization's.
  // B — face chosen by an input field, each arm refused to the other realm.
  express_interest: "B",
  annotate_interest: "B",
  match: "B",
};

/**
 * `binding: "none"` is the dangerous value on the SUBJECT axis — it is the
 * one that runs no persona check — so every declaration names the rule that
 * ADMITS it, the discipline ADR-0171 put on `realm`'s `"both"`:
 *
 * - **N — no subject axis in the input**: nothing in the input names the
 *   person the call acts as. The acting identity, where it matters at all,
 *   arrives on the credential.
 * - **T — the input's person is a TARGET**: there IS a `persons.id` in the
 *   input, but it is the evaluation's subject, the pool member, the conversation's
 *   recipient, or the assignee. ADR-0105 forbids declaring a target as the
 *   subject, so these are `"none"` for a reason no `field` could express. The
 *   assertion below derives this set from the input shapes, so an "N" that
 *   grows a `persons.id` field fails here.
 */
const EXPECTED_NO_SUBJECT: Record<string, "N" | "T"> = {
  // Job postings: the organization's own listings.
  get_job_posting: "N",
  list_job_postings: "N",
  create_job_posting: "N",
  update_job_posting: "N",
  publish_job_posting: "N",
  unpublish_job_posting: "N",
  get_job_brief: "N",
  save_job_brief: "N",
  get_job_brief_revision_proposal: "N",
  get_org_brief_defaults: "N",
  save_org_brief_defaults: "N",
  get_job_brief_org_defaults: "N",
  adopt_org_brief_defaults: "N",
  save_job_brief_org_override: "N",
  // The internet listing beside market publication: the organization's own permission.
  get_job_external_publication: "N",
  grant_job_external_publication: "N",
  withdraw_job_external_publication: "N",
  get_job_conditions: "N",
  add_job_conditions: "N",
  delete_job_condition: "N",
  set_job_condition_enabled: "N",
  get_company_profile: "N",
  save_company_profile: "N",
  get_job_people: "N",
  list_job_interests: "N",
  // Employer-side threads.
  list_employer_threads: "N",
  get_employer_thread: "N",
  save_thread_workstate: "T", // assigneePersonId — the staffer WORKED ON, not the caller
  propose_conversation_interview_slot: "T", // personId — the candidate in conversation
  // Pipeline: the candidacy is addressed by its own id. Only the pass on a job with mutual
  // interest, which may hold no candidacy yet, names the candidate too.
  list_job_pipelines: "N",
  list_pipeline_candidacies: "N",
  get_pipeline_candidacy: "N",
  transition_candidacy: "T", // personId — the candidate passed on
  convert_candidacy: "N",
  propose_interview_slot: "N",
  confirm_interview_slot: "N",
  cancel_interview_slot: "N",
  record_interview_verdict: "N",
  transition_requisition: "N",
  // Talent pools and evaluations: the person named is the one written ABOUT.
  list_talent_pools: "N",
  list_talent_pool_members: "N",
  add_talent_pool_member: "T",
  remove_talent_pool_member: "T",
  save_candidate_evaluation: "T",
  // Analytics and reports: organization aggregates, no person axis at all.
  get_employer_activity_summary: "N",
  list_job_funnel_summaries: "N",
  get_employer_report_market: "N",
  get_employer_report_flow: "N",
  get_employer_report_trend: "N",
  get_employer_report_events: "N",
  // The candidate-only read that names a job and no person: the
  // credential's realm is its only premise, and a candidate credential has no
  // organization axis either.
  get_published_job_posting: "N",
  // The four `realm: "both"` members with no subject axis.
  search: "N",
  search_job_postings: "N",
  search_occupations: "N",
  list_notification_deliveries: "N",
};

/**
 * Tools that enforce persona binding when present, and whose declaration asks
 * NOTHING on the unbound arm. Every one is `realm: "both"` with its face
 * chosen by an input field: the two interest writes change actor
 * species per call on `direction`, so their employer arm is fenced at the
 * call site (`interest-tools.ts`) rather than by this declaration, and `match`
 * names a person on its candidate arm alone, which the arm guard closes to
 * every employer credential, bound or not.
 */
const EXPECTED_IF_BOUND = ["express_interest", "annotate_interest", "match"].sort();

// A service credential without a bound person can act only for a member of its own
// organization.
const EXPECTED_IF_BOUND_ELSE_MEMBER = [
  "reply_to_candidate",
  // The agreement record acts as the chat's employer-side member.
  "record_agreement",
  "request_material",
  // The proposal picker and the proposal itself act as a hiring-side member.
  "list_proposal_options",
  "propose_jobs",
  "list_matched_candidates",
  "pass_matched_candidate",
  "apply_job_brief_revision_proposal",
  "dismiss_job_brief_revision_proposal",
  "request_evaluation",
  "list_evaluation_requests",
  "get_evaluation_request",
  "cancel_evaluation_request",
  "save_evaluation_request_item",
  "get_evaluation_request_candidate",
  "request_evaluation_resume",
  // The evaluation rollup's optional VIEWER (a bound credential's own person stands in).
  "get_candidate_evaluation",
].sort();

describe("registry scope declarations", () => {
  it("covers all 144 tools, exactly", () => {
    // THIS name-set equality is the registry census's canon and the one
    // place its size is held: no integration suite pins the total or
    // re-lists the names. An addition or a removal reddens here and in
    // tool-surface.test.ts's two-way agreement of snapshots and registry.
    expect(productTools.map((tool) => tool.name).sort()).toEqual(
      Object.keys(EXPECTED_SCOPES).sort(),
    );
  });

  it("every tool declares the spec table's category, and the required scope derives as <category>:<kind>", () => {
    for (const tool of productTools) {
      const expected = EXPECTED_SCOPES[tool.name];
      expect(tool.scope, `${tool.name} scope`).toEqual(expected);
      const required: ApiScope = requiredScopeForTool(tool);
      expect(required, `${tool.name} required scope`).toBe(`${tool.scope}:${tool.kind}`);
    }
  });

  it("no analytics/staff tool is a write — their write verbs stay out of the vocabulary by construction", () => {
    const READ_ONLY_CATEGORIES = ["analytics", "staff"];
    for (const tool of productTools) {
      if (READ_ONLY_CATEGORIES.includes(tool.scope)) {
        expect(tool.kind, `${tool.name} must be a read`).toBe("read");
      }
    }
  });

  it("the disclosure category's write face is exactly changes to exclusions and disclosure settings", () => {
    // Comparing names in registration order catches substitutions that
    // would leave the number of disclosure writes unchanged.
    const disclosureWrites = productTools
      .filter((tool) => tool.kind === "write" && tool.scope === "disclosure")
      .map((tool) => tool.name);
    expect(disclosureWrites).toEqual(["add_refusal", "remove_refusal", "set_disclosure_policy"]);
  });
});

describe("registry realm declarations", () => {
  it("the three faces partition the registry, and every both names its entry rule", () => {
    const byRealm: Record<string, string[]> = { candidate: [], employer: [], both: [] };
    for (const tool of productTools) {
      (byRealm[tool.realm] as string[]).push(tool.name);
    }
    expect(byRealm.candidate?.sort()).toEqual(EXPECTED_CANDIDATE_REALM);
    expect(byRealm.employer?.sort()).toEqual(EXPECTED_EMPLOYER_REALM);
    // Keys of the rule table ARE the admitted set: a `"both"` with no rule and
    // a rule with no `"both"` both fail here.
    expect(byRealm.both?.sort()).toEqual(Object.keys(EXPECTED_BOTH).sort());
  });
});

describe("registry binding declarations", () => {
  it('binding: "required" covers exactly the tools that require a bound person', () => {
    const required = productTools
      .filter((tool) => tool.subject.binding === "required")
      .map((tool) => tool.name)
      .sort();
    expect(required).toEqual(EXPECTED_REQUIRED);
  });

  it('binding: "ifBound" is exactly the both-realm tools that name a person and admit an unbound key', () => {
    const ifBound = productTools
      .filter((tool) => tool.subject.binding === "ifBound")
      .map((tool) => tool.name)
      .sort();
    expect(ifBound).toEqual(EXPECTED_IF_BOUND);
    // The claim the list above rests on, derived rather than restated: NOT ONE
    // of them is `realm: "employer"`. An employer-realm tool with an
    // actor-parameter subject belongs in the roster-fenced bucket below, and
    // adding one here fails on this line instead of silently shipping a tool
    // whose unbound arm can name any person alive.
    for (const name of EXPECTED_IF_BOUND) {
      const tool = productTools.find((candidate) => candidate.name === name);
      expect(tool?.realm, `${name} realm`).toBe("both");
    }
  });

  it('binding: "ifBoundElseMember" is exactly the 17 employer-realm staff-actor tools', () => {
    const fenced = productTools
      .filter((tool) => tool.subject.binding === "ifBoundElseMember")
      .map((tool) => tool.name)
      .sort();
    expect(fenced).toEqual(EXPECTED_IF_BOUND_ELSE_MEMBER);
    // The mirror of the derivation above: the roster fence is stated by a
    // declaration, which is only sufficient while the subject's species is
    // fixed for the tool — i.e. while the tool serves ONE face.
    for (const name of EXPECTED_IF_BOUND_ELSE_MEMBER) {
      const tool = productTools.find((candidate) => candidate.name === name);
      expect(tool?.realm, `${name} realm`).toBe("employer");
    }
  });

  it("the four subject values PARTITION the registry, and every none names its entry rule", () => {
    // The subject axis has no absent state left: a new tool lands in
    // one of these four buckets or fails to compile. Keys of the rule table
    // ARE the admitted set, so a `"none"` with no rule and a rule with no
    // `"none"` both fail here — the `EXPECTED_BOTH` posture, one axis over.
    const byBinding: Record<string, string[]> = {
      required: [],
      ifBound: [],
      ifBoundElseMember: [],
      none: [],
    };
    for (const tool of productTools) {
      (byBinding[tool.subject.binding] as string[]).push(tool.name);
    }
    expect(byBinding.required?.sort()).toEqual(EXPECTED_REQUIRED);
    expect(byBinding.ifBound?.sort()).toEqual(EXPECTED_IF_BOUND);
    expect(byBinding.ifBoundElseMember?.sort()).toEqual(EXPECTED_IF_BOUND_ELSE_MEMBER);
    expect(byBinding.none?.sort()).toEqual(Object.keys(EXPECTED_NO_SUBJECT).sort());
    // 69 + 3 + 17 + 55 = 144 as literals, so a tool that moves between buckets
    // without the tables moving with it fails on the size too (the six job
    // webhook tools are the EE module's bundle).
    expect([
      byBinding.required?.length,
      byBinding.ifBound?.length,
      byBinding.ifBoundElseMember?.length,
      byBinding.none?.length,
    ]).toEqual([69, 3, 17, 55]);
    expect(69 + 3 + 17 + 55).toBe(productTools.length);
  });

  it('rule "T" is exactly the subject-less tools whose input names a person', () => {
    // Derived from the input shapes rather than restated, so the rule cannot
    // drift from the code: a "T" that loses its person field, or an "N" that
    // grows one, fails here. A tool that grows a person field which IS the
    // caller belongs in `required`/`ifBound`, and this failure is the prompt
    // to make that decision instead of inheriting `"none"`.
    const targetShaped = productTools
      .filter(
        (tool) =>
          tool.subject.binding === "none" &&
          Object.keys(tool.inputSchema).some(
            (key) => key === "personId" || key.endsWith("PersonId"),
          ),
      )
      .map((tool) => tool.name)
      .sort();
    const declaredT = Object.entries(EXPECTED_NO_SUBJECT)
      .filter(([, rule]) => rule === "T")
      .map(([name]) => name)
      .sort();
    expect(targetShaped).toEqual(declaredT);
  });

  it("NO_SUBJECT is the one value every subject-less tool declares", () => {
    // One grep point for the whole set, and it names no person field, so nothing
    // about a subject-less tool can silently start reading a person out of the input.
    for (const tool of productTools) {
      if (tool.subject.binding !== "none") continue;
      expect(tool.subject, `${tool.name} subject`).toBe(NO_SUBJECT);
      expect(tool.subject.field, `${tool.name} must name no person field`).toBeUndefined();
    }
  });

  it("every subject names the acting person's own input field", () => {
    // Field table from the tool inputs (actor axes only — never targets).
    const FIELD: Record<string, string> = Object.fromEntries([
      ...EXPECTED_REQUIRED.map((name) => [name, "personId"]),
      ...EXPECTED_IF_BOUND.map((name) => [name, "personId"]),
      ...EXPECTED_IF_BOUND_ELSE_MEMBER.map((name) => [name, "personId"]),
      ["express_interest", "actorPersonId"],
      ["annotate_interest", "actorPersonId"],
      ["list_proposal_options", "actorPersonId"],
      ["propose_jobs", "actorPersonId"],
      ["list_matched_candidates", "actorPersonId"],
      ["pass_matched_candidate", "actorPersonId"],
      ["apply_job_brief_revision_proposal", "actorPersonId"],
      ["dismiss_job_brief_revision_proposal", "actorPersonId"],
      ["reply_to_candidate", "senderPersonId"],
      ["record_agreement", "actorPersonId"],
      // The material ask's subject is the requesting employer-side actor.
      ["request_material", "requesterPersonId"],
      // Each tool's subject is its own actor axis, never a target.
      ["request_evaluation", "requesterPersonId"],
      ["get_evaluation_request", "viewerPersonId"],
      // The rollup's optional viewer: with `match`'s `personId`, one of the two
      // subject fields the tool's own schema lets a caller leave out.
      ["get_candidate_evaluation", "viewerPersonId"],
      ["cancel_evaluation_request", "actorPersonId"],
      ["save_evaluation_request_item", "actorPersonId"],
      ["get_evaluation_request_candidate", "viewerPersonId"],
      ["request_evaluation_resume", "actorPersonId"],
    ]);
    for (const tool of productTools) {
      if (tool.subject.binding === "none") continue;
      const subjectField = FIELD[tool.name];
      expect(subjectField, `${tool.name} must have a declared subject field`).toBeDefined();
      // Every actor axis in the registry is named `personId` or `<role>PersonId`,
      // and the rule-"T" derivation above leans on that convention to tell a
      // subject-bearing input from a subject-less one. Pin it here so a new
      // actor field named otherwise breaks the suite instead of quietly
      // inheriting `"none"`.
      expect(subjectField, `${tool.name} subject field naming`).toMatch(/^personId$|PersonId$/);
      expect(tool.subject.field, `${tool.name} subject field`).toBe(subjectField);
      expect(Object.keys(tool.inputSchema), `${tool.name} input fields`).toContain(subjectField);
    }
  });

  it("every subject tool runs for the bound person when the call leaves the person out", async () => {
    // Each tool goes through the real registration wrapper, with a recording
    // handler in place of its own and without its refine step and its
    // published-job resolver, which read fields this call does not carry. The
    // server is a stand-in that keeps what the wrapper registers, so the call
    // reaches the wrapper without the other fields a real call would need.
    const BOUND = "12345678-1234-4123-8123-123456789012";
    const base = {
      db: {} as Database,
      viewer: {
        organizationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        viewerToken: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      },
    };
    type Registered = {
      config: { inputSchema: z.ZodRawShape };
      call: (args: Record<string, unknown>) => Promise<{ isError?: boolean }>;
    };
    const walked: string[] = [];
    for (const tool of productTools) {
      if (tool.subject.binding === "none") continue;
      const { field } = tool.subject;
      const received: Record<string, unknown>[] = [];
      const ctx: ToolContext = {
        ...base,
        credential: {
          scopes: ["*"],
          personId: BOUND,
          // `match` fills the person on the candidate face only, so a tool
          // that serves both faces is walked on that one.
          realm: toolServesRealm(tool, "candidate") ? "candidate" : "employer",
        },
      };
      const registered: Registered[] = [];
      const standIn = {
        registerTool: (_name: string, config: Registered["config"], call: Registered["call"]) =>
          registered.push({ config, call }),
      } as unknown as McpServer;
      const { refineInput: _refine, ...declared } = tool as AnyToolDefinition & {
        publishedJob?: unknown;
      };
      registerProductTool(
        standIn,
        {
          ...declared,
          publishedJob: undefined,
          outputSchema: {},
          handler: async (input) => {
            received.push(input);
            return {};
          },
        } as AnyToolDefinition,
        ctx,
      );
      const [{ config, call }] = registered as [Registered];
      // What a client is shown lets the person be left out…
      expect(
        z.safeParse(z.object({ [field]: config.inputSchema[field] as z.ZodType }), {}).success,
        `${tool.name} lists ${field} as optional`,
      ).toBe(true);
      // …and the call that does so runs for the bound person.
      const result = await call({});
      expect(result.isError, `${tool.name} answer`).toBeFalsy();
      expect(received, `${tool.name} handler input`).toEqual([{ [field]: BOUND }]);
      walked.push(tool.name);
    }
    expect(walked).toHaveLength(69 + 3 + 17);
  });
});

describe("registry seat declarations", () => {
  it("evaluatorSeat is exactly the six tools the evaluator seat works with: the request's four and the two on one of its candidates", () => {
    // Every other tool is closed to an employer credential bound to an
    // evaluator (ADR-0105). Opening one is a decision about what that seat may
    // do, made here by name — `request_evaluation` is the hiring team's.
    const open = productTools.filter((tool) => tool.evaluatorSeat !== undefined);
    expect(open.map((tool) => tool.name).sort()).toEqual([
      "cancel_evaluation_request",
      "get_evaluation_request",
      "get_evaluation_request_candidate",
      "list_evaluation_requests",
      "request_evaluation_resume",
      "save_evaluation_request_item",
    ]);
    // One spelling of "open", and the seat exists on the employer face only.
    for (const tool of open) {
      expect(tool.evaluatorSeat, tool.name).toBe(true);
      expect(tool.realm, tool.name).toBe("employer");
    }
  });
});
