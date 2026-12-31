import { describe, expect, it } from "vitest";
import { pollOptions, pollParams, pollResult } from "./notification-events";

describe("notification events", () => {
  const id = crypto.randomUUID();
  const createdAt = "2024-01-01T00:00:00.123456Z";
  const position = { createdAt, id };
  const name = "notification";
  it("exposes just the occurrence and resumes from the recording time", () => {
    const occurredAt = new Date(0);
    const subjectRef = crypto.randomUUID();
    const page = pollResult({
      position,
      entries: [{ id, occurredAt, createdAt, kind: "profile_view", subjectRef }],
      hasMore: true,
      truncated: false,
    });
    expect(page).toStrictEqual({
      resultType: "complete",
      cursor: expect.any(String),
      events: [
        {
          name,
          eventId: id,
          timestamp: occurredAt.toISOString(),
          data: { kind: "profile_view", subjectRef },
        },
      ],
      hasMore: true,
      truncated: false,
      nextPollMs: 60000,
    });
    expect(pollOptions({ name, cursor: page.cursor, maxEvents: 125, maxAgeMs: 0 })).toMatchObject({
      position,
      limit: 100,
      maxAgeMs: 0,
    });
    expect(pollOptions({ name, maxEvents: 3 })).toMatchObject({ position: undefined, limit: 3 });
    expect(pollResult({ position, entries: [], hasMore: false, truncated: true })).toMatchObject({
      events: [],
      truncated: true,
      hasMore: false,
      cursor: page.cursor,
    });
  });
  it("rejects unknown names, invalid arguments, bounds and positions", () => {
    expect(() => pollOptions({ name: "message" })).toThrow(
      expect.objectContaining({ code: -32023 }),
    );
    for (const extra of [
      { arguments: { kind: "unknown" } },
      { arguments: { reader: id } },
      { maxEvents: 0 },
      { maxAgeMs: -1 },
      { maxAgeMs: 1.1 },
      { cursor: "x".repeat(257) },
    ]) {
      expect(pollParams.safeParse({ name, ...extra }).success).toBe(false);
    }
    for (const cursor of [
      "not-json",
      Buffer.from(JSON.stringify({ ...position, createdAt: "yesterday" })).toString("base64url"),
      Buffer.from(JSON.stringify({ ...position, reader: id })).toString("base64url"),
      // The same position in another spelling: only the server's own encoding is a cursor.
      Buffer.from(JSON.stringify({ id: position.id, createdAt: position.createdAt })).toString(
        "base64url",
      ),
    ]) {
      expect(() => pollOptions({ name, cursor })).toThrow(
        expect.objectContaining({ code: -32602 }),
      );
    }
  });
});
