import { describe, expect, it } from "vitest";
import { z } from "zod";
import { threadSubjectSchema } from "./messaging";
import {
  addedNotificationKindDisplayNames,
  CANDIDATE_NOTIFICATION_RECIPIENT_KINDS,
  CORE_NOTIFICATION_KINDS,
  CORE_NOTIFICATION_SUBJECT_KINDS,
  installNotificationKinds,
  isDormantNotificationKind,
  isJobScopedNotificationKind,
  jobScopedNotificationKinds,
  type NotificationKind,
  type NotificationKindAddition,
  notificationDeliveryEntrySchema,
  notificationEventSchema,
  notificationKindHasWorkArm,
  notificationKindMeaning,
  notificationKindSchema,
  notificationKindSpec,
  notificationKinds,
  notificationPreferenceKindFor,
  notificationRecipientRealmsFor,
  notificationSubjectKindSchema,
  notificationSubjectKinds,
  notificationWorkClassesOf,
  subscribableJobScopedNotificationKinds,
} from "./notification";
import { readNotificationKindAdditions } from "./notification-kind-store";
import { NOTIFICATION_EVENT_VERSION } from "./version";
import {
  personWebhookEndpointEntrySchema,
  personWebhookEndpointKindsSchema,
  personWebhookEventPayloadSchema,
} from "./webhook";

/**
 * The vocabulary WITH additions. The additions are fixed from the first read
 * on, and a test file is its own process-wide state, so the state "nothing
 * added" is pinned in ./notification.test.ts and the rules of adding in
 * ./notification-kinds-install.test.ts — never here.
 */

const displayName = {
  en: "Test kind",
  ja: "テストの種類",
  "zh-Hans": "测试种类",
  "zh-Hant": "測試種類",
};

const aboutAJob: NotificationKindAddition = {
  kind: "test_added_kind",
  workClass: "announcement",
  subjectKind: "job",
  description: "a kind a test added, about one job.",
  displayName,
};

const aboutItsOwnRecord: NotificationKindAddition = {
  kind: "test_added_record_kind",
  workClass: "deadline",
  subjectKind: "test_added_record",
  description: "a kind a test added, about a record of its own.",
  subjectDescription: "a record a test added — never person data.",
  displayName: { ...displayName, en: "Test record kind" },
};

// Before any read, a later bundle replaces an earlier one: the kind put first is in no list below.
installNotificationKinds([{ ...aboutAJob, kind: "test_replaced_kind" }]);
installNotificationKinds([aboutAJob, aboutItsOwnRecord]);

const jobKind = aboutAJob.kind as NotificationKind;
const recordKind = aboutItsOwnRecord.kind as NotificationKind;

function eventOf(kind: string, subjectKind: string) {
  return {
    schemaVersion: NOTIFICATION_EVENT_VERSION,
    kind,
    organizationId: crypto.randomUUID(),
    recipientToken: crypto.randomUUID(),
    addressedTo: "staff",
    subject: { kind: subjectKind, ref: crypto.randomUUID() },
    occurredAt: new Date(),
  };
}

describe("the notification kinds with two added", () => {
  it("explains each addition with its own English name and refuses unknown kinds", () => {
    expect(notificationKindMeaning(jobKind)).toBe("The notice reported ‘Test kind’.");
    expect(notificationKindMeaning(recordKind)).toBe("The notice reported ‘Test record kind’.");
    expect(() => notificationKindMeaning("constructor" as NotificationKind)).toThrow(RangeError);
  });

  it("lists the core kinds first and the added ones after them, in the order they were added", () => {
    expect(notificationKinds()).toEqual([
      ...CORE_NOTIFICATION_KINDS,
      "test_added_kind",
      "test_added_record_kind",
    ]);
    expect(notificationSubjectKinds()).toEqual([
      ...CORE_NOTIFICATION_SUBJECT_KINDS,
      "test_added_record",
    ]);
    expect(notificationKinds()).not.toContain("test_replaced_kind");
  });

  it("keeps a frozen copy: neither the bundle's own objects nor a reader of the store can change it", () => {
    const mutable = displayName as Record<string, string>;
    const before = mutable.ja;
    mutable.ja = "changed after the install";
    try {
      expect(addedNotificationKindDisplayNames("ja").test_added_kind).toBe("テストの種類");
    } finally {
      mutable.ja = before ?? "";
    }
    const kept = readNotificationKindAdditions();
    expect(Object.isFrozen(kept)).toBe(true);
    expect(kept).toHaveLength(2);
    for (const addition of kept) {
      expect(Object.isFrozen(addition), addition.kind).toBe(true);
      expect(Object.isFrozen(addition.displayName), addition.kind).toBe(true);
    }
  });

  it("a lookup keyed by kind answers for its own keys only, never for a name every object has", () => {
    // `constructor` cannot be added (./notification-kinds-install.test.ts), but a
    // caller can still ask about it: the answer is the kind, never a function.
    expect(notificationPreferenceKindFor("constructor" as NotificationKind)).toBe("constructor");
    expect(notificationPreferenceKindFor("interview_cancelled")).toBe("interview_schedule_updated");
  });

  it("the kind validator and the subject validator accept the added words", () => {
    expect(notificationKindSchema.safeParse("test_added_kind").success).toBe(true);
    expect(notificationKindSchema.safeParse("test_added_record_kind").success).toBe(true);
    expect(notificationKindSchema.safeParse("test_never_added").success).toBe(false);
    expect(notificationSubjectKindSchema.safeParse("test_added_record").success).toBe(true);
    expect(notificationSubjectKindSchema.safeParse("test_never_added").success).toBe(false);
  });

  it("the contracts that embed the validators carry the added words and their sentences", () => {
    const kind = z.toJSONSchema(notificationKindSchema) as { enum: string[]; description: string };
    expect(kind.enum.slice(-2)).toEqual(["test_added_kind", "test_added_record_kind"]);
    expect(kind.enum).toHaveLength(CORE_NOTIFICATION_KINDS.length + 2);
    expect(kind.description).toMatch(
      / "test_added_kind": a kind a test added, about one job\. "test_added_record_kind": a kind a test added, about a record of its own\.$/,
    );
    const subject = z.toJSONSchema(notificationSubjectKindSchema) as {
      enum: string[];
      description: string;
    };
    expect(subject.enum.slice(-1)).toEqual(["test_added_record"]);
    expect(subject.description).toMatch(
      / "test_added_record": a record a test added — never person data\.$/,
    );
    // EE checks the job webhook payload alongside its schema.
    for (const schema of [notificationEventSchema, notificationDeliveryEntrySchema]) {
      const rendered = JSON.stringify(z.toJSONSchema(schema, { unrepresentable: "any" }));
      expect(rendered).toContain('"test_added_kind"');
      expect(rendered).toContain('"test_added_record"');
    }
  });

  it("an added kind has one spec shape: staff recipient, its declared subject, no gate", () => {
    expect(notificationKindSpec(jobKind)).toEqual({
      subjectKind: "job",
      recipientRealm: "staff",
      disclosure: { gated: false },
    });
    expect(notificationKindSpec(recordKind)).toEqual({
      subjectKind: "test_added_record",
      recipientRealm: "staff",
      disclosure: { gated: false },
    });
    expect(notificationRecipientRealmsFor(jobKind)).toEqual({ candidate: false, staff: true });
    expect(notificationRecipientRealmsFor(recordKind)).toEqual({ candidate: false, staff: true });
    expect(() => notificationKindSpec("test_never_added" as NotificationKind)).toThrow(
      /"test_never_added" is not a notification kind of this process/,
    );
  });

  it("an added kind carries the one work class it was added with and rides its own preference row nowhere", () => {
    expect(notificationWorkClassesOf(jobKind)).toEqual(["announcement"]);
    expect(notificationWorkClassesOf(recordKind)).toEqual(["deadline"]);
    expect(notificationKindHasWorkArm(jobKind)).toBe(false);
    expect(notificationKindHasWorkArm(recordKind)).toBe(true);
    expect(notificationPreferenceKindFor(recordKind)).toBe(recordKind);
  });

  it("a job subject makes an added kind job-scoped; a subject of the module's own belongs to no job", () => {
    // The 23 core job-scoped kinds (pinned by identity in ./notification.test.ts), then the added one.
    expect(jobScopedNotificationKinds()).toHaveLength(24);
    expect(jobScopedNotificationKinds().slice(0, 23)).toEqual(
      CORE_NOTIFICATION_KINDS.filter((kind) => isJobScopedNotificationKind(kind)),
    );
    expect(jobScopedNotificationKinds().at(-1)).toBe("test_added_kind");
    expect(isJobScopedNotificationKind(jobKind)).toBe(true);
    expect(isJobScopedNotificationKind(recordKind)).toBe(false);
  });

  it("an added kind is never dormant, and joins the subscribable set exactly when it is job-scoped", () => {
    expect(isDormantNotificationKind(jobKind)).toBe(false);
    expect(isDormantNotificationKind(recordKind)).toBe(false);
    expect(subscribableJobScopedNotificationKinds()).toHaveLength(22);
    expect(subscribableJobScopedNotificationKinds().slice(0, 21)).toEqual(
      CORE_NOTIFICATION_KINDS.filter(
        (kind) => isJobScopedNotificationKind(kind) && !isDormantNotificationKind(kind),
      ),
    );
    expect(subscribableJobScopedNotificationKinds().at(-1)).toBe(jobKind);
    expect(subscribableJobScopedNotificationKinds()).not.toContain(recordKind);
  });

  it("the seam's input contract takes an added kind with its subject", () => {
    expect(notificationEventSchema.safeParse(eventOf("test_added_kind", "job")).success).toBe(true);
    expect(
      notificationEventSchema.safeParse(eventOf("test_added_record_kind", "test_added_record"))
        .success,
    ).toBe(true);
  });

  it("refuses an added kind addressed to a candidate: an added kind goes to staff only", () => {
    for (const [kind, subjectKind] of [
      ["test_added_kind", "job"],
      ["test_added_record_kind", "test_added_record"],
    ] as const) {
      const refused = notificationEventSchema.safeParse({
        ...eventOf(kind, subjectKind),
        addressedTo: "candidate",
      });
      expect(refused.success, kind).toBe(false);
      expect(refused.error?.issues, kind).toEqual([
        expect.objectContaining({
          path: ["addressedTo"],
          message: `kind "${kind}" is addressed to staff only`,
        }),
      ]);
    }
  });

  it("gives the added kinds' display names in each language, and none for a core kind", () => {
    expect(addedNotificationKindDisplayNames("ja")).toEqual({
      test_added_kind: "テストの種類",
      test_added_record_kind: "テストの種類",
    });
    expect(addedNotificationKindDisplayNames("en")).toEqual({
      test_added_kind: "Test kind",
      test_added_record_kind: "Test record kind",
    });
  });
});

describe("what a candidate can receive, with kinds added", () => {
  it("the candidate-receivable kinds are core kinds only, the same 21", () => {
    expect(CANDIDATE_NOTIFICATION_RECIPIENT_KINDS).toHaveLength(21);
    for (const kind of CANDIDATE_NOTIFICATION_RECIPIENT_KINDS) {
      expect(CORE_NOTIFICATION_KINDS as readonly string[], kind).toContain(kind);
    }
  });

  it("a person's endpoint cannot subscribe to an added kind, and its payload cannot carry one", () => {
    for (const kind of ["test_added_kind", "test_added_record_kind"]) {
      const refused = personWebhookEndpointKindsSchema.safeParse([kind]);
      expect(personWebhookEndpointEntrySchema.shape.kinds.safeParse([kind]).success, kind).toBe(
        false,
      );
      expect(refused.success, kind).toBe(false);
      expect(refused.error?.issues[0]?.message, kind).toBe("kind_not_candidate_receivable");
    }
    const payload = {
      schemaVersion: "1.0.0",
      deliveryId: crypto.randomUUID(),
      kind: "mutual_interest",
      subject: { kind: "job", ref: crypto.randomUUID() },
      recipientToken: crypto.randomUUID(),
      occurredAt: new Date().toISOString(),
    };
    // Not vacuous: the same payload with core words passes.
    expect(personWebhookEventPayloadSchema.safeParse(payload).success).toBe(true);
    expect(
      personWebhookEventPayloadSchema.safeParse({ ...payload, kind: "test_added_kind" }).success,
    ).toBe(false);
    expect(
      personWebhookEventPayloadSchema.safeParse({
        ...payload,
        subject: { ...payload.subject, kind: "test_added_record" },
      }).success,
    ).toBe(false);
    expect(JSON.stringify(z.toJSONSchema(personWebhookEventPayloadSchema))).not.toContain(
      "test_added",
    );
  });

  it("a chat's subject takes a core subject kind and refuses an added one", () => {
    const ref = crypto.randomUUID();
    expect(threadSubjectSchema.safeParse({ kind: "job", ref }).success).toBe(true);
    expect(threadSubjectSchema.safeParse({ kind: "test_added_record", ref }).success).toBe(false);
  });
});

describe("the additions after the vocabulary was read", () => {
  it("the same additions again change nothing; different ones throw and nothing changes", () => {
    expect(() => installNotificationKinds([aboutAJob, aboutItsOwnRecord])).not.toThrow();
    // Equal content, not the same objects: a second boot of the same module.
    expect(() =>
      installNotificationKinds([{ ...aboutAJob }, { ...aboutItsOwnRecord }]),
    ).not.toThrow();
    expect(() => installNotificationKinds([aboutAJob])).toThrow(/can no longer change/);
    expect(() => installNotificationKinds([])).toThrow(/can no longer change/);
    expect(() =>
      installNotificationKinds([aboutAJob, { ...aboutItsOwnRecord, workClass: "exception" }]),
    ).toThrow(/can no longer change/);
    expect(notificationKinds().slice(-2)).toEqual(["test_added_kind", "test_added_record_kind"]);
  });
});
