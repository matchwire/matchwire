import { describe, expect, it } from "vitest";
import { CANDIDATE_NOTIFICATION_RECIPIENT_KINDS, notificationKinds } from "./notification";
import { catchallType, collectObjectDefs } from "./test-helpers";
import {
  PERSON_WEBHOOK_EVENT_VERSION,
  personWebhookEndpointEntrySchema,
  personWebhookEndpointKindsSchema,
  personWebhookEventPayloadSchema,
} from "./webhook";

const personPayload = () => ({
  schemaVersion: PERSON_WEBHOOK_EVENT_VERSION,
  deliveryId: crypto.randomUUID(),
  kind: "interview_schedule_updated" as const,
  subject: { kind: "candidacy" as const, ref: crypto.randomUUID() },
  recipientToken: crypto.randomUUID(),
  occurredAt: new Date().toISOString(),
});

describe("personWebhookEventPayloadSchema", () => {
  it("accepts the thin person-axis shape and is strict at every nesting level", () => {
    expect(personWebhookEventPayloadSchema.safeParse(personPayload()).success).toBe(true);
    for (const def of collectObjectDefs(personWebhookEventPayloadSchema)) {
      expect(catchallType(def)).toBe("never");
    }
  });

  it("carries NO job axis: a payload smuggling jobId is refused, and the version is the independent 1.0.0", () => {
    // The job-axis 1.1.0 is the version that ADDED jobId; a contract without
    // the field must not claim it.
    expect(PERSON_WEBHOOK_EVENT_VERSION).toBe("1.0.0");
    expect(
      personWebhookEventPayloadSchema.safeParse({
        ...personPayload(),
        jobId: crypto.randomUUID(),
      }).success,
    ).toBe(false);
  });

  it("rejects any smuggled content — body, names, person ids", () => {
    expect(
      personWebhookEventPayloadSchema.safeParse({ ...personPayload(), body: "PII smuggling" })
        .success,
    ).toBe(false);
    const base = personPayload();
    expect(
      personWebhookEventPayloadSchema.safeParse({
        ...base,
        subject: { ...base.subject, name: "Hana Smith" },
      }).success,
    ).toBe(false);
    expect(
      personWebhookEventPayloadSchema.safeParse({ ...personPayload(), personId: "x" }).success,
    ).toBe(false);
  });
});

describe("personWebhookEndpointKindsSchema", () => {
  it("admits exactly the candidate-receivable kinds and refuses every other kind as kind_not_candidate_receivable", () => {
    expect(
      personWebhookEndpointKindsSchema.safeParse([...CANDIDATE_NOTIFICATION_RECIPIENT_KINDS])
        .success,
    ).toBe(true);
    expect(personWebhookEndpointKindsSchema.safeParse([]).success).toBe(false);
    const outside = notificationKinds().filter(
      (kind) => !CANDIDATE_NOTIFICATION_RECIPIENT_KINDS.includes(kind),
    );
    expect(outside).toContain("candidacy_advance_pending");
    expect(outside).toContain("evaluation_requested");
    expect(outside).toContain("new_candidate");
    expect(outside).toContain("counter_request_received");
    // A kind a loaded module adds is in the complement too — pinned beside
    // the additions in notification-kinds-added.test.ts (a person's endpoint
    // cannot subscribe to an added kind).
    for (const kind of outside) {
      const result = personWebhookEndpointKindsSchema.safeParse([kind]);
      expect(result.success, kind).toBe(false);
      expect(result.error?.issues[0]?.message, kind).toBe("kind_not_candidate_receivable");
    }
  });

  it("reads the former company notification in a saved filter but rejects the whole replacement", () => {
    const stored = personWebhookEndpointEntrySchema.shape.kinds;
    const mixed = ["counter_request_received", "counter_request_resolved"];
    expect(stored.parse(mixed)).toEqual(mixed);
    expect(personWebhookEndpointKindsSchema.safeParse(mixed).success).toBe(false);
    expect(stored.safeParse([]).success).toBe(false);
    expect(stored.safeParse(["unknown"]).success).toBe(false);
    for (const kind of notificationKinds()) {
      expect(stored.safeParse([kind]).success, kind).toBe(
        kind === "counter_request_received" ||
          CANDIDATE_NOTIFICATION_RECIPIENT_KINDS.includes(kind),
      );
    }
  });
});
