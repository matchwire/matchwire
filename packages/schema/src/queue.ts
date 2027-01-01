import { z } from "zod";

/**
 * Queue contracts: the task identifiers and payload envelopes for
 * jobs enqueued by the `@matchwire/db` write choke points inside their own
 * transaction. Queue payloads are named contract boundaries (ADR-0065);
 * hosting them here lets `@matchwire/db` enqueue and `@matchwire/jobs`
 * register task bodies without a `db → jobs` dependency cycle.
 *
 * Payloads are IDS ONLY — never the canonical document: no PII lands in
 * `graphile_worker` tables (which no erasure sweep covers), and each task
 * re-reads current state at run time, so N queued runs for one owner
 * converge on the latest document. One id is not ours:
 * {@link deleteSmsRecordEnvelope} carries the SMS provider's message id, which
 * opens the provider's own record of a message. The row that held it is gone
 * or cleared when the task runs, so there is nothing left to re-read; the
 * queue keeps the id only to delete that record, and Graphile Worker removes
 * the job's row when the deletion succeeds.
 *
 * A task identifier with no db-side writer stays in `@matchwire/jobs`.
 */

/**
 * The queue's priority bands (ADR-0199): graphile-worker orders runnable
 * jobs by ascending priority, so smaller runs first. Deliveries beat
 * reactions, reactions beat the unclassified default (graphile's own 0 — an
 * enqueue that writes no priority IS the default band, so no constant exists
 * for it), and the `sweep` and `maintenance` bands come last.
 * Ordering only: nothing preempts a running job, and concurrency is
 * unchanged (ADR-0016).
 */
export const JOB_PRIORITY = {
  delivery: -20,
  reaction: -10,
  sweep: 10,
  maintenance: 20,
} as const;

export const REINDEX_PERSON_TASK = "rag:reindex_person";
export const REINDEX_JOB_TASK = "rag:reindex_job";
/** Graphile task identifier for one notification-email delivery attempt. */
export const DELIVER_EMAIL_TASK = "notifications:deliver_email";
/** Retry budget of `notifications:deliver_email` (ADR-0106 discipline, inherited). */
export const DELIVER_EMAIL_MAX_ATTEMPTS = 10;
/** Graphile task identifier for one Web Push delivery attempt. */
export const DELIVER_PUSH_TASK = "notifications:deliver_push";
/** Retry budget of `notifications:deliver_push` (ADR-0106 discipline, inherited). */
export const DELIVER_PUSH_MAX_ATTEMPTS = 10;
/** Graphile task identifier for one PERSON-axis webhook delivery attempt. */
export const DELIVER_PERSON_WEBHOOK_TASK = "notifications:deliver_person_webhook";
/** Retry budget of `notifications:deliver_person_webhook` (ADR-0106 discipline, inherited). */
export const DELIVER_PERSON_WEBHOOK_MAX_ATTEMPTS = 10;
/** Graphile task identifier for one notification-SMS delivery attempt. */
export const DELIVER_SMS_TASK = "notifications:deliver_sms";
/** Retry budget of `notifications:deliver_sms` (ADR-0106 discipline, inherited). */
export const DELIVER_SMS_MAX_ATTEMPTS = 10;
/**
 * Graphile task identifier for deleting ONE message's record at the SMS
 * provider, after the person it was sent to was erased or closed their
 * candidate account.
 */
export const DELETE_SMS_RECORD_TASK = "sms:delete_provider_record";
/**
 * Retry budget of `sms:delete_provider_record`: about four days under
 * Graphile's backoff. A spent budget leaves the job in the queue, where
 * `queue:exhausted_jobs` counts it every morning.
 */
export const DELETE_SMS_RECORD_MAX_ATTEMPTS = 25;
/**
 * How long a deletion waits before its first attempt: the provider refuses to
 * delete a message it has not finished processing, and its documentation asks
 * for at least a minute (https://www.twilio.com/docs/api/errors/20009).
 */
export const DELETE_SMS_RECORD_DELAY_SECONDS = 60;
/** Graphile task identifier for processing one import-tray source. */
export const PROCESS_IMPORT_SOURCE_TASK = "profile_import:process_source";
export const PROCESS_IMPORT_SOURCE_MAX_ATTEMPTS = 3;
/** Graphile task identifier for rendering one import source's thumbnail. */
export const RENDER_IMPORT_THUMBNAIL_TASK = "profile_import:render_thumbnail";
/** Retry budget of `profile_import:render_thumbnail`, matching the extraction lane. */
export const RENDER_IMPORT_THUMBNAIL_MAX_ATTEMPTS = 3;
/** Graphile task identifier for rendering one person's employer-display avatar raster. */
export const RENDER_AVATAR_DISPLAY_TASK = "person_avatar:render_display";
/** Retry budget of `person_avatar:render_display` — a spent budget leaves the initials chip (fail-closed). */
export const RENDER_AVATAR_DISPLAY_MAX_ATTEMPTS = 3;
/** Graphile task identifier for processing one EMPLOYER import-tray source. */
export const PROCESS_ORG_IMPORT_SOURCE_TASK = "org_import:process_source";
/** Retry budget of `org_import:process_source`, matching the candidate import processor. */
export const PROCESS_ORG_IMPORT_SOURCE_MAX_ATTEMPTS = 3;
/**
 * Graphile task identifier for re-judging one job's fit reports, enqueued
 * same-transaction wherever the pair a staff member is about to look at
 * comes into being: candidacy creation, match-surface exposure,
 * an interested transition, a brief-revision approval, an org-defaults
 * adoption. The daily `agent:job_fit_scan` stays the catch-all floor.
 */
export const JOB_FIT_REJUDGE_TASK = "agent:job_fit_rejudge";
/** Retry budget of `agent:job_fit_rejudge` — the daily scan is the backstop for a spent budget. */
export const JOB_FIT_REJUDGE_MAX_ATTEMPTS = 3;
/**
 * Graphile task identifier for re-judging ONE PERSON's fit reports:
 * enqueued same-transaction by a profile save that changed what the fit
 * report reads, it rewrites that person's pairs in the fit scan's own
 * universe — companies that proposed or hold a live candidacy first, then
 * jobs the person expressed interest in, then the engine's matches by rank.
 * Event-driven ONLY (never in the crontab); the daily `agent:job_fit_scan`
 * stays the catch-all floor, and a person erased before the run is a no-op.
 * Spelled `JOB_FIT_…` on purpose: the matching-path guard bans this lane by
 * name, and a name it cannot see is a name it cannot ban.
 */
export const JOB_FIT_PERSON_REJUDGE_TASK = "agent:job_fit_person_rejudge";
/** Retry budget of `agent:job_fit_person_rejudge` — the daily scan is the backstop for a spent budget. */
export const JOB_FIT_PERSON_REJUDGE_MAX_ATTEMPTS = 3;
/**
 * Matchwire records where company staff or their AI view candidates
 * matched by the engine (design ledger D-090 (5)). The ONE spelling of
 * the three names: `@matchwire/db`'s `matched-candidates.ts` re-exports this
 * map, so a fourth company face is added here — beside the fit-scan universe
 * it would join.
 */
export const MATCHED_CANDIDATES_SURFACES = Object.freeze({
  /** The job room's list of candidates for this job. */
  room: "web:candidate-match",
  /** The employer home's section and the Decisions tab. */
  decisions: "decisions:matched-candidates",
  /** The representative AI's read. */
  mcp: "mcp:matched-candidates",
} as const);
export type MatchedCandidatesSurface =
  (typeof MATCHED_CANDIDATES_SURFACES)[keyof typeof MATCHED_CANDIDATES_SURFACES];
/**
 * Keep one list of exposure surfaces for both database triggers and the daily fit scan.
 * Include candidates seen only on the home page, in Decisions or through a connected
 * agent. Apply the limit to the union so another surface cannot multiply the budget.
 */
export const FIT_EXPOSURE_SURFACES: readonly MatchedCandidatesSurface[] = Object.freeze(
  Object.values(MATCHED_CANDIDATES_SURFACES),
);
/**
 * How far back the exposure leg of the fit-scan pair universe looks, in
 * days. Beside {@link FIT_EXPOSURE_SURFACES} for the same reason: `@matchwire/db`'s consent
 * choke re-judges the jobs a changed
 * disclosure stage reaches, which is the scan's own universe narrowed to
 * one person — one window, no db → jobs dependency cycle.
 */
export const FIT_EXPOSURE_WINDOW_DAYS = 14;
/**
 * Wait for the fit report before showing interest to the company, but release it at the
 * deadline even if the worker failed or lacked material. Ten minutes allows a brief
 * revision to trigger another round of judgments and retries. Share the limit with the
 * database and documentation (ADR-0235).
 */
export const INTEREST_DELIVERY_HOLD_MS = 10 * 60 * 1000;
/**
 * Graphile task identifier for ONE person's reaction cycle: the
 * event-driven scan→assess→execute pass over a single person, enqueued when
 * something happened to them (a teach completion, an inbound scout, a new
 * posting) instead of waiting for the daily walks. Event-driven ONLY — the
 * task never appears in the worker crontab; the daily walks stay the
 * catch-all floor and pass already-cycled work through their own idempotency
 * (digest short-circuit, UNIQUE ledger, natural keys).
 */
export const PERSON_CYCLE_TASK = "agent:person_cycle";
/**
 * Graphile task identifier for ONE person's match-note drafts (D-087):
 * enqueued by the draw the moment a round is put out, it prepares matchwire's
 * draft of the note to the company on every card of the round that has none
 * yet. Event-driven ONLY (never in the crontab); a person erased before the
 * run is a no-op, and a card answered before the run is skipped by the
 * standing read.
 */
export const MATCH_NOTE_DRAFT_TASK = "agent:match_note_draft";
/**
 * Graphile task identifier for ONE chat's unanswered company messages. The
 * task's contract: a run is asked for in the transaction of a company-side
 * message, scheduled {@link CONVERSATION_REPLY_DRAFT_DELAY_SECONDS} later, and
 * — while that message is still unanswered — does two independent things for
 * the person alone: it prepares matchwire's draft of the person's reply, and
 * it records which of those messages ask for a fact of a profile section that
 * is empty. Event-driven ONLY (never in the crontab); a chat that was
 * answered, closed or erased before the run is a no-op that calls no model.
 * The name keeps the draft's word: both arms ride the one trigger, the one
 * read of the chat and the one fold.
 */
export const CONVERSATION_REPLY_DRAFT_TASK = "agent:conversation_reply_draft";
/**
 * How long a company-side message waits before its reply draft is prepared.
 * Messages that keep arriving re-key the one pending job and push its run time
 * back, so a burst costs one generation; an exchange the person's side answers
 * within the wait (two agents going back and forth) costs none.
 */
export const CONVERSATION_REPLY_DRAFT_DELAY_SECONDS = 60;
/**
 * Graphile task identifier for ONE job's publication fan-out: walk
 * the whole person population, record the exploration ledger rows for every
 * running person the posting's frame lens admits, and enqueue
 * `agent:person_cycle` for the frame-matched head of the walk. Enqueued by
 * `publishJobPosting` on a FRESH publish only — event-driven ONLY, never in
 * the worker crontab; the daily walks stay the catch-all floor.
 */
export const JOB_FAN_TASK = "agent:job_fan";
/** Retry budget of `agent:job_fan` — the daily walk is the floor for a spent budget. */
export const JOB_FAN_MAX_ATTEMPTS = 3;
/**
 * The one `job_key` for a job's pending fan-out. Under graphile's default
 * `job_key_mode: 'replace'`, repeated publish events for the same job while a
 * fan is pending fold into ONE run over the latest state.
 */
export const jobFanJobKey = (jobId: string): string => `${JOB_FAN_TASK}:${jobId}`;
/**
 * The one `job_key` for a person's pending reaction cycle. Under graphile's
 * default `job_key_mode: 'replace'`, N events for the same person while a
 * cycle is pending fold into ONE run — and a re-key during a locked run
 * schedules one more pass over the latest state, which is exactly the
 * semantics a reaction wants.
 */
export const personCycleJobKey = (personId: string): string => `${PERSON_CYCLE_TASK}:${personId}`;
/**
 * The one `job_key` for a person's pending match-note drafts: two faces
 * drawing at once — or a draw and a redraw — fold into ONE run over the
 * person's standing cards (graphile's default `job_key_mode: 'replace'`).
 */
export const matchNoteDraftJobKey = (personId: string): string =>
  `${MATCH_NOTE_DRAFT_TASK}:${personId}`;
/**
 * The one `job_key` for a chat's pending reply draft, per person: every
 * company-side message while a run is pending folds into that ONE run
 * (graphile's default `job_key_mode: 'replace'` also replaces `run_at`, which
 * is what pushes the wait back).
 */
export const conversationReplyDraftJobKey = (threadId: string, personId: string): string =>
  `${CONVERSATION_REPLY_DRAFT_TASK}:${threadId}:${personId}`;
/**
 * The one `job_key` for a job's pending fit re-judgment. Under graphile's
 * default `job_key_mode: 'replace'`, N triggers for the same job while a
 * re-judgment is pending fold into ONE run — and a re-key during a locked
 * run schedules one more pass over the latest state. The payload is ids
 * only and the task re-reads everything at run time, so folding loses
 * nothing.
 */
export const jobFitRejudgeJobKey = (jobId: string): string => `${JOB_FIT_REJUDGE_TASK}:${jobId}`;
/**
 * The one `job_key` for a person's pending fit re-judgment. Under graphile's
 * default `job_key_mode: 'replace'`, N saves while a run is pending fold into
 * ONE run, and a save during a locked run schedules one more pass over the
 * latest profile. ONE key per save — never one per job — so this writer takes
 * no part in the lock order of the multi-key `agent:job_fit_rejudge` writers.
 */
export const jobFitPersonRejudgeJobKey = (personId: string): string =>
  `${JOB_FIT_PERSON_REJUDGE_TASK}:${personId}`;

// Boundary rule (ADR-0065): payloads crossing the queue parse before touching
// anything — a malformed payload is rejected before any DB access.

function organizationScopedEnvelope<Shape extends z.ZodRawShape>(shape: Shape) {
  return z.object({ organizationId: z.uuid(), ...shape });
}

/**
 * Payload envelope of the `rag:reindex_person` task. Person-scoped: persons
 * are service-global, so no organization rides the envelope.
 */
export const reindexPersonEnvelope = z.object({ personId: z.uuid() });
export const reindexJobEnvelope = organizationScopedEnvelope({ jobId: z.uuid() });
/**
 * Payload envelope of the `notifications:deliver_email` task. IDs
 * ONLY — render-at-send: the worker re-reads the referenced delivery row and
 * re-resolves the recipient's address at run time, so no address and no
 * content ever rides the queue (erasure/preference changes apply up to the
 * last instant).
 *
 * This release's workers do not read the organization from this envelope, nor
 * from those of `deliver_push` and `deliver_sms`: jobs queued by earlier
 * releases carry the oldest organization's id there, and the notification's
 * own row names the right one. The field stays because a worker of an earlier
 * release, still running during a deploy, reads it and refuses a job without it.
 */
export const deliverEmailEnvelope = organizationScopedEnvelope({
  emailDeliveryId: z.uuid(),
});
/**
 * Payload envelope of the `notifications:deliver_push` task. IDs
 * ONLY — the worker re-reads the subscription + delivery row and renders
 * the payload at send time (render-at-send, the deliver_email posture).
 */
export const deliverPushEnvelope = organizationScopedEnvelope({
  pushDeliveryId: z.uuid(),
});
/**
 * Payload envelope of the `notifications:deliver_person_webhook` task.
 * Person-scoped IDs ONLY (the `reindex_person` posture): persons are
 * service-global, so no organization rides the envelope — the worker
 * re-reads the endpoint + capture context by joining from the attempt row
 * id at run time.
 */
export const deliverPersonWebhookEnvelope = z.object({
  personWebhookDeliveryId: z.uuid(),
});
/**
 * Payload envelope of the `notifications:deliver_sms` task. IDs ONLY —
 * render-at-send (the deliver_email posture): the worker re-reads the
 * referenced delivery row and re-resolves the recipient's phone number and
 * contact-use declaration at run time, so no number and no content ever
 * rides the queue.
 */
export const deliverSmsEnvelope = organizationScopedEnvelope({
  smsDeliveryId: z.uuid(),
});
/**
 * Payload envelope of the `sms:delete_provider_record` task: the provider's
 * message id and nothing else (the module rule above says why this id rides
 * the queue).
 */
export const deleteSmsRecordEnvelope = z.object({
  // unbounded-string: parsed inside the erasure transaction, where an id of an unexpected shape must not stop the erasure; the deletion checks the shape and fails where an operator sees it
  providerMessageId: z.string(),
});
/**
 * Payload envelope of the `profile_import:process_source` task.
 * IDs ONLY — the module rule above is load-bearing here: no file body, no
 * URL contents, and never a credential rides the queue. Person-scoped (the
 * `reindex_person` posture): a tray row belongs to a person, who belongs to
 * no organization (ADR-0070). A legacy payload still parses —
 * its `organizationId` is simply dropped.
 */
export const processImportSourceEnvelope = z.object({ sourceId: z.uuid() });
/**
 * Payload envelope of the `profile_import:render_thumbnail` task. IDs
 * ONLY — the renderer re-reads the row's `ref` (stored-object key or URL)
 * at run time, so no bytes and no URL contents ride the queue, and a row
 * deleted before the run is a no-op. Person-scoped for the same reason as
 * {@link processImportSourceEnvelope}.
 */
export const renderImportThumbnailEnvelope = z.object({ sourceId: z.uuid() });
/**
 * Payload envelope of the `person_avatar:render_display` task. Person-scoped
 * (persons are service-global, the reindex_person posture) and IDs ONLY —
 * the worker re-reads the CURRENT `avatar_ref` at run time, so N queued
 * renders for one person converge on the latest upload and a ref cleared
 * before the run is a no-op.
 */
export const renderAvatarDisplayEnvelope = z.object({ personId: z.uuid() });
/**
 * Payload envelope of the `org_import:process_source` task. IDs
 * ONLY — file bytes ride S3 by key, URL contents are fetched at run time,
 * and the row itself carries the face (`job_id` null = company).
 */
export const processOrgImportSourceEnvelope = organizationScopedEnvelope({
  sourceId: z.uuid(),
});
/**
 * Payload envelope of the `agent:job_fit_rejudge` task. IDs only — the task
 * re-reads the brief, criteria and pairs at run time, so N queued runs
 * converge on the CURRENT brief version (the ids-only stance every
 * envelope here shares).
 */
export const jobFitRejudgeEnvelope = organizationScopedEnvelope({
  jobId: z.uuid(),
});
/**
 * Payload envelope of the `agent:job_fit_person_rejudge` task. Person-scoped
 * id ONLY (the `reindex_person` posture): the run re-reads the person's
 * pairs, every brief and the consent fold's answer per organization at run
 * time, so N queued runs converge on the CURRENT profile, and a person erased
 * before the run has no pairs to read.
 */
export const jobFitPersonRejudgeEnvelope = z.object({ personId: z.uuid() });
/**
 * Payload envelope of the `agent:person_cycle` task. Person-scoped IDs ONLY
 * (the `reindex_person` posture): the cycle re-derives the person's run
 * state and re-reads every material at run time, so N queued cycles converge
 * on the latest state, and a person erased before the run is a no-op.
 */
export const personCycleEnvelope = z.object({ personId: z.uuid() });
/**
 * Payload envelope of the `agent:match_note_draft` task. Person-scoped id
 * ONLY: the run re-reads the person's standing cards at run time, so a card
 * answered or released before the run simply is not there.
 */
export const matchNoteDraftEnvelope = z.object({ personId: z.uuid() });
/**
 * Payload envelope of the `agent:conversation_reply_draft` task. IDs ONLY: the
 * run re-reads the chat at run time, so a chat answered, closed or erased
 * before the run simply has nothing to draft for.
 */
export const conversationReplyDraftEnvelope = z.object({
  threadId: z.uuid(),
  personId: z.uuid(),
});
/**
 * Payload envelope of the `agent:job_fan` task. IDs only — the fan re-reads
 * the posting and every person's run state at run time, so N queued fans
 * converge on the latest state, and a job unpublished (or erased) before the
 * run is a structural no-op.
 */
export const jobFanEnvelope = organizationScopedEnvelope({ jobId: z.uuid() });

export type DeliverEmailPayload = z.infer<typeof deliverEmailEnvelope>;
export type DeliverPushPayload = z.infer<typeof deliverPushEnvelope>;
export type DeliverPersonWebhookPayload = z.infer<typeof deliverPersonWebhookEnvelope>;
export type DeliverSmsPayload = z.infer<typeof deliverSmsEnvelope>;
export type ProcessImportSourcePayload = z.infer<typeof processImportSourceEnvelope>;
export type RenderImportThumbnailPayload = z.infer<typeof renderImportThumbnailEnvelope>;
export type RenderAvatarDisplayPayload = z.infer<typeof renderAvatarDisplayEnvelope>;
export type ProcessOrgImportSourcePayload = z.infer<typeof processOrgImportSourceEnvelope>;
export type MatchNoteDraftPayload = z.infer<typeof matchNoteDraftEnvelope>;
export type ConversationReplyDraftPayload = z.infer<typeof conversationReplyDraftEnvelope>;
export type JobFanPayload = z.infer<typeof jobFanEnvelope>;
