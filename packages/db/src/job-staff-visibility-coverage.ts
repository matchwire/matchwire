import type { SourceFile } from "./choke-write-coverage";

/**
 * Use `jobStaffVisibilitySql` for both records and counts so a hidden job cannot leak
 * through totals. Classify every module in the sweep exactly once. A module relying
 * solely on checked posting readers belongs in `JOB_AXIS_ABSENT` unless it holds its
 * own job reference. Detection can contradict an absence claim but cannot decide which
 * modules need classification. Record known gaps explicitly so a required policy cannot
 * be mistaken for verified coverage (ADR-0149).
 */
export const JOB_STAFF_VISIBILITY_POSTURES = [
  /**
   * Serves staff work surfaces (lists, queues, counts, aggregates) — MUST
   * compose `jobStaffVisibilitySql` choke-internally on those reads (no
   * caller opt-out), so sets and their counts agree by construction.
   */
  "staff_gated",
  /**
   * Candidate-facing reads: `published_at` is the market's ONLY visibility
   * axis — a published assignee-only job behaves exactly
   * like any published job here, and this axis must never leak in.
   */
  "candidate_side",
  /**
   * Matching / reindex / usage-capture internals and maintenance sweeps:
   * assignments and staff visibility never enter the engine, shrink
   * capture-derived counts or decide what a sweep may delete (the job-staff
   * module's standing declaration, kept).
   */
  "engine_internal",
  /**
   * jobId-keyed reads that run ONLY behind an entrance that already composed
   * the predicate (room loaders, `requireVisibleJobPosting`) — the key
   * arrives pre-gated, so the read itself stays org-scoped.
   */
  "room_scoped",
  /**
   * Machine channels and pure adapters (webhook thin events, row-to-event
   * folds): ids/refs only, sent to an audience a fire point already
   * narrowed or handed to a module that carries the viewer axis; content
   * resolves through gated reads on the consumer side. A read that hands such rows to a staff
   * caller is not this — the
   * delivery ledger's read is `staff_gated`.
   */
  "machine_thin",
  /**
   * The evaluation-request exception: an evaluator structurally cannot be an
   * assignee (`not_full_staff`), so the request itself is the explicit act
   * of disclosure — the invited person's OWN rows resolve the job title,
   * nothing else.
   */
  "explicit_invitation",
  /**
   * The module holds a job REF (a `jobId` parameter, a thread's subject) but
   * composes NO job read of its own: every staff-facing set it produces is
   * produced for it by a NAMED module that carries its own row here. The
   * claim is machine-checked, not prose — see {@link JobStaffVisibilityEntry.delegatesTo}.
   */
  "delegated_axis",
] as const;

export type JobStaffVisibilityPosture = (typeof JOB_STAFF_VISIBILITY_POSTURES)[number];

/**
 * The postures that actually CLOSE the axis. A `delegated_axis` module may
 * only delegate to a module with one of these: delegating to
 * `candidate_side` or `engine_internal` would be a category error (those
 * declare the axis does not apply, not that it is gated), and delegating to
 * another `delegated_axis` module would let a cycle of modules each point at
 * the next while nobody gates anything.
 */
export const JOB_AXIS_GATING_POSTURES = ["staff_gated", "room_scoped"] as const;

/**
 * A measured, tracked failure to meet the row's REQUIRED posture. The posture
 * stays the requirement; this records that today's implementation does not
 * reach it, so the ledger can never be read as claiming coverage it lacks.
 * The sweep pins the gap set by IDENTITY — adding a second gap quietly and
 * deleting one without fixing it are both red.
 */
interface JobStaffVisibilityKnownGap {
  /** The issue that closes it. `#<n>`, enforced by the sweep. */
  issue: string;
  /** What specifically fails to meet the posture. */
  what: string;
}

export interface JobStaffVisibilityEntry {
  posture: JobStaffVisibilityPosture;
  /** Why this posture — including any per-function nuance inside the module. */
  rationale: string;
  /**
   * Required on (and only on) `delegated_axis`: the ledger keys that produce
   * this module's staff-facing sets. Each must resolve to a row here whose
   * posture is a {@link JOB_AXIS_GATING_POSTURES} member AND which carries no
   * {@link JobStaffVisibilityEntry.knownGap} — delegating to a module known
   * NOT to meet its posture would launder the gap through the delegation.
   */
  delegatesTo?: readonly string[];
  /** Set when the module does not meet its posture today. */
  knownGap?: JobStaffVisibilityKnownGap;
}

/**
 * The exhaustive classification, keyed by `packages/db/src`-relative module
 * filename. Adding a `jobs` reader without a row here fails the sweep;
 * removing a reader leaves a stale row the sweep also fails.
 */
export const JOB_STAFF_VISIBILITY_COVERAGE: Record<string, JobStaffVisibilityEntry> = {
  "job-external-publication-read.ts": {
    posture: "staff_gated",
    rationale:
      "Permission facts compose the existing staff predicate and organization inside one SELECT.",
  },
  "job-public-publication.ts": {
    posture: "candidate_side",
    rationale:
      "The ONE anonymous read of a job's public face (ADR-0082): no viewer axis exists — published_at is the market's only visibility fact, and the external permission, the deadline and the schema readiness are ADDITIONAL OFF switches on top of it, never a staff axis. assignee_only must never enter: a confidential job the employer published, permitted and completed IS public.",
  },
  "job-publication-outbox.ts": {
    posture: "candidate_side",
    rationale:
      "The publication outbox is an anonymous-side ledger (ADR-0234): it holds a job REF and reads the ONE anonymous judgement (`getPublicJobFace`, itself candidate_side) inside a choke's transaction; it composes no staff-facing set and never reads `jobs` — ids, versions and instants only, and the readers are the delivery adapters.",
  },
  "job-publication-delivery.ts": {
    posture: "machine_thin",
    rationale:
      "The delivery receipts are a machine ledger (ADR-0251): a destination name, a job REF, a version, vocabulary words and instants. The module reads the outbox's newest version per job and its own rows, never `jobs`, and composes no staff-facing set; nothing in the product reads it.",
  },
  "job-external-publication.ts": {
    posture: "staff_gated",
    rationale:
      "grant/withdraw lock the organization's jobs row through the staff predicate and re-read it after the wait; an invisible job is job_not_found.",
  },
  "job-posting.ts": {
    posture: "staff_gated",
    rationale:
      "THE posting choke (ADR-0082): reads take the required viewer and compose the predicate on the staff side; write prologues compose it into the row lock. MCP and web faces inherit through it.",
  },
  "job-board.ts": {
    posture: "staff_gated",
    rationale: "Ledger / switcher / board — the staff three-face read model and its counts.",
  },
  "decision-queue.ts": {
    posture: "staff_gated",
    rationale:
      "The queue and badge count check job visibility for the person assigned to a reply. Owner routing already follows job assignments. The detail read lays jobRefVisibilitySql on its schedule, advance and reply arms; on its evaluate arm the request's seat existing for the viewer (seatRecordVisibleSql — a job they can see, or a seat on the agreed terms that is theirs) is one of the doors beside the request's own parties (its evaluator, its requester, an admin — the request ledger's read rule), so a member the seat does not exist for reads no request filed on it. The decision log's four arms lay the same seatRecordVisibleSql on each record's own seat pair, in the arm's WHERE ahead of the keyset and the count. The reply arm's assignee leg, the reply detail and threadAssigneesByThread read the thread's job through threadVisibilityJobSql — the topic's job, or the job an agreed-terms chat last had as a topic — so no second spelling of that CASE lives here. The forward set a chat line's notification is addressed by (threadStaffAddressees) takes the period the line was written in and puts the same recipient gate (jobRefRecipientSql, through threadAssigneesByThread) to that period's job, then that job's owners, then the recorder of terms no job came before; for a line of the chat's last period that is the reply arm's own answer. The recipient helpers other modules delegate to (threadAssigneesByThread composes jobRefRecipientSql; staffAddresseesByJob's owner rows join job_staff_assignments) are gated on the same footing. The reply arm's third leg (threadRoutingRecorderSql — the full-staff recorder of the agreement a never-had-a-job chat is about) reads agreements and org_memberships only: it fires only where the chat has no job at all, so there is no job ref to put the predicate to, and its addressee is an organization-membership read, not a job assignee. openDecisionExistsForPerson takes the required viewer and its reply arm ANDs threadJobVisibleSql into the routing slot, so the person-scoped decision_pending supply rides the same axis as the page/count arms. Every reply arm that answers one staff member also takes that member as its reader: the message waiting for a reply must have been written in a period they read (threadInstantReadableSql over staffThreadPeriodsSql), so a chat's earlier period on a job they cannot see supplies them no decision and no preview. The per-job faces (the room's list and count, the board's aggregate) answer whoever opened the job and route to nobody, so they state that audience instead (JOB_FACES): a message written while the chat was on ANOTHER assignee-only job is not counted to the job the chat turned to (threadInstantOnCurrentJobSql). replyArmCore takes the audience as a required argument, so no arm reads a waiting message without saying whose answer it is.",
  },
  "employer-inbox.ts": {
    posture: "staff_gated",
    rationale:
      "Every organization-scoped read over threads composes one of two private scope helpers, each carrying the organization clause and its gate together, so no read can hold the scope without the gate. The reads that ACT on a chat — the thread detail a write checks first (getEmployerThread) and the assigned-to-you membership probe — put the predicate to the job threadVisibilityJobSql names: the topic's job, or, on a chat whose topic is the agreed terms (ADR-0229), the job the chat last had as a topic. The reads that SHOW a chat — the list, the per-status counts and the record read (readEmployerThreadRecord) — put it to every period of the chat (staffThreadPeriodsSql): a chat is returned when the viewer reads at least one period, and its messages, topics, counts, excerpt, order and dated rows (proposals, proposal requests, the agreement line) are the ones of the periods they read. The agreement line is the newest of the pair's records that exists for the viewer (agreements.ts' latestAgreementForPair, handed the viewer by both detail reads): a record of the chat being read by its period, a record made in another chat of the pair by its seat's rule. A viewer who reads earlier periods only is served a fixed row — closed, unassigned, no open request — and the acting reads answer them as for a thread that does not exist.",
  },
  "interests.ts": {
    posture: "staff_gated",
    rationale:
      "The staff faces (job interest panel, the room's formed-pair job picker, the chat's proposal rows, the proposal picker and its terms row, the proposal write) compose the predicate; the proposal's premise is one of them — proposalPremiseJobIds (and formedPairJobIds, the formed pairs alone, which the room's job picker reads) takes the staff viewer as a required argument and keeps only the formed pairs and standing proposals on jobs that viewer can see, so every reader of the premise states whose it is. The terms row and the proposal ledger's terms row read the pair's agreement records through the agreement seat's own rule (seat-staff.ts latestAgreementSeatByPerson — the newest record whose seat exists for the staff viewer, its chat named only to a reader of it), never restating it here. The candidate-lens reads in this module, the person's folded pair list (listPersonInterests) among them, are the person's own rows on the market axis and stay untouched.",
  },
  "proposal-requests.ts": {
    posture: "staff_gated",
    rationale:
      "The open-request predicate (openProposalRequestSql) takes the reader as a required argument, and a staff reader comes with their cut of the chat's periods (staffThreadPeriodsSql): a request counts when it was written in a period that reader reads (the period test the request lines are read by), and what answers it is a proposal row of that reader's page — a job row with no job that reader cannot see at its ref, or a terms row, written in a period they read (interests.ts pairProposalRowTestsSql, the tests the chat's proposal rows are listed by, composed by both). So the inbox row's and the room's open-request mark are folded from the rows of their reader's page and move on nothing else. The request lines (listProposalRequests) take the reader as a required argument too, and a staff reader comes with their period test and the proposal rows their page lists (interests.ts listPairProposalsSince as that reader): the lines are folded over those rows by one function (foldProposalRequestLines) that both staff readings of a chat pass through — the first request of the page, and each later one with a proposal row of the page between it and the request before it. The candidate's side — the writer's already_requested gate and the person's own room — reads every request and every proposal the company wrote to them. The request row itself holds no job ref, and its created_at — the stamp its period is read by — is the instant the pair's lock returns (pair-lock.ts), so a request that queued behind a turn of the chat is a line of the topic turned to; its staff recipients are drawn from decision-queue.ts's threadStaffAddressees over the period the request was written in (thread-topics.ts threadLinePeriod, on the request's own stamp), the job its notification names is that period's, and proposal_requested reaches the ones whose own page lists the request as a line, read through the same fold. The delivery log's read asks the same question in SQL (proposalRequestNoticeOnPageSql, composed by notifications.ts deliveryReadableSql): the request a notification's key names is a line of the staff reader's page — written in a period they read, and the first such request or one with a proposal row of that page (pairProposalRowTestsSql) between it and the request before it.",
  },
  "interest-events.ts": {
    posture: "machine_thin",
    rationale:
      "The adapter converts an interest row to an event without querying jobs or importing readers. The caller has already checked staff access or selected the candidate's own rows. Only the job_id passes through, with no posting content, staff list or count.",
  },
  "thread-topics.ts": {
    posture: "machine_thin",
    rationale:
      "A pure fold of a chat's topic rows into the inbox view (job topics and, since ADR-0229, agreement topics): it composes no read of its own — the rows and the job facets arrive from the inbox builders, which carry the viewer axis — and the jobId a job-topic view carries (read back by topicJobId for the rooms' job-keyed lines) is the topic row's ref passed through unchanged, an id only, never posting content. It also holds the one cut of a chat's topic periods (threadTopicPeriodsSql and its two companions) as SQL fragments: they name job refs but return nothing to a viewer by themselves — the job board and the report join them under their own visible job set, and the visibility seam (staffThreadPeriodsSql) marks each period readable or not for one staff viewer — so no staff-facing set or count derives here. The cut's companion that names each period's job (threadPeriodJobsSql) is composed by that seam and by threadLinePeriod, which answers one question for a fire point — which period a committed line of a chat was written in, and that period's job — and returns it to the publisher, never to a viewer: the publisher puts the job to the recipient gates of decision-queue.ts and hands it over as the event's job.",
  },
  "candidate-agent-execute.ts": {
    posture: "candidate_side",
    rationale:
      "The agent reads the candidate's own proposed slots through candidate-decisions.ts. It reads no job and records the job and organization IDs only to identify the move and tenant.",
  },
  "candidate-job-assessments.ts": {
    posture: "candidate_side",
    rationale:
      "Both queries join the job only for its organization ID. This completes the unique (organization, job, person) key because the candidate supplies no organization. The assessment query returns only IDs to order the candidate's own reads. Staff visibility cannot narrow those reads and staff receive no list or count.",
  },
  "standing-delegations.ts": {
    posture: "candidate_side",
    rationale:
      "The delegation gate's side-job lens peeks ONE posting attribute for the person's own delegated move (ADR-0165); staff visibility never enters the gate, and publication is the executing choke's own precondition.",
  },
  "employer-report.ts": {
    posture: "staff_gated",
    rationale: "Per-job reports calculate organization totals using only jobs the viewer can see.",
  },
  "analytics.ts": {
    posture: "staff_gated",
    rationale:
      "Staff read the activity summary and funnel. The summary lays the reference gate on every job-carrying source and, on the sources that carry a seat (selection records, their history, outcomes), seatRecordVisibleSql — so what is counted of a seat on the agreed terms is counted only for a reader the seat exists for.",
  },
  "pipeline.ts": {
    posture: "staff_gated",
    rationale:
      "Pipeline summaries and a job's candidacy board are staff list faces, and the keyed candidacy detail is the read every staff slot and candidacy entrance resolves through — all three compose the predicate themselves, so no entrance has to remember to. A record on an agreed-terms seat names no job: the keyed detail reads it through the seat's own rule (seat-staff.ts readAgreementSeatAs — the readers of the agreement's chat, and the seat's staff), answers the same null for anyone else, and names the seat's chat only to a viewer who can read it. The ended-candidacy history and the seat writes run behind gated entrances but share the module.",
  },
  "talent-pools.ts": {
    posture: "staff_gated",
    rationale:
      "Job-anchored pool rows surface the anchor's title on staff lists; the anchor's existence check on save composes too. Both the count and each member’s contacted flag use candidateThreadParticipationExists, which checks threadReadableSql for the viewer.",
  },
  "renewed-interest.ts": {
    posture: "machine_thin",
    rationale:
      "The one reading of a withdrawal and the interest shown again after it. It returns ids and two instants for the persons and jobs its caller names, queries no job and returns no posting content. A staff caller names jobs it has already cut to the viewer's (interests.ts listJobInterests, candidacies.ts listMutualJobSelections), and the other callers read the person's own rows.",
  },
  "engagements.ts": {
    posture: "candidate_side",
    rationale:
      "The candidate's OWN engagement ledger (personId always the session person) — job titles resolve on the person's own rows; no staff enumeration surface.",
  },
  "erased-selection-counts.ts": {
    posture: "engine_internal",
    rationale:
      "Account erasure and cleanup cover every seat. Staff read only the totals that analytics.ts filters by seat visibility.",
  },
  "sharing-end.ts": {
    posture: "candidate_side",
    rationale:
      "The sharing-end clock reads the pair's OWN candidacy/interest/thread rows (the engagements.ts spines, personId always the subject) and has no staff-facing surface at all. Staff visibility must never enter: the sweep decides whether EVERY engagement of the pair ended, so an assignee-only job hidden from the read would close a pair that is still live.",
  },
  "consent.ts": {
    posture: "candidate_side",
    rationale:
      "Consent changes queue fit checks for the person's active candidacies, recent exposures and standing interests at the grantee organization. A related write can include its own job. Each agent:job_fit_rejudge task carries the organization and job IDs. Staff see no list or count. Filtering by staff visibility would leave reports on restricted jobs at the old consent stage.",
  },
  "job-fit-person-pairs.ts": {
    posture: "candidate_side",
    rationale:
      "After a profile change, agent:job_fit_person_rejudge checks active candidacies, recent exposures and standing interests across organizations, including restricted jobs. The query orders pairs by candidacy or interest, then rank and job ID. Filtering by staff access would leave old reports in use. Staff see no list or count.",
  },
  "job-fit-interest-pairs.ts": {
    posture: "candidate_side",
    rationale:
      "The fit scan needs every standing interest in a published job that the company has neither proposed nor passed, including restricted jobs. It reads IDs for the organization or the person and gives staff no list or count. matched-candidates.ts calls heldInterestPersonIdsInTx only after publishedJobInTx checks the viewer. It checks only whether the supplied pairs have reports.",
  },
  "employer-asks.ts": {
    posture: "staff_gated",
    rationale:
      "Ask evaluation is keyed behind the report entrance, but respondToAsk's job resolution must compose the actor's visibility (a write-path existence oracle otherwise).",
  },
  "job-briefs.ts": {
    posture: "room_scoped",
    rationale:
      "Brief reads/writes run behind the room's gated entrance (loadJobPosting / MCP requireVisibleJobPosting).",
  },
  "job-conditions.ts": {
    posture: "staff_gated",
    rationale:
      "Staff operations combine jobStaffVisibilitySql with the organization filter and treat hidden jobs as missing. The staff comparison reads all visible rows through listJobConditionRows. The engine uses jobConditionRejectSql on published jobs regardless of staff assignments.",
  },
  "job-evaluation-forms.ts": {
    posture: "staff_gated",
    rationale:
      "Every settings-tab read and write composes the ACTOR's jobStaffVisibilitySql choke-internally — an assignee-only job's form refuses like a job that does not exist, so the settings tab and any future MCP reader cannot probe a confidential job through its empty form. The ONE ungated read, aspectsForEvaluationRequest, serves the evaluation page behind a request the viewer already sees (explicit_invitation: the request disclosed the job).",
  },
  "job-brief-criteria.ts": {
    posture: "room_scoped",
    rationale: "Job-keyed criteria writes behind the same gated entrances as the brief.",
  },
  "job-brief-revision-proposals.ts": {
    posture: "room_scoped",
    rationale:
      "Job-keyed proposal rows behind the room; the screen and the employer MCP decide them through the same choke, on the job they name.",
  },
  "job-staff.ts": {
    posture: "room_scoped",
    rationale:
      "The assignment choke — the predicate's own source. getJobPeople answers behind gated entrances (empty for invisible ids, no oracle); saveJobPeople is the ONE sharing verb and composes the ACTOR's visibility (escheat admins pass, strangers get job_not_found). The two seats the posting choke calls share nothing: seatCreatedJobOwner writes on a job its caller just created, and seatOwnerOnUnstaffedJob skips an assignee-only job, so neither makes a hidden job visible to anyone.",
  },
  "evaluation-requests.ts": {
    posture: "explicit_invitation",
    rationale:
      "An evaluation request discloses the job to the evaluator. Creation checks the requester's access. Only the requester, evaluator or administrator can read the request and its titles (ADR-0149). Other readers see a missing request. Outside an invitation, listItemEvaluationsForPerson, interviewEvaluationsForSlot and openEvaluationRequestsFor check seatRecordVisibleSql on the request's job or agreed terms (ADR-0229) and require active membership outside the evaluator role. For openEvaluationRequestsFor, administrators may bypass the seat check. The result identifies the request, candidate, evaluator and time without revealing the job.",
  },
  "organization-import-sources.ts": {
    posture: "room_scoped",
    rationale: "The import tray is keyed to a job behind the brief/new entrances.",
  },
  "thread-workstates.ts": {
    posture: "staff_gated",
    rationale:
      "The ONE writer of thread_workstates: its prologue composes threadJobVisibleSql over the thread's visibility job (the topic's job, or the job an agreed-terms chat last had as a topic), so an assignee-only job's thread refuses like a thread that does not exist (ADR-0149's named write-prologue arm). Like org-brief-defaults.ts it names the jobs table nowhere — the helper holds it.",
  },
  "org-brief-defaults.ts": {
    posture: "staff_gated",
    rationale:
      "The saver's behind-defaults forecast counts job briefs, so it is a staff work-surface number: it composes jobRefVisibilitySql over the brief's job ref (ruling 2) rather than naming the jobs table, which is why it stayed invisible to the table-only detector.",
  },
  "match-eligibility.ts": {
    posture: "staff_gated",
    rationale:
      "The one staff face here is countMatchExclusions, the job page's count of withheld people: it takes the staff viewer as a required argument and composes jobStaffVisibilitySql choke-internally — over the served job (a job the viewer cannot see answers all zero, like a job that does not exist), over the job of each candidacy the active_candidacy_elsewhere arm counts, and, through the decline module's own declineVisibleSql, over the seat of each decline the declined arm counts. A person withheld only by what happened on a job the viewer cannot see is counted under a later arm or under none. The rest of the module is the engine eligibility seam (matchEligibilitySql and its predicates), which takes no viewer: staff visibility never enters matching (kept declaration), so whom the engine withholds is the same whoever reads the counts.",
  },
  "match-declines.ts": {
    posture: "staff_gated",
    rationale:
      "A decline is its seat's record, the organization-wide kind included. The three staff faces — listMatchDeclinesForPerson (the candidate room rail), releaseMatchDecline (the explicit release, the matched card's undo included) and latestReturnedDeclines (the match band's re-entry annotation) — take the staff viewer as a required argument and compose seatRecordVisibleSql choke-internally over the row's own seat pair: to a viewer the seat does not exist for — a job they cannot see, a seat on the agreed terms that is not theirs — the record is not listed, is not released (one answer with an id nothing holds) and annotates nothing. The rest is decline bookkeeping that feeds the engine seam, where staff visibility never enters — what a decline suppresses is not narrowed.",
  },
  "match-rankings.ts": {
    posture: "engine_internal",
    rationale:
      "While replacing rankings, the store reads only jobs.organization_id to identify the owner. Staff visibility does not affect matching. The engine checks the viewer when serving the results.",
  },
  "job-frame.ts": {
    posture: "candidate_side",
    rationale: "Frame counts/lists are candidate-facing over published_at only.",
  },
  "term-aggregates.ts": {
    posture: "candidate_side",
    rationale:
      "The jobs reads are the public-job skill vocabulary's (ADR-0242): a count of PUBLISHED postings per term over published_at only, run inside the publication chokes and the rebuild walk, and the two vocabulary reads' check that a published job that recruits lists the word, over the published and recruiting facts the job-frame.ts axis reads; the person-side aggregates in the same module read persons, never jobs, and nothing here serves a staff set or count.",
  },
  "candidacies.ts": {
    posture: "staff_gated",
    rationale:
      "The one staff read that lists jobs, the chat's jobs with mutual interest (listMutualJobSelections), takes the staff viewer as a required argument and keeps only the jobs that viewer can see. The person's selection list and keyed detail are their own rows, and the person reads every one of them. The list and the transition also take the organization-only staff viewer (person-record-visibility.ts staffRecordViewer), which names no staff member: the entrance that uses it reads the record, or the job it names, as the acting staff member before it answers or writes. The company's own list and detail are pipeline.ts's. The notification fan-out resolves the job for recipient intersection (the staff-side recipient set intersects assignees at the fire point).",
  },
  "candidate-decisions.ts": {
    posture: "candidate_side",
    rationale: "The candidate decision queue reads job titles on the person's own rows.",
  },
  "candidate-suggestions.ts": {
    posture: "candidate_side",
    rationale:
      "The suggestion engine checks only published_at on the candidate's own assessment jobs. Staff assignments do not affect which jobs a candidate sees.",
  },
  "conversation-asked-facts.ts": {
    posture: "candidate_side",
    rationale:
      "The asked-fact read folds the person's OWN interest verbs on the chat's current job topic (the inbox's pass fold) over threads the person is in; the row holds no job ref, no posting is served, and no staff surface reads the table.",
  },
  "conversation-inbox.ts": {
    posture: "candidate_side",
    rationale:
      "The person's form of a chat — the list and the keyed detail — takes no viewer: it serves the person alone, every chat they are in, and resolves the titles of the jobs those chats are about. The company's side of a chat is employer-inbox.ts's.",
  },
  "frame-consultation.ts": {
    posture: "candidate_side",
    rationale:
      "The frame-consultation scan reads published_at-visible postings off the person's own stored ranking — the job-frame.ts posture; staff assignments never gate a candidate-facing read.",
  },
  "interest-note-drafts.ts": {
    posture: "candidate_side",
    rationale:
      "Candidates read only their own outreach drafts. The writer checks publication by job ID without reading posting content. No staff list or count depends on this check.",
  },
  "job-recruitment.ts": {
    posture: "engine_internal",
    rationale:
      "One SQL condition on the job row of the query that composes it: whether that job is recruiting. It reads no job and returns no row, and who may see the job stays with the composing module's own row here.",
  },
  "match-cards.ts": {
    posture: "candidate_side",
    rationale:
      "Candidates see published jobs from their own frame_matched records and ranking regardless of staff assignments. The company reads only its own pairs and checks the viewer when serving them.",
  },
  "match-round.ts": {
    posture: "candidate_side",
    rationale:
      "Candidates receive published jobs from their own frame_matched records and ranking regardless of staff assignments. The edition limits quantity without changing order (ADR-0133).",
  },
  "matched-candidates.ts": {
    posture: "staff_gated",
    rationale:
      "Every company query for a job, including the band, MCP, board count and pass check, calls publishedJobInTx. It applies jobStaffVisibilitySql and treats a restricted job as missing for a non-assignee. The staff query repeats that check for each job the viewer owns.",
  },
  "interview-busy-times.ts": {
    posture: "engine_internal",
    rationale:
      "Scheduling checks a candidate and assigned staff behind an authorized selection or chat. A hidden job still occupies its interviewers. No job details leave the check.",
  },
  "interview-slots.ts": {
    posture: "staff_gated",
    rationale:
      "The one staff-facing SET read — listConfirmedInterviewSlotsForInterviewers, the org calendar's own/team view — composes jobStaffVisibilitySql choke-internally (an assignee_only job's interviews vanish for non-assignee viewers); its agreement-seat arm, which has no jobs row to put the predicate to, lists a row only for a viewer the seat exists for (seat-staff.ts readAgreementSeatAs). The slot-keyed writes (confirm, cancel, the verdict) match the organization only, so they are not the gate: every staff entrance reads the slot's selection record through pipeline.ts's keyed candidacy detail as the acting staff member BEFORE it calls one — the MCP slot tools resolve the slot's job that way, the MCP proposal from the conversation reads the job as the acting staff member, or the agreed terms' seat through readAgreementSeatAs, before it reaches the opening write, and the web wrappers take the session's staff member as a required argument and are the only web sources importing these writers. The slot-keyed calendar facts match the organization or the person only, so they are not the gate either: the web's staff calendar file reads the slot's selection record as the session's staff member before it reads them, the evaluation-request detail reads them for a request its own row already resolved, the mail leg reads them for a recipient the fire point already narrowed, and the candidate reads their own slot through the person scope. The slot's parent read (getInterviewSlotParent) matches the organization or the person only, and its staff callers read the parent's selection record as the acting staff member next.",
  },
  "material-requests.ts": {
    posture: "room_scoped",
    rationale:
      "Material asks ride an existing pair relationship (ADR-0163): the jobs reads are an existence gate on filing (organization-only — the staff web hand reads the job as the session's staff member before it files, and an evaluation request's ask is filed by evaluation-request-candidate.ts's rule), the declaration list at milestone reach and for the pipeline rows' status glance, and the person-axis reads' title facet — every face is already inside the engagement. The one staff fan-out, the receipt of an answered ask, narrows its full-staff audience at the fire point: to the job's assignees on an assignee-only job (jobAssigneeRecipientSql), and on a seat on the agreed terms to the staff the seat exists for (agreementSeatRecipientSql).",
  },
  "impressions.ts": {
    posture: "engine_internal",
    rationale:
      "Exposure capture (ADR-0072): the write resolves the owning organization of jobs ALREADY shown, so a row is filed under what was shown rather than who was looking. Visibility-independent by construction — a job that reached a viewer produced an exposure whoever the assignees are, and composing the predicate here would misfile that row under the reader's organization instead. Internal to the insert: the owner map never reaches the caller, so it is no existence oracle.",
  },
  "surfaced-person.ts": {
    posture: "staff_gated",
    rationale:
      "isPersonSurfacedToStaff and surfacedPersonIdsToStaff apply jobStaffVisibilitySql to each job named by a match card, exposure, interest or proposal (ADR-0149). A person known only through hidden jobs appears absent. When adding someone to the shared pool, isPersonSurfacedToOrganization checks matches, exposures and interest across the organization so that everyone gets the same answer. It checks job ownership and returns no job ID, title or count.",
  },
  "occupations.ts": {
    posture: "engine_internal",
    rationale:
      "The sweep checks jobs.posting for occupation IDs across all postings, including drafts and hidden jobs. A visibility filter could delete an occupation that a hidden posting still uses. A merge must likewise replace the old ID everywhere before deleting it. Both operations return counts only. Other operations use the occupation table alone.",
  },

  // Include modules that hold job references without naming the table or importing the
  // shared reader. Import searches alone miss them.
  "agent-activity.ts": {
    posture: "candidate_side",
    rationale:
      "The pair read (listAgentActivityEventsForPersonJob) narrates the candidate's OWN scout room and the supply read (listFrameMatchedJobIdsForPerson) feeds the assessment engine — both person-token-keyed, and the table's only other reader is the candidate report, so no staff set or count derives from these rows.",
  },
  "candidate-agent-scan.ts": {
    posture: "candidate_side",
    rationale:
      "The daily scan reads postings only through job-frame.ts's published-only frame predicate on behalf of the candidate's own agent, so published_at stays the sole visibility fact and no staff-facing set is produced.",
  },
  "candidate-agent-job-fan.ts": {
    posture: "candidate_side",
    rationale:
      "The publication fan-out re-reads ONE posting's published_at and side-job fact at run time and judges frame membership through job-frame.ts's published-only predicate on behalf of candidates' own agents — published_at stays the sole visibility fact and no staff-facing set is produced.",
  },
  "candidate-report.ts": {
    posture: "candidate_side",
    rationale:
      "Every source in getCandidateReport is cut by the session person's own personToken/personId, and job titles never resolve here — the report is the candidate's own history, an axis the staff predicate does not reach.",
  },
  "conversion-nudge-notifications.ts": {
    posture: "delegated_axis",
    delegatesTo: ["seat-staff.ts"],
    rationale:
      "The recipient set is seatStaffAddressees' owner rows (the job's owners, or the agreement seat's forward set), and an assignee-only job's owners ARE its active-member assignees, so the fan-out is structurally a subset of the visible set; the requisition's job_id is a subject ref, never an audience.",
  },
  "seat-staff.ts": {
    posture: "staff_gated",
    rationale:
      "The one recipient helper of a SEAT (ADR-0229): a job seat is staffAddresseesByJob verbatim (owner rows join job_staff_assignments — assignees by construction, gated on decision-queue.ts's footing); an agreement seat's owner set is the recording staff member (an org-membership read), else threadAssigneesByThread (which composes jobRefRecipientSql) gated on the job of the period the answer was given in (thread-topics.ts threadLinePeriod — a routing selector, not a read), else staffAddresseesByJob over that job, and its interviewer set is that same job's interviewer rows — so a turn of the chat after the terms were agreed moves none of them; the notification of an answer passes the same period it already read. No jobs row is read here; every set is assignee-derived, so the modules that fan out on it delegate to a closing posture. It also holds the one rule for who of the staff an agreement seat exists for (readAgreementSeatAs): whoever holds the record and its answer on their page of the agreement's chat — agreementOnChatPageSql, the record's created_at and answered_at put to that reader's periods of the chat, each period's job through jobRefVisibilitySql, so terms agreed while the chat was on an assignee-only job stay with that job's readers after the chat turns, and terms agreed where everyone reads stay everyone's — and whoever is on the seat's staff; the record's chat is named only to a reader of at least one of its periods (agreementChatVisibleSql, threadReadableSql put to that chat); a slot proposed from the conversation is a line of the chat and is held as well to who may act on the chat as it stands (mayWriteFromAgreementSeatAs: threadJobVisibleSql put to the record's chat, or the seat's staff); the keyed candidacy detail and the interviewer calendar compose it, and latestAgreementSeatByPerson puts the same verdict to a pair's records, newest first, for the faces that show a pair's standing terms (interests.ts' terms row and proposal ledger). The reads that list a seat's records hold the same rule in their WHERE through the visibility seam's agreementSeatVisibleSql — the list form, which answers as the keyed read does — and a read that already holds the agreements row composes the expression that form wraps (agreementRowSeatVisibleSql: agreements.ts' pair read, for a chat's agreement line).",
  },
  "interview-completion-notifications.ts": {
    posture: "delegated_axis",
    delegatesTo: ["seat-staff.ts", "decision-queue.ts"],
    rationale:
      "Both interview_completed and candidacy_advance_pending address either the pair's own candidate or seatStaffAddressees' owners (the job's owners, or the agreement seat's forward set), and the evaluation asks go to interviewEvaluationAddresseesByJob's attendees, so every staff recipient is an active-member assignee by construction.",
  },
  "interview-debrief-reminders.ts": {
    posture: "candidate_side",
    rationale:
      "The debrief re-ask addresses ONLY the pair's own candidate (candidacies.person_id's subject token) — no staff set or count derives from the scan, and the candidacy ref is a subject, never an audience.",
  },
  "interview-reminders.ts": {
    posture: "delegated_axis",
    delegatesTo: ["seat-staff.ts"],
    rationale:
      "The attending set is the pair's candidate plus seatStaffAddressees' owners and interviewers — on a job seat both are job_staff_assignments rows, and the predicate's assignee arm counts both roles equally; on an agreement seat the recorder, the chat's assignee and the staff of the job the chat was on when the terms were agreed — so no non-assignee is ever reminded.",
  },
  "slot-proposal-overlap.ts": {
    posture: "delegated_axis",
    delegatesTo: ["seat-staff.ts"],
    rationale:
      "The caller resolves the seat within the organization. seatStaffAddressees supplies the interviewers so the query can intersect their availability with the candidate's. It reads no job row and returns no staff list or count.",
  },
  "interview-slot-nudges.ts": {
    posture: "delegated_axis",
    delegatesTo: ["seat-staff.ts"],
    rationale:
      "The response arm addresses only the pair's own candidate and the confirmation arm only seatStaffAddressees' owners, so neither nudge can reach a non-assignee.",
  },
  "job-fit-reports.ts": {
    posture: "room_scoped",
    rationale:
      "Every read is keyed by a jobId that arrived through a gated entrance (loadJobPosting / getJobPostingsByIds with a staff viewer), and the decisions page drops seats whose posting did not resolve, so the key is pre-gated and the read stays org-scoped.",
  },
  "evaluation-request-candidate.ts": {
    posture: "delegated_axis",
    delegatesTo: ["material-requests.ts", "job-posting.ts"],
    rationale:
      "The module reads no job row of its own — it holds an evaluation request its viewer already sees (evaluation-requests.ts's requester/evaluator/admin rule, the request being the disclosure) with the person among its items, and hands that request's own jobId to material-requests.ts's pair read and, on a request an interview filed, to the document screening's handoff read the evaluation page already makes under the same invitation (candidacies.ts's handoff read — organization-scoped, the request being the disclosure); everything else it returns (the profile projection, the disclosed-material rows, the identity fold) is keyed by person x organization with no job leg. The résumé ask is the one answer that turns on the job: who may file it is the staff viewer job-posting.ts's getJobFacts answers — the caller's own, and the requester's where the answer names them — or the evaluator the standing request names (ADR-0149: the request is the disclosure, and the ask rides it); an admin who only reads a request on a job kept to its assignees files nothing.",
  },
  "material-disclosure.ts": {
    posture: "delegated_axis",
    delegatesTo: ["material-requests.ts"],
    rationale:
      "The module composes no job read at all — jobId is a pass-through parameter handed to material-requests.ts's declared-request evaluation, and every set it produces itself (the disclosed-material list, the access record, the milestone) is keyed by person x organization with no job leg.",
  },
  "messaging.ts": {
    posture: "staff_gated",
    rationale:
      "postMessageCore checks threadEmployerVoiceSql after locking the pair. Only assignees or administrators who can see the routing job may speak, including administrators who regain access when all assignees leave. For a chat that never had a job, the recorder or an administrator may speak. The lock time fixes the message's topic. threadLinePeriod and threadStaffAddressees use that period even on redelivery. Recipients are assignees who pass jobRefRecipientSql, owners from staffAddresseesByJob, or the eligible recorder for terms with no earlier job. A restricted job with no remaining assignees or a recorder who left or became an evaluator yields no recipients.",
  },
  "agreements.ts": {
    posture: "staff_gated",
    rationale:
      "Agreements name no job (ADR-0229). recordAgreement applies threadEmployerVoiceSql so only someone who may reply can record terms. The pair lock sets answered_at and therefore the topic period for either answer. When the candidate proceeds, the owners for that period receive the notice. They come from the recorder, eligible thread assignees or job owners. Without a period only the recorder qualifies. Candidates read their own records. latestAgreementForPair checks each record before choosing the newest. It uses threadInstantReadableSql for this chat or a record without a chat, and agreementRowSeatVisibleSql for another chat. Only readers of a period in that chat see its identity (agreementChatVisibleSql).",
  },
  "seat.ts": {
    posture: "machine_thin",
    rationale:
      "The seat's one reading (ADR-0229): a pure either-or over a seat row's two ids — the job or the agreed terms — returned as values for the writers (seatColumns) and the publishers (seatNotificationSubject). It composes no read of its own and imports no reader; the job id it carries is the selected row's seat key passed through unchanged — an id only, never posting content — so whichever module selected the row already decided the viewer axis, and no staff-facing set or count derives here (the interest-events.ts posture).",
  },
  "notifications.ts": {
    posture: "staff_gated",
    rationale:
      "The delivery ledger carries notification_deliveries.subject_{kind,ref} and job_id — ids and refs only, never posting content — and a row still says that something happened, when, and to which record. It has two reads toward an organization. The first, the employer read shared by listNotificationDeliveriesPage and pollNotificationEvents, takes the staff reader as a required argument beside the organization (the organization axis alone does not compile) and composes deliveryReadableSql choke-internally, in the WHERE ahead of the keyset and the LIMIT: a row with a job is returned when jobStaffVisibilitySql holds on that job for the reader; a row about a chat when the line its key names is a line of the reader's own page of that chat at the read, read on the line's own stamp over the reader's cut (staffThreadPeriodsSql) — a message written in a period the reader reads (messaging.ts messageNoticeOnPageSql), an answer to agreed terms whose record and answer are both of periods the reader reads (agreements.ts agreementAnswerNoticeOnPageSql, the two tests latestAgreementForPair puts to the page's line), a request for another job that is a request line of that page (proposal-requests.ts proposalRequestNoticeOnPageSql) — to nobody when a row of those kinds names no such line, and a row about a chat of a kind a module added when its own instant falls in a period the reader reads (threadInstantReadableSql); a row about agreed terms or a selection record on their seat when that seat exists for the reader (agreementSeatVisibleSql); a row that names the organization or an endpoint and carries the one seat its fire point handed over (seat_job_id or seat_agreement_id — a proposal's, a materials opening's, a job's endpoint's) when the same two answers hold on that seat, and to nobody when its kind must name a seat and the row names none, or when it is about an endpoint and names none (a person's own endpoint, which belongs to no job). A reader bound to no person is nobody. A row that points at none of these (an organization-subject kind that names no seat, a person with no job handed over, a subject a module added) holds no job axis and rides on the organization. The second, notificationDeliveryServedToEveryJobReader, answers a job's endpoint whether that same predicate serves one row to every reader of the job — each admin or member of the organization for whom jobStaffVisibilitySql holds on the job, and the reader bound to no person when the job is not kept to its assignees — by asking deliveryReadableSql once per reader; it returns a boolean and no row, and a row or job that is not the organization's answers false. The candidate arm reads the person's own rows, and the read with neither axis is the operator's. The writer narrows nothing here: publishNotification resolves the row's job once (resolveNotificationJobId, a routing selector for the job's endpoints — for an event about a chat it is the job the fire point handed over, the job of the period the line was written in, and no chat row is read), keeps the seat an organization-subject or endpoint-subject event names beside it and never in it, and the audience of each send is decided at its fire point, where a fan-out's recipient set is intersected with the job's active assignees and the answer to an ask a staff member filed goes to that staff member alone.",
  },
  "work-states.ts": {
    posture: "staff_gated",
    rationale:
      "Progress chips, filters and counts use agreementRowSeatVisibleSql for open proposals of terms. For chats about jobs or agreed terms, candidateThreadParticipationExists checks threadReadableSql. Any period the viewer can read counts as contact, even after a change of topic.",
  },
};

/**
 * The modules the walk reaches that hold NO job axis at all — the other half
 * of the partition. A module belongs here when it holds neither the table,
 * nor the seam, nor a job ref of any spelling; {@link referencesJobsAxis}
 * FALSIFIES the claim (`contradicted_absence`) the moment one appears.
 *
 * This list is what lets the walk carry recall. It is long and boring on
 * purpose: an explicit "no axis here" is a claim someone made, where silence
 * is only a spelling the detector happened not to know.
 */
export const JOB_AXIS_ABSENT: readonly string[] = [
  "assessment-digest.ts",
  "availability-slots.ts",
  // The candidate door (ADR-0219): person + seat only — an account closes
  // for the whole person, never per posting, so no job axis exists for the
  // sweep (the delete-person.ts posture).
  "candidate-account.ts",
  "candidate-profile-commit.ts",
  "candidate-profile.ts",
  "candidate-refusals.ts",
  "candidate-visibility.ts",
  "capture-partition-registry.ts",
  "choke-write-coverage.ts",
  "client.ts",
  "company-profile.ts",
  // The grant comparison of the two connection chokes: a pure predicate over
  // token columns, no table read of its own and no posting.
  "connection-grant.ts",
  // The reply-draft seam: chat × person only. The chat's topic is
  // read through conversation-inbox.ts (the candidate-side row above); the
  // draft row itself holds no job ref, and no staff surface reads it.
  "conversation-reply-drafts.ts",
  // The candidate's triage fold as a leaf: a pure bucket derivation over
  // already-folded verbs — no table, no ref, no read.
  "conversation-triage.ts",
  // The resolved-credential identity shapes: types only, the
  // vocabulary an edition's Bearer key answer and the OAuth stores share —
  // no table, no ref, no read.
  "credential-identity.ts",
  // Contact-share ledger: person + grantee organization + subject
  // only — a grant answers the pair, not a posting, so no job axis exists
  // for the row (person × grantee only, no job leg).
  "contact-share.ts",
  "delete-person.ts",
  // Person-level disclosure policy: person + subject only — a
  // policy answers every future counterpart, so no job axis exists for the
  // row (no counterpart axis, no job leg).
  "disclosure-policy.ts",
  // The person's drafting instruction per moment: person + moment
  // only — the instruction is how matchwire writes for the person, whatever
  // the job, so no job axis exists for the row.
  "drafting-instructions.ts",
  "email-channel.ts",
  "email-delivery.ts",
  // The embedder record's stale predicates and count: `chunks` and
  // `occupations` rows against the running embedder — no job ref, no viewer,
  // an operator's count and the rebuild's WHERE.
  "embedding-record.ts",
  "email-suppression.ts",
  "erasure-coverage.ts",
  // A DB-free registry of the deletion doors' callers: no table, no rows,
  // no job axis (the choke-write-coverage.ts posture).
  "erasure-door-callers.ts",
  // How an exception becomes log lines (ADR-0247): a pure fold over an
  // error's name, message, frames and causes — no table, no ref, no read.
  "error-log.ts",
  "evaluations.ts",
  "fk-index-coverage.ts",
  "ids.ts",
  "index.ts",
  "intent-visibility.ts",
  "interview-day-of-contact.ts",
  "interview-done.ts",
  "interview-slot-ics.ts",
  // Authority rows only; the callback's writer owns job visibility.
  "job-external-publication-authority.ts",
  // Legal-document acceptance: person + deployment-wide documents
  // only — no job axis exists for the row (no counterpart axis, no job leg).
  "legal-acceptance.ts",
  // The shared LIKE-pattern escape: a pure string helper — no
  // table, no rows, no job axis (the ids.ts posture).
  "like-pattern.ts",
  "llm-spend-ledger.ts",
  "match-relevant-projection.ts",
  "non-db-erasure-coverage.ts",
  // The composed default channel list: the core channels and an EE
  // module's, checked and concatenated — no table, no rows, no job axis.
  "notification-channels.ts",
  "notification-preferences.ts",
  "oauth-tokens.ts",
  // A predicate over one selection record in the caller's scope: it reads the
  // record's own slots and transitions, and names no job.
  "opened-to-end.ts",
  "org-known-names.ts",
  "org-signup.ts",
  "org.ts",
  "organization-source-connections.ts",
  // The (person, company) advisory lock: one SQL statement, no
  // table, no rows, no job axis — the interest spine and the agreement seam
  // both import it (the choke-write-coverage.ts posture).
  "pair-lock.ts",
  "pair-window.ts",
  // The `persons` find-or-create by email behind every login entrance. No job axis.
  "person-anchor.ts",
  "person-calendar-connections.ts",
  "person-lookup.ts",
  "person-record-visibility.ts",
  // One `persons` lookup by id — the shared person-token bridge for the read models. No job axis.
  "person-token.ts",
  "person-webhook-channel.ts",
  "person-webhook-delivery.ts",
  "person-webhook-endpoints.ts",
  "pg-errors.ts",
  // Phone verification: person-keyed request rows and `persons`
  // phone columns — no job axis exists for either (the sms-spend-ledger
  // posture).
  "phone-verification.ts",
  // The integration lanes' pool re-entry guard: a mark on the asynchronous
  // context and a check in `connect` — no table, no ref, no read.
  "pool-reentry.ts",
  "private-conditions.ts",
  "profile-import-sources.ts",
  // The time limit of a search query's embedding and the options an
  // embedder takes: a constant and a type — no table, no ref, no read.
  "query-embedding-limit.ts",
  // The person's own shelf rows judged for delivery: one read keyed by
  // person id over profile_import_sources — no job ref is read or written.
  "material-deliverability.ts",
  // What a profile save sets in motion: three person-keyed
  // enqueues, ids only — no job ref is read or written here; the per-person
  // fit re-judgment resolves its jobs at run time (job-fit-person-pairs.ts).
  "profile-save-reactions.ts",
  "push-channel.ts",
  "push-delivery.ts",
  "push-subscriptions.ts",
  "queue.ts",
  // The consent to reply assistance is the person's alone: a person and a
  // notice version, never a job (ADR-0281).
  "reply-assist-consent.ts",
  "resend-webhook.ts",
  // Both migration checks read receipts and PostgreSQL catalog metadata.
  // Neither reads a job or a reference to one.
  "migration-compatibility.ts",
  "schema-readiness.ts",
  "schema-tables.ts",
  "security-definer-lint.ts",
  "self-erasure-eligibility.ts",
  // The `.tbls.yml` viewpoint coverage gate: table names only, no
  // rows and no job axis (the choke-write-coverage.ts posture).
  "tbls-viewpoints.ts",
  // The sharing-end clock's epoch boundary: person token + grantee
  // organization only — a closure answers the PAIR, not a posting, so no job
  // axis exists for the read (person × grantee only, no job leg).
  "sharing-clock.ts",
  // The SMS notification channel: person-keyed recipient resolve
  // + delivery-ref attempt rows only — no job axis exists for either (the
  // email-channel.ts posture).
  "sms-channel.ts",
  // Its worker-side outcome module updates the same delivery-ref attempt
  // rows (the email-delivery.ts posture) — no job axis.
  // Per-send receipt of a verification / two-factor code SMS:
  // (person, purpose, sid, verdict) only — no job axis exists for the row.
  "sms-code-sends.ts",
  "sms-delivery.ts",
  // Per-person daily SMS attempt counter (ADR-0213): (day, person) only —
  // no job axis exists for the row (the llm-spend-ledger posture).
  "sms-spend-ledger.ts",
  // The invitation token's seal (ADR-0245): a pure cipher over a string —
  // no table, no ref, no read.
  "staff-invitation-seal.ts",
  "staff-invitations.ts",
  "staff-sso.ts",
  "transaction.ts",
  "trusted-issuers.ts",
  "verification.ts",
  // The webhook transport both axes share — the signing function, the
  // breaker threshold, the outcome vocabulary. Pure; no table, no job axis.
  "webhook-transport.ts",
];

/**
 * The spellings that FALSIFY an `JOB_AXIS_ABSENT` claim. Data, not a chain of
 * `||`, so the sweep can pin the list by identity: deleting one entry is red
 * at the pin rather than quietly narrowing the detector.
 *
 * Because recall now lives in the walk, adding a spelling here can only
 * catch a wrong `JOB_AXIS_ABSENT` claim — it can never create a new
 * unclassified module, which is what made the previous three widenings drag
 * unrelated rows into their PRs.
 */
export interface JobAxisSpelling {
  readonly id: string;
  readonly pattern: RegExp;
  /**
   * `direct` — the module reads the table (or the seam that closes it) ITSELF.
   * `ref` — the module merely HOLDS a job reference; who reads it is a
   * separate question. The split is what makes `delegated_axis` falsifiable:
   * a module claiming it composes no job read of its own may hold refs, but
   * must match no `direct` spelling.
   */
  readonly reach: "direct" | "ref";
}

export const JOB_AXIS_SPELLINGS: readonly JobAxisSpelling[] = [
  {
    // The table by named import. Word boundaries keep `jobVersions` /
    // `jobStaffAssignments` and the plural noun in prose from matching.
    id: "schema_named_import",
    pattern: /import\s*(?:type\s+)?\{[^}]*\bjobs\b[^}]*\}\s*from\s*"\.\/schema"/,
    reach: "direct",
  },
  { id: "schema_namespace_access", pattern: /\bschema\.jobs\b/, reach: "direct" },
  {
    // The seam. A module composing `jobRefVisibilitySql` / `threadJobVisibleSql`
    // keeps `jobs` inside the helper's own body (`org-brief-defaults.ts` sat
    // exactly there). `export … from "./job-visibility"` is deliberately NOT a
    // reference: `index.ts` re-exports the seam and composes nothing.
    id: "visibility_seam_import",
    pattern: /\bimport\s*(?:type\s+)?(?:\{[^}]*\}|\*\s+as\s+\w+)\s*from\s*"\.\/job-visibility"/,
    reach: "direct",
  },
  {
    // A thread's subject IS the job ref (ADR-0149's decision ② path). The
    // `threads.` qualification is load-bearing: a bare /subject_ref/ read
    // `erasure-coverage.ts` as a reader, where the real referent was
    // `notification_deliveries.subject_ref` and classification prose.
    id: "thread_subject_drizzle",
    pattern: /\bthreads\.subject(?:Ref|Kind)\b/,
    reach: "ref",
  },
  { id: "thread_subject_raw_sql", pattern: /\bthreads\.subject_(?:ref|kind)\b/, reach: "ref" },
  {
    // Any table's job foreign key, both dialects. Deliberately broad — as a
    // falsifier, a false positive costs one honest ledger row, where a false
    // negative used to cost the ledger a module it never learned existed.
    id: "table_job_foreign_key",
    pattern: /\b[A-Za-z_][A-Za-z0-9_]*\.job(?:Id|_id)\b/,
    reach: "ref",
  },
];

/**
 * Does this module hold the `jobs` axis in any known spelling?
 *
 * **Falsification only**. A `true` here contradicts an
 * `JOB_AXIS_ABSENT` claim; a `false` proves nothing and decides nothing —
 * {@link JOB_AXIS_ABSENT} and {@link JOB_STAFF_VISIBILITY_COVERAGE} together
 * carry recall over whatever the walk saw. Choke CALLERS (functions imported
 * from `job-posting.ts`) match no spelling and ride the choke's viewer axis.
 */
export function referencesJobsAxis(content: string): boolean {
  return JOB_AXIS_SPELLINGS.some((spelling) => spelling.pattern.test(content));
}

/**
 * The subdirectories of `packages/db/src` the walk may reach and the sweep
 * deliberately does NOT classify. Pinned by identity because the partition is
 * total over the sweep's SCOPE, not over the walk's raw output: a new
 * subdirectory would otherwise be a silent escape hatch, where a module
 * reading the `jobs` table directly needs no row at all.
 */
export const JOB_AXIS_SWEEP_SUBDIRECTORIES: readonly string[] = ["scripts", "testing"];

/**
 * The top-level `.ts` files the sweep excludes by name. Pinned for the same
 * reason — this list SCOPES the walk, so growing it silently shrinks the
 * partition without any assertion noticing.
 */
export const JOB_AXIS_SWEEP_EXCLUSIONS: readonly string[] = [
  "packages/db/src/schema.ts", // the definition site
  "packages/db/src/job-visibility.ts", // the seam itself (it gates the table it names)
  "packages/db/src/job-staff-visibility-coverage.ts", // this ledger (its prose names the patterns)
];

/**
 * Sweep scope: top-level `packages/db/src` product modules only — never a
 * test, never a nested directory ({@link JOB_AXIS_SWEEP_SUBDIRECTORIES}),
 * never one of {@link JOB_AXIS_SWEEP_EXCLUSIONS}. The partition's totality
 * is over THIS set, which is narrower than what the walk reads.
 */
export function isJobsReaderSweepTarget(path: string): boolean {
  if (!/^packages\/db\/src\/[^/]+\.ts$/.test(path) || /\.test\.ts$/.test(path)) return false;
  return !JOB_AXIS_SWEEP_EXCLUSIONS.includes(path);
}

export type JobStaffVisibilityGap =
  /** The walk saw it; neither the ledger nor `JOB_AXIS_ABSENT` claims it. */
  | { kind: "unclassified_module"; module: string }
  /** A ledger row or an `JOB_AXIS_ABSENT` entry naming no module the walk saw. */
  | { kind: "stale_entry"; module: string }
  /** Claimed by both halves of the partition — the classification is ambiguous. */
  | { kind: "double_classified"; module: string }
  /** Declared axis-free, but a known spelling of the axis is right there. */
  | { kind: "contradicted_absence"; module: string; spelling: string }
  /** `delegated_axis` without a delegate, or a delegate on another posture. */
  | { kind: "malformed_delegation"; module: string; why: string }
  /** `delegated_axis` claims it composes no job read, and there one is. */
  | { kind: "contradicted_delegation"; module: string; spelling: string }
  /** The delegate is named but never imported — the relation is nominal only. */
  | { kind: "unimported_delegation"; module: string; delegate: string }
  /** The delegate is not a ledger key at all. */
  | { kind: "unresolved_delegation"; module: string; delegate: string }
  /** The delegate's posture does not gate the axis. */
  | { kind: "non_gating_delegation"; module: string; delegate: string; posture: string }
  /** The delegate is itself known not to meet its posture. */
  | { kind: "delegation_to_known_gap"; module: string; delegate: string }
  /** A `knownGap` that does not name a closing issue. */
  | { kind: "malformed_known_gap"; module: string; issue: string };

function moduleOrder(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * The whole PR gate. Three independent families of finding:
 *
 * 1. **Partition totality** — the ledger's keys and {@link JOB_AXIS_ABSENT}
 *    must together equal, and disjointly cover, the modules the walk saw.
 *    This is what makes recall spelling-independent: a new module is red
 *    because nobody classified it, not because a regex recognized it. Note
 *    the shape — an EMPTY sweep set turns every classification into a
 *    `stale_entry` and an EMPTY ledger turns every swept module into an
 *    `unclassified_module`, so neither side can be quietly emptied. (The
 *    `toEqual([])` verdict this repo retrofitted five times in one day
 *    passes happily over both.)
 * 2. **Falsification** — {@link referencesJobsAxis} contradicting an
 *    `JOB_AXIS_ABSENT` claim.
 * 3. **Row well-formedness** — `delegated_axis` delegations resolve to
 *    gating, non-gapped rows, and every `knownGap` names its closing issue.
 */
export function findJobStaffVisibilityGaps(
  sources: readonly SourceFile[],
  coverage: Record<string, JobStaffVisibilityEntry> = JOB_STAFF_VISIBILITY_COVERAGE,
  absent: readonly string[] = JOB_AXIS_ABSENT,
): JobStaffVisibilityGap[] {
  const swept = new Map<string, string>(
    sources
      .filter((source) => isJobsReaderSweepTarget(source.path))
      .map((source) => [source.path.slice("packages/db/src/".length), source.content]),
  );
  const ledgerKeys = new Set(Object.keys(coverage));
  const absentKeys = new Set(absent);
  const gaps: JobStaffVisibilityGap[] = [];

  // (1) + (2), walking what actually exists.
  for (const [module, content] of [...swept].sort(([a], [b]) => moduleOrder(a, b))) {
    const inLedger = ledgerKeys.has(module);
    const inAbsent = absentKeys.has(module);
    if (inLedger && inAbsent) {
      gaps.push({ kind: "double_classified", module });
      continue;
    }
    if (!inLedger && !inAbsent) {
      gaps.push({ kind: "unclassified_module", module });
      continue;
    }
    if (!inAbsent) continue;
    const spelling = JOB_AXIS_SPELLINGS.find((candidate) => candidate.pattern.test(content));
    if (spelling !== undefined) {
      gaps.push({ kind: "contradicted_absence", module, spelling: spelling.id });
    }
  }
  // (1), the other direction: a classification the walk never met.
  for (const module of [...new Set([...ledgerKeys, ...absentKeys])].sort()) {
    if (!swept.has(module)) gaps.push({ kind: "stale_entry", module });
  }

  // (3) Row well-formedness — independent of the walk, so a fixture-injected
  // sweep still checks it.
  const gating = new Set<string>(JOB_AXIS_GATING_POSTURES);
  for (const module of Object.keys(coverage).sort()) {
    const entry = coverage[module];
    if (entry === undefined) continue;
    const delegates = entry.delegatesTo ?? [];
    const content = swept.get(module);
    if (entry.posture === "delegated_axis" && delegates.length === 0) {
      gaps.push({
        kind: "malformed_delegation",
        module,
        why: "delegated_axis without delegatesTo",
      });
    }
    if (entry.posture !== "delegated_axis" && delegates.length > 0) {
      gaps.push({
        kind: "malformed_delegation",
        module,
        why: `delegatesTo on posture ${entry.posture}`,
      });
    }
    // The FIRST arm of the `delegated_axis` claim: "composes no job read of
    // its own". Holding a job REF is exactly what these modules do; reaching
    // the table or the seam DIRECTLY contradicts them. Without this the
    // structured `delegatesTo` checks below verify only the second half of
    // the claim, and the first half stays prose.
    if (entry.posture === "delegated_axis" && content !== undefined) {
      const direct = JOB_AXIS_SPELLINGS.find(
        (spelling) => spelling.reach === "direct" && spelling.pattern.test(content),
      );
      if (direct !== undefined) {
        gaps.push({ kind: "contradicted_delegation", module, spelling: direct.id });
      }
    }
    for (const delegate of delegates) {
      // A delegation nobody imports is a name, not a relation.
      if (content !== undefined) {
        const delegateModule = delegate.replace(/\.ts$/, "");
        const imports = new RegExp(
          `from\\s*"\\.\\/${delegateModule.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`,
        );
        if (!imports.test(content)) {
          gaps.push({ kind: "unimported_delegation", module, delegate });
        }
      }
      const target = coverage[delegate];
      if (target === undefined) {
        gaps.push({ kind: "unresolved_delegation", module, delegate });
        continue;
      }
      if (!gating.has(target.posture)) {
        gaps.push({
          kind: "non_gating_delegation",
          module,
          delegate,
          posture: target.posture,
        });
        continue;
      }
      // A delegate that declares it does NOT meet its own posture cannot
      // discharge anyone else's claim — otherwise the gap launders through
      // the delegation and both rows read as covered.
      if (target.knownGap !== undefined) {
        gaps.push({ kind: "delegation_to_known_gap", module, delegate });
      }
    }
    if (
      entry.knownGap !== undefined &&
      (!/^#[1-9]\d*$/.test(entry.knownGap.issue) || entry.knownGap.what.trim() === "")
    ) {
      gaps.push({ kind: "malformed_known_gap", module, issue: entry.knownGap.issue });
    }
  }
  return gaps;
}

/**
 * The modules carrying a structured `knownGap` field. NOT every shortfall the
 * ledger records: a row whose posture is true of the module but false of ONE
 * function inside it says so in its rationale as a `NAMED EXCEPTION` instead,
 * because a module-level flag there would wrongly invalidate every
 * `delegated_axis` row delegating to the gated functions in the same file.
 * That asymmetry is the file-granularity limit, not an oversight.
 */
export function modulesWithKnownGaps(
  coverage: Record<string, JobStaffVisibilityEntry> = JOB_STAFF_VISIBILITY_COVERAGE,
): string[] {
  return Object.entries(coverage)
    .filter(([, entry]) => entry.knownGap !== undefined)
    .map(([module]) => module)
    .sort();
}
