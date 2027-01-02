import { futureSlotStart } from "@matchwire/db/testing/dates";
import type { JobPosting } from "@matchwire/schema";

/**
 * Every tool an employer credential can call, placed in exactly one class of
 * the staff-side confidentiality axis (ADR-0149). The census
 * (`staff-entrance-classification.test.ts`) holds this table's key set
 * identical to the registry's employer-realm population, so a new tool cannot
 * ship unclassified; what is asserted of a tool follows from its class.
 */

/** Input keys that carry a job, or a record that hangs off one. */
export const JOB_REFERENCE_KEYS = [
  "jobId",
  "jobIds",
  "candidacyId",
  "slotId",
  "threadId",
  "agreementId",
  "proposalId",
  "requestId",
  "conditionId",
  "rowId",
  "itemIds",
] as const;

/** Input keys that carry a person — never a job's record. */
export const PERSON_KEYS = [
  "personId",
  "personIds",
  "personToken",
  "personTokens",
  "actorPersonId",
  "viewerPersonId",
  "requesterPersonId",
  "senderPersonId",
  "evaluatorPersonId",
  "assigneePersonId",
] as const;

/** Id-shaped input keys that are neither: a talent pool is the organization's, whatever job anchors it. */
export const AXIS_FREE_ID_KEYS = ["poolId"] as const;

/**
 * The references one call names: the records of one shape of the world, or
 * ids nothing holds. A shape that has no record of a kind names an id
 * nothing holds there.
 */
export interface WalkRefs {
  jobId: string;
  candidacyId: string;
  slotId: string;
  threadId: string;
  agreementId: string;
}

/** What a row builds its input from. */
export interface WalkScene {
  refs: WalkRefs;
  /** The staff member the caller acts as. */
  actorPersonId: string;
  candidate: { personId: string; personToken: string };
  /** A person interested in the job whom the company has not answered. */
  suitor: { personId: string; personToken: string };
  evaluatorPersonId: string;
  /** The evaluation request filed on the job, or an id nothing holds. */
  requestId: string;
  /** A publishable posting to revise the job with. */
  revisedPosting: JobPosting;
  /** An id no row holds — for a record under the job that the world does not seed. */
  absentId: string;
}

type Input = Record<string, unknown>;

export type StaffEntrance =
  /** Takes a job, or a record hanging off one: walked with a confidential job's references and with absent ones. */
  | {
      kind: "reference";
      inputs: (scene: WalkScene) => Input[];
      setRead?: (scene: WalkScene) => Input;
    }
  /** A list or aggregate over the organization's jobs and their records. */
  | { kind: "set_read"; input: (scene: WalkScene) => Input }
  /** Holds no job: `input` is present on reads, which the walk still scans. */
  | { kind: "no_job_axis"; input?: (scene: WalkScene) => Input }
  /** The public market: `published_at` is its only visibility fact, whoever asks. */
  | { kind: "market" }
  /**
   * An evaluation request is the act of disclosure itself: its own rule —
   * the requester, the evaluator and admins — decides who reaches it. Walked
   * with the job's request and with an absent one, as a staff member that
   * rule leaves out; `party` is the one of the request's own people the row
   * answers.
   */
  | {
      kind: "explicit_invitation";
      party: "requester" | "evaluator";
      input: (scene: WalkScene) => Input;
    };

const reference = (...inputs: ((scene: WalkScene) => Input)[]): StaffEntrance => ({
  kind: "reference",
  inputs: (scene) => inputs.map((input) => input(scene)),
});
const setRead = (input: (scene: WalkScene) => Input = () => ({})): StaffEntrance => ({
  kind: "set_read",
  input,
});
const noJobAxisRead = (input: (scene: WalkScene) => Input = () => ({})): StaffEntrance => ({
  kind: "no_job_axis",
  input,
});
const NO_JOB_AXIS_WRITE: StaffEntrance = { kind: "no_job_axis" };
const MARKET: StaffEntrance = { kind: "market" };
const byRequest = (
  party: "requester" | "evaluator",
  input: (scene: WalkScene) => Input,
): StaffEntrance => ({ kind: "explicit_invitation", party, input });

const byJob = (extra: (scene: WalkScene) => Input = () => ({})) =>
  reference((scene) => ({ jobId: scene.refs.jobId, ...extra(scene) }));
const byCandidacy = (extra: (scene: WalkScene) => Input = () => ({})) =>
  reference((scene) => ({ candidacyId: scene.refs.candidacyId, ...extra(scene) }));
const bySlot = (extra: Input = {}) =>
  reference(
    (scene) => ({ slotId: scene.refs.slotId, ...extra }),
    (scene) => ({ candidacyId: scene.refs.candidacyId, slotId: scene.refs.slotId, ...extra }),
  );
const byJobs = reference((scene) => ({ jobIds: [scene.refs.jobId] }));

/**
 * The instants the rows carry, decided once: a row asked twice builds the
 * same input, whatever the clock read in between.
 */
const ORIGINAL_PUBLISHED_AT = "2026-09-01T00:00:00Z";
const SLOT_START = futureSlotStart(40).toISOString();
const VALID_THROUGH = futureSlotStart(60).toISOString();

export const STAFF_ENTRANCES: Record<string, StaffEntrance> = {
  // Search and matching.
  search: MARKET,
  search_job_postings: MARKET,
  search_occupations: noJobAxisRead(() => ({ query: "SRE" })),
  match: byJob(),

  // Postings.
  get_job_posting: byJob(),
  list_job_postings: setRead(),
  create_job_posting: NO_JOB_AXIS_WRITE,
  update_job_posting: byJob((scene) => ({ posting: scene.revisedPosting, expectedVersion: 1 })),
  publish_job_posting: byJob(() => ({ expectedVersion: 1 })),
  unpublish_job_posting: byJob(() => ({ expectedVersion: 1 })),
  get_job_external_publication: byJob(),
  grant_job_external_publication: byJob(() => ({
    expectedPermissionVersion: 0,
    expectedPostingVersion: 1,
    originalPublishedAt: ORIGINAL_PUBLISHED_AT,
    validThrough: VALID_THROUGH,
  })),
  withdraw_job_external_publication: byJob(() => ({ expectedPermissionVersion: 0 })),
  get_job_people: byJob(),

  // Briefs.
  get_job_brief: byJob(),
  save_job_brief: byJob(() => ({
    brief: { meetCriteria: "Prioritize practical design experience" },
  })),
  get_job_brief_revision_proposal: byJob(),
  apply_job_brief_revision_proposal: byJob((scene) => ({
    actorPersonId: scene.actorPersonId,
    proposalId: scene.absentId,
    itemIds: ["1"],
  })),
  dismiss_job_brief_revision_proposal: byJob((scene) => ({
    actorPersonId: scene.actorPersonId,
    proposalId: scene.absentId,
  })),
  get_org_brief_defaults: noJobAxisRead(),
  save_org_brief_defaults: NO_JOB_AXIS_WRITE,
  get_job_brief_org_defaults: byJob(),
  adopt_org_brief_defaults: byJob(() => ({ toVersion: 1 })),
  save_job_brief_org_override: byJob((scene) => ({
    rowId: scene.absentId,
    override: { mode: "suppress" },
  })),

  // The job's private conditions.
  get_job_conditions: byJob(),
  add_job_conditions: byJob(() => ({ input: "Full remote work available" })),
  delete_job_condition: byJob((scene) => ({ conditionId: scene.absentId })),
  set_job_condition_enabled: byJob((scene) => ({ conditionId: scene.absentId, enabled: false })),

  // The company.
  get_company_profile: noJobAxisRead(),
  save_company_profile: NO_JOB_AXIS_WRITE,

  // Interest and proposals.
  express_interest: byJob((scene) => ({
    actorPersonId: scene.actorPersonId,
    direction: "job_to_person",
    personToken: scene.suitor.personToken,
    kind: "declined",
  })),
  annotate_interest: byJob((scene) => ({
    actorPersonId: scene.actorPersonId,
    direction: "job_to_person",
    personToken: scene.candidate.personToken,
    kind: "saved",
  })),
  list_job_interests: byJob(),
  list_proposal_options: {
    kind: "reference",
    inputs: (scene) => [{ actorPersonId: scene.actorPersonId, threadId: scene.refs.threadId }],
    setRead: (scene) => ({
      actorPersonId: scene.actorPersonId,
      personToken: scene.candidate.personToken,
    }),
  },
  propose_jobs: reference(
    (scene) => ({
      actorPersonId: scene.actorPersonId,
      personToken: scene.candidate.personToken,
      jobIds: [scene.refs.jobId],
    }),
    (scene) => ({ actorPersonId: scene.actorPersonId, threadId: scene.refs.threadId, terms: true }),
  ),
  list_matched_candidates: byJob((scene) => ({ actorPersonId: scene.actorPersonId })),
  pass_matched_candidate: byJob((scene) => ({
    actorPersonId: scene.actorPersonId,
    personToken: scene.suitor.personToken,
  })),

  // The company's chats.
  record_agreement: reference((scene) => ({
    actorPersonId: scene.actorPersonId,
    threadId: scene.refs.threadId,
  })),
  propose_conversation_interview_slot: reference(
    (scene) => ({
      jobId: scene.refs.jobId,
      personId: scene.candidate.personId,
      startsAt: SLOT_START,
    }),
    (scene) => ({
      agreementId: scene.refs.agreementId,
      personId: scene.candidate.personId,
      startsAt: SLOT_START,
    }),
  ),
  list_employer_threads: setRead(),
  get_employer_thread: reference((scene) => ({ threadId: scene.refs.threadId })),
  reply_to_candidate: reference((scene) => ({
    senderPersonId: scene.actorPersonId,
    threadId: scene.refs.threadId,
    body: "Thank you for reaching out.",
  })),
  save_thread_workstate: reference((scene) => ({
    threadId: scene.refs.threadId,
    status: "in_progress",
  })),
  request_material: reference(
    (scene) => ({
      requesterPersonId: scene.actorPersonId,
      candidacyId: scene.refs.candidacyId,
      kind: "resume",
    }),
    (scene) => ({
      requesterPersonId: scene.actorPersonId,
      threadId: scene.refs.threadId,
      kind: "resume",
    }),
  ),

  // The pipeline.
  list_job_pipelines: setRead(),
  list_pipeline_candidacies: byJob(),
  get_pipeline_candidacy: byCandidacy(),
  transition_candidacy: reference(
    (scene) => ({ candidacyId: scene.refs.candidacyId, to: "screening_passed" }),
    (scene) => ({ agreementId: scene.refs.agreementId, to: "declined" }),
    (scene) => ({
      jobId: scene.refs.jobId,
      personId: scene.candidate.personId,
      to: "declined",
    }),
  ),
  convert_candidacy: byCandidacy(),
  propose_interview_slot: byCandidacy(() => ({ startsAt: SLOT_START })),
  confirm_interview_slot: bySlot(),
  cancel_interview_slot: bySlot(),
  record_interview_verdict: reference((scene) => ({
    candidacyId: scene.refs.candidacyId,
    slotId: scene.refs.slotId,
    verdict: "passed",
  })),
  transition_requisition: byJob(() => ({ to: "on_hold" })),

  // Analytics.
  get_employer_activity_summary: setRead(),
  list_job_funnel_summaries: setRead(),
  get_employer_report_market: byJobs,
  get_employer_report_flow: byJobs,
  get_employer_report_trend: byJobs,
  get_employer_report_events: byJobs,

  // Talent pools.
  list_talent_pools: setRead(),
  list_talent_pool_members: noJobAxisRead((scene) => ({ poolId: scene.absentId })),
  add_talent_pool_member: NO_JOB_AXIS_WRITE,
  remove_talent_pool_member: NO_JOB_AXIS_WRITE,

  // Evaluations.
  get_candidate_evaluation: setRead((scene) => ({
    personId: scene.candidate.personId,
    viewerPersonId: scene.actorPersonId,
  })),
  save_candidate_evaluation: NO_JOB_AXIS_WRITE,
  request_evaluation: byJob((scene) => ({
    requesterPersonId: scene.actorPersonId,
    evaluatorPersonId: scene.evaluatorPersonId,
    personIds: [scene.candidate.personId],
  })),
  list_evaluation_requests: setRead((scene) => ({
    direction: "sent",
    personId: scene.actorPersonId,
  })),
  get_evaluation_request: byRequest("evaluator", (scene) => ({
    requestId: scene.requestId,
    viewerPersonId: scene.actorPersonId,
  })),
  cancel_evaluation_request: byRequest("requester", (scene) => ({
    requestId: scene.requestId,
    actorPersonId: scene.actorPersonId,
  })),
  save_evaluation_request_item: byRequest("evaluator", (scene) => ({
    requestId: scene.requestId,
    personId: scene.candidate.personId,
    actorPersonId: scene.actorPersonId,
    grade: "A",
  })),
  get_evaluation_request_candidate: byRequest("evaluator", (scene) => ({
    requestId: scene.requestId,
    personId: scene.candidate.personId,
    viewerPersonId: scene.actorPersonId,
  })),
  // The résumé ask rides the request: its evaluator files it on a job only
  // its assignees see, and whoever the request's rule leaves out is answered
  // as on a request nothing holds. An admin who only reads the request is
  // refused the same way — the tool's own test holds that row.
  request_evaluation_resume: byRequest("evaluator", (scene) => ({
    requestId: scene.requestId,
    personId: scene.candidate.personId,
    actorPersonId: scene.actorPersonId,
  })),

  // Notifications: the delivery log names records by reference, and a row is
  // its record's — read by whoever reads the record.
  list_notification_deliveries: setRead(),
};

/**
 * The seat walk's inputs (ADR-0105) for the rows the table above cannot give
 * it: a class that carries no input of its own (the market, the writes that
 * hold no job), and `list_talent_pool_members`, whose input there names a
 * record nothing holds. `list_notification_deliveries` repeats its input there.
 * An input here that names an acting person names the caller, so the persona
 * check passes and the answer is the seat check's or the handler's. `poolId`
 * is the walk's own pool. `seatWalkInputs` reads this table first and the one
 * above second; a tool with an input in neither fails the walk.
 */
export const SEAT_WALK_INPUTS: Record<string, (scene: WalkScene & { poolId: string }) => Input> = {
  search: () => ({ query: "SRE" }),
  search_job_postings: () => ({ query: "backend" }),
  create_job_posting: (scene) => ({ posting: scene.revisedPosting }),
  save_org_brief_defaults: () => ({ rows: [] }),
  save_company_profile: () => ({ intro: "Our product changes recruiting." }),
  list_talent_pool_members: (scene) => ({ poolId: scene.poolId }),
  add_talent_pool_member: (scene) => ({
    poolId: scene.poolId,
    personId: scene.candidate.personId,
  }),
  remove_talent_pool_member: (scene) => ({
    poolId: scene.poolId,
    personId: scene.candidate.personId,
  }),
  save_candidate_evaluation: (scene) => ({
    personId: scene.candidate.personId,
    grade: "S",
    note: "The design discussion was specific.",
  }),
  list_notification_deliveries: () => ({}),
};

/** Every input the seat walk calls `name` with: {@link SEAT_WALK_INPUTS}, else the row's own. */
export function seatWalkInputs(name: string, scene: WalkScene & { poolId: string }): Input[] {
  const own = SEAT_WALK_INPUTS[name];
  if (own !== undefined) return [own(scene)];
  const entrance = STAFF_ENTRANCES[name];
  if (entrance === undefined) return [];
  if (entrance.kind === "reference") {
    const inputs = entrance.inputs(scene);
    if (entrance.setRead) inputs.push(entrance.setRead(scene));
    return inputs;
  }
  if (entrance.kind === "set_read" || entrance.kind === "explicit_invitation") {
    return [entrance.input(scene)];
  }
  if (entrance.kind === "no_job_axis" && entrance.input !== undefined) {
    return [entrance.input(scene)];
  }
  return [];
}

/**
 * Rows whose input the world cannot make tell a visible job from a missing
 * one, or whose answer names no record to anyone: the comparison the walk
 * runs for an unseeing caller proves nothing there, so each names the test
 * that holds the row instead.
 */
export const STAFF_ENTRANCE_BLIND_ROWS: Record<string, { why: string; heldBy: string }> = {
  match: {
    why: "the world holds no matching index, so a visible job and a missing one both rank nobody",
    heldBy: "packages/mcp/src/job-search-tools.integration.test.ts",
  },
  get_employer_activity_summary: {
    why: "an aggregate of counts: it names no record to anyone",
    heldBy: "packages/db/src/analytics.integration.test.ts",
  },
  list_talent_pools: {
    why: "the world anchors no pool on the job",
    heldBy: "packages/mcp/src/talent-pool-tools.integration.test.ts",
  },
  get_candidate_evaluation: {
    why: "the world saves no evaluation on the job's request, so nobody reads a job-anchored row",
    heldBy: "packages/mcp/src/talent-pool-tools.integration.test.ts",
  },
};

/**
 * Rows that answer a chat or a seat on agreed terms to everyone as they
 * answer references nothing holds: the pair of a caller the seat exists for
 * proves nothing there, so each names the test that holds the row instead.
 */
export const AGREED_TERMS_BLIND_ROWS: Record<string, { why: string; heldBy: string }> = {
  request_material: {
    why: "a material ask is filed on a job: a chat or a seat on agreed terms is not found for anyone",
    heldBy: "packages/mcp/src/agreement-seat-tools.integration.test.ts",
  },
};
