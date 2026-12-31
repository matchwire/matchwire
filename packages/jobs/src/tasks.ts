import { getDb } from "@matchwire/db";
import {
  DELETE_SMS_RECORD_TASK,
  DELIVER_EMAIL_MAX_ATTEMPTS,
  DELIVER_EMAIL_TASK,
  DELIVER_PERSON_WEBHOOK_MAX_ATTEMPTS,
  DELIVER_PERSON_WEBHOOK_TASK,
  deliverEmailEnvelope,
  deliverPersonWebhookEnvelope,
  CONVERSATION_REPLY_DRAFT_TASK,
  conversationReplyDraftEnvelope,
  JOB_FAN_TASK,
  JOB_FIT_PERSON_REJUDGE_TASK,
  JOB_FIT_REJUDGE_TASK,
  JOB_PRIORITY,
  jobFanEnvelope,
  jobFitPersonRejudgeEnvelope,
  jobFitRejudgeEnvelope,
  MATCH_NOTE_DRAFT_TASK,
  matchNoteDraftEnvelope,
  DELIVER_PUSH_MAX_ATTEMPTS,
  DELIVER_PUSH_TASK,
  deliverPushEnvelope,
  DELIVER_SMS_MAX_ATTEMPTS,
  DELIVER_SMS_TASK,
  deliverSmsEnvelope,
  PROCESS_IMPORT_SOURCE_MAX_ATTEMPTS,
  PROCESS_IMPORT_SOURCE_TASK,
  PERSON_CYCLE_TASK,
  personCycleEnvelope,
  PROCESS_ORG_IMPORT_SOURCE_MAX_ATTEMPTS,
  PROCESS_ORG_IMPORT_SOURCE_TASK,
  processImportSourceEnvelope,
  processOrgImportSourceEnvelope,
  REINDEX_JOB_TASK,
  REINDEX_PERSON_TASK,
  RENDER_AVATAR_DISPLAY_TASK,
  RENDER_IMPORT_THUMBNAIL_MAX_ATTEMPTS,
  RENDER_IMPORT_THUMBNAIL_TASK,
  renderAvatarDisplayEnvelope,
  renderImportThumbnailEnvelope,
} from "@matchwire/schema";
import type { Task, TaskList } from "graphile-worker";
import { runCandidateAgentJobFanTask } from "./candidate-agent-job-fan";
import { runCandidateAgentPersonCycle } from "./candidate-agent-person-cycle";
import { CANDIDATE_AGENT_SCAN_TASK, runCandidateAgentScanTask } from "./candidate-agent-scan";
import { CANDIDATE_AGENT_ASSESS_TASK, runCandidateAgentAssessTask } from "./candidate-agent-assess";
import { BRIEF_REVISION_SCAN_TASK, runBriefRevisionScanTask } from "./brief-revision-scan";
import {
  JOB_FIT_SCAN_TASK,
  runJobFitScanForJob,
  runJobFitScanForPerson,
  runJobFitScanTask,
} from "./job-fit-scan";
import {
  CANDIDATE_AGENT_EXECUTE_TASK,
  runCandidateAgentExecuteTask,
} from "./candidate-agent-execute";
import { CONVERSION_NUDGE_TASK, runConversionNudgeScan } from "./conversion-nudge-notifications";
import {
  EVALUATION_REMINDER_TASK,
  runEvaluationReminderScan,
} from "./evaluation-reminder-notifications";
import {
  INTERVIEW_DEBRIEF_REMINDER_TASK,
  runInterviewDebriefReminderScan,
} from "./interview-debrief-reminder-notifications";
import {
  INTERVIEW_REMINDER_TASK,
  runInterviewReminderScan,
} from "./interview-reminder-notifications";
import { INTERVIEW_RESULT_TASK, runInterviewResultScan } from "./interview-result-notifications";
import {
  INTERVIEW_SLOT_NUDGE_TASK,
  runInterviewSlotNudgeScan,
} from "./interview-slot-nudge-notifications";
import { INTERVIEW_SLOT_SWEEP_TASK, runInterviewSlotSweep } from "./interview-slot-sweep";
import {
  PUBLICATION_EXPIRY_SWEEP_TASK,
  runPublicationExpirySweep,
} from "./job-publication-expiry-sweep";
import { PUBLICATION_DELIVER_TASK, runPublicationDeliver } from "./publication-deliver";
import { SHARING_END_SWEEP_TASK, runSharingEndSweep } from "./sharing-end-sweep";
import {
  MATCH_RECOMPUTE_ALL_TASK,
  MATCH_RECOMPUTE_OWNER_TASK,
  matchRecomputeAllTask,
  matchRecomputeOwnerTask,
} from "./match-recompute";
import { deliverEmail } from "./deliver-email";
import { REEMBED_ALL_TASK, reembedAllTask } from "./reembed-all";
import { deliverPersonWebhook, type PersonWebhookPostFn } from "./deliver-person-webhook";
import { deliverPush } from "./deliver-push";
import { deliverSms } from "./deliver-sms";
import { deleteSmsRecordTask } from "./delete-sms-record";
import { MESSAGE_DIGEST_TASK, publishMessageDigests } from "./message-digest";
import { OAUTH_TOKEN_PURGE_TASK, purgeOAuthTokens } from "./oauth-token-purge";
import { ORG_SIGNUP_PURGE_TASK, purgeOrgSignups } from "./org-signup-purge";
import { PHONE_VERIFICATION_PURGE_TASK, purgePhoneVerifications } from "./phone-verification-purge";
import { MATCH_CARD_SWEEP_TASK, runMatchCardSweep } from "./match-card-sweep";
import {
  OCCUPATION_NORMALIZE_TASK,
  occupationNormalizeLogLine,
  runOccupationNormalizeTask,
} from "./occupation-normalize";
import { OCCUPATION_SWEEP_TASK, runOccupationSweep } from "./occupation-sweep";
import { runMatchNoteDraft } from "./match-note-draft";
import { runConversationReplyDraft } from "./conversation-reply-draft";
import { maintainCapturePartitions, PARTITION_MAINTENANCE_TASK } from "./partition-maintenance";
import {
  EXHAUSTED_JOBS_TASK,
  type ExhaustedJobsObserver,
  reportExhaustedJobs,
} from "./exhausted-jobs";
import { processImportSource } from "./process-import-source";
import { processOrgImportSource } from "./process-org-import-source";
import { renderAvatarDisplay } from "./render-avatar-display";
import { renderImportThumbnail } from "./render-import-thumbnail";
import { RECHECK_REVOCATION_TASK, recheckRevocation } from "./recheck-revocation";
import { reindexJobTask, reindexPersonTask } from "./reindex";
import { runStoredFileSweep, STORED_FILE_SWEEP_TASK, storedFileRows } from "./stored-file-sweep";

// For one PERSON-axis HTTP delivery attempt, the same counters ride in so
// the last transient failure converts to permanent (the breaker's input).
// A factory so a host process can hand in its own POST; the product's
// worker hands in none and posts through the guarded fetch.
const deliverPersonWebhookTask =
  (post?: PersonWebhookPostFn): Task =>
  async (rawPayload, helpers) => {
    const payload = deliverPersonWebhookEnvelope.parse(rawPayload);
    await deliverPersonWebhook(getDb(), payload, {
      ...(post !== undefined && { post }),
      attempt: helpers.job.attempts,
      maxAttempts: helpers.job.max_attempts ?? DELIVER_PERSON_WEBHOOK_MAX_ATTEMPTS,
    });
  };

// One SMTP delivery attempt follows ADR-0106; attempt counters
// ride in so the last transient failure converts to permanent. The task is a
// factory so the host process can thread its permanent-failure observer in
// without this package importing any tracker.
const deliverEmailTask =
  (onSendFailure?: (error: unknown, emailDeliveryId: string) => void): Task =>
  async (rawPayload, helpers) => {
    const payload = deliverEmailEnvelope.parse(rawPayload);
    await deliverEmail(getDb(), payload, {
      attempt: helpers.job.attempts,
      maxAttempts: helpers.job.max_attempts ?? DELIVER_EMAIL_MAX_ATTEMPTS,
      ...(onSendFailure && { onSendFailure }),
    });
  };

// One Web Push attempt uses the same retry band; 410/404 disables the
// subscription immediately (definitive expiry, no counter).
const deliverPushTask: Task = async (rawPayload, helpers) => {
  const payload = deliverPushEnvelope.parse(rawPayload);
  await deliverPush(getDb(), payload, {
    attempt: helpers.job.attempts,
    maxAttempts: helpers.job.max_attempts ?? DELIVER_PUSH_MAX_ATTEMPTS,
  });
};

// One SMS attempt uses the same retry band; the tap RETURNS refusals and
// permanent driver failures (recorded, no retry) and THROWS only transient
// driver trouble, so the band conversion here mirrors deliver-email's.
const deliverSmsTask: Task = async (rawPayload, helpers) => {
  const payload = deliverSmsEnvelope.parse(rawPayload);
  await deliverSms(getDb(), payload, {
    attempt: helpers.job.attempts,
    maxAttempts: helpers.job.max_attempts ?? DELIVER_SMS_MAX_ATTEMPTS,
  });
};

// One person's match-note drafts: the draw enqueues it under the
// person's key; the run re-reads the standing cards and drafts only the ones
// without a draft, so a repeat or a fold writes nothing twice.
const matchNoteDraftTask: Task = async (rawPayload) => {
  const payload = matchNoteDraftEnvelope.parse(rawPayload);
  await runMatchNoteDraft(getDb(), payload);
};

// One chat's unanswered company messages: a company-side message enqueues the
// run a wait later under the chat's key; the run re-reads the chat and, only
// while that message is still unanswered, records the profile facts the
// company asked for and prepares the reply draft — two independent arms, so a
// repeat or a fold generates nothing twice.
const conversationReplyDraftTask: Task = async (rawPayload) => {
  const payload = conversationReplyDraftEnvelope.parse(rawPayload);
  await runConversationReplyDraft(getDb(), payload);
};

// The cron-fired stateless scan derives everything from
// the delivery window; the UNIQUE anchor makes overlapping fires idempotent.
const messageDigestTask: Task = async () => {
  await publishMessageDigests(getDb());
};

// For one import-tray source, attempt counters ride in so the last
// transient failure converts to `failed` instead of retrying forever.
const processImportSourceTask: Task = async (rawPayload, helpers) => {
  const payload = processImportSourceEnvelope.parse(rawPayload);
  await processImportSource(getDb(), payload, {
    attempt: helpers.job.attempts,
    maxAttempts: helpers.job.max_attempts ?? PROCESS_IMPORT_SOURCE_MAX_ATTEMPTS,
  });
};

// One employer-display avatar render (ADR-0158): every failure throws for
// Graphile's backoff; a spent budget leaves the initials chip (fail-closed,
// no status vocabulary — nothing polls this lane).
const renderAvatarDisplayTask: Task = async (rawPayload) => {
  const payload = renderAvatarDisplayEnvelope.parse(rawPayload);
  await renderAvatarDisplay(getDb(), payload);
};

// One shelf thumbnail render uses the shared retry band; attempt
// counters ride in so the last transient failure converts to `failed`
// (which costs only the icon fallback — the lane never blocks the import).
const renderImportThumbnailTask: Task = async (rawPayload, helpers) => {
  const payload = renderImportThumbnailEnvelope.parse(rawPayload);
  await renderImportThumbnail(getDb(), payload, {
    attempt: helpers.job.attempts,
    maxAttempts: helpers.job.max_attempts ?? RENDER_IMPORT_THUMBNAIL_MAX_ATTEMPTS,
  });
};

// One employer import-tray source uses the shared retry band; attempt counters
// ride in so the last transient failure converts to `failed`.
const processOrgImportSourceTask: Task = async (rawPayload, helpers) => {
  const payload = processOrgImportSourceEnvelope.parse(rawPayload);
  await processOrgImportSource(getDb(), payload, {
    attempt: helpers.job.attempts,
    maxAttempts: helpers.job.max_attempts ?? PROCESS_ORG_IMPORT_SOURCE_MAX_ATTEMPTS,
  });
};

// The cron-fired daily revocation recheck is stateless and folds
// everything from the annotation stream, so the payload is ignored
// (crontab sends `{}`).
const recheckRevocationTask: Task = async () => {
  await recheckRevocation(getDb());
};

// The cron-fired interview-completion scan is stateless — the
// notification dedupe ledger makes overlapping fires idempotent, so the
// payload is ignored (crontab sends `{}`). The result is the observability:
// the worker log carries what one run scanned and newly published.
const interviewResultTask: Task = async (_payload, helpers) => {
  const result = await runInterviewResultScan(getDb());
  if (result.published > 0) {
    helpers.logger.info(
      `${INTERVIEW_RESULT_TASK} scanned=${result.scanned} published=${result.published}`,
    );
  }
};

// The cron-fired pre-interview reminder scan is stateless — the notification
// dedupe ledger makes overlapping fires idempotent, so the payload is ignored
// (crontab sends `{}`). The result is the observability: the worker log
// carries what one run scanned and newly published.
const interviewReminderTask: Task = async (_payload, helpers) => {
  const result = await runInterviewReminderScan(getDb());
  if (result.published > 0) {
    helpers.logger.info(
      `${INTERVIEW_REMINDER_TASK} scanned=${result.scanned} published=${result.published}`,
    );
  }
};

// The cron-fired slot-nudge scan is stateless — the notification
// dedupe ledger makes overlapping fires idempotent, so the payload is ignored
// (crontab sends `{}`). The result is the observability: the worker log
// carries what one run scanned and newly published.
const interviewSlotNudgeTask: Task = async (_payload, helpers) => {
  const result = await runInterviewSlotNudgeScan(getDb());
  if (result.published > 0) {
    helpers.logger.info(
      `${INTERVIEW_SLOT_NUDGE_TASK} scanned=${result.scanned} published=${result.published}`,
    );
  }
};

// The cron-fired expired-proposal sweep is stateless — the swept
// set re-derives from row state on every fire (a re-run sweeps 0), so the
// payload is ignored (crontab sends `{}`). The count reaches the worker log
// so the silent terminations stay visible without a dashboard.
const interviewSlotSweepTask: Task = async (_payload, helpers) => {
  const result = await runInterviewSlotSweep(getDb());
  if (result.swept > 0) {
    helpers.logger.info(`${INTERVIEW_SLOT_SWEEP_TASK} swept=${result.swept}`);
  }
};

// The sharing-end clock's hourly closure sweep: stateless, the
// per-pair transaction lives in @matchwire/db, and a re-run writes nothing.
// The counts reach the worker log so closures stay visible without a
// dashboard.
const sharingEndSweepTask: Task = async (_payload, helpers) => {
  const result = await runSharingEndSweep(getDb());
  if (result.closedPairs > 0) {
    helpers.logger.info(
      `${SHARING_END_SWEEP_TASK} closedPairs=${result.closedPairs} withdrawnConsents=${result.withdrawnConsents} closedMaterialShares=${result.closedMaterialShares} closedThreads=${result.closedThreads}`,
    );
  }
};

// The match cards' release: stateless, the one UPDATE lives in
// @matchwire/db, and a re-run stamps nothing. The count reaches the worker
// log so the released places stay visible.
const matchCardSweepTask: Task = async (_payload, helpers) => {
  const result = await runMatchCardSweep(getDb());
  if (result.released > 0) {
    helpers.logger.info(`${MATCH_CARD_SWEEP_TASK} released=${result.released}`);
  }
};

// The nightly occupation tidy: the read, the marks and the
// re-embed live in @matchwire/db, the model call in @matchwire/agent, and a
// re-run picks up only the rows still without the mark. The counts reach
// the worker log — never a typed word, never a row id — and the body throws
// only on the night nothing was marked, so the check-in reads `error` then.
// The body's second stage is the near-duplicate merge; the one log
// line carries both stages' counts and is written when either had work.
const occupationNormalizeTask: Task = async (_payload, helpers) => {
  const result = await runOccupationNormalizeTask(getDb());
  const hasWork = result.picked > 0 || result.merge.compared > 0;
  if (hasWork) {
    helpers.logger.info(occupationNormalizeLogLine(result));
  }
};

// The unreferenced-occupation sweep: stateless — the two-statement
// delete lives in @matchwire/db and a re-run deletes nothing. The count
// reaches the worker log; never a row id or the word someone typed.
const occupationSweepTask: Task = async (_payload, helpers) => {
  const result = await runOccupationSweep(getDb());
  if (result.deleted > 0) {
    helpers.logger.info(`${OCCUPATION_SWEEP_TASK} deleted=${result.deleted}`);
  }
};

// The publication expiry sweep (ADR-0234): stateless, the per-job event
// write lives in @matchwire/db, and a re-run writes nothing. The count
// reaches the worker log so the removal notices stay visible.
const publicationExpirySweepTask: Task = async (_payload, helpers) => {
  const result = await runPublicationExpirySweep(getDb());
  if (result.removed > 0) {
    helpers.logger.info(`${PUBLICATION_EXPIRY_SWEEP_TASK} removed=${result.removed}`);
  }
};

// The publication delivery (ADR-0251): stateless — what each destination is
// owed comes from the receipts, and the fire throws only after writing them.
// The worker log carries destination names, vocabulary words and counts.
const publicationDeliverTask: Task = async (_payload, helpers) => {
  await runPublicationDeliver(getDb(), { log: (line) => helpers.logger.info(line) });
};

// The cron-fired conversion-nudge scan is stateless — the
// notification dedupe ledger makes overlapping fires idempotent, so the
// payload is ignored (crontab sends `{}`). The result is the observability:
// the worker log carries what one run scanned and newly published.
const conversionNudgeTask: Task = async (_payload, helpers) => {
  const result = await runConversionNudgeScan(getDb());
  if (result.published > 0) {
    helpers.logger.info(
      `${CONVERSION_NUDGE_TASK} scanned=${result.scanned} published=${result.published}`,
    );
  }
};

// The cron-fired evaluation-collection reminder scan is stateless —
// the ordinal dedupe key makes overlapping fires idempotent, so the payload
// is ignored (crontab sends `{}`). The result is the observability: the
// worker log carries what one run scanned and newly published.
const evaluationReminderTask: Task = async (_payload, helpers) => {
  const result = await runEvaluationReminderScan(getDb());
  if (result.published > 0) {
    helpers.logger.info(
      `${EVALUATION_REMINDER_TASK} scanned=${result.scanned} published=${result.published}`,
    );
  }
};

// The cron-fired debrief re-ask scan is stateless — the ordinal
// dedupe key makes overlapping fires idempotent, so the payload is ignored
// (crontab sends `{}`). The result is the observability: the worker log
// carries what one run scanned and newly published.
const interviewDebriefReminderTask: Task = async (_payload, helpers) => {
  const result = await runInterviewDebriefReminderScan(getDb());
  if (result.published > 0) {
    helpers.logger.info(
      `${INTERVIEW_DEBRIEF_REMINDER_TASK} scanned=${result.scanned} published=${result.published}`,
    );
  }
};

// The cron-fired partition maintenance is stateless (ADR-0114); both operations re-derive
// everything from the catalog + registry, so the payload is ignored and
// overlapping fires are idempotent (existing partitions skip; a detached
// partition leaves the enumeration). The result IS the observability
// (ADR-0114's "the skip is visible in the task's result"): a DEFAULT-blocked
// month is a permanent condition, so it must reach the worker log — Sentry
// Cron only sees success/failure.
const partitionMaintenanceTask: Task = async (_payload, helpers) => {
  const result = await maintainCapturePartitions(getDb());
  if (result.skipped.length > 0) {
    helpers.logger.warn(
      `capture:partition_maintenance skipped DEFAULT-blocked months (permanent — rows already sit in the DEFAULT partition): ${result.skipped.join(", ")}`,
    );
  }
  if (result.created.length > 0 || result.detached.length > 0) {
    helpers.logger.info(
      `capture:partition_maintenance created=[${result.created.join(", ")}] detached=[${result.detached.join(", ")}]`,
    );
  }
};

// The cron-fired candidate-agent supply scan is stateless — the
// agent-activity ledger's UNIQUE dedupe anchor makes overlapping fires
// idempotent, so the payload is ignored (crontab sends `{}`). The result is
// the observability: the worker log carries how many people were walked, how
// many the state rule called running, and what the run newly recorded.
const candidateAgentScanTask: Task = async (_payload, helpers) => {
  const result = await runCandidateAgentScanTask(getDb());
  // Logged on every non-empty run, not only when something was written: in the
  // steady state the ledger's dedupe makes `inserted` 0 by design, and that is
  // exactly when "did the scan still walk everyone?" needs an answer.
  if (result.scanned > 0) {
    helpers.logger.info(
      `${CANDIDATE_AGENT_SCAN_TASK} scanned=${result.scanned} running=${result.running} inserted=${result.inserted}`,
    );
  }
  // Completion chain: a successful scan enqueues the assessment immediately
  // (its own cron row stays as the safety net). The enqueue rides the
  // worker's own pool and is NOT transactional with the scan's writes — both
  // stages are idempotent (UNIQUE ledger / digest short-circuit), so a lost
  // or doubled enqueue converges; the jobKey folds it into an earlier chained
  // run still waiting in the queue (the cron row's own job carries no key).
  // The chain takes the walk family's sweep band (ADR-0199), as the cron row does.
  await helpers.addJob(
    CANDIDATE_AGENT_ASSESS_TASK,
    {},
    { jobKey: CANDIDATE_AGENT_ASSESS_TASK, priority: JOB_PRIORITY.sweep },
  );
};

const orgSignupPurgeTask: Task = async (_payload, helpers) => {
  const result = await purgeOrgSignups(getDb());
  const hasPurgedOrgSignups = result.expiredDeleted > 0 || result.consumedDeleted > 0;
  if (hasPurgedOrgSignups) {
    helpers.logger.info(
      `${ORG_SIGNUP_PURGE_TASK} expiredDeleted=${result.expiredDeleted} consumedDeleted=${result.consumedDeleted}`,
    );
  }
};

const oauthTokenPurgeTask: Task = async (_payload, helpers) => {
  const result = await purgeOAuthTokens(getDb());
  const hasPurgedOAuthTokens =
    result.candidateTokensDeleted > 0 ||
    result.staffTokensDeleted > 0 ||
    result.candidateConsentsDeleted > 0 ||
    result.staffConsentsDeleted > 0 ||
    result.candidateAssertionsDeleted > 0 ||
    result.staffAssertionsDeleted > 0;
  if (hasPurgedOAuthTokens) {
    helpers.logger.info(
      `${OAUTH_TOKEN_PURGE_TASK} candidateTokensDeleted=${result.candidateTokensDeleted} staffTokensDeleted=${result.staffTokensDeleted} candidateConsentsDeleted=${result.candidateConsentsDeleted} staffConsentsDeleted=${result.staffConsentsDeleted} candidateAssertionsDeleted=${result.candidateAssertionsDeleted} staffAssertionsDeleted=${result.staffAssertionsDeleted}`,
    );
  }
};

const phoneVerificationPurgeTask: Task = async (_payload, helpers) => {
  const result = await purgePhoneVerifications(getDb());
  const hasPurgedPhoneVerifications = result.expiredDeleted > 0 || result.consumedDeleted > 0;
  if (hasPurgedPhoneVerifications) {
    helpers.logger.info(
      `${PHONE_VERIFICATION_PURGE_TASK} expiredDeleted=${result.expiredDeleted} consumedDeleted=${result.consumedDeleted}`,
    );
  }
};

// The nightly removal of the stored files that no row names. Stateless:
// the store and the declared columns are read again on every fire, so the payload
// is ignored (crontab sends `{}`). The body logs its counts, never a key.
const storedFileSweepTask: Task = async (_payload, helpers) => {
  await runStoredFileSweep(storedFileRows(getDb()), { logger: helpers.logger });
};

/** Host-process wiring the task bodies cannot construct themselves. */
export interface TaskListDeps {
  /** Forwarded to the email task's `onSendFailure` seam. */
  onEmailSendFailure?: (error: unknown, emailDeliveryId: string) => void;
  /** Called by the daily count once per task whose jobs used up their attempts. */
  onExhaustedJobs?: ExhaustedJobsObserver;
  /** The person-webhook task's POST in place of the guarded fetch's. */
  postPersonWebhook?: PersonWebhookPostFn;
}

const exhaustedJobsTask =
  (onExhaustedJobs: ExhaustedJobsObserver | undefined): Task =>
  async (_payload, helpers) => {
    await reportExhaustedJobs(getDb(), {
      log: (line) => helpers.logger.warn(line),
      onExhaustedJobs,
    });
  };

export function buildTaskList(deps: TaskListDeps = {}): TaskList {
  return {
    ...taskListBase,
    [DELIVER_EMAIL_TASK]: deliverEmailTask(deps.onEmailSendFailure),
    [DELIVER_PERSON_WEBHOOK_TASK]: deliverPersonWebhookTask(deps.postPersonWebhook),
    [EXHAUSTED_JOBS_TASK]: exhaustedJobsTask(deps.onExhaustedJobs),
  };
}

const candidateAgentAssessTask: Task = async (_payload, helpers) => {
  const result = await runCandidateAgentAssessTask(getDb());
  if (result.running > 0) {
    helpers.logger.info(
      `${CANDIDATE_AGENT_ASSESS_TASK} running=${result.running} assessed=${result.assessed} ` +
        `skipped=${result.skipped}`,
    );
  }
};

const jobFitScanTask: Task = async (_payload, helpers) => {
  const result = await runJobFitScanTask(getDb());
  if (result.judgeAttempts > 0 || result.derivationAttempts > 0 || result.failed > 0) {
    helpers.logger.info(
      `${JOB_FIT_SCAN_TASK} pairs=${result.pairs} derived=${result.derived}/${result.derivationAttempts} ` +
        `judged=${result.judged}/${result.judgeAttempts} skipped=${result.skipped} ` +
        `failed=${result.failed} dropped=${result.dropped}`,
    );
  }
  // Completion chain: a successful fit walk enqueues the brief-revision walk
  // immediately, so proposals read settled reports (the brief cron row stays
  // as the safety net).
  // Same non-transactional idempotent posture as the scan→assess chain.
  // Same sweep band as the scan→assess chain (ADR-0199).
  await helpers.addJob(
    BRIEF_REVISION_SCAN_TASK,
    {},
    { jobKey: BRIEF_REVISION_SCAN_TASK, priority: JOB_PRIORITY.sweep },
  );
};

// A write that calls for a new judgement of one job, such as an approved
// brief revision, an expressed interest or a consent change, enqueues this
// in its own transaction: re-derive the job's criteria when they are stale
// and re-judge its pairs without waiting for the daily walk.
const jobFitRejudgeTask: Task = async (rawPayload, helpers) => {
  const payload = jobFitRejudgeEnvelope.parse(rawPayload);
  const result = await runJobFitScanForJob(getDb(), payload);
  helpers.logger.info(
    `${JOB_FIT_REJUDGE_TASK} job=${payload.jobId} pairs=${result.pairs} ` +
      `derived=${result.derived}/${result.derivationAttempts} ` +
      `judged=${result.judged}/${result.judgeAttempts} skipped=${result.skipped} ` +
      `failed=${result.failed} dropped=${result.dropped}`,
  );
};

// A profile save that changed what the fit report reads enqueues this
// atomically: rewrite that ONE person's reports in the floor's own
// universe, companies acting on the person first. The payload parses before
// any DB access, and the result reaches the worker log on every run — the
// task is event-driven and low-volume, and this line is the observation seam
// read beside the `fit_judgement` spend ledger (ADR-0199).
const jobFitPersonRejudgeTask: Task = async (rawPayload, helpers) => {
  const payload = jobFitPersonRejudgeEnvelope.parse(rawPayload);
  const result = await runJobFitScanForPerson(getDb(), payload);
  helpers.logger.info(
    `${JOB_FIT_PERSON_REJUDGE_TASK} person=${payload.personId} pairs=${result.pairs} ` +
      `derived=${result.derived}/${result.derivationAttempts} ` +
      `judged=${result.judged}/${result.judgeAttempts} skipped=${result.skipped} ` +
      `failed=${result.failed} dropped=${result.dropped}`,
  );
};

const briefRevisionScanTask: Task = async (_payload, helpers) => {
  const result = await runBriefRevisionScanTask(getDb());
  if (result.attempts > 0 || result.failed > 0) {
    helpers.logger.info(
      `${BRIEF_REVISION_SCAN_TASK} jobs=${result.jobs} proposed=${result.proposed}/${result.attempts} ` +
        `skipped=${result.skipped.threshold}/${result.skipped.pending}/${result.skipped.digest}/` +
        `${result.skipped.closed}/${result.skipped.noBrief} seatDropped=${result.seatDropped} ` +
        `failed=${result.failed}`,
    );
  }
};

// One person's event-driven reaction cycle: payload parses first
// (a malformed event enqueue is rejected before any DB access), and the
// composed three-stage result reaches the worker log on EVERY run — the
// cycle is low-volume by construction, and this line is the observation
// seam ADR-0199 reads beside the spend ledger.
const candidateAgentPersonCycleTask: Task = async (rawPayload, helpers) => {
  const payload = personCycleEnvelope.parse(rawPayload);
  const result = await runCandidateAgentPersonCycle(getDb(), payload);
  helpers.logger.info(
    `${PERSON_CYCLE_TASK} person=${payload.personId} found=${result.found} running=${result.running} ` +
      `scanInserted=${result.scan.inserted} assessed=${result.assess.assessed} ` +
      `assessSkipped=${result.assess.skipped} ` +
      `slots=${result.execute.slots.executed}/${result.execute.slots.skipped} ` +
      `failed=${result.execute.failed}`,
  );
};

// One job's publication fan-out: payload parses first (a malformed
// enqueue is rejected before any DB access), and the composed result reaches
// the worker log on EVERY run — one line per fan, the person-cycle log's
// sibling on the ADR-0199 observation seam.
const candidateAgentJobFanTask: Task = async (rawPayload, helpers) => {
  const payload = jobFanEnvelope.parse(rawPayload);
  const result = await runCandidateAgentJobFanTask(getDb(), payload);
  helpers.logger.info(
    result.skipped !== null
      ? `${JOB_FAN_TASK} job=${payload.jobId} skipped=${result.skipped}`
      : `${JOB_FAN_TASK} job=${payload.jobId} scanned=${result.scanned} running=${result.running} ` +
          `matched=${result.matched} inserted=${result.inserted} cyclesEnqueued=${result.cyclesEnqueued}`,
  );
};

const candidateAgentExecuteTask: Task = async (_payload, helpers) => {
  const result = await runCandidateAgentExecuteTask(getDb());
  if (result.delegated > 0 || result.failed > 0) {
    helpers.logger.info(
      `${CANDIDATE_AGENT_EXECUTE_TASK} delegated=${result.delegated} failed=${result.failed} ` +
        `slots=${result.slots.executed}/${result.slots.skipped}`,
    );
  }
};

const taskListBase: TaskList = {
  [REINDEX_PERSON_TASK]: reindexPersonTask,
  [REINDEX_JOB_TASK]: reindexJobTask,
  [DELIVER_PUSH_TASK]: deliverPushTask,
  [DELIVER_SMS_TASK]: deliverSmsTask,
  [DELETE_SMS_RECORD_TASK]: deleteSmsRecordTask,
  [MESSAGE_DIGEST_TASK]: messageDigestTask,
  [PROCESS_IMPORT_SOURCE_TASK]: processImportSourceTask,
  [RENDER_IMPORT_THUMBNAIL_TASK]: renderImportThumbnailTask,
  [RENDER_AVATAR_DISPLAY_TASK]: renderAvatarDisplayTask,
  [PROCESS_ORG_IMPORT_SOURCE_TASK]: processOrgImportSourceTask,
  [RECHECK_REVOCATION_TASK]: recheckRevocationTask,
  [PARTITION_MAINTENANCE_TASK]: partitionMaintenanceTask,
  [MATCH_CARD_SWEEP_TASK]: matchCardSweepTask,
  [OCCUPATION_NORMALIZE_TASK]: occupationNormalizeTask,
  [OCCUPATION_SWEEP_TASK]: occupationSweepTask,
  [ORG_SIGNUP_PURGE_TASK]: orgSignupPurgeTask,
  [OAUTH_TOKEN_PURGE_TASK]: oauthTokenPurgeTask,
  [PHONE_VERIFICATION_PURGE_TASK]: phoneVerificationPurgeTask,
  [STORED_FILE_SWEEP_TASK]: storedFileSweepTask,
  [INTERVIEW_RESULT_TASK]: interviewResultTask,
  [INTERVIEW_REMINDER_TASK]: interviewReminderTask,
  [INTERVIEW_SLOT_NUDGE_TASK]: interviewSlotNudgeTask,
  [INTERVIEW_SLOT_SWEEP_TASK]: interviewSlotSweepTask,
  [SHARING_END_SWEEP_TASK]: sharingEndSweepTask,
  [PUBLICATION_EXPIRY_SWEEP_TASK]: publicationExpirySweepTask,
  [PUBLICATION_DELIVER_TASK]: publicationDeliverTask,
  [CONVERSION_NUDGE_TASK]: conversionNudgeTask,
  [EVALUATION_REMINDER_TASK]: evaluationReminderTask,
  [INTERVIEW_DEBRIEF_REMINDER_TASK]: interviewDebriefReminderTask,
  [CANDIDATE_AGENT_SCAN_TASK]: candidateAgentScanTask,
  [CANDIDATE_AGENT_ASSESS_TASK]: candidateAgentAssessTask,
  [CANDIDATE_AGENT_EXECUTE_TASK]: candidateAgentExecuteTask,
  [PERSON_CYCLE_TASK]: candidateAgentPersonCycleTask,
  [MATCH_NOTE_DRAFT_TASK]: matchNoteDraftTask,
  [CONVERSATION_REPLY_DRAFT_TASK]: conversationReplyDraftTask,
  [JOB_FAN_TASK]: candidateAgentJobFanTask,
  [JOB_FIT_SCAN_TASK]: jobFitScanTask,
  [JOB_FIT_REJUDGE_TASK]: jobFitRejudgeTask,
  [JOB_FIT_PERSON_REJUDGE_TASK]: jobFitPersonRejudgeTask,
  [BRIEF_REVISION_SCAN_TASK]: briefRevisionScanTask,
  [MATCH_RECOMPUTE_OWNER_TASK]: matchRecomputeOwnerTask,
  [MATCH_RECOMPUTE_ALL_TASK]: matchRecomputeAllTask,
  [REEMBED_ALL_TASK]: reembedAllTask,
};

/** The default task list — no host wiring (tests, one-off runs). */
export const taskList: TaskList = buildTaskList();
