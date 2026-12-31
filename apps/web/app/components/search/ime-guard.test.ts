import { describe, expect, it } from "vitest";
import { COMPOSITION_END_GUARD_MS, isImeCommitEnter } from "./ime-guard";

/**
 * The Enter guard's pure decision prevents an IME confirmation Enter from
 * submitting. It covers both browser shapes: Chrome's mid-composition Enter
 * and Safari's post-`compositionend` Enter with `isComposing === false`.
 */

const ENTER_AT_MS = 10_000;

describe("isImeCommitEnter", () => {
  it("blocks Chrome Enter during composition with isComposing=true", () => {
    expect(
      isImeCommitEnter({ key: "Enter", isComposing: true, keyCode: 229, at: ENTER_AT_MS }, null),
    ).toBe(true);
    // Even without the legacy keyCode marker.
    expect(
      isImeCommitEnter({ key: "Enter", isComposing: true, keyCode: 13, at: ENTER_AT_MS }, null),
    ).toBe(true);
  });

  it("keyCode 229 (IME-processed) is blocked even with isComposing=false", () => {
    expect(
      isImeCommitEnter({ key: "Enter", isComposing: false, keyCode: 229, at: ENTER_AT_MS }, null),
    ).toBe(true);
  });

  it("blocks Safari Enter just after compositionend with isComposing=false and keyCode 13", () => {
    expect(
      isImeCommitEnter(
        { key: "Enter", isComposing: false, keyCode: 13, at: ENTER_AT_MS },
        ENTER_AT_MS - 5,
      ),
    ).toBe(true);
    expect(
      isImeCommitEnter(
        { key: "Enter", isComposing: false, keyCode: 13, at: ENTER_AT_MS },
        ENTER_AT_MS - (COMPOSITION_END_GUARD_MS - 1),
      ),
    ).toBe(true);
  });

  it("a deliberate submit Enter passes: no composition, or composition long over", () => {
    expect(
      isImeCommitEnter({ key: "Enter", isComposing: false, keyCode: 13, at: ENTER_AT_MS }, null),
    ).toBe(false);
    expect(
      isImeCommitEnter(
        { key: "Enter", isComposing: false, keyCode: 13, at: ENTER_AT_MS },
        ENTER_AT_MS - COMPOSITION_END_GUARD_MS,
      ),
    ).toBe(false);
    expect(
      isImeCommitEnter(
        { key: "Enter", isComposing: false, keyCode: 13, at: ENTER_AT_MS },
        ENTER_AT_MS - 2_000,
      ),
    ).toBe(false);
  });

  it("non-Enter keys are never blocked", () => {
    expect(
      isImeCommitEnter(
        { key: "a", isComposing: true, keyCode: 229, at: ENTER_AT_MS },
        ENTER_AT_MS - 1,
      ),
    ).toBe(false);
  });
});
