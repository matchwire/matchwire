import { describe, expect, it } from "vitest";
import { shouldRevalidate as conditionsShouldRevalidate } from "../routes/conditions";
import { isSettingsOnlyChange, shouldRevalidateIgnoringSettings } from "./settings-revalidate";

/**
 * The `?settings=` overlay layer never re-runs underlay loaders: only moves
 * whose sole difference is the reserved parameter are vetoed — submissions,
 * pathname moves, and every other search change keep the router default.
 */

const url = (value: string) => new URL(value, "https://app.example");

type ConsultArgs = Parameters<typeof shouldRevalidateIgnoringSettings>[0];

function consult(
  current: string,
  next: string,
  formMethod?: ConsultArgs["formMethod"],
  defaultShouldRevalidate = true,
): boolean {
  return shouldRevalidateIgnoringSettings({
    currentUrl: url(current),
    nextUrl: url(next),
    formMethod,
    defaultShouldRevalidate,
  } as ConsultArgs);
}

describe("isSettingsOnlyChange", () => {
  it("detects settings-only open, close and tab changes", () => {
    expect(isSettingsOnlyChange(url("/profile"), url("/profile?settings=notifications"))).toBe(
      true,
    );
    expect(isSettingsOnlyChange(url("/profile?settings=notifications"), url("/profile"))).toBe(
      true,
    );
    expect(
      isSettingsOnlyChange(url("/profile?settings=notifications"), url("/profile?settings=data")),
    ).toBe(true);
    expect(
      isSettingsOnlyChange(url("/profile?panel=x"), url("/profile?panel=x&settings=notifications")),
    ).toBe(true);
    expect(isSettingsOnlyChange(url("/profile?panel=x"), url("/profile?panel=x"))).toBe(true);
  });

  it("excludes pathname and unrelated parameters", () => {
    expect(isSettingsOnlyChange(url("/profile"), url("/reports?settings=notifications"))).toBe(
      false,
    );
    expect(
      isSettingsOnlyChange(url("/profile?panel=x"), url("/profile?panel=y&settings=notifications")),
    ).toBe(false);
    expect(isSettingsOnlyChange(url("/profile?panel=x"), url("/profile?panel=y"))).toBe(false);
  });
});

describe("shouldRevalidateIgnoringSettings", () => {
  it("skips settings-only navigation", () => {
    expect(consult("/profile", "/profile?settings=notifications")).toBe(false);
    expect(consult("/profile?settings=notifications", "/profile?settings=data")).toBe(false);
    expect(consult("/profile?settings=data", "/profile")).toBe(false);
  });

  it("uses defaults for submissions and other changes", () => {
    expect(consult("/profile", "/profile?settings=notifications", "POST")).toBe(true);
    expect(consult("/profile?panel=x", "/profile?panel=y")).toBe(true);
    expect(consult("/profile", "/reports")).toBe(true);
    // A send cut off before the verdict answers on 503, and the router's
    // default is then false: the predicate keeps it.
    expect(consult("/ready", "/ready", "POST", false)).toBe(false);
  });

  it("uses defaults for same-URL checks via useRevalidator", () => {
    expect(consult("/profile", "/profile")).toBe(true);
    expect(consult("/profile?settings=data", "/profile?settings=data")).toBe(true);
  });
});

describe("preserves both conditions rules while excluding settings", () => {
  function conditionsConsult(
    current: string,
    next: string,
    extra: { formMethod?: string; formAction?: string } = {},
  ): boolean {
    return conditionsShouldRevalidate({
      currentUrl: new URL(current, "https://app.example"),
      nextUrl: new URL(next, "https://app.example"),
      ...extra,
      defaultShouldRevalidate: true,
    } as Parameters<typeof conditionsShouldRevalidate>[0]);
  }

  it("skips live count fetcher submissions", () => {
    expect(
      conditionsConsult("/conditions", "/conditions", {
        formMethod: "POST",
        formAction: "/api/job-frame-count",
      }),
    ).toBe(false);
  });

  it("revalidates by default at the same URL after conflict", () => {
    // The route's own conflict auto-resync consults with IDENTICAL URLs —
    // the settings veto must never eat it.
    expect(conditionsConsult("/conditions", "/conditions")).toBe(true);
  });

  it("skips settings-only changes and defaults otherwise", () => {
    expect(conditionsConsult("/conditions", "/conditions?settings=notifications")).toBe(false);
    expect(conditionsConsult("/conditions?settings=notifications", "/conditions")).toBe(false);
    expect(conditionsConsult("/conditions", "/conditions?other=1")).toBe(true);
  });
});
