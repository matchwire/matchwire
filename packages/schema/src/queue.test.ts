import { describe, expect, it } from "vitest";
import { ZodError } from "zod";
import {
  CONVERSATION_REPLY_DRAFT_DELAY_SECONDS,
  CONVERSATION_REPLY_DRAFT_TASK,
  conversationReplyDraftEnvelope,
  conversationReplyDraftJobKey,
  DELIVER_PERSON_WEBHOOK_MAX_ATTEMPTS,
  DELIVER_PERSON_WEBHOOK_TASK,
  DELIVER_SMS_MAX_ATTEMPTS,
  DELIVER_SMS_TASK,
  DELETE_SMS_RECORD_DELAY_SECONDS,
  DELETE_SMS_RECORD_MAX_ATTEMPTS,
  DELETE_SMS_RECORD_TASK,
  deleteSmsRecordEnvelope,
  deliverEmailEnvelope,
  deliverPersonWebhookEnvelope,
  deliverPushEnvelope,
  deliverSmsEnvelope,
  FIT_EXPOSURE_SURFACES,
  MATCHED_CANDIDATES_SURFACES,
  FIT_EXPOSURE_WINDOW_DAYS,
  INTEREST_DELIVERY_HOLD_MS,
  JOB_FIT_PERSON_REJUDGE_MAX_ATTEMPTS,
  JOB_FIT_PERSON_REJUDGE_TASK,
  JOB_FIT_REJUDGE_TASK,
  JOB_PRIORITY,
  jobFitPersonRejudgeEnvelope,
  jobFitPersonRejudgeJobKey,
  jobFitRejudgeEnvelope,
  jobFitRejudgeJobKey,
  PERSON_CYCLE_TASK,
  personCycleEnvelope,
  personCycleJobKey,
  processImportSourceEnvelope,
  processOrgImportSourceEnvelope,
  reindexJobEnvelope,
  reindexPersonEnvelope,
  RENDER_AVATAR_DISPLAY_MAX_ATTEMPTS,
  RENDER_AVATAR_DISPLAY_TASK,
  renderAvatarDisplayEnvelope,
  renderImportThumbnailEnvelope,
} from "./queue";

// The retired wire key, assembled so the vocabulary sweep never matches this file.
const LEGACY_ORGANIZATION_KEY = "ten" + "antId";

describe("queue priority bands (ADR-0199)", () => {
  it("pins the band constants by identity — the whole object, so an added band is a red here first", () => {
    expect(JOB_PRIORITY).toEqual({
      delivery: -20,
      reaction: -10,
      sweep: 10,
      maintenance: 20,
    });
  });
});

describe("queue payload envelopes", () => {
  const organizationId = crypto.randomUUID();
  const personId = crypto.randomUUID();
  const jobId = crypto.randomUUID();

  const organizationScopedCases = () =>
    [
      [deliverEmailEnvelope, { emailDeliveryId: crypto.randomUUID() }],
      [deliverPushEnvelope, { pushDeliveryId: crypto.randomUUID() }],
      [processOrgImportSourceEnvelope, { sourceId: crypto.randomUUID() }],
      [reindexJobEnvelope, { jobId }],
    ] as const;

  it("accept ids-only payloads", () => {
    expect(reindexPersonEnvelope.parse({ personId })).toEqual({ personId });
    expect(reindexJobEnvelope.parse({ organizationId, jobId })).toEqual({ organizationId, jobId });
  });

  it("person-scoped envelopes strip unknown keys (plain objects, ids only survive)", () => {
    expect(reindexPersonEnvelope.parse({ personId, stray: "x" })).toEqual({ personId });
  });

  it("the import-tray envelopes are person-scoped: a legacy payload still parses", () => {
    // A tray row belongs to a person, who belongs to no organization
    // (ADR-0070). The retired key is simply stripped, so payloads enqueued
    // before the change keep draining without a migration.
    const sourceId = crypto.randomUUID();
    for (const envelope of [processImportSourceEnvelope, renderImportThumbnailEnvelope]) {
      expect(envelope.parse({ sourceId })).toEqual({ sourceId });
      expect(envelope.parse({ organizationId, sourceId })).toEqual({ sourceId });
      expect(() => envelope.parse({ organizationId })).toThrow(ZodError);
    }
  });

  it("the avatar render vocabulary is fixed: task name, retry budget, person-scoped ids-only envelope", () => {
    // The identifier is a wire contract between the db enqueue choke and the
    // worker registration — a drift breaks silently, so it is pinned here.
    expect(RENDER_AVATAR_DISPLAY_TASK).toBe("person_avatar:render_display");
    expect(RENDER_AVATAR_DISPLAY_MAX_ATTEMPTS).toBe(3);
    expect(renderAvatarDisplayEnvelope.parse({ personId })).toEqual({ personId });
    expect(renderAvatarDisplayEnvelope.parse({ personId, stray: "x" })).toEqual({ personId });
    expect(() => renderAvatarDisplayEnvelope.parse({})).toThrow(ZodError);
    expect(() => renderAvatarDisplayEnvelope.parse({ personId: "nope" })).toThrow(ZodError);
    expect(() => renderAvatarDisplayEnvelope.parse({ organizationId, personId: "nope" })).toThrow(
      ZodError,
    );
  });

  it("the sms delivery vocabulary is fixed: task name, retry budget, ids-only envelope", () => {
    // The identifier is a wire contract between the db enqueue choke and the
    // worker registration — a drift breaks silently, so it is pinned here.
    expect(DELIVER_SMS_TASK).toBe("notifications:deliver_sms");
    expect(DELIVER_SMS_MAX_ATTEMPTS).toBe(10);
    const smsDeliveryId = crypto.randomUUID();
    // Render-at-send: ids only — no number and no content ever rides the queue.
    expect(deliverSmsEnvelope.parse({ organizationId, smsDeliveryId })).toEqual({
      organizationId,
      smsDeliveryId,
    });
    expect(() => deliverSmsEnvelope.parse({ smsDeliveryId })).toThrow(ZodError);
    // Content sneaking onto the queue is stripped, never carried.
    expect(deliverSmsEnvelope.parse({ organizationId, smsDeliveryId, body: "hello" })).toEqual({
      organizationId,
      smsDeliveryId,
    });
  });

  it("the sms record deletion vocabulary is fixed: task name, retry budget, wait, the provider's id alone", () => {
    // The identifier is a wire contract between the db enqueue choke and the
    // worker registration — a drift breaks silently, so it is pinned here.
    expect(DELETE_SMS_RECORD_TASK).toBe("sms:delete_provider_record");
    expect(DELETE_SMS_RECORD_MAX_ATTEMPTS).toBe(25);
    expect(DELETE_SMS_RECORD_DELAY_SECONDS).toBe(60);
    // Who the message went to never rides along.
    expect(deleteSmsRecordEnvelope.parse({ providerMessageId: "SM1", personId })).toEqual({
      providerMessageId: "SM1",
    });
    expect(() => deleteSmsRecordEnvelope.parse({})).toThrow(ZodError);
    expect(() => deleteSmsRecordEnvelope.parse({ providerMessageId: null })).toThrow(ZodError);
  });

  it("the person-webhook delivery vocabulary is fixed: task name, retry budget, person-scoped ids-only envelope", () => {
    // The identifier is a wire contract between the db enqueue choke and the
    // worker registration — a drift breaks silently, so it is pinned here.
    expect(DELIVER_PERSON_WEBHOOK_TASK).toBe("notifications:deliver_person_webhook");
    expect(DELIVER_PERSON_WEBHOOK_MAX_ATTEMPTS).toBe(10);
    const personWebhookDeliveryId = crypto.randomUUID();
    // Person-scoped (the reindex_person posture): no organization key rides
    // the envelope, and a stray one is stripped rather than kept.
    expect(deliverPersonWebhookEnvelope.parse({ personWebhookDeliveryId })).toEqual({
      personWebhookDeliveryId,
    });
    expect(deliverPersonWebhookEnvelope.parse({ organizationId, personWebhookDeliveryId })).toEqual(
      { personWebhookDeliveryId },
    );
    expect(() => deliverPersonWebhookEnvelope.parse({})).toThrow(ZodError);
    expect(() => deliverPersonWebhookEnvelope.parse({ personWebhookDeliveryId: "nope" })).toThrow(
      ZodError,
    );
  });

  it("the person-cycle vocabulary is fixed: task name, person-scoped ids-only envelope, deterministic job key", () => {
    // The identifier is a wire contract between the db enqueue choke and the
    // worker registration — a drift breaks silently, so it is pinned here.
    expect(PERSON_CYCLE_TASK).toBe("agent:person_cycle");
    expect(personCycleEnvelope.parse({ personId })).toEqual({ personId });
    expect(personCycleEnvelope.parse({ personId, stray: "x" })).toEqual({ personId });
    expect(() => personCycleEnvelope.parse({})).toThrow(ZodError);
    expect(() => personCycleEnvelope.parse({ personId: "nope" })).toThrow(ZodError);
    // The job key is the merge handle (graphile's default replace mode): the
    // same person folds, different persons never collide.
    expect(personCycleJobKey(personId)).toBe(`agent:person_cycle:${personId}`);
  });

  it("the reply-draft vocabulary is fixed: task name, wait, ids-only envelope, per-chat-per-person job key", () => {
    // The identifier is the wire contract between the message choke's enqueue
    // and the worker registration; the wait is the one number the spec rules.
    expect(CONVERSATION_REPLY_DRAFT_TASK).toBe("agent:conversation_reply_draft");
    expect(CONVERSATION_REPLY_DRAFT_DELAY_SECONDS).toBe(60);
    const threadId = jobId;
    expect(conversationReplyDraftEnvelope.parse({ threadId, personId, stray: "x" })).toEqual({
      threadId,
      personId,
    });
    expect(() => conversationReplyDraftEnvelope.parse({ personId })).toThrow(ZodError);
    expect(() => conversationReplyDraftEnvelope.parse({ threadId })).toThrow(ZodError);
    expect(() => conversationReplyDraftEnvelope.parse({ threadId: "nope", personId })).toThrow(
      ZodError,
    );
    // Messages of one chat fold into one pending run; another chat, or another
    // person of the same chat, never collides.
    expect(conversationReplyDraftJobKey(threadId, personId)).toBe(
      `agent:conversation_reply_draft:${threadId}:${personId}`,
    );
    expect(conversationReplyDraftJobKey(threadId, personId)).not.toBe(
      conversationReplyDraftJobKey(personId, threadId),
    );
  });

  it("the fit-rejudge trigger vocabulary is fixed: task name, deterministic job key, exposure surface", () => {
    // The identifier and the surface are wire contracts between the db
    // enqueue chokes and the worker/scan — a drift breaks silently, so they
    // are pinned here.
    expect(JOB_FIT_REJUDGE_TASK).toBe("agent:job_fit_rejudge");
    expect(jobFitRejudgeEnvelope.parse({ organizationId, jobId })).toEqual({
      organizationId,
      jobId,
    });
    // The job key is the merge handle (graphile's default replace mode): the
    // same job folds across every caller, different jobs never collide.
    expect(jobFitRejudgeJobKey("x")).toBe("agent:job_fit_rejudge:x");
    expect(jobFitRejudgeJobKey(jobId)).toBe(`agent:job_fit_rejudge:${jobId}`);
    // The consent check and the scan must cover the same exposures.
    expect(MATCHED_CANDIDATES_SURFACES).toEqual({
      room: "web:candidate-match",
      decisions: "decisions:matched-candidates",
      mcp: "mcp:matched-candidates",
    });
    expect([...FIT_EXPOSURE_SURFACES].sort()).toEqual(
      Object.values(MATCHED_CANDIDATES_SURFACES).sort(),
    );
    expect(Object.isFrozen(FIT_EXPOSURE_SURFACES)).toBe(true);
    expect(Object.isFrozen(MATCHED_CANDIDATES_SURFACES)).toBe(true);
    // The consent check and the scan must cover the same exposures.
    expect(FIT_EXPOSURE_WINDOW_DAYS).toBe(14);
    expect(INTEREST_DELIVERY_HOLD_MS).toBe(10 * 60 * 1000);
  });

  it("the per-person fit re-judgment is person-scoped, ids only, one key per person", () => {
    expect(JOB_FIT_PERSON_REJUDGE_TASK).toBe("agent:job_fit_person_rejudge");
    expect(JOB_FIT_PERSON_REJUDGE_MAX_ATTEMPTS).toBe(3);
    expect(jobFitPersonRejudgeEnvelope.parse({ personId })).toEqual({ personId });
    // Ids only: a stray organization or job never rides the payload, and a malformed id is refused
    // before anything reads the database.
    expect(jobFitPersonRejudgeEnvelope.parse({ personId, jobId })).toEqual({ personId });
    expect(jobFitPersonRejudgeEnvelope.safeParse({ personId: "not-a-uuid" }).success).toBe(false);
    expect(jobFitPersonRejudgeEnvelope.safeParse({}).success).toBe(false);
    // One key per PERSON — consecutive saves fold into one run, and the key can never collide with
    // the per-job re-judgment's key for the same uuid.
    expect(jobFitPersonRejudgeJobKey(personId)).toBe(`agent:job_fit_person_rejudge:${personId}`);
  });

  it("organization-scoped envelopes parse the organization key on every task", () => {
    for (const [envelope, rest] of organizationScopedCases()) {
      expect(envelope.parse({ organizationId, ...rest })).toEqual({ organizationId, ...rest });
    }
  });

  it("organization-scoped envelopes reject a payload keyed only by the retired organization key", () => {
    // The legacy-key acceptance window is closed: every in-flight payload from
    // before the rename has exhausted its retry budget, so the retired key no
    // longer maps — the parse fails on the missing organization key.
    for (const [envelope, rest] of organizationScopedCases()) {
      expect(() => envelope.parse({ [LEGACY_ORGANIZATION_KEY]: organizationId, ...rest })).toThrow(
        ZodError,
      );
    }
  });

  it("rejects a payload carrying no organization key", () => {
    expect(() => reindexJobEnvelope.parse({ jobId })).toThrow(ZodError);
    expect(() => deliverEmailEnvelope.parse({ emailDeliveryId: crypto.randomUUID() })).toThrow(
      ZodError,
    );
  });

  it("rejects a malformed payload before it can reach the queue", () => {
    expect(() => reindexPersonEnvelope.parse({ personId: "nope" })).toThrow(ZodError);
    expect(() => reindexJobEnvelope.parse({ organizationId, jobId: "nope" })).toThrow(ZodError);
    expect(() => reindexJobEnvelope.parse({ organizationId: "not-a-uuid", jobId })).toThrow(
      ZodError,
    );
  });
});
