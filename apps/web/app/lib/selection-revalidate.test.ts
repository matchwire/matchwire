import { afterEach, describe, expect, it } from "vitest";
import { shouldRevalidate as staffShellShouldRevalidate } from "../layouts/staff-shell";
import { shouldRevalidate as decisionsShouldRevalidate } from "../routes/decisions";
import { shouldRevalidate as jobRoomShouldRevalidate } from "../routes/job-room";
import { shouldRevalidate as poolShouldRevalidate } from "../routes/pool-detail";
import {
  armDecisionAckRevalidation,
  disarmDecisionAckRevalidation,
  isArmedAckRefreshPass,
  isSelectionOnlyChange,
  shouldRevalidateAfterWrite,
  shouldRevalidateIgnoringSelection,
} from "./selection-revalidate";

type Args = Parameters<typeof shouldRevalidateIgnoringSelection>[0];

function args(current: string, next: string, formMethod?: string): Args {
  return {
    currentUrl: new URL(`http://localhost${current}`),
    nextUrl: new URL(`http://localhost${next}`),
    ...(formMethod !== undefined && { formMethod }),
    defaultShouldRevalidate: true,
  } as Args;
}

const PANEL = "panel=33333333-3333-4333-8333-333333333333";

describe("isSelectionOnlyChange", () => {
  it.each([
    ["add panel only", "/pools/p", `/pools/p?${PANEL}`, true],
    ["remove panel only", `/pools/p?${PANEL}`, "/pools/p", true],
    [
      "change only the panel value",
      `/pools/p?${PANEL}`,
      "/pools/p?panel=advance:44444444-4444-4444-8444-444444444444",
      true,
    ],
    ["change selected only", "/pools/p?selected=a", "/pools/p?selected=a&selected=b", true],
    [
      "change panel and selected together",
      `/pools/p?selected=a`,
      `/pools/p?selected=b&${PANEL}`,
      true,
    ],
    ["identical URL", "/pools/p?filter=all", "/pools/p?filter=all", true],
    ["filter change", `/pools/p?${PANEL}`, `/pools/p?${PANEL}&filter=evaluated`, false],
    ["tab or page change", "/decisions?page=1", "/decisions?page=2", false],
    ["pathname change", `/pools/p?${PANEL}`, `/pools/q?${PANEL}`, false],
  ])("%s → %s", (_label, current, next, expected) => {
    expect(
      isSelectionOnlyChange(
        new URL(`http://localhost${current}`),
        new URL(`http://localhost${next}`),
      ),
    ).toBe(expected);
  });
});

function expectDecisionsArmedAckRefreshDefersToDefault() {
  armDecisionAckRevalidation("ack");
  try {
    expect(decisionsShouldRevalidate(args("/decisions", "/decisions"))).toBe(true);
  } finally {
    disarmDecisionAckRevalidation();
  }
}

describe("shared shouldRevalidateIgnoringSelection predicate for three lists", () => {
  it("returns false for panel and selected changes alone", () => {
    expect(shouldRevalidateIgnoringSelection(args("/pools/p", `/pools/p?${PANEL}`))).toBe(false);
    expect(shouldRevalidateIgnoringSelection(args(`/pools/p?${PANEL}`, "/pools/p"))).toBe(false);
  });

  it("uses defaults for submission, filters, tabs, pages and paths", () => {
    expect(shouldRevalidateIgnoringSelection(args("/pools/p", `/pools/p?${PANEL}`, "post"))).toBe(
      true,
    );
    expect(
      shouldRevalidateIgnoringSelection(args("/pools/p?filter=all", "/pools/p?filter=evaluated")),
    ).toBe(true);
    expect(shouldRevalidateIgnoringSelection(args("/pools/p", "/pools/q"))).toBe(true);
    // The default value is passed through, not re-derived.
    const custom = args("/pools/p?filter=all", "/pools/p?filter=evaluated");
    (custom as { defaultShouldRevalidate: boolean }).defaultShouldRevalidate = false;
    expect(shouldRevalidateIgnoringSelection(custom)).toBe(false);
  });

  it("preserves pool and job room selection behavior alongside the settings exclusion", () => {
    for (const predicate of [poolShouldRevalidate, jobRoomShouldRevalidate]) {
      // Selection-only moves stay vetoed…
      expect(predicate(args("/pools/p", `/pools/p?${PANEL}`))).toBe(false);
      expect(predicate(args(`/pools/p?${PANEL}`, "/pools/p"))).toBe(false);
      // …submissions and other search changes keep the default…
      expect(predicate(args("/pools/p", `/pools/p?${PANEL}`, "post"))).toBe(true);
      expect(predicate(args("/pools/p?filter=all", "/pools/p?filter=evaluated"))).toBe(true);
      // …the armed ack-refresh pass (identical URLs) still defers to default…
      armDecisionAckRevalidation("ack");
      try {
        expect(predicate(args("/pools/p", "/pools/p"))).toBe(true);
      } finally {
        disarmDecisionAckRevalidation();
      }
      // …and the staff settings modal's `?settings=`-only moves are
      // additionally vetoed (the modal opens over these lists too).
      expect(predicate(args("/pools/p", "/pools/p?settings=security"))).toBe(false);
      expect(predicate(args("/pools/p?settings=security", "/pools/p"))).toBe(false);
    }
  });

  it("preserves queue selection behavior alongside the settings exclusion", () => {
    // Selection-only moves stay vetoed…
    expect(decisionsShouldRevalidate(args("/decisions", `/decisions?${PANEL}`))).toBe(false);
    expect(decisionsShouldRevalidate(args(`/decisions?${PANEL}`, "/decisions"))).toBe(false);
    // …submissions and other search changes keep the default…
    expect(decisionsShouldRevalidate(args("/decisions", `/decisions?${PANEL}`, "post"))).toBe(true);
    expect(decisionsShouldRevalidate(args("/decisions?tab=log", "/decisions?tab=queue"))).toBe(
      true,
    );
    // …the armed ack-refresh pass (identical URLs) still defers to default…
    expectDecisionsArmedAckRefreshDefersToDefault();
    // …and the candidate-realm settings modal's `?settings=`-only moves are
    // additionally vetoed (the modal opens over /decisions too).
    expect(decisionsShouldRevalidate(args("/decisions", "/decisions?settings=notifications"))).toBe(
      false,
    );
    expect(decisionsShouldRevalidate(args("/decisions?settings=notifications", "/decisions"))).toBe(
      false,
    );
  });
});

describe("skips candidate loaders on panel-only changes", () => {
  const SLOT = "panel=slot:55555555-5555-4555-8555-555555555555";
  const APPLY = "panel=apply:66666666-6666-4666-8666-666666666666";

  it("returns false on open, cross-kind navigation and close with candidate kind:ref values", () => {
    expect(shouldRevalidateIgnoringSelection(args("/decisions", `/decisions?${SLOT}`))).toBe(false);
    expect(
      shouldRevalidateIgnoringSelection(args(`/decisions?${SLOT}`, `/decisions?${APPLY}`)),
    ).toBe(false);
    expect(shouldRevalidateIgnoringSelection(args(`/decisions?${APPLY}`, "/decisions"))).toBe(
      false,
    );
  });

  it("retains defaults for submission, tab, page and pathname changes", () => {
    expect(
      shouldRevalidateIgnoringSelection(args("/decisions", `/decisions?${SLOT}`, "post")),
    ).toBe(true);
    expect(
      shouldRevalidateIgnoringSelection(args(`/decisions?${SLOT}`, `/decisions?tab=log&${SLOT}`)),
    ).toBe(true);
    expect(shouldRevalidateIgnoringSelection(args("/decisions?page=1", "/decisions?page=2"))).toBe(
      true,
    );
    expect(
      shouldRevalidateIgnoringSelection(
        args(`/decisions?${SLOT}`, "/decisions/slot/55555555-5555-4555-8555-555555555555"),
      ),
    ).toBe(true);
  });
});

describe("uses the default only for armed exact-URL checks during acknowledgment refresh", () => {
  afterEach(() => disarmDecisionAckRevalidation());

  it("preserves the default without consuming the armed flag across repeated same-URL checks within one fetch", () => {
    armDecisionAckRevalidation("ack");
    const SAME = `/decisions?${PANEL}`;
    expect(shouldRevalidateIgnoringSelection(args(SAME, SAME))).toBe(true);
    // NOT consumed: the `.data` route filter's second consult must agree
    // with the router core's first, or the approved loader run is dropped.
    expect(shouldRevalidateIgnoringSelection(args(SAME, SAME))).toBe(true);
    expect(isArmedAckRefreshPass(new URL(`http://l${SAME}`), new URL(`http://l${SAME}`))).toBe(
      true,
    );
  });

  it("blocks selection navigation even when armed without showing an overlay or loading", () => {
    armDecisionAckRevalidation("ack");
    expect(shouldRevalidateIgnoringSelection(args("/decisions", `/decisions?${PANEL}`))).toBe(
      false,
    );
    expect(shouldRevalidateIgnoringSelection(args(`/decisions?${PANEL}`, "/decisions"))).toBe(
      false,
    );
  });

  it("passes the default through unchanged", () => {
    armDecisionAckRevalidation("ack");
    const custom = args(`/decisions?${PANEL}`, `/decisions?${PANEL}`);
    (custom as { defaultShouldRevalidate: boolean }).defaultShouldRevalidate = false;
    expect(shouldRevalidateIgnoringSelection(custom)).toBe(false);
  });

  it("leaves the latch untouched on submission", () => {
    armDecisionAckRevalidation("ack");
    expect(
      shouldRevalidateIgnoringSelection(args("/decisions", `/decisions?${PANEL}`, "post")),
    ).toBe(true);
    // Still armed for the refresh pass that follows.
    expect(
      shouldRevalidateIgnoringSelection(args(`/decisions?${PANEL}`, `/decisions?${PANEL}`)),
    ).toBe(true);
  });

  it("resumes blocking identical URLs after revalidation disarms the latch", () => {
    armDecisionAckRevalidation("ack");
    disarmDecisionAckRevalidation();
    expect(
      shouldRevalidateIgnoringSelection(args(`/decisions?${PANEL}`, `/decisions?${PANEL}`)),
    ).toBe(false);
  });

  it("opts the staff shell into armed same-URL refreshes to update decision badges", () => {
    armDecisionAckRevalidation("ack");
    expect(staffShellShouldRevalidate(args(`/pools/p?${PANEL}`, `/pools/p?${PANEL}`))).toBe(true);
    disarmDecisionAckRevalidation();
    expect(staffShellShouldRevalidate(args(`/pools/p?${PANEL}`, `/pools/p?${PANEL}`))).toBe(false);
  });
});

function expectSettingsVetoSkipsIdenticalUrlConsults() {
  expect(staffShellShouldRevalidate(args("/company", "/company"))).toBe(false);
  armDecisionAckRevalidation("ack");
  try {
    expect(staffShellShouldRevalidate(args("/company", "/company"))).toBe(true);
  } finally {
    disarmDecisionAckRevalidation();
  }
}

describe("staff shell skips only selection changes without submission", () => {
  it("skips badge reloads for selection-only changes", () => {
    expect(staffShellShouldRevalidate(args("/pools/p", `/pools/p?${PANEL}`))).toBe(false);
    expect(
      staffShellShouldRevalidate(args("/pools/p?selected=a", "/pools/p?selected=a&selected=b")),
    ).toBe(false);
  });

  it("always refreshes on submission and other query or pathname changes", () => {
    // Even when the router default would be false, the shell opts in.
    const submission = args("/pools/p", `/pools/p?${PANEL}`, "post");
    (submission as { defaultShouldRevalidate: boolean }).defaultShouldRevalidate = false;
    expect(staffShellShouldRevalidate(submission)).toBe(true);
    const searchMove = args("/pools/p?filter=all", "/pools/p?filter=evaluated");
    (searchMove as { defaultShouldRevalidate: boolean }).defaultShouldRevalidate = false;
    expect(staffShellShouldRevalidate(searchMove)).toBe(true);
    expect(staffShellShouldRevalidate(args("/pools/p", "/jobs"))).toBe(true);
  });

  it("skips staff settings-only navigation including opening, closing and switching tabs", () => {
    expect(staffShellShouldRevalidate(args("/company", "/company?settings=security"))).toBe(false);
    expect(
      staffShellShouldRevalidate(args("/company?settings=security", "/company?settings=account")),
    ).toBe(false);
    expect(
      staffShellShouldRevalidate(args("/company?settings=security&panel=x", "/company?panel=x")),
    ).toBe(false);
    // Submission consults keep the badge opt-in even mid-modal.
    expect(staffShellShouldRevalidate(args("/company?settings=security", "/company", "post"))).toBe(
      true,
    );
    // The veto skips identical-URL consults: an unarmed useRevalidator pass
    // keeps the selection layer's own judgment (false while unarmed), and
    // the armed ack-refresh still passes — the settings veto changes neither.
    expectSettingsVetoSkipsIdenticalUrlConsults();
    // A mixed change (settings + another param) keeps the revalidation.
    expect(
      staffShellShouldRevalidate(args("/company?filter=a", "/company?filter=b&settings=security")),
    ).toBe(true);
  });
});

describe("shouldRevalidateAfterWrite for persistent reads (D-241)", () => {
  it("refreshes on response even with a false default through RR 8.3.1 or a missing status", () => {
    expect(shouldRevalidateAfterWrite({ defaultShouldRevalidate: false, actionStatus: 200 })).toBe(
      true,
    );
    expect(shouldRevalidateAfterWrite({ defaultShouldRevalidate: true, actionStatus: 200 })).toBe(
      true,
    );
    expect(shouldRevalidateAfterWrite({ defaultShouldRevalidate: false })).toBe(true);
  });

  it("passes the default through only for failed actions with status 400 or higher", () => {
    expect(shouldRevalidateAfterWrite({ defaultShouldRevalidate: false, actionStatus: 400 })).toBe(
      false,
    );
    expect(shouldRevalidateAfterWrite({ defaultShouldRevalidate: false, actionStatus: 503 })).toBe(
      false,
    );
    expect(shouldRevalidateAfterWrite({ defaultShouldRevalidate: true, actionStatus: 400 })).toBe(
      true,
    );
    expect(shouldRevalidateAfterWrite({ defaultShouldRevalidate: false, actionStatus: 399 })).toBe(
      true,
    );
  });

  it("keeps default submission behavior for host lists because same-URL route checks already default to true", () => {
    const landed = args(`/pools/p?${PANEL}`, `/pools/p?${PANEL}`, "post");
    (landed as { defaultShouldRevalidate: boolean }).defaultShouldRevalidate = false;
    expect(shouldRevalidateIgnoringSelection(landed)).toBe(false);
  });
});
