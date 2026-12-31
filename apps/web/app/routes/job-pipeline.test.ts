import type { ShouldRevalidateFunctionArgs } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import {
  armDecisionAckRevalidation,
  disarmDecisionAckRevalidation,
} from "../lib/selection-revalidate";
import { shouldRevalidate } from "./job-pipeline";

/**
 * The selection tab's revalidation predicate: a `?settings=`-only move (the staff
 * settings modal over this tab) re-runs no loader, and everything else goes
 * through the selection layer's predicate.
 */

const PIPELINE = "http://localhost/jobs/j/pipeline";

const args = (
  currentUrl: string,
  nextUrl: string,
  over: Partial<ShouldRevalidateFunctionArgs> = {},
): ShouldRevalidateFunctionArgs =>
  ({
    currentUrl: new URL(currentUrl),
    nextUrl: new URL(nextUrl),
    currentParams: {},
    nextParams: {},
    defaultShouldRevalidate: true,
    ...over,
  }) as ShouldRevalidateFunctionArgs;

describe("selection tab shouldRevalidate", () => {
  afterEach(() => disarmDecisionAckRevalidation());

  it("skips the loader on settings-only moves", () => {
    expect(shouldRevalidate(args(PIPELINE, `${PIPELINE}?settings=security`))).toBe(false);
  });

  it("uses router defaults on submission and endedPage changes", () => {
    for (const defaultShouldRevalidate of [true, false]) {
      expect(
        shouldRevalidate(
          args(PIPELINE, `${PIPELINE}?settings=security`, {
            formMethod: "POST",
            defaultShouldRevalidate,
          }),
        ),
      ).toBe(defaultShouldRevalidate);
      expect(
        shouldRevalidate(args(PIPELINE, `${PIPELINE}?endedPage=2`, { defaultShouldRevalidate })),
      ).toBe(defaultShouldRevalidate);
    }
  });

  it("blocks same-URL checks until acknowledgment arms default behavior", () => {
    const same = `${PIPELINE}?settings=security`;
    expect(shouldRevalidate(args(same, same))).toBe(false);
    armDecisionAckRevalidation("ack");
    for (const defaultShouldRevalidate of [true, false]) {
      expect(shouldRevalidate(args(same, same, { defaultShouldRevalidate }))).toBe(
        defaultShouldRevalidate,
      );
    }
  });
});
