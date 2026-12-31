import { describe, expect, it } from "vitest";
import { shouldRevalidate as staffShellShouldRevalidate } from "../layouts/staff-shell";
import { shouldRevalidate as evaluationPageShouldRevalidate } from "../routes/evaluation-request-detail";
import { isOverlayOnlyMove } from "./overlay-revalidate";
import { armDecisionAckRevalidation, disarmDecisionAckRevalidation } from "./selection-revalidate";

/**
 * A move that changes only what is laid over a page — the settings modal
 * (`?settings=`), the evaluation page's “Details” panel (`?open=`) —
 * re-runs no loader, neither the page's nor the staff frame's: both read the
 * one predicate. Every other move, a submission, and a re-read on an
 * unchanged URL are judged as they were.
 */

const url = (value: string) => new URL(value, "https://app.example");

const PAGE = "/evaluation-requests/44444444-4444-4444-8444-444444444444";
const FIRST = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SECOND = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

type Consult = Parameters<typeof staffShellShouldRevalidate>[0];

function consult(
  current: string,
  next: string,
  options: { formMethod?: string; actionResult?: unknown; byDefault?: boolean } = {},
): Consult {
  return {
    currentUrl: url(current),
    nextUrl: url(next),
    formMethod: options.formMethod,
    actionResult: options.actionResult,
    defaultShouldRevalidate: options.byDefault ?? true,
  } as Consult;
}

/** `?open=` added, removed, replaced — alone, and together with `?settings=`. */
const OVERLAY_MOVES: Array<[string, string]> = [
  [PAGE, `${PAGE}?open=${FIRST}`],
  [`${PAGE}?open=${FIRST}`, PAGE],
  [`${PAGE}?open=${FIRST}`, `${PAGE}?open=${SECOND}`],
  [`${PAGE}?open=${FIRST}`, `${PAGE}?settings=security`],
  [`${PAGE}?settings=security`, `${PAGE}?settings=security&open=${FIRST}`],
  [`${PAGE}?settings=security&open=${FIRST}`, PAGE],
  [`${PAGE}?saved=1`, `${PAGE}?saved=1&open=${FIRST}`],
  [PAGE, `${PAGE}?settings=security`],
  [`${PAGE}?settings=security`, `${PAGE}?settings=account`],
];

/** Moves that change the page: another pathname, another parameter. */
const PAGE_MOVES: Array<[string, string]> = [
  [`${PAGE}?open=${FIRST}`, "/evaluation-requests"],
  ["/org/decisions", `${PAGE}?open=${FIRST}`],
  [PAGE, `${PAGE}?saved=1`],
  [`${PAGE}?saved=1`, `${PAGE}?open=${FIRST}`],
  [`${PAGE}?open=${FIRST}`, `${PAGE}?open=${FIRST}&saved=1`],
];

describe("isOverlayOnlyMove", () => {
  it("AC11: recognizes overlay-only additions, removals and replacements including settings", () => {
    for (const [current, next] of OVERLAY_MOVES) {
      expect(isOverlayOnlyMove(url(current), url(next)), `${current} → ${next}`).toBe(true);
    }
  });

  it("AC11: excludes other query or path changes and unchanged URL revalidation", () => {
    for (const [current, next] of PAGE_MOVES) {
      expect(isOverlayOnlyMove(url(current), url(next)), `${current} → ${next}`).toBe(false);
    }
    expect(isOverlayOnlyMove(url(PAGE), url(PAGE))).toBe(false);
    expect(isOverlayOnlyMove(url(`${PAGE}?open=${FIRST}`), url(`${PAGE}?open=${FIRST}`))).toBe(
      false,
    );
  });
});

describe("AC11: skips both navigation layout and evaluation page for the same moves", () => {
  it("skips layout and page refresh on open-only query changes", () => {
    for (const [current, next] of OVERLAY_MOVES) {
      expect(staffShellShouldRevalidate(consult(current, next)), `frame ${current} → ${next}`).toBe(
        false,
      );
      expect(
        evaluationPageShouldRevalidate(consult(current, next)),
        `page ${current} → ${next}`,
      ).toBe(false);
    }
  });

  it("refreshes the layout and defers to router defaults for the page on other path or query changes", () => {
    for (const [current, next] of PAGE_MOVES) {
      expect(staffShellShouldRevalidate(consult(current, next)), `frame ${current} → ${next}`).toBe(
        true,
      );
      expect(evaluationPageShouldRevalidate(consult(current, next))).toBe(true);
      expect(evaluationPageShouldRevalidate(consult(current, next, { byDefault: false }))).toBe(
        false,
      );
    }
  });

  it("refreshes both after completed submissions and neither after transport failures", () => {
    const open = `${PAGE}?open=${FIRST}`;
    expect(staffShellShouldRevalidate(consult(open, open, { formMethod: "POST" }))).toBe(true);
    expect(evaluationPageShouldRevalidate(consult(open, open, { formMethod: "POST" }))).toBe(true);
    // A submission that lands on an overlay-only URL change is still a submission.
    expect(staffShellShouldRevalidate(consult(open, PAGE, { formMethod: "POST" }))).toBe(true);
    expect(evaluationPageShouldRevalidate(consult(open, PAGE, { formMethod: "POST" }))).toBe(true);
    const cut = { formMethod: "POST", actionResult: { transportFailed: true } };
    expect(staffShellShouldRevalidate(consult(open, open, cut))).toBe(false);
    expect(evaluationPageShouldRevalidate(consult(open, open, cut))).toBe(false);
  });

  it("uses the router default for same-URL page refresh and refreshes the layout once after a panel decision", () => {
    const open = `${PAGE}?open=${FIRST}`;
    expect(evaluationPageShouldRevalidate(consult(open, open))).toBe(true);
    expect(evaluationPageShouldRevalidate(consult(open, open, { byDefault: false }))).toBe(false);
    expect(staffShellShouldRevalidate(consult(open, open))).toBe(false);
    armDecisionAckRevalidation("ack");
    try {
      expect(staffShellShouldRevalidate(consult(open, open))).toBe(true);
    } finally {
      disarmDecisionAckRevalidation();
    }
  });
});
