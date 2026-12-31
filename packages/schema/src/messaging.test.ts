import { describe, expect, it } from "vitest";
import {
  messageOriginSchema,
  type OpenThreadInput,
  openThreadInputSchema,
  type PostMessageInput,
  postMessageInputSchema,
  threadParticipantRoleSchema,
} from "./messaging";
import { MESSAGE_BODY_MAX_LENGTH } from "./string-limits";
import {
  NOTIFICATION_KIND_MAP,
  notificationKindSchema,
  notificationSubjectKindSchema,
} from "./notification";
import { catchallType, collectObjectDefs } from "./test-helpers";
import { OPEN_THREAD_INPUT_VERSION, POST_MESSAGE_INPUT_VERSION } from "./version";

/**
 * The messaging vocabulary is irreversible because it is stored in rows,
 * while the notification vocabulary grows additively. The seam's input
 * contracts remain strict.
 */

/** Literal value sets keep these enum tests independent from the implementation. */
const documentedSets = [
  ["thread_participants.role", threadParticipantRoleSchema, ["candidate", "employer"]],
  // Origin records whether a human web form or an agent tool wrote the message.
  ["messages.origin", messageOriginSchema, ["human", "agent"]],
] as const;

describe("messaging enum gates", () => {
  it.each(documentedSets)(
    "%s accepts exactly the documented value set",
    (_name, schema, values) => {
      expect([...schema.options]).toEqual([...values]);
      for (const value of values) {
        expect(schema.safeParse(value).success).toBe(true);
      }
    },
  );

  it.each(documentedSets)("%s rejects arbitrary strings", (_name, schema) => {
    for (const bad of ["", "arbitrary_string", "CANDIDATE", "text ", "offer", "42"]) {
      if ((schema.options as readonly string[]).includes(bad)) continue;
      expect(schema.safeParse(bad).success).toBe(false);
    }
  });
});

describe("additive messaging notification vocabulary", () => {
  it("notificationKindSchema accepts message_received; notificationSubjectKindSchema accepts thread", () => {
    expect(notificationKindSchema.safeParse("message_received").success).toBe(true);
    expect(notificationSubjectKindSchema.safeParse("thread").success).toBe(true);
  });

  it("NOTIFICATION_KIND_MAP stays exhaustive and maps message_received to a non-gated thread subject", () => {
    expect(NOTIFICATION_KIND_MAP.message_received).toEqual({
      subjectKind: "thread",
      disclosure: { gated: false },
    });
  });
});

function openThreadInput(overrides: Partial<OpenThreadInput> = {}): OpenThreadInput {
  return {
    schemaVersion: OPEN_THREAD_INPUT_VERSION,
    organizationId: crypto.randomUUID(),
    subject: { kind: "job", ref: crypto.randomUUID() },
    participants: [
      { personId: crypto.randomUUID(), role: "candidate" },
      { personId: crypto.randomUUID(), role: "employer" },
    ],
    ...overrides,
  };
}

function postMessageInput(overrides: Partial<PostMessageInput> = {}): PostMessageInput {
  return {
    schemaVersion: POST_MESSAGE_INPUT_VERSION,
    threadId: crypto.randomUUID(),
    senderPersonId: crypto.randomUUID(),
    body: "I saw your profile and wanted to get in touch.",
    ...overrides,
  };
}

describe("openThreadInputSchema", () => {
  it("accepts a valid input, with or without a subject", () => {
    expect(openThreadInputSchema.safeParse(openThreadInput()).success).toBe(true);
    expect(openThreadInputSchema.safeParse(openThreadInput({ subject: undefined })).success).toBe(
      true,
    );
  });

  it("is strict at every nesting level (recursive strict-walk) and rejects unknown keys", () => {
    const objects = collectObjectDefs(openThreadInputSchema);
    expect(objects.length).toBeGreaterThanOrEqual(3);
    for (const def of objects) {
      expect(catchallType(def)).toBe("never");
    }
    expect(openThreadInputSchema.safeParse({ ...openThreadInput(), unknownKey: 1 }).success).toBe(
      false,
    );
    const input = openThreadInput();
    expect(
      openThreadInputSchema.safeParse({
        ...input,
        subject: { kind: "job", ref: crypto.randomUUID(), payload: "smuggled" },
      }).success,
    ).toBe(false);
    expect(
      openThreadInputSchema.safeParse({
        ...input,
        participants: [
          { personId: crypto.randomUUID(), role: "candidate", admin: true },
          { personId: crypto.randomUUID(), role: "employer" },
        ],
      }).success,
    ).toBe(false);
  });

  it("accepts any 2.x schemaVersion and rejects other majors (v1 has no acceptance window)", () => {
    expect(
      openThreadInputSchema.safeParse(openThreadInput({ schemaVersion: "2.7.2" })).success,
    ).toBe(true);
    expect(
      openThreadInputSchema.safeParse(openThreadInput({ schemaVersion: "1.0.0" })).success,
    ).toBe(false);
    expect(
      openThreadInputSchema.safeParse(openThreadInput({ schemaVersion: "3.0.0" })).success,
    ).toBe(false);
  });

  it("rejects a participant set without exactly one candidate + one employer", () => {
    const invalidSets: OpenThreadInput["participants"][] = [
      [
        { personId: crypto.randomUUID(), role: "candidate" },
        { personId: crypto.randomUUID(), role: "candidate" },
      ],
      [
        { personId: crypto.randomUUID(), role: "employer" },
        { personId: crypto.randomUUID(), role: "employer" },
      ],
    ];
    for (const participants of invalidSets) {
      expect(openThreadInputSchema.safeParse(openThreadInput({ participants })).success).toBe(
        false,
      );
    }
    // A single participant fails the length gate.
    expect(
      openThreadInputSchema.safeParse(
        openThreadInput({
          participants: [
            { personId: crypto.randomUUID(), role: "candidate" },
          ] as unknown as OpenThreadInput["participants"],
        }),
      ).success,
    ).toBe(false);
    // Two participants resolving to the same person are rejected.
    const personId = crypto.randomUUID();
    expect(
      openThreadInputSchema.safeParse(
        openThreadInput({
          participants: [
            { personId, role: "candidate" },
            { personId, role: "employer" },
          ],
        }),
      ).success,
    ).toBe(false);
  });

  it("enforces subject both-or-neither (a partial subject is rejected)", () => {
    const input = openThreadInput();
    expect(openThreadInputSchema.safeParse({ ...input, subject: { kind: "job" } }).success).toBe(
      false,
    );
    expect(
      openThreadInputSchema.safeParse({ ...input, subject: { ref: crypto.randomUUID() } }).success,
    ).toBe(false);
  });
});

describe("postMessageInputSchema", () => {
  it("accepts a valid input", () => {
    expect(postMessageInputSchema.safeParse(postMessageInput()).success).toBe(true);
  });

  it("is strict at every nesting level (recursive strict-walk) and rejects unknown keys", () => {
    const objects = collectObjectDefs(postMessageInputSchema);
    expect(objects.length).toBeGreaterThanOrEqual(1);
    for (const def of objects) {
      expect(catchallType(def)).toBe("never");
    }
    expect(
      postMessageInputSchema.safeParse({ ...postMessageInput(), attachment: "x" }).success,
    ).toBe(false);
  });

  it("accepts any 2.x schemaVersion and rejects 1.0.0", () => {
    expect(
      postMessageInputSchema.safeParse(postMessageInput({ schemaVersion: "2.3.0" })).success,
    ).toBe(true);
    expect(
      postMessageInputSchema.safeParse(postMessageInput({ schemaVersion: "1.0.0" })).success,
    ).toBe(false);
  });

  it("rejects an empty body and the removed kind", () => {
    expect(postMessageInputSchema.safeParse(postMessageInput({ body: "" })).success).toBe(false);
    expect(postMessageInputSchema.safeParse({ ...postMessageInput(), kind: "text" }).success).toBe(
      false,
    );
  });

  it("caps body at the seam so EVERY caller (agent drafts included) rides the ceiling (ADR-0153)", () => {
    expect(
      postMessageInputSchema.safeParse(
        postMessageInput({ body: "€".repeat(MESSAGE_BODY_MAX_LENGTH) }),
      ).success,
    ).toBe(true);
    expect(
      postMessageInputSchema.safeParse(
        postMessageInput({ body: "a".repeat(MESSAGE_BODY_MAX_LENGTH + 1) }),
      ).success,
    ).toBe(false);
  });

  // Human remains the compatibility default; agent is opt-in and the enum gate
  // rejects every other origin.
  it("defaults origin to human, accepts agent, rejects unknown values", () => {
    const omitted = postMessageInputSchema.parse(postMessageInput());
    expect(omitted.origin).toBe("human");
    const agent = postMessageInputSchema.parse({ ...postMessageInput(), origin: "agent" });
    expect(agent.origin).toBe("agent");
    for (const bad of ["", "robot", "AGENT", "human "]) {
      expect(postMessageInputSchema.safeParse({ ...postMessageInput(), origin: bad }).success).toBe(
        false,
      );
    }
  });
});
