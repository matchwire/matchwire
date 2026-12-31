import { INTERVIEW_SLOT_AVAILABILITY_NOTE_MAX_LENGTH } from "@matchwire/schema";
import { APICallError } from "ai";
import { describe, expect, it, vi } from "vitest";
import {
  buildReadAvailabilityNoteInput,
  readAvailabilityNote,
  readAvailabilityNoteOutcome,
} from "./read-availability-note";

const MOCK_READ = {
  readable: true,
  bands: [
    { kind: "weekly" as const, weekdays: [1, 2, 3, 4, 5], start: "19:00", end: "22:00" },
    { kind: "weekly" as const, weekdays: [6], start: "09:00", end: "12:00" },
  ],
};

const input = buildReadAvailabilityNoteInput(
  "After 7 pm on weekdays or Saturday mornings",
  new Date("2026-07-13T03:00:00Z"),
  "Asia/Tokyo",
);

describe("buildReadAvailabilityNoteInput", () => {
  it("bounds the note to the column ceiling and names today in the person's zone", () => {
    expect(input).toEqual({
      text: "After 7 pm on weekdays or Saturday mornings",
      today: "2026-07-13",
      weekdayOfToday: "Monday",
    });
    expect(buildReadAvailabilityNoteInput("€".repeat(300), new Date(), "UTC").text).toHaveLength(
      INTERVIEW_SLOT_AVAILABILITY_NOTE_MAX_LENGTH,
    );
    // 23:30 UTC on the 13th is already the 14th in Tokyo.
    expect(
      buildReadAvailabilityNoteInput("x", new Date("2026-07-13T23:30:00Z"), "Asia/Tokyo"),
    ).toMatchObject({ today: "2026-07-14", weekdayOfToday: "Tuesday" });
  });
});

describe("readAvailabilityNoteOutcome (AC3)", () => {
  const failing = (error: unknown) =>
    vi.fn(async () => {
      throw error;
    });

  it("returns the parsed reading when the seam succeeds", async () => {
    const read = vi.fn(async () => MOCK_READ);
    await expect(readAvailabilityNoteOutcome(input, { read })).resolves.toEqual({
      kind: "read",
      value: MOCK_READ,
    });
    expect(read).toHaveBeenCalledWith(input);
  });

  it("folds a timeout into `timeout` and a non-retryable provider refusal into `provider_rejected`", async () => {
    const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    await expect(readAvailabilityNoteOutcome(input, { read: failing(timeout) })).resolves.toEqual({
      kind: "unavailable",
      reason: "timeout",
    });
    const rejected = new APICallError({
      message: "grammar too large",
      url: "https://api.example.test",
      requestBodyValues: {},
      statusCode: 400,
      isRetryable: false,
    });
    await expect(readAvailabilityNoteOutcome(input, { read: failing(rejected) })).resolves.toEqual({
      kind: "unavailable",
      reason: "provider_rejected",
    });
  });

  it("gates an injected seam through the contract — a reading outside it is invalid_model_output", async () => {
    const outcome = await readAvailabilityNoteOutcome(input, {
      read: vi.fn(async () => ({ readable: true, bands: [] })),
    });
    expect(outcome).toEqual({ kind: "unavailable", reason: "invalid_model_output" });
  });
});

describe("readAvailabilityNote", () => {
  it("answers the reading, or null on any failure — the db choke's seam contract", async () => {
    await expect(
      readAvailabilityNote(input, { read: vi.fn(async () => MOCK_READ) }),
    ).resolves.toEqual(MOCK_READ);
    await expect(
      readAvailabilityNote(input, {
        read: vi.fn(async () => {
          throw new Error("LLM unavailable");
        }),
      }),
    ).resolves.toBeNull();
  });
});
