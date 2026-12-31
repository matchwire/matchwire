import { parseCrontab } from "graphile-worker";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";
import { BRIEF_REVISION_SCAN_SCHEDULE, BRIEF_REVISION_SCAN_TASK } from "./brief-revision-scan";
import { SHARING_END_SWEEP_SCHEDULE, SHARING_END_SWEEP_TASK } from "./sharing-end-sweep";
import {
  CANDIDATE_AGENT_ASSESS_SCHEDULE,
  CANDIDATE_AGENT_ASSESS_TASK,
} from "./candidate-agent-assess";
import {
  CANDIDATE_AGENT_EXECUTE_SCHEDULE,
  CANDIDATE_AGENT_EXECUTE_TASK,
} from "./candidate-agent-execute";
import { CANDIDATE_AGENT_SCAN_SCHEDULE, CANDIDATE_AGENT_SCAN_TASK } from "./candidate-agent-scan";
import {
  INTERVIEW_SLOT_NUDGE_CRON_MINUTES,
  INTERVIEW_SLOT_NUDGE_TASK,
} from "./interview-slot-nudge-notifications";
import {
  INTERVIEW_SLOT_SWEEP_CRON_MINUTES,
  INTERVIEW_SLOT_SWEEP_TASK,
} from "./interview-slot-sweep";
import { JOB_FIT_SCAN_SCHEDULE, JOB_FIT_SCAN_TASK } from "./job-fit-scan";
import {
  MATCH_RECOMPUTE_ALL_SCHEDULE,
  MATCH_RECOMPUTE_ALL_TASK,
  MATCH_RECOMPUTE_OWNER_TASK,
  matchRecomputeOwnerEnvelope,
} from "./match-recompute";
import { MESSAGE_DIGEST_CRON_MINUTES, MESSAGE_DIGEST_TASK } from "./message-digest";
import { EXHAUSTED_JOBS_SCHEDULE, EXHAUSTED_JOBS_TASK } from "./exhausted-jobs";
import { OAUTH_TOKEN_PURGE_SCHEDULE, OAUTH_TOKEN_PURGE_TASK } from "./oauth-token-purge";
import { OCCUPATION_NORMALIZE_SCHEDULE, OCCUPATION_NORMALIZE_TASK } from "./occupation-normalize";
import { OCCUPATION_SWEEP_SCHEDULE, OCCUPATION_SWEEP_TASK } from "./occupation-sweep";
import { ORG_SIGNUP_PURGE_SCHEDULE, ORG_SIGNUP_PURGE_TASK } from "./org-signup-purge";
import {
  PHONE_VERIFICATION_PURGE_SCHEDULE,
  PHONE_VERIFICATION_PURGE_TASK,
} from "./phone-verification-purge";
import {
  PARTITION_MAINTENANCE_SCHEDULE,
  PARTITION_MAINTENANCE_TASK,
} from "./partition-maintenance";
import { RECHECK_REVOCATION_SCHEDULE, RECHECK_REVOCATION_TASK } from "./recheck-revocation";
import { WORKER_CRON_MONITORS, WORKER_CRONTAB } from "./runner";
import { STORED_FILE_SWEEP_SCHEDULE, STORED_FILE_SWEEP_TASK } from "./stored-file-sweep";
import { taskList } from "./tasks";

/**
 * Task registration and Zod envelope validation cover the queue seam. The
 * pipeline behavior itself
 * is covered by @matchwire/rag's real-DB tests.
 */

// With DATABASE_URL blanked, any accidental DB access fails with
// "DATABASE_URL is not set" — so a ZodError proves the envelope rejected
// BEFORE any DB access.
afterEach(() => {
  vi.unstubAllEnvs();
});

const helpers = {} as never;

describe("taskList", () => {
  it("registers the rag re-index tasks and drops ingest-person", () => {
    expect(Object.keys(taskList)).toContain("rag:reindex_person");
    expect(Object.keys(taskList)).toContain("rag:reindex_job");
    expect(Object.keys(taskList)).not.toContain("ingest-person");
    expect(typeof taskList["rag:reindex_person"]).toBe("function");
    expect(typeof taskList["rag:reindex_job"]).toBe("function");
  });

  it("registers the one-off rag:reembed_all rebuild, and it rejects a payload without a scope before any DB access", async () => {
    expect(Object.keys(taskList)).toContain("rag:reembed_all");
    vi.stubEnv("DATABASE_URL", "");
    const task = taskList["rag:reembed_all"];
    if (typeof task !== "function") throw new Error("task not registered");
    await expect(task({ scope: "everything" }, helpers)).rejects.toThrow(ZodError);
  });

  it("does not register notifications:evaluate_subscriptions — the saved-search evaluator retired (ADR-0134)", () => {
    expect(Object.keys(taskList)).not.toContain("notifications:evaluate_subscriptions");
  });

  it("does not register occupations:classify_job — the job-occupation classifier retired", () => {
    expect(Object.keys(taskList)).not.toContain("occupations:classify_job");
  });

  it("registers the notifications:conversion_nudge task", () => {
    expect(Object.keys(taskList)).toContain("notifications:conversion_nudge");
    expect(typeof taskList["notifications:conversion_nudge"]).toBe("function");
  });

  it("registers the notifications:evaluation_reminder task", () => {
    expect(Object.keys(taskList)).toContain("notifications:evaluation_reminder");
    expect(typeof taskList["notifications:evaluation_reminder"]).toBe("function");
  });

  it("registers the notifications:interview_debrief_reminder task", () => {
    expect(Object.keys(taskList)).toContain("notifications:interview_debrief_reminder");
    expect(typeof taskList["notifications:interview_debrief_reminder"]).toBe("function");
  });

  it("registers the notifications:deliver_person_webhook task", () => {
    expect(Object.keys(taskList)).toContain("notifications:deliver_person_webhook");
    expect(typeof taskList["notifications:deliver_person_webhook"]).toBe("function");
  });

  it("registers the notifications:deliver_sms task", () => {
    expect(Object.keys(taskList)).toContain("notifications:deliver_sms");
    expect(typeof taskList["notifications:deliver_sms"]).toBe("function");
  });

  it("registers the sms:delete_provider_record task, and it rejects a payload without a message id before it reads any configuration", async () => {
    expect(Object.keys(taskList)).toContain("sms:delete_provider_record");
    // With no provider a well-formed payload fails on the configuration, so a
    // ZodError proves the envelope refused first.
    vi.stubEnv("MW_SMS_PROVIDER", "");
    const task = taskList["sms:delete_provider_record"];
    if (typeof task !== "function") throw new Error("task not registered");
    await expect(task({ providerMessageId: null }, helpers)).rejects.toThrow(ZodError);
    await expect(task({ providerMessageId: `SM${"0".repeat(32)}` }, helpers)).rejects.toThrow(
      "MW_SMS_PROVIDER",
    );
  });

  it("registers the agent:match_note_draft task", () => {
    expect(Object.keys(taskList)).toContain("agent:match_note_draft");
    expect(typeof taskList["agent:match_note_draft"]).toBe("function");
  });

  it("registers the agent:conversation_reply_draft task, and it rejects a payload without its ids before any DB access", async () => {
    expect(Object.keys(taskList)).toContain("agent:conversation_reply_draft");
    vi.stubEnv("DATABASE_URL", "");
    const task = taskList["agent:conversation_reply_draft"];
    if (typeof task !== "function") throw new Error("task not registered");
    await expect(task({ threadId: "not-a-uuid" }, helpers)).rejects.toThrow(ZodError);
  });

  it("registers the agent:job_fit_person_rejudge task, and it rejects a payload without a person id before any DB access", async () => {
    expect(Object.keys(taskList)).toContain("agent:job_fit_person_rejudge");
    vi.stubEnv("DATABASE_URL", "");
    const task = taskList["agent:job_fit_person_rejudge"];
    if (typeof task !== "function") throw new Error("task not registered");
    await expect(task({ personId: "not-a-uuid" }, helpers)).rejects.toThrow(ZodError);
    await expect(task({}, helpers)).rejects.toThrow(ZodError);
  });

  it("notifications:deliver_sms rejects a payload without its ids before any DB access", async () => {
    vi.stubEnv("DATABASE_URL", "");
    const task = taskList["notifications:deliver_sms"];
    if (typeof task !== "function") throw new Error("task not registered");
    await expect(task({ smsDeliveryId: "not-a-uuid" }, helpers)).rejects.toThrow(ZodError);
  });

  it("rag:reindex_person rejects a non-uuid personId before any DB access", async () => {
    vi.stubEnv("DATABASE_URL", "");
    const task = taskList["rag:reindex_person"];
    if (typeof task !== "function") throw new Error("task not registered");
    await expect(
      task({ organizationId: crypto.randomUUID(), personId: "not-a-uuid" }, helpers),
    ).rejects.toThrow(ZodError);
  });

  it("rag:reindex_job rejects a non-uuid jobId before any DB access", async () => {
    vi.stubEnv("DATABASE_URL", "");
    const task = taskList["rag:reindex_job"];
    if (typeof task !== "function") throw new Error("task not registered");
    await expect(
      task({ organizationId: crypto.randomUUID(), jobId: "not-a-uuid" }, helpers),
    ).rejects.toThrow(ZodError);
  });

  it("does not register notifications:publish_footprints", () => {
    expect(Object.keys(taskList)).not.toContain("notifications:publish_footprints");
  });

  it("does not register talent_pools:apply_rules (the rule lane retired, ADR-0141)", () => {
    expect(Object.keys(taskList)).not.toContain("talent_pools:apply_rules");
  });

  it("registers both match recompute tasks", () => {
    expect(typeof taskList[MATCH_RECOMPUTE_OWNER_TASK]).toBe("function");
    expect(typeof taskList[MATCH_RECOMPUTE_ALL_TASK]).toBe("function");
  });

  it("match:recompute_owner rejects a malformed payload before any DB access", async () => {
    vi.stubEnv("DATABASE_URL", "");
    const task = taskList[MATCH_RECOMPUTE_OWNER_TASK];
    if (typeof task !== "function") throw new Error("task not registered");
    await expect(
      task({ ownerType: "person", ownerId: "not-a-uuid", fanOut: true }, helpers),
    ).rejects.toThrow(ZodError);
    // The same envelope the chain and the fan-out produce.
    expect(() =>
      matchRecomputeOwnerEnvelope.parse({
        ownerType: "job",
        ownerId: crypto.randomUUID(),
        fanOut: false,
      }),
    ).not.toThrow();
  });
});

describe("WORKER_CRONTAB", () => {
  it("omits notifications:publish_footprints and registers every scheduled task", () => {
    const items = parseCrontab(WORKER_CRONTAB);
    expect(items.map((item) => item.task)).not.toContain("notifications:publish_footprints");
    // Every scheduled task must be registered, or the worker rejects the run.
    for (const item of items) {
      expect(Object.keys(taskList)).toContain(item.task);
    }
  });

  it("schedules exactly the known task set — the monthly-cap resume is DERIVED, so no reset/resume task may ever appear here", () => {
    // Identity, not a floor (a floor testifies the walk ran, never its scope):
    // adding any scheduled task — a usage reset, a pause sweep — turns this
    // red and forces the zero-stored-state discussion out loud.
    expect(
      parseCrontab(WORKER_CRONTAB)
        .map((item) => item.task)
        .sort(),
    ).toEqual([
      "agent:brief_revision_scan",
      "agent:candidate_assess",
      "agent:candidate_execute",
      "agent:candidate_scan",
      "agent:job_fit_scan",
      "capture:partition_maintenance",
      "consent:sharing_end_sweep",
      "match:card_sweep",
      "match:recompute_all",
      "notifications:conversion_nudge",
      "notifications:evaluation_reminder",
      "notifications:interview_debrief_reminder",
      "notifications:interview_reminder",
      "notifications:interview_result",
      "notifications:interview_slot_nudge",
      "notifications:message_digest",
      "oauth:token_purge",
      "occupation:normalize",
      "occupation:sweep_unreferenced",
      "org:signup_purge",
      "phone:verification_purge",
      "publication:deliver",
      "publication:expiry_sweep",
      "queue:exhausted_jobs",
      "scheduling:interview_slot_sweep",
      "storage:sweep_unnamed_files",
      "verification:recheck_revocation",
    ]);
  });

  it("schedules the sharing-end sweep HOURLY with a registered task", () => {
    const entry = parseCrontab(WORKER_CRONTAB).find((item) => item.task === SHARING_END_SWEEP_TASK);
    if (entry === undefined) throw new Error("sharing-end sweep cron entry not registered");
    expect(taskList[SHARING_END_SWEEP_TASK]).toBeTypeOf("function");
    // Cadence, MEASURED — not the name's presence. Exactly one minute per
    // hour fires, and it fires in every hour: the grace is days long, so an
    // hour of sweep latency is invisible, while a minutely spelling would
    // walk the whole open-room set 60× more often for nothing.
    const day = { date: 4, month: 7, dow: 5 };
    for (let min = 0; min < 60; min += 1) {
      expect(entry.match({ ...day, hour: 13, min }), `min=${min}`).toBe(min === 15);
    }
    for (let hour = 0; hour < 24; hour += 1) {
      expect(entry.match({ ...day, hour, min: 15 }), `hour=${hour}`).toBe(true);
    }
  });

  it("schedules notifications:message_digest every 15 minutes with a registered task", () => {
    const items = parseCrontab(WORKER_CRONTAB);
    const digestEntry = items.find((item) => item.task === MESSAGE_DIGEST_TASK);
    if (digestEntry === undefined) throw new Error("message digest cron entry not registered");
    expect(typeof taskList[MESSAGE_DIGEST_TASK]).toBe("function");
    // Every MESSAGE_DIGEST_CRON_MINUTES minutes, any hour/date/month/dow.
    const digest = { hour: 13, date: 4, month: 7, dow: 5 };
    for (let min = 0; min < 60; min += 1) {
      expect(digestEntry.match({ ...digest, min })).toBe(min % MESSAGE_DIGEST_CRON_MINUTES === 0);
    }
  });

  it("schedules the slot-nudge scan and expiry sweep every 15 minutes with registered tasks (AC13)", () => {
    const items = parseCrontab(WORKER_CRONTAB);
    const entries = [
      [INTERVIEW_SLOT_NUDGE_TASK, INTERVIEW_SLOT_NUDGE_CRON_MINUTES],
      [INTERVIEW_SLOT_SWEEP_TASK, INTERVIEW_SLOT_SWEEP_CRON_MINUTES],
    ] as const;
    for (const [task, cadence] of entries) {
      const entry = items.find((item) => item.task === task);
      if (entry === undefined) throw new Error(`${task} cron entry not registered`);
      expect(typeof taskList[task]).toBe("function");
      // Every `cadence` minutes, any hour/date/month/dow.
      const digest = { hour: 13, date: 4, month: 7, dow: 5 };
      for (let min = 0; min < 60; min += 1) {
        expect(entry.match({ ...digest, min }), `${task} min=${min}`).toBe(min % cadence === 0);
      }
    }
  });

  it("fires each moved daily at its new instant ONLY — 24-hour sweep per task", () => {
    const items = parseCrontab(WORKER_CRONTAB);
    // [task, UTC hour, UTC minute] — the 15:30 pre-window purge, the 15:45
    // removal of unnamed files, the nightly window (16:00–17:30), the 18:30
    // phone-verification purge, the safety nets (19:00/19:30/21:00), the 22:30
    // morning-floor anchor, and the 00:00 (09:00 JST) count of jobs that used
    // up their attempts.
    const pins = [
      [EXHAUSTED_JOBS_TASK, 0, 0],
      [OAUTH_TOKEN_PURGE_TASK, 15, 30],
      [STORED_FILE_SWEEP_TASK, 15, 45],
      [CANDIDATE_AGENT_SCAN_TASK, 16, 0],
      [RECHECK_REVOCATION_TASK, 16, 30],
      [PARTITION_MAINTENANCE_TASK, 17, 0],
      [ORG_SIGNUP_PURGE_TASK, 17, 30],
      [PHONE_VERIFICATION_PURGE_TASK, 18, 30],
      [CANDIDATE_AGENT_ASSESS_TASK, 19, 0],
      [JOB_FIT_SCAN_TASK, 19, 30],
      [BRIEF_REVISION_SCAN_TASK, 21, 0],
      [CANDIDATE_AGENT_EXECUTE_TASK, 22, 30],
    ] as const;
    const digest = { date: 4, month: 7, dow: 5 };
    for (const [task, atHour, atMin] of pins) {
      const entry = items.find((item) => item.task === task);
      if (entry === undefined) throw new Error(`${task} cron entry not registered`);
      expect(typeof taskList[task]).toBe("function");
      for (let hour = 0; hour < 24; hour += 1) {
        for (const min of [0, 15, 30, 45]) {
          expect(entry.match({ ...digest, hour, min }), `${task} hour=${hour} min=${min}`).toBe(
            hour === atHour && min === atMin,
          );
        }
      }
    }
  });

  it("schedules match:recompute_all daily at 18:00 UTC only, and never match:recompute_owner", () => {
    const items = parseCrontab(WORKER_CRONTAB);
    const tasks = items.map((item) => item.task);
    // The owner task is enqueued by the reindex chain and the fan-out, never by the clock.
    expect(tasks).not.toContain(MATCH_RECOMPUTE_OWNER_TASK);
    const walk = items.find((item) => item.task === MATCH_RECOMPUTE_ALL_TASK);
    if (walk === undefined) throw new Error("match recompute cron entry not registered");
    expect(typeof taskList[MATCH_RECOMPUTE_ALL_TASK]).toBe("function");
    // This run must fit between maintenance and the nightly model jobs.
    const digest = { date: 4, month: 7, dow: 5 };
    for (let hour = 0; hour < 24; hour += 1) {
      for (const min of [0, 18, 30]) {
        expect(walk.match({ ...digest, hour, min }), `hour=${hour} min=${min}`).toBe(
          hour === 18 && min === 0,
        );
      }
    }
    // No other entry shares 18:00 on the hour except the minute-cadence tasks.
    const at18 = items
      .filter((item) => item.match({ ...digest, hour: 18, min: 0 }))
      .map((item) => item.task)
      .filter((task) => !/^notifications:|^scheduling:|^publication:/.test(task));
    expect(at18).toEqual([MATCH_RECOMPUTE_ALL_TASK]);
  });
});

function pinMonitorValueIdentity() {
  const expected: Record<string, string> = {
    [RECHECK_REVOCATION_TASK]: RECHECK_REVOCATION_SCHEDULE,
    [PARTITION_MAINTENANCE_TASK]: PARTITION_MAINTENANCE_SCHEDULE,
    [ORG_SIGNUP_PURGE_TASK]: ORG_SIGNUP_PURGE_SCHEDULE,
    [OAUTH_TOKEN_PURGE_TASK]: OAUTH_TOKEN_PURGE_SCHEDULE,
    [STORED_FILE_SWEEP_TASK]: STORED_FILE_SWEEP_SCHEDULE,
    [SHARING_END_SWEEP_TASK]: SHARING_END_SWEEP_SCHEDULE,
    [PHONE_VERIFICATION_PURGE_TASK]: PHONE_VERIFICATION_PURGE_SCHEDULE,
    [CANDIDATE_AGENT_SCAN_TASK]: CANDIDATE_AGENT_SCAN_SCHEDULE,
    [CANDIDATE_AGENT_ASSESS_TASK]: CANDIDATE_AGENT_ASSESS_SCHEDULE,
    [CANDIDATE_AGENT_EXECUTE_TASK]: CANDIDATE_AGENT_EXECUTE_SCHEDULE,
    [JOB_FIT_SCAN_TASK]: JOB_FIT_SCAN_SCHEDULE,
    [BRIEF_REVISION_SCAN_TASK]: BRIEF_REVISION_SCAN_SCHEDULE,
    [MATCH_RECOMPUTE_ALL_TASK]: MATCH_RECOMPUTE_ALL_SCHEDULE,
    [OCCUPATION_NORMALIZE_TASK]: OCCUPATION_NORMALIZE_SCHEDULE,
    [OCCUPATION_SWEEP_TASK]: OCCUPATION_SWEEP_SCHEDULE,
    [EXHAUSTED_JOBS_TASK]: EXHAUSTED_JOBS_SCHEDULE,
  };
  for (const [task, schedule] of Object.entries(expected)) {
    expect(WORKER_CRON_MONITORS[task]?.schedule.value, task).toBe(schedule);
  }
}

describe("WORKER_CRON_MONITORS", () => {
  it("builds every daily/weekly monitor value from the task file's own schedule constant", () => {
    // Value identity against the imported constants: a monitor that drifts
    // from its task file's constant goes red here even if the mirror guard's
    // crontab side drifted with it.
    pinMonitorValueIdentity();
  });
});
