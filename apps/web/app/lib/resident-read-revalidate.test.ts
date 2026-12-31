import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { ShouldRevalidateFunction } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { PANEL_PARAM } from "../components/panel-params";
import { shouldRevalidate as candidateDetail } from "../routes/candidate-detail";
import { shouldRevalidate as candidateProposalOptions } from "../routes/candidate-proposal-options";
import { shouldRevalidate as decisionDetail } from "../routes/decision-detail";
import { shouldRevalidate as jobReference } from "../routes/job-reference";
import { shouldRevalidate as messageThreadWindow } from "../routes/message-thread-window";
import { shouldRevalidate as orgCalendarWindow } from "../routes/org-calendar-window";
import {
  armDecisionAckRevalidation,
  disarmDecisionAckRevalidation,
  isPanelDecisionWrite,
  isSelectionMove,
  shouldRevalidateDecisionInertRead,
  shouldRevalidateResidentRead,
} from "./selection-revalidate";

/**
 * A navigation waits for every fetcher it re-reads, and a wait past the
 * scrim's grace is a full-screen scrim — so every route that a
 * selection-hosting surface (`?panel=` / `?selected=`) keeps a READ FETCHER
 * resident on has to stay out of the selection moves — and, where a decision
 * cannot change what it reads, out of the in-panel decision write those moves
 * follow. This file holds the census of the product's `fetcher.load` sites,
 * and the predicates of the routes the census found resident.
 */

const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");

function productSources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...productSources(path));
    else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) out.push(path);
  }
  return out;
}

// Read during collection so filesystem latency stays outside each test's timeout.
const PRODUCT_SOURCE_TEXT = productSources(appDir).map(
  (path) => [path, readFileSync(path, "utf-8")] as const,
);

/**
 * Every product file that calls a fetcher's `.load(`, with the verdict of the
 * census. `resident:<route file>` = the fetcher stays mounted on a
 * selection-hosting surface while the selection moves, so its route carries
 * the predicate; anything else says why a selection move cannot reach it.
 */
const LOAD_SITE_CENSUS: Record<string, string> = {
  "components/decision-calendar-panel.tsx": "resident:routes/org-calendar-window.tsx",
  "components/decision-chat-panel.tsx": "resident:routes/message-thread-window.tsx",
  "components/employer-decision-card.tsx": "resident:routes/candidate-proposal-options.tsx",
  "components/evaluation-candidate-panel.tsx":
    "the evaluation page opens it with ?open= and hosts no selection layer",
  "components/job-reference-panel.tsx": "resident:routes/job-reference.tsx",
  "components/list-detail-panel.tsx":
    "resident:routes/candidate-detail.tsx,routes/decision-detail.tsx",
  "components/settings/phone-settings.tsx":
    "lives inside the settings modal, which covers the surface while it is open",
  "components/settings/security-settings.tsx":
    "lives inside the settings modal, which covers the surface while it is open",
  "components/settings/settings-modal-shell.tsx":
    "lives inside the settings modal, which covers the surface while it is open",
  "components/settings/staff-security-settings.tsx":
    "lives inside the settings modal, which covers the surface while it is open",
  "components/shell/job-switcher.tsx":
    "mounts per open of the switcher popover and is gone once it closes",
  "components/slot-proposal-overlap.tsx":
    "lives on the chat page and the candidacy room, which host no selection layer; each typed interval is its own read",
  "components/ui/term-combobox.tsx":
    "lives on pages that host no selection layer (the editors, /search, /conditions, /privacy, /company, /org/profile)",
  "lib/use-calendar-busy-read.ts":
    "lives on the two calendar pages, which host no selection layer; each visible week is its own read",
};

const RESIDENT_READ_ROUTES: Record<string, ShouldRevalidateFunction> = {
  "routes/candidate-detail.tsx": candidateDetail,
  "routes/candidate-proposal-options.tsx": candidateProposalOptions,
  "routes/decision-detail.tsx": decisionDetail,
  "routes/job-reference.tsx": jobReference,
  "routes/message-thread-window.tsx": messageThreadWindow,
  "routes/org-calendar-window.tsx": orgCalendarWindow,
};

type Args = Parameters<ShouldRevalidateFunction>[0];

function consultArgs(
  current: string,
  next: string,
  submission?: { formMethod: string; formAction: string },
  answer: { defaultShouldRevalidate?: boolean; actionStatus?: number } = {},
): Args {
  return {
    currentUrl: new URL(`http://localhost${current}`),
    nextUrl: new URL(`http://localhost${next}`),
    ...submission,
    defaultShouldRevalidate: true,
    ...answer,
  } as Args;
}

const OPEN_A = `/decisions?${PANEL_PARAM}=advance:a`;
const OPEN_B = `/decisions?${PANEL_PARAM}=advance:b`;
const DECISION_WRITE = { formMethod: "POST", formAction: "/decisions" };

describe("inventory of fetcher.load calls on routes with selection overlays", () => {
  it("matches production load sites to the inventory after classifying persistent reads", () => {
    const sites = PRODUCT_SOURCE_TEXT.filter(([, text]) => /\.load\(/.test(text))
      .map(([path]) => relative(appDir, path))
      .sort();
    expect(sites).toEqual(Object.keys(LOAD_SITE_CENSUS).sort());
  });

  it("matches inventoried persistent routes to the routes with fixed predicates", () => {
    const resident = Object.values(LOAD_SITE_CENSUS)
      .filter((verdict) => verdict.startsWith("resident:"))
      .flatMap((verdict) => verdict.slice("resident:".length).split(","))
      .sort();
    expect(resident).toEqual(Object.keys(RESIDENT_READ_ROUTES).sort());
  });
});

describe.each(Object.entries(RESIDENT_READ_ROUTES))(
  "persistent read route %s",
  (_file, predicate) => {
    afterEach(() => disarmDecisionAckRevalidation());

    it("skips refresh on selection-only open, navigation, automatic advancement and close", () => {
      expect(predicate(consultArgs("/decisions", OPEN_A))).toBe(false);
      expect(predicate(consultArgs(OPEN_A, OPEN_B))).toBe(false);
      expect(predicate(consultArgs(OPEN_B, "/decisions"))).toBe(false);
      expect(predicate(consultArgs("/pools/p?selected=x", "/pools/p?selected=x&selected=y"))).toBe(
        false,
      );
    });

    it("honors defaults on armed same-URL revalidation to refresh after decisions", () => {
      armDecisionAckRevalidation("ack");
      expect(predicate(consultArgs(OPEN_B, OPEN_B))).toBe(true);
    });

    it("uses defaults for pathname and unrelated query changes", () => {
      expect(predicate(consultArgs("/decisions", "/jobs/j"))).toBe(true);
      expect(predicate(consultArgs(`${OPEN_A}&tab=log`, `${OPEN_B}&tab=queue`))).toBe(true);
    });
  },
);

describe("keeps only unaffected reads stable after panel decisions", () => {
  it("skips decision details and job references during automatic advancement", () => {
    expect(decisionDetail(consultArgs(OPEN_A, OPEN_A, DECISION_WRITE))).toBe(false);
    expect(jobReference(consultArgs(OPEN_A, OPEN_A, DECISION_WRITE))).toBe(false);
  });

  it("refreshes chat, calendar, proposal options and candidate room after decisions", () => {
    // Replying from the chat stacked over the panel, confirming from the
    // calendar, an undo: none of these moves the selection, so no armed pass
    // follows — the write's own revalidation is their only refresh.
    for (const predicate of [
      messageThreadWindow,
      orgCalendarWindow,
      candidateProposalOptions,
      candidateDetail,
    ]) {
      expect(predicate(consultArgs(OPEN_A, OPEN_A, DECISION_WRITE))).toBe(true);
    }
  });

  it("keeps defaults even for job references on closed-panel decisions and unrelated writes", () => {
    expect(
      shouldRevalidateDecisionInertRead(consultArgs("/decisions", "/decisions", DECISION_WRITE)),
    ).toBe(true);
    expect(
      shouldRevalidateDecisionInertRead(
        consultArgs(OPEN_A, OPEN_A, { formMethod: "POST", formAction: "/candidates/p?_panel=1" }),
      ),
    ).toBe(true);
  });
});

/**
 * The router's default for a fetcher's consult is its revalidation-required
 * flag alone, and a navigation that lands lowers it. Through react-router
 * 8.3.1 a write whose answer arrived after a walk landed therefore consulted
 * the resident reads with `defaultShouldRevalidate: false`; from 8.5.1 the
 * router raises the flag again on the answer and the consult arrives with
 * `true` (the 8.5.1 value is pinned on the real router in
 * `selection-revalidate.race.test.tsx`). The resident predicates answer the
 * write themselves whatever the default says (D-241) — the landed-walk
 * cases below hand them `false`, the value the rule must not depend on; only
 * a failed action keeps the default.
 */
describe("revalidates on write response even if navigation completed after submission (D-241)", () => {
  /** A hand sent from the panel, consulted once the walk to B has landed. */
  const HAND_WRITE = { formMethod: "POST", formAction: "/candidates/p?_panel=1" };
  const landedWalk = (actionStatus: number) =>
    consultArgs(OPEN_B, OPEN_B, HAND_WRITE, { defaultShouldRevalidate: false, actionStatus });

  const REREADING: [string, ShouldRevalidateFunction][] = [
    ["shouldRevalidateResidentRead", shouldRevalidateResidentRead],
    ["routes/candidate-detail.tsx", candidateDetail],
    ["routes/candidate-proposal-options.tsx", candidateProposalOptions],
    ["routes/message-thread-window.tsx", messageThreadWindow],
    ["routes/org-calendar-window.tsx", orgCalendarWindow],
    ["routes/job-reference.tsx", jobReference],
  ];

  it.each(REREADING)(
    "%s: revalidates on response despite a false default after navigation",
    (_name, predicate) => {
      expect(predicate(landedWalk(200))).toBe(true);
      // A write that answered without a status re-reads as well.
      expect(
        predicate(consultArgs(OPEN_B, OPEN_B, HAND_WRITE, { defaultShouldRevalidate: false })),
      ).toBe(true);
    },
  );

  it.each(REREADING)(
    "%s: uses the default only for action failures with status 400 or higher",
    (_name, predicate) => {
      expect(predicate(landedWalk(400))).toBe(false);
      expect(predicate(landedWalk(500))).toBe(false);
    },
  );

  it("retains the true default and read count without navigation", () => {
    for (const [, predicate] of REREADING) {
      expect(predicate(consultArgs(OPEN_A, OPEN_A, HAND_WRITE, { actionStatus: 200 }))).toBe(true);
    }
  });

  it("refreshes affected panels and candidate rooms on decision responses even after navigation", () => {
    for (const predicate of [
      messageThreadWindow,
      orgCalendarWindow,
      candidateProposalOptions,
      candidateDetail,
    ]) {
      expect(
        predicate(
          consultArgs(OPEN_B, OPEN_B, DECISION_WRITE, {
            defaultShouldRevalidate: false,
            actionStatus: 200,
          }),
        ),
      ).toBe(true);
    }
  });

  it("leaves decision details unchanged until the armed refresh", () => {
    expect(decisionDetail(landedWalk(200))).toBe(false);
    expect(decisionDetail(consultArgs(OPEN_A, OPEN_A, HAND_WRITE, { actionStatus: 200 }))).toBe(
      false,
    );
  });

  it("refreshes job references on unrelated writes only, skipping panel decisions", () => {
    expect(
      jobReference(
        consultArgs(OPEN_B, OPEN_B, DECISION_WRITE, {
          defaultShouldRevalidate: false,
          actionStatus: 200,
        }),
      ),
    ).toBe(false);
  });

  it("skips selection and settings-only navigation while preserving unarmed same-URL defaults", () => {
    expect(candidateDetail(consultArgs(OPEN_A, OPEN_B))).toBe(false);
    expect(candidateDetail(consultArgs("/candidates/p", "/candidates/p?settings=data"))).toBe(
      false,
    );
    const unarmed = consultArgs(OPEN_A, OPEN_A, undefined, { defaultShouldRevalidate: false });
    expect(candidateDetail(unarmed)).toBe(false);
    expect(shouldRevalidateResidentRead(unarmed)).toBe(false);
  });
});

describe("shared shouldRevalidateResidentRead predicate", () => {
  it("preserves the default for unarmed same-URL revalidation via useRevalidator", () => {
    expect(shouldRevalidateResidentRead(consultArgs(OPEN_A, OPEN_A))).toBe(true);
  });

  it("recognizes only changed URLs with selection-only differences in isSelectionMove", () => {
    const url = (value: string) => new URL(`http://localhost${value}`);
    expect(isSelectionMove(url(OPEN_A), url(OPEN_B))).toBe(true);
    expect(isSelectionMove(url(OPEN_A), url(OPEN_A))).toBe(false);
    expect(isSelectionMove(url(OPEN_A), url(`${OPEN_B}&tab=log`))).toBe(false);
  });

  it("checks both panel parameters and the decision endpoint in isPanelDecisionWrite", () => {
    expect(isPanelDecisionWrite(consultArgs(OPEN_A, OPEN_A, DECISION_WRITE))).toBe(true);
    expect(
      isPanelDecisionWrite(
        consultArgs(OPEN_A, OPEN_A, { formMethod: "POST", formAction: "/decisions?index" }),
      ),
    ).toBe(true);
    expect(isPanelDecisionWrite(consultArgs("/decisions", "/decisions", DECISION_WRITE))).toBe(
      false,
    );
    expect(isPanelDecisionWrite(consultArgs(OPEN_A, OPEN_B))).toBe(false);
  });

  it("accepts both /org/decisions and the transitional /decisions endpoint", () => {
    const ORG_OPEN = `/org/decisions?${PANEL_PARAM}=advance:a`;
    const write = (formAction: string) => ({ formMethod: "POST", formAction });
    expect(isPanelDecisionWrite(consultArgs(ORG_OPEN, ORG_OPEN, write("/org/decisions")))).toBe(
      true,
    );
    expect(isPanelDecisionWrite(consultArgs(ORG_OPEN, ORG_OPEN, write("/decisions")))).toBe(true);
    expect(isPanelDecisionWrite(consultArgs(OPEN_A, OPEN_A, write("/org/decisions")))).toBe(true);
    for (const other of ["/org/decisionsx", "/org/decisions/advance/a", "/org"]) {
      expect(isPanelDecisionWrite(consultArgs(ORG_OPEN, ORG_OPEN, write(other))), other).toBe(
        false,
      );
    }
    expect(
      isPanelDecisionWrite(
        consultArgs("/org/decisions", "/org/decisions", write("/org/decisions")),
      ),
    ).toBe(false);
  });
});

describe("decision details refresh in place only on the armed pass", () => {
  afterEach(() => disarmDecisionAckRevalidation());

  it("rejects writes and unarmed same-URL refreshes", () => {
    expect(
      decisionDetail(consultArgs("/decisions/slot/r", "/decisions/slot/r", DECISION_WRITE)),
    ).toBe(false);
    expect(decisionDetail(consultArgs(OPEN_A, OPEN_A))).toBe(false);
  });

  it("rejects armed periodic shelf refreshes to avoid collapsing before acknowledgment", () => {
    armDecisionAckRevalidation("poll");
    expect(decisionDetail(consultArgs(OPEN_A, OPEN_A))).toBe(false);
    // The same pass still refreshes what a poll is for: the other residents.
    expect(jobReference(consultArgs(OPEN_A, OPEN_A))).toBe(true);
  });

  it("skips settings-only moves", () => {
    expect(
      decisionDetail(consultArgs("/decisions/slot/r", "/decisions/slot/r?settings=data")),
    ).toBe(false);
  });
});

describe("combines candidate room settings exclusions with the persistent read predicate", () => {
  it("skips settings-only moves and preserves defaults for same-URL refreshes and writes", () => {
    expect(candidateDetail(consultArgs("/candidates/p", "/candidates/p?settings=data"))).toBe(
      false,
    );
    expect(candidateDetail(consultArgs("/candidates/p", "/candidates/p"))).toBe(true);
    expect(
      candidateDetail(
        consultArgs("/candidates/p", "/candidates/p", {
          formMethod: "POST",
          formAction: "/candidates/p",
        }),
      ),
    ).toBe(true);
  });
});
