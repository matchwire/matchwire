import { describe, expect, it } from "vitest";
import { heardReadFailure } from "./timed-read-failure";
import type { ReadFailed } from "./transport-failure";

/**
 * What a part says of its read's latest answer (D-295): the whole table of
 * who asked (the clock, or somebody), what is on show, and what was already
 * said.
 */
const timed = (): ReadFailed => ({ readFailed: true, timed: true });
const plain = (): ReadFailed => ({ readFailed: true });
const quiet = { spoken: null, hasContent: false, pressed: false };

describe("heardReadFailure", () => {
  it("announces neither success nor pending responses", () => {
    expect(heardReadFailure({ count: 3 }, { ...quiet, spoken: plain() })).toBeNull();
    expect(heardReadFailure(undefined, quiet)).toBeNull();
  });

  it("announces unmarked failures even with content or an existing notice", () => {
    const answer = plain();
    for (const hasContent of [true, false]) {
      for (const spoken of [null, plain(), timed()]) {
        expect(heardReadFailure(answer, { spoken, hasContent, pressed: false })).toBe(answer);
      }
    }
  });

  it("ignores timed failures with visible content", () => {
    expect(heardReadFailure(timed(), { ...quiet, hasContent: true })).toBeNull();
  });

  it("keeps existing announcements on timed failure regardless of content", () => {
    const spoken = plain();
    for (const hasContent of [true, false]) {
      expect(heardReadFailure(timed(), { spoken, hasContent, pressed: false })).toBe(spoken);
    }
  });

  it("announces timed failures without content or prior notice", () => {
    const answer = timed();
    expect(heardReadFailure(answer, quiet)).toBe(answer);
  });

  it("always announces explicit retry results regardless of marker, content or previous notice", () => {
    const answer = timed();
    for (const hasContent of [true, false]) {
      for (const spoken of [null, plain()]) {
        expect(heardReadFailure(answer, { spoken, hasContent, pressed: true })).toBe(answer);
      }
    }
  });
});
