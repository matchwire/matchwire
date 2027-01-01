import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  addedNotificationKindDisplayNames,
  CANDIDATE_NOTIFICATION_FOLDED_KINDS,
  CANDIDATE_NOTIFICATION_PREFERENCE_KINDS,
  CANDIDATE_NOTIFICATION_RECIPIENT_KINDS,
  CORE_NOTIFICATION_KINDS,
  CORE_NOTIFICATION_SUBJECT_KINDS,
  coreNotificationKindSchema,
  coreNotificationSubjectKindSchema,
  isDormantNotificationKind,
  isNotificationPreferenceKind,
  isJobScopedNotificationKind,
  isStaffNotificationRecipientKind,
  jobScopedNotificationKinds,
  NOTIFICATION_ADDRESSEES,
  NOTIFICATION_EMAIL_EXCLUDED_KINDS,
  NOTIFICATION_KIND_MAP,
  NOTIFICATION_PREFERENCE_DEFAULTS,
  NOTIFICATION_PREFERENCE_KIND_FOLDS,
  NOTIFICATION_PREFERENCE_KINDS,
  NOTIFICATION_SMS_KINDS,
  NOTIFICATION_WORK_CLASS,
  NOTIFICATION_WORK_CLASSES,
  isSmsNotificationKind,
  notificationChannelSchema,
  type NotificationEvent,
  notificationEventSchema,
  notificationKindHasWorkArm,
  notificationKindMeaning,
  type NotificationKind,
  notificationKindSchema,
  notificationKindSpec,
  notificationKinds,
  notificationPreferenceKindFor,
  notificationRecipientRealmsFor,
  REALMLESS_NOTIFICATION_KINDS,
  notificationSubjectKindSchema,
  notificationSubjectKinds,
  seatScopedNotificationKinds,
  subscribableJobScopedNotificationKinds,
  notificationWorkClassesOf,
  STAFF_NOTIFICATION_PREFERENCE_KINDS,
  staffNotificationPreferenceRowsFor,
} from "./notification";
import { catchallType, collectObjectDefs } from "./test-helpers";
import { NOTIFICATION_EVENT_VERSION } from "./version";
import { visibilityAtLeast } from "./disclosure";

/**
 * The notification vocabulary is irreversible because it is stored in rows
 * from day one. The exhaustive kind map and the seam's strict input contract
 * guard every write.
 */

/**
 * Literal value sets keep the additive notification vocabulary independent
 * from the implementation enums under test.
 */
const documentedSets = [
  [
    "notification_deliveries.kind",
    notificationKindSchema,
    notificationKinds,
    [
      "new_candidate",
      "profile_view",
      "recommendation",
      "message_received",
      "proposal_received",
      "mutual_interest",
      "interview_schedule_updated",
      "candidacy_stage_changed",
      "job_published",
      "webhook_endpoint_disabled",
      "evaluation_requested",
      "evaluation_reminder",
      "candidacy_advance_pending",
      "interview_slot_responded",
      "counter_request_received",
      "counter_request_resolved",
      "interview_completed",
      "interview_result_recorded",
      "interview_reminder",
      "interview_debrief_reminder",
      "interview_slot_response_nudge",
      "interview_slot_confirmation_nudge",
      "material_disclosure_opened",
      "material_request_received",
      "material_request_answered",
      "material_request_resolved",
      "agreement_recorded",
      "agreement_answered",
      "proposal_requested",
      "interview_cancelled",
    ],
  ],
  [
    "notification_deliveries.channel",
    notificationChannelSchema,
    () => notificationChannelSchema.options,
    ["in_app", "webhook", "email", "push", "person_webhook", "sms"],
  ],
  [
    "notification_deliveries.subject_kind",
    notificationSubjectKindSchema,
    notificationSubjectKinds,
    ["person", "job", "organization", "candidacy", "thread", "webhook_endpoint", "agreement"],
  ],
] as const;

describe("notification enum gates", () => {
  it.each(documentedSets)(
    "%s accepts exactly the documented value set",
    (_name, schema, options, values) => {
      expect([...options()]).toEqual([...values]);
      for (const value of values) {
        expect(schema.safeParse(value).success).toBe(true);
      }
    },
  );

  it.each(documentedSets)("%s rejects arbitrary strings", (_name, schema, options) => {
    for (const bad of ["", "arbitrary_string", "IN_APP", "new_candidate ", "email", "42"]) {
      if ((options() as readonly string[]).includes(bad)) continue;
      expect(schema.safeParse(bad).success).toBe(false);
    }
  });
});

function expectJobSubjectForSecondAxis() {
  for (const kind of notificationKinds()) {
    const spec = NOTIFICATION_KIND_MAP[kind];
    if (spec.additionalSubjectKinds !== undefined) expect(spec.subjectKind, kind).toBe("job");
  }
}

describe("notificationKindMeaning", () => {
  it("describes every core event, including historical ones", () => {
    for (const kind of CORE_NOTIFICATION_KINDS) {
      expect(notificationKindMeaning(kind), kind).toMatch(/^\S.+[.]$/);
    }
    expect(notificationKindMeaning("new_candidate")).toContain("applied");
    expect(notificationKindMeaning("counter_request_received")).toContain("discuss terms");
  });

  it("distinguishes the decisions that were pending", () => {
    expect(notificationKindMeaning("candidacy_advance_pending")).toBe(
      "The company had a selection decision to make.",
    );
    expect(notificationKindMeaning("interview_slot_response_nudge")).toContain(
      "The candidate had yet to answer",
    );
    expect(notificationKindMeaning("interview_slot_confirmation_nudge")).toContain(
      "The company had yet to confirm",
    );
  });

  it("does not infer attendance, a side or a sharing outcome", () => {
    expect(notificationKindMeaning("interview_completed")).toBe(
      "The scheduled end of the interview passed.",
    );
    expect(notificationKindMeaning("interview_result_recorded")).toBe(
      "A positive interview decision was recorded.",
    );
    expect(notificationKindMeaning("material_request_resolved")).toBe(
      "The candidate answered a sharing request.",
    );
  });
});

describe("NOTIFICATION_KIND_MAP", () => {
  it("gates every person-subject kind at anonymous or higher", () => {
    for (const [kind, spec] of Object.entries(NOTIFICATION_KIND_MAP)) {
      if (spec.subjectKind !== "person") continue;
      expect(spec.disclosure.gated, kind).toBe(true);
      if (spec.disclosure.gated) {
        expect(visibilityAtLeast(spec.disclosure.minimumLevel, "anonymous"), kind).toBe(true);
      }
    }
  });

  it("maps Stage 1 subjects and discloses the organization for profile views without naming the viewer", () => {
    expect(NOTIFICATION_KIND_MAP.profile_view).toEqual({
      subjectKind: "organization",
      disclosure: { gated: false },
    });
    // Dormant: the person subject and its gate stay, and the mark says that no new row comes.
    expect(NOTIFICATION_KIND_MAP.new_candidate).toEqual({
      subjectKind: "person",
      dormant: true,
      disclosure: { gated: true, minimumLevel: "anonymous" },
    });
    expect(NOTIFICATION_KIND_MAP.recommendation).toEqual({
      subjectKind: "person",
      dormant: true,
      disclosure: { gated: true, minimumLevel: "anonymous" },
    });
  });

  it("maps the agreement pair (ADR-0229): the record to an ungated agreement subject, the answer to an ungated thread subject", () => {
    expect(NOTIFICATION_KIND_MAP.agreement_recorded).toEqual({
      subjectKind: "agreement",
      disclosure: { gated: false },
    });
    expect(NOTIFICATION_KIND_MAP.agreement_answered).toEqual({
      subjectKind: "thread",
      disclosure: { gated: false },
    });
    expect(NOTIFICATION_WORK_CLASS.agreement_recorded).toBe("decision_needed");
    expect(NOTIFICATION_WORK_CLASS.agreement_answered).toBe("decision_needed");
    expect(isNotificationPreferenceKind("agreement_recorded")).toBe(true);
    expect(isNotificationPreferenceKind("agreement_answered")).toBe(true);
  });

  it("maps proposal_requested (ADR-0231) to an ungated thread subject as staff work — the agreement_answered posture, no decision seat", () => {
    expect(NOTIFICATION_KIND_MAP.proposal_requested).toEqual({
      subjectKind: "thread",
      disclosure: { gated: false },
    });
    expect(NOTIFICATION_WORK_CLASS.proposal_requested).toBe("decision_needed");
    expect(isNotificationPreferenceKind("proposal_requested")).toBe(true);
    expect(NOTIFICATION_PREFERENCE_DEFAULTS.proposal_requested).toEqual({
      email: true,
      push: true,
      sms: false,
    });
  });

  it("maps proposal_received to an ungated organization (one item per company) and mutual_interest to a gated person", () => {
    expect(NOTIFICATION_KIND_MAP.proposal_received).toEqual({
      subjectKind: "organization",
      seatScoped: true,
      disclosure: { gated: false },
    });
    expect(NOTIFICATION_KIND_MAP.mutual_interest).toEqual({
      subjectKind: "person",
      jobScoped: true,
      disclosure: { gated: true, minimumLevel: "anonymous" },
    });
  });

  it("maps interview_schedule_updated to an ungated candidacy subject — the slot's one parent", () => {
    expect(NOTIFICATION_KIND_MAP.interview_schedule_updated).toEqual({
      subjectKind: "candidacy",
      disclosure: { gated: false },
    });
  });

  it("maps lifecycle kinds to their ungated candidacy, job, or endpoint subjects", () => {
    expect(NOTIFICATION_KIND_MAP.candidacy_stage_changed).toEqual({
      subjectKind: "candidacy",
      disclosure: { gated: false },
    });
    expect(NOTIFICATION_KIND_MAP.job_published).toEqual({
      subjectKind: "job",
      disclosure: { gated: false },
    });
    expect(NOTIFICATION_KIND_MAP.webhook_endpoint_disabled).toEqual({
      subjectKind: "webhook_endpoint",
      disclosure: { gated: false },
    });
  });

  it("maps evaluation_requested to an ungated job subject, with the agreed terms as the seat's other axis (ADR-0229)", () => {
    expect(NOTIFICATION_KIND_MAP.evaluation_requested).toEqual({
      subjectKind: "job",
      additionalSubjectKinds: ["agreement"],
      disclosure: { gated: false },
    });
    // The seat-keyed ledger kinds all carry the second axis; every other
    // kind keeps one subject.
    for (const kind of [
      "evaluation_requested",
      "evaluation_reminder",
      "material_request_received",
      "material_request_answered",
      "material_request_resolved",
    ] as const) {
      expect(NOTIFICATION_KIND_MAP[kind].additionalSubjectKinds, kind).toEqual(["agreement"]);
    }
    expectJobSubjectForSecondAxis();
  });

  it("maps staff decision kinds to ungated candidacy subjects; advance rides its own row and the slot response folds", () => {
    expect(NOTIFICATION_KIND_MAP.candidacy_advance_pending).toEqual({
      subjectKind: "candidacy",
      disclosure: { gated: false },
    });
    expect(NOTIFICATION_KIND_MAP.interview_slot_responded).toEqual({
      subjectKind: "candidacy",
      disclosure: { gated: false },
    });
    expect(isNotificationPreferenceKind("candidacy_advance_pending")).toBe(true);
    expect(isNotificationPreferenceKind("interview_slot_responded")).toBe(false);
    expect(notificationPreferenceKindFor("interview_slot_responded")).toBe(
      "interview_schedule_updated",
    );
  });

  it("maps interview_reminder to an ungated candidacy subject, riding email/push preferences", () => {
    expect(NOTIFICATION_KIND_MAP.interview_reminder).toEqual({
      subjectKind: "candidacy",
      disclosure: { gated: false },
    });
    expect(isNotificationPreferenceKind("interview_reminder")).toBe(true);
  });

  it("maps the slot-nudge pair to ungated candidacy subjects", () => {
    for (const kind of [
      "interview_slot_response_nudge",
      "interview_slot_confirmation_nudge",
    ] as const) {
      expect(NOTIFICATION_KIND_MAP[kind]).toEqual({
        subjectKind: "candidacy",
        disclosure: { gated: false },
      });
    }
    // Candidates can mute response reminders separately. Staff confirmation reminders
    // follow the schedule preference.
    expect(isNotificationPreferenceKind("interview_slot_response_nudge")).toBe(true);
    expect(isNotificationPreferenceKind("interview_slot_confirmation_nudge")).toBe(false);
  });

  it("maps material_disclosure_opened to an ungated organization subject, announcement-only off email/push", () => {
    expect(NOTIFICATION_KIND_MAP.material_disclosure_opened).toEqual({
      subjectKind: "organization",
      seatScoped: true,
      disclosure: { gated: false },
    });
    expect(NOTIFICATION_WORK_CLASS.material_disclosure_opened).toBe("announcement");
    expect(isNotificationPreferenceKind("material_disclosure_opened")).toBe(false);
  });
});

describe("NOTIFICATION_WORK_CLASS (ADR-0147)", () => {
  it("closes every assignment (plain and per-arm) over the five-class vocabulary", () => {
    for (const kind of notificationKinds()) {
      for (const workClass of notificationWorkClassesOf(kind)) {
        expect(NOTIFICATION_WORK_CLASSES, kind).toContain(workClass);
      }
    }
  });

  it("pins info_needed as the reserved seat: the vocabulary holds it, no kind or arm carries it yet", () => {
    expect(NOTIFICATION_WORK_CLASSES).toContain("info_needed");
    const carriers = notificationKinds().filter((kind) =>
      notificationWorkClassesOf(kind).includes("info_needed"),
    );
    expect(carriers).toEqual([]);
  });

  it("splits interview_schedule_updated by slot status: proposed decides, confirmed carries the deadline, cancelled is the exception", () => {
    expect(NOTIFICATION_WORK_CLASS.interview_schedule_updated).toEqual({
      proposed: "decision_needed",
      confirmed: "deadline",
      cancelled: "exception",
    });
  });

  it("splits candidacy_stage_changed by target state: only offered decides and only declined is the exception", () => {
    expect(NOTIFICATION_WORK_CLASS.candidacy_stage_changed).toEqual({
      applied: "announcement",
      screening_passed: "announcement",
      interviewing: "announcement",
      offered: "decision_needed",
      accepted: "announcement",
      converted: "announcement",
      withdrawn: "announcement",
      declined: "exception",
    });
  });

  it("admits only kinds with a work arm to the external-channel preference rows", () => {
    for (const kind of NOTIFICATION_PREFERENCE_KINDS) {
      expect(notificationKindHasWorkArm(kind), kind).toBe(true);
    }
  });

  it("keeps every announcement-only kind off the external channels (full-kind sweep)", () => {
    for (const kind of notificationKinds()) {
      if (!notificationKindHasWorkArm(kind)) {
        expect(isNotificationPreferenceKind(kind), kind).toBe(false);
      }
    }
  });

  it("has retired interview_result_recorded from the preference rows and defaults", () => {
    expect(isNotificationPreferenceKind("interview_result_recorded")).toBe(false);
    expect(Object.keys(NOTIFICATION_PREFERENCE_DEFAULTS)).not.toContain(
      "interview_result_recorded",
    );
    expect(NOTIFICATION_PREFERENCE_KINDS).not.toContain("interview_result_recorded");
  });

  it("notifies candidates about a sharing request but neither receipt", () => {
    expect(NOTIFICATION_WORK_CLASS.material_request_received).toBe("decision_needed");
    expect(isNotificationPreferenceKind("material_request_received")).toBe(true);
    expect(NOTIFICATION_PREFERENCE_DEFAULTS.material_request_received).toEqual({
      email: true,
      push: true,
      sms: false,
    });
    for (const kind of ["material_request_answered", "material_request_resolved"] as const) {
      expect(NOTIFICATION_WORK_CLASS[kind]).toBe("announcement");
      expect(isNotificationPreferenceKind(kind)).toBe(false);
    }
  });

  it("keeps candidate settings to kinds a candidate can actually receive", () => {
    expect(CANDIDATE_NOTIFICATION_PREFERENCE_KINDS).toEqual([
      "proposal_received",
      "mutual_interest",
      "interview_schedule_updated",
      "candidacy_stage_changed",
      "interview_completed",
      "interview_reminder",
      "interview_slot_response_nudge",
      "message_received",
      "agreement_recorded",
      "material_request_received",
    ]);
    expect(
      NOTIFICATION_PREFERENCE_KINDS.filter(
        (kind) => !(CANDIDATE_NOTIFICATION_PREFERENCE_KINDS as readonly string[]).includes(kind),
      ),
    ).toEqual([
      "candidacy_advance_pending",
      "evaluation_requested",
      "agreement_answered",
      "proposal_requested",
    ]);
  });
});

function expectRealmlessKindsAnswerNeitherRealm() {
  expect([...REALMLESS_NOTIFICATION_KINDS]).toEqual(["new_candidate", "counter_request_received"]);
  for (const kind of REALMLESS_NOTIFICATION_KINDS) {
    expect(notificationRecipientRealmsFor(kind), kind).toEqual({
      candidate: false,
      staff: false,
    });
    expect(isStaffNotificationRecipientKind(kind), kind).toBe(false);
  }
}

describe("staff preference rows and the slot fold", () => {
  it("carries the two staff-only kinds in the matrix, default-ON on both channels, each with a WORK arm", () => {
    for (const kind of ["candidacy_advance_pending", "evaluation_requested"] as const) {
      expect(isNotificationPreferenceKind(kind), kind).toBe(true);
      expect(NOTIFICATION_PREFERENCE_DEFAULTS[kind]).toEqual({
        email: true,
        push: true,
        sms: false,
      });
      expect(notificationKindHasWorkArm(kind), kind).toBe(true);
    }
  });

  it("has retired the confirmation nudge's own row (vocabulary and defaults)", () => {
    expect(isNotificationPreferenceKind("interview_slot_confirmation_nudge")).toBe(false);
    expect(Object.keys(NOTIFICATION_PREFERENCE_DEFAULTS)).not.toContain(
      "interview_slot_confirmation_nudge",
    );
  });

  it("new_candidate is DORMANT: out of the preference rows, defaults and staff matrix, still a member of the closed kind vocabulary", () => {
    expect(isNotificationPreferenceKind("new_candidate")).toBe(false);
    expect(Object.keys(NOTIFICATION_PREFERENCE_DEFAULTS)).not.toContain("new_candidate");
    expect(STAFF_NOTIFICATION_PREFERENCE_KINDS).not.toContain("new_candidate");
    expect(notificationKinds()).toContain("new_candidate");
    expect(NOTIFICATION_KIND_MAP.new_candidate).not.toHaveProperty("jobScoped");
  });

  it("folds the three slot-event kinds onto the schedule row and the reminder onto the request row, and is TOTAL (identity elsewhere)", () => {
    expect(NOTIFICATION_PREFERENCE_KIND_FOLDS).toEqual({
      interview_slot_responded: "interview_schedule_updated",
      interview_slot_confirmation_nudge: "interview_schedule_updated",
      interview_cancelled: "interview_schedule_updated",
      evaluation_reminder: "evaluation_requested",
      interview_debrief_reminder: "interview_completed",
    });
    for (const kind of notificationKinds()) {
      const row = notificationPreferenceKindFor(kind);
      const isSlotEventKind =
        kind === "interview_slot_responded" ||
        kind === "interview_slot_confirmation_nudge" ||
        kind === "interview_cancelled";
      if (isSlotEventKind) {
        expect(row, kind).toBe("interview_schedule_updated");
      } else if (kind === "evaluation_reminder") {
        expect(row, kind).toBe("evaluation_requested");
      } else if (kind === "interview_debrief_reminder") {
        expect(row, kind).toBe("interview_completed");
      } else {
        expect(row, kind).toBe(kind);
      }
    }
  });

  it("pins NOTIFICATION_EMAIL_EXCLUDED_KINDS empty — the seat stays, re-population is a decision", () => {
    expect(NOTIFICATION_EMAIL_EXCLUDED_KINDS).toEqual([]);
  });

  it("orders the staff rows as the mock canon and keeps them inside the preference vocabulary", () => {
    expect(STAFF_NOTIFICATION_PREFERENCE_KINDS).toEqual([
      "mutual_interest",
      "interview_schedule_updated",
      "interview_reminder",
      "interview_completed",
      "candidacy_advance_pending",
      "evaluation_requested",
      "message_received",
      "proposal_requested",
      "agreement_answered",
    ]);
    for (const kind of STAFF_NOTIFICATION_PREFERENCE_KINDS) {
      expect(isNotificationPreferenceKind(kind), kind).toBe(true);
    }
  });

  it("staffNotificationPreferenceRowsFor: evaluator=the evaluation row only; member/admin see every staff row", () => {
    expect(staffNotificationPreferenceRowsFor({ role: "evaluator" })).toEqual([
      "evaluation_requested",
    ]);
    for (const role of ["member", "admin"] as const) {
      expect(staffNotificationPreferenceRowsFor({ role })).toEqual(
        STAFF_NOTIFICATION_PREFERENCE_KINDS,
      );
    }
  });

  it("realm eligibility: staff-only kinds never consult the candidate leg, shared kinds consult candidate→staff, everything else stays candidate-only", () => {
    for (const kind of [
      "candidacy_advance_pending",
      "evaluation_requested",
      "evaluation_reminder",
      "interview_slot_responded",
      "interview_slot_confirmation_nudge",
      "agreement_answered",
      "proposal_requested",
    ] as const) {
      expect(notificationRecipientRealmsFor(kind), kind).toEqual({
        candidate: false,
        staff: true,
      });
    }
    // Shared rows: both realms, candidate resolution first (OQ2 default) —
    // and the one fold both sides receive (the company's cancellation
    // reaches the candidate, the candidate's reaches the owners).
    for (const kind of [
      "mutual_interest",
      "interview_schedule_updated",
      "interview_reminder",
      "interview_completed",
      "message_received",
      "interview_cancelled",
    ] as const) {
      expect(notificationRecipientRealmsFor(kind), kind).toEqual({ candidate: true, staff: true });
    }
    for (const kind of [
      "candidacy_stage_changed",
      "interview_slot_response_nudge",
      "interview_debrief_reminder",
      "job_published",
      "agreement_recorded",
      "material_request_received",
    ] as const) {
      expect(notificationRecipientRealmsFor(kind), kind).toEqual({ candidate: true, staff: false });
    }
    // A dormant staff notification must never become a candidate subscription.
    expectRealmlessKindsAnswerNeitherRealm();
    // The recipient-kind predicate is the rows plus the folds, nothing else.
    const staffRecipientKinds = notificationKinds().filter((kind) =>
      isStaffNotificationRecipientKind(kind),
    );
    expect(staffRecipientKinds.sort()).toEqual(
      [
        ...STAFF_NOTIFICATION_PREFERENCE_KINDS,
        "interview_slot_responded",
        "interview_slot_confirmation_nudge",
        "evaluation_reminder",
        "interview_cancelled",
      ].sort(),
    );
    // The candidate-side folds are exactly the two: the debrief re-ask and
    // the cancellation both sides receive.
    expect([...CANDIDATE_NOTIFICATION_FOLDED_KINDS]).toEqual([
      "interview_debrief_reminder",
      "interview_cancelled",
    ]);
  });
});

function personEvent(): NotificationEvent {
  return {
    schemaVersion: NOTIFICATION_EVENT_VERSION,
    kind: "new_candidate",
    organizationId: crypto.randomUUID(),
    recipientToken: crypto.randomUUID(),
    addressedTo: "staff",
    subject: {
      kind: "person",
      ref: crypto.randomUUID(),
      ownerOrganizationId: crypto.randomUUID(),
    },
    dedupeKey: "sub-1:token:1",
    occurredAt: new Date(),
  };
}

/** A valid non-person-subject event (no ownerOrganizationId). */
function jobEvent(): NotificationEvent {
  return {
    schemaVersion: NOTIFICATION_EVENT_VERSION,
    kind: "job_published",
    organizationId: crypto.randomUUID(),
    recipientToken: crypto.randomUUID(),
    addressedTo: "staff",
    subject: { kind: "job", ref: crypto.randomUUID() },
    occurredAt: new Date(),
  };
}

describe("notificationEventSchema", () => {
  it("accepts a valid person-subject event and a valid job-subject event", () => {
    expect(notificationEventSchema.safeParse(personEvent()).success).toBe(true);
    expect(notificationEventSchema.safeParse(jobEvent()).success).toBe(true);
  });

  it("is strict at every nesting level (recursive strict-walk) and rejects unknown keys", () => {
    const objects = collectObjectDefs(notificationEventSchema);
    expect(objects.length).toBeGreaterThanOrEqual(2);
    for (const def of objects) {
      expect(catchallType(def)).toBe("never");
    }
    expect(notificationEventSchema.safeParse({ ...personEvent(), unknownKey: 1 }).success).toBe(
      false,
    );
    const event = personEvent();
    expect(
      notificationEventSchema.safeParse({
        ...event,
        subject: { ...event.subject, payload: "PII smuggling" },
      }).success,
    ).toBe(false);
  });

  it("requires subject.ownerOrganizationId iff subject.kind is person", () => {
    const person = personEvent();
    expect(
      notificationEventSchema.safeParse({
        ...person,
        subject: { kind: "person", ref: person.subject.ref },
      }).success,
    ).toBe(false);

    const job = jobEvent();
    expect(
      notificationEventSchema.safeParse({
        ...job,
        subject: { ...job.subject, ownerOrganizationId: crypto.randomUUID() },
      }).success,
    ).toBe(false);
  });

  it("accepts any 5.x schemaVersion and rejects other majors (v4 has no acceptance window)", () => {
    expect(NOTIFICATION_EVENT_VERSION).toBe("5.0.0");
    expect(
      notificationEventSchema.safeParse({ ...personEvent(), schemaVersion: "5.7.2" }).success,
    ).toBe(true);
    expect(
      notificationEventSchema.safeParse({ ...personEvent(), schemaVersion: "4.0.0" }).success,
    ).toBe(false);
    expect(
      notificationEventSchema.safeParse({ ...personEvent(), schemaVersion: "6.0.0" }).success,
    ).toBe(false);
  });

  it("requires addressedTo and admits only the two sides", () => {
    expect([...NOTIFICATION_ADDRESSEES]).toEqual(["candidate", "staff"]);
    for (const addressedTo of NOTIFICATION_ADDRESSEES) {
      const event = { ...personEvent(), kind: "mutual_interest" as const, addressedTo };
      expect(notificationEventSchema.safeParse(event).success, addressedTo).toBe(true);
    }
    const { addressedTo: _side, ...withoutSide } = personEvent();
    const missing = notificationEventSchema.safeParse(withoutSide);
    expect(missing.success).toBe(false);
    expect(missing.error?.issues.map((issue) => issue.path)).toEqual([["addressedTo"]]);
    for (const outside of ["employer", "organization", "", null]) {
      const refused = notificationEventSchema.safeParse({ ...personEvent(), addressedTo: outside });
      expect(refused.success, String(outside)).toBe(false);
      expect(
        refused.error?.issues.map((issue) => issue.path),
        String(outside),
      ).toEqual([["addressedTo"]]);
    }
  });

  it("rejects an unknown kind and empty dedupeKey", () => {
    expect(notificationEventSchema.safeParse({ ...personEvent(), kind: "digest" }).success).toBe(
      false,
    );
    expect(notificationEventSchema.safeParse({ ...personEvent(), dedupeKey: "" }).success).toBe(
      false,
    );
  });
});

describe("jobScopedNotificationKinds (ADR-0187)", () => {
  it("is exactly the kinds whose events belong to one job — an identity pin, not a floor", () => {
    // Derived from the kind map, pinned by identity so a kind whose subject
    // moves (or a person kind that gains or loses jobScoped) changes this
    // list on purpose, never silently.
    expect([...jobScopedNotificationKinds()]).toEqual([
      "message_received",
      "mutual_interest",
      "interview_schedule_updated",
      "candidacy_stage_changed",
      "job_published",
      "evaluation_requested",
      "evaluation_reminder",
      "candidacy_advance_pending",
      "interview_slot_responded",
      "counter_request_received",
      "counter_request_resolved",
      "interview_completed",
      "interview_result_recorded",
      "interview_reminder",
      "interview_debrief_reminder",
      "interview_slot_response_nudge",
      "interview_slot_confirmation_nudge",
      "material_request_received",
      "material_request_answered",
      "material_request_resolved",
      // The answer's subject is the thread, so the kind is statically
      // job-scoped; an answer is a line of an agreed-terms period, so its
      // fire point hands over no job, the delivery carries job_id NULL and
      // reaches no job webhook.
      "agreement_answered",
      // Same posture: subject the thread, so statically job-scoped; a request
      // written while the chat was on a job carries that job, one written in
      // an agreed-terms period carries job_id NULL.
      "proposal_requested",
      "interview_cancelled",
    ]);
    expect(isJobScopedNotificationKind("mutual_interest")).toBe(true);
    // A dormant person kind without jobScoped stays out: nothing fires it.
    for (const kind of [
      "new_candidate",
      "recommendation",
      "webhook_endpoint_disabled",
      "profile_view",
      "proposal_received",
      "material_disclosure_opened",
      "agreement_recorded",
    ] as const) {
      expect(isJobScopedNotificationKind(kind), kind).toBe(false);
    }
  });

  it("jobScoped sits on person kinds only", () => {
    for (const kind of notificationKinds()) {
      const spec = NOTIFICATION_KIND_MAP[kind];
      if (spec.jobScoped === true) expect(spec.subjectKind, kind).toBe("person");
    }
  });
});

describe("CANDIDATE_NOTIFICATION_RECIPIENT_KINDS", () => {
  it("is exactly the candidate-realm-eligible kinds — an identity pin, not a floor", () => {
    // Derived from the realm eligibility, pinned by identity so a kind
    // whose realm moves changes this list on purpose, never silently.
    expect([...CANDIDATE_NOTIFICATION_RECIPIENT_KINDS]).toEqual([
      // Delivery still checks the recipient for each event.
      "profile_view",
      "recommendation",
      "message_received",
      "proposal_received",
      "mutual_interest",
      "interview_schedule_updated",
      "candidacy_stage_changed",
      "job_published",
      "webhook_endpoint_disabled",
      "counter_request_resolved",
      "interview_completed",
      "interview_result_recorded",
      "interview_reminder",
      "interview_debrief_reminder",
      "interview_slot_response_nudge",
      // A kind a loaded module adds is NOT here: its spec declares
      // `recipientRealm: "staff"`, so the derivation excludes it — see the
      // recipientRealm block below and notification-kinds-added.test.ts.
      "material_disclosure_opened",
      "material_request_received",
      "material_request_answered",
      "material_request_resolved",
      "agreement_recorded",
      "interview_cancelled",
    ]);
    // The derivation IS the realm function: membership and the realm answer
    // never disagree, and the excluded complement is exactly the staff-only
    // kinds plus the realmless dormant ones (a dual-realm kind like
    // mutual_interest stays in).
    for (const kind of notificationKinds()) {
      expect(CANDIDATE_NOTIFICATION_RECIPIENT_KINDS.includes(kind), kind).toBe(
        notificationRecipientRealmsFor(kind).candidate,
      );
    }
  });
});

describe('recipientRealm: "staff"', () => {
  it("is declared on NO core kind — an identity pin whose positive side is the added kinds", () => {
    // The positive case for kinds that modules add lives in notification-kinds-added.test.ts.
    expect(
      notificationKinds().filter(
        (kind) => NOTIFICATION_KIND_MAP[kind].recipientRealm !== undefined,
      ),
    ).toEqual([]);
  });

  it("without it, a core kind resolves staff-only from its staff settings row alone", () => {
    // The realm derivation has two staff sources — the field and the staff
    // mail/push catalog vocabulary; with the field on no core kind, every
    // staff-only answer traces to a catalog row.
    for (const kind of notificationKinds()) {
      const realms = notificationRecipientRealmsFor(kind);
      if (realms.staff && !realms.candidate) {
        expect(isStaffNotificationRecipientKind(kind), kind).toBe(true);
      }
    }
  });
});

describe("subject.jobId (ADR-0187)", () => {
  const base = (): NotificationEvent => ({
    schemaVersion: NOTIFICATION_EVENT_VERSION,
    kind: "mutual_interest",
    organizationId: crypto.randomUUID(),
    recipientToken: crypto.randomUUID(),
    addressedTo: "candidate",
    subject: {
      kind: "person",
      ref: crypto.randomUUID(),
      ownerOrganizationId: crypto.randomUUID(),
    },
    occurredAt: new Date(),
  });

  it("is optional on a person subject and on a thread subject, and refused on every other subject kind", () => {
    const withJob = base();
    withJob.subject.jobId = crypto.randomUUID();
    expect(notificationEventSchema.safeParse(withJob).success).toBe(true);
    expect(notificationEventSchema.safeParse(base()).success).toBe(true);
    // A chat line's event carries the job of the period the line was written
    // in, and none when that period was on no job.
    const aboutAChat = (jobId?: string): NotificationEvent => ({
      ...base(),
      kind: "message_received",
      subject: { kind: "thread", ref: crypto.randomUUID(), ...(jobId ? { jobId } : {}) },
    });
    expect(notificationEventSchema.safeParse(aboutAChat(crypto.randomUUID())).success).toBe(true);
    expect(notificationEventSchema.safeParse(aboutAChat()).success).toBe(true);
    for (const kind of notificationSubjectKinds()) {
      if (kind === "person" || kind === "thread") continue;
      const event = base();
      event.kind = "job_published";
      event.subject = { kind, ref: crypto.randomUUID(), jobId: crypto.randomUUID() };
      const result = notificationEventSchema.safeParse(event);
      expect(result.success, kind).toBe(false);
      expect(JSON.stringify(result.error?.issues), kind).toMatch(
        /only person and thread subjects carry jobId/,
      );
    }
  });
});

describe("subject.seat (ADR-0149)", () => {
  const organizationId = crypto.randomUUID();
  const base = (kind: NotificationEvent["kind"]): NotificationEvent => ({
    schemaVersion: NOTIFICATION_EVENT_VERSION,
    kind,
    organizationId,
    recipientToken: crypto.randomUUID(),
    addressedTo: "candidate",
    subject: { kind: "organization", ref: organizationId },
    occurredAt: new Date(),
  });

  it("a seat-scoped kind is an organization-subject kind", () => {
    expect(seatScopedNotificationKinds().length).toBeGreaterThan(0);
    for (const kind of seatScopedNotificationKinds()) {
      expect(notificationKindSpec(kind).subjectKind, kind).toBe("organization");
    }
  });

  it("a seat-scoped kind is refused without a seat and accepted with a job or an agreement", () => {
    for (const kind of seatScopedNotificationKinds()) {
      const bare = notificationEventSchema.safeParse(base(kind));
      expect(bare.success, kind).toBe(false);
      expect(JSON.stringify(bare.error?.issues), kind).toMatch(/requires subject\.seat/);
      for (const seatKind of ["job", "agreement"] as const) {
        const event = base(kind);
        event.subject.seat = { kind: seatKind, ref: crypto.randomUUID() };
        expect(notificationEventSchema.safeParse(event).success, `${kind}/${seatKind}`).toBe(true);
      }
    }
  });

  it("an organization-subject kind that is not seat-scoped may go without one", () => {
    expect(notificationEventSchema.safeParse(base("profile_view")).success).toBe(true);
  });

  it("an endpoint's event may name its job's seat, and may go without one", () => {
    const event = base("webhook_endpoint_disabled");
    event.subject = { kind: "webhook_endpoint", ref: crypto.randomUUID() };
    expect(notificationEventSchema.safeParse(event).success).toBe(true);
    event.subject.seat = { kind: "job", ref: crypto.randomUUID() };
    expect(notificationEventSchema.safeParse(event).success).toBe(true);
  });

  it("is refused on every subject kind but organization and webhook_endpoint, and for an axis that is no seat", () => {
    for (const kind of notificationSubjectKinds()) {
      if (kind === "organization" || kind === "webhook_endpoint") continue;
      const event = base("job_published");
      event.subject = {
        kind,
        ref: crypto.randomUUID(),
        seat: { kind: "job", ref: crypto.randomUUID() },
        ...(kind === "person" && { ownerOrganizationId: organizationId }),
      };
      const result = notificationEventSchema.safeParse(event);
      expect(result.success, kind).toBe(false);
      expect(JSON.stringify(result.error?.issues), kind).toMatch(
        /only organization and webhook_endpoint subjects carry seat/,
      );
    }
    const event = base("proposal_received");
    expect(
      notificationEventSchema.safeParse({
        ...event,
        subject: { ...event.subject, seat: { kind: "thread", ref: crypto.randomUUID() } },
      }).success,
    ).toBe(false);
  });
});

describe("the SMS kind canon", () => {
  it("is the interview-reminder identity, a subset of the preference rows", () => {
    // An identity, not a derivation: SMS is scarce and interruptive, so a
    // kind joins by decision — a vocabulary widening must never open it.
    expect(NOTIFICATION_SMS_KINDS).toEqual(["interview_reminder"]);
    for (const kind of NOTIFICATION_SMS_KINDS) {
      expect(isNotificationPreferenceKind(kind), kind).toBe(true);
      expect(isSmsNotificationKind(kind), kind).toBe(true);
    }
  });

  it("defaults the sms cell ON exactly on the SMS rows and inert-false everywhere else", () => {
    for (const kind of NOTIFICATION_PREFERENCE_KINDS) {
      expect(NOTIFICATION_PREFERENCE_DEFAULTS[kind].sms, kind).toBe(isSmsNotificationKind(kind));
    }
  });
});

describe("dormant kinds and the subscribable job-scoped set", () => {
  it("the dormant mark names exactly the four kinds whose fire points retired — an identity pin", () => {
    expect(CORE_NOTIFICATION_KINDS.filter((kind) => isDormantNotificationKind(kind))).toEqual([
      "new_candidate",
      "recommendation",
      "counter_request_received",
      "counter_request_resolved",
    ]);
  });

  it("the subscribable set is the job-scoped set minus the dormant members, in the same order, and the job-scoped set keeps them", () => {
    const dormantJobScoped = ["counter_request_received", "counter_request_resolved"];
    expect([...subscribableJobScopedNotificationKinds()]).toEqual(
      jobScopedNotificationKinds().filter((kind) => !dormantJobScoped.includes(kind)),
    );
    for (const kind of dormantJobScoped) {
      expect(jobScopedNotificationKinds(), kind).toContain(kind);
      expect(subscribableJobScopedNotificationKinds(), kind).not.toContain(kind);
    }
  });
});

describe("the vocabulary with nothing added", () => {
  it("is the core vocabulary, word for word, on every composed read", () => {
    // This file adds nothing, which is every process that boots no module.
    expect(notificationKinds()).toEqual([...CORE_NOTIFICATION_KINDS]);
    expect(notificationSubjectKinds()).toEqual([...CORE_NOTIFICATION_SUBJECT_KINDS]);
    expect(addedNotificationKindDisplayNames("en")).toEqual({});
    for (const kind of CORE_NOTIFICATION_KINDS) {
      expect(notificationKindSpec(kind), kind).toBe(NOTIFICATION_KIND_MAP[kind]);
    }
  });

  it("refuses a kind nobody added, on the validator and on the spec read", () => {
    expect(notificationKindSchema.safeParse("test_added_kind").success).toBe(false);
    expect(() => notificationKindSpec("test_added_kind" as NotificationKind)).toThrow(
      /is not a notification kind of this process/,
    );
  });

  it("the composed validators render the same contract text as the core ones", () => {
    expect(z.toJSONSchema(notificationKindSchema)).toEqual(
      z.toJSONSchema(coreNotificationKindSchema),
    );
    expect(z.toJSONSchema(notificationSubjectKindSchema)).toEqual(
      z.toJSONSchema(coreNotificationSubjectKindSchema),
    );
  });
});
