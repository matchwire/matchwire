// @vitest-environment jsdom
import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  computeImportReview,
  importEntryKey,
  importFragmentSchema,
} from "@matchwire/schema";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, data, RouterProvider } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { setInputValue as setValue } from "../testing/ime-interaction-test-utils";
import { DraftActs } from "./import-draft-parts";
import { ImportReviewPanel } from "./import-review";
import { watchAnswerPressed } from "./ui/answer-leave-focus";
import {
  readBeforeOverlayOpenFocus,
  settleOverlayOpenFocus,
} from "./ui/overlay-open-focus.test-helper";

/**
 * The page-top bulk row's client contract: one click spans every section and
 * source (news only for apply; news + conflicts grouped by source for dismiss),
 * a busy click never aborts the in-flight request, and oversized payloads drain
 * sequentially. Apply chunks at 100 items and threads response versions;
 * dismiss bounds each item at 100 keys and each request at 50 items, stopping
 * the queue and surfacing the existing error banner when any chunk fails.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const SOURCE_1 = "00000000-0000-4000-8000-000000000001";
const SOURCE_2 = "00000000-0000-4000-8000-000000000002";

const profile: CandidateProfile = {
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Hana Smith" },
  work: [
    {
      name: "Acme Inc.",
      position: "Engineer",
      startDate: "2020-04-01",
      summary: "Manually entered achievement",
      provenance: "provided",
    },
  ],
};

/** Source 1: one work conflict (same entity, differing position) + one skill news. */
const fragment1 = importFragmentSchema.parse({
  work: [{ name: "Acme Inc.", position: "Senior Engineer", startDate: "2020-04" }],
  skills: [{ name: "Go" }],
});
/** Source 2: one new employer. */
const fragment2 = importFragmentSchema.parse({
  work: [{ name: "Gamma LLC", position: "Staff", startDate: "2024-01" }],
});

const review = computeImportReview(profile, [
  { sourceId: SOURCE_1, label: "a.json", fragment: fragment1 },
  { sourceId: SOURCE_2, label: "b.json", fragment: fragment2 },
]);

let container: HTMLElement;
let root: Root;
/** Every action invocation parks here until the test resolves it. */
let pending: Array<{ form: Record<string, unknown>; resolve: (value: unknown) => void }>;

async function mount(element: React.ReactElement): Promise<void> {
  pending = [];
  const router = createMemoryRouter(
    [
      {
        path: "/profile",
        loader: () => ({}),
        action: async ({ request }) => {
          const form = Object.fromEntries((await request.formData()).entries());
          return await new Promise((resolve) => pending.push({ form, resolve }));
        },
        HydrateFallback: () => null,
        element,
      },
      // The skill entry form's name combobox fetches suggestions.
      { path: "/api/skills", loader: () => ({ hits: [] }) },
    ],
    { initialEntries: ["/profile"] },
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <RouterProvider router={router} />
      </I18nextProvider>,
    );
  });
  await flush();
}

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

/** Let the router process a resolved action/revalidation before asserting. */
async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function click(testId: string): void {
  const button = container.querySelector<HTMLButtonElement>(`[data-testid='${testId}']`);
  if (button === null) throw new Error(`${testId} not rendered`);
  button.click();
}

function hand(testId: string): HTMLButtonElement {
  const button = container.querySelector<HTMLButtonElement>(`[data-testid='${testId}']`);
  if (button === null) throw new Error(`${testId} not rendered`);
  return button;
}

/**
 * The face a hand wears: `spinning` is the pressed one (it says busy, refuses
 * presses and can still hold the focus), `closed` cannot be pressed or
 * focused, `open` can be pressed.
 */
function faceOf(testId: string): "spinning" | "closed" | "open" | "mixed" {
  const button = hand(testId);
  const busy = button.getAttribute("aria-busy") === "true";
  const refusing = button.getAttribute("aria-disabled") === "true";
  if (busy && refusing && !button.disabled) return "spinning";
  if (!busy && !refusing) return button.disabled ? "closed" : "open";
  return "mixed";
}

function parsedItems(form: Record<string, unknown>): unknown[] {
  return JSON.parse(String(form.items)) as unknown[];
}

async function mountPanel(reviewArg = review, version = 7): Promise<void> {
  await mount(
    <ImportReviewPanel
      review={reviewArg}
      reviewCounts={{ drafts: reviewArg.news.length, conflicts: reviewArg.conflicts.length }}
      profile={profile}
      version={version}
    />,
  );
}

async function expectDismissFailureStopsQueue(successfulChunksBeforeFailure: 0 | 1) {
  const sources = Array.from({ length: 101 }, (_, index) => ({
    sourceId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    label: `failure-${index}.json`,
    fragment: importFragmentSchema.parse({ skills: [{ name: `Failure Skill ${index}` }] }),
  }));
  const failingReview = computeImportReview(profile, sources);
  expect(failingReview.news).toHaveLength(101);
  await mountPanel(failingReview, 7);

  await act(async () => click("import-review-dismiss-all"));
  for (let index = 0; index < successfulChunksBeforeFailure; index += 1) {
    expect(pending).toHaveLength(index + 1);
    await act(async () => pending[index]?.resolve({ ok: true }));
    await flush();
  }

  const failedRequestIndex = successfulChunksBeforeFailure;
  const pendingLengthAtFailure = failedRequestIndex + 1;
  expect(pending).toHaveLength(pendingLengthAtFailure);
  await act(async () => pending[failedRequestIndex]?.resolve({ error: "Could not discard" }));
  await flush();

  expect(pending).toHaveLength(pendingLengthAtFailure);
  expect(container.querySelector("[data-testid='import-review-error']")?.textContent).toBe(
    "Could not discard",
  );
  await flush();
  expect(pending).toHaveLength(pendingLengthAtFailure);
}

describe("ImportReviewPanel page-level bulk actions", () => {
  it("applies only new items across all sections and sources in one request", async () => {
    await mountPanel();
    await act(async () => click("import-review-apply-all"));

    expect(pending).toHaveLength(1);
    const form = pending[0]?.form ?? {};
    expect(form._action).toBe("apply-import-entries");
    expect(form.expectedVersion).toBe("7");
    const items = parsedItems(form);
    // Exactly the unresolved news across both sources — conflicts never ride along.
    expect(items).toEqual(
      review.news.map((entry) => ({
        kind: "new",
        sourceId: entry.sourceId,
        entryKey: entry.entryKey,
      })),
    );
    expect(new Set(items.map((item) => (item as { sourceId: string }).sourceId))).toEqual(
      new Set([SOURCE_1, SOURCE_2]),
    );
  });

  it("dismisses all new items and conflicts grouped by sourceId in one request", async () => {
    await mountPanel();
    await act(async () => click("import-review-dismiss-all"));

    expect(pending).toHaveLength(1);
    const form = pending[0]?.form ?? {};
    expect(form._action).toBe("dismiss-import-entries");
    const items = parsedItems(form) as Array<{ sourceId: string; entryKeys: string[] }>;
    const sent = new Map(items.map((item) => [item.sourceId, [...item.entryKeys].sort()]));
    const wanted = new Map<string, string[]>();
    for (const entry of [...review.news, ...review.conflicts]) {
      wanted.set(entry.sourceId, [...(wanted.get(entry.sourceId) ?? []), entry.entryKey].sort());
    }
    expect(sent).toEqual(wanted);

    await act(async () => pending[0]?.resolve({ ok: true }));
    await flush();
    expect(pending).toHaveLength(1);
  });

  it("ignores repeated clicks while busy without canceling or duplicating the request", async () => {
    await mountPanel();
    await act(async () => click("import-review-apply-all"));
    expect(pending).toHaveLength(1);

    // While the first request is parked, every further bulk click is inert.
    await act(async () => click("import-review-apply-all"));
    await act(async () => click("import-review-dismiss-all"));
    expect(pending).toHaveLength(1);
    // The pressed hand spins and can still hold the focus; the other is closed.
    expect(faceOf("import-review-apply-all")).toBe("spinning");
    expect(faceOf("import-review-dismiss-all")).toBe("closed");

    // The parked request still completes normally — it was never aborted.
    await act(async () => pending[0]?.resolve({ ok: true, version: 8 }));
    await flush();
    expect(pending).toHaveLength(1);
  });

  // `importDismissItemsSchema` bounds a request at 100 entryKeys per item and
  // 50 items; past either bound the server answers 400.
  it("splits 101 dismissals for one source into 100 and one within one request", async () => {
    const many = importFragmentSchema.parse({
      skills: Array.from({ length: 101 }, (_, index) => ({ name: `Skill ${index}` })),
    });
    const bigReview = computeImportReview(profile, [
      { sourceId: SOURCE_1, label: "big.json", fragment: many },
    ]);
    await mountPanel(bigReview, 7);

    await act(async () => click("import-review-dismiss-all"));
    expect(pending).toHaveLength(1);
    const items = parsedItems(pending[0]?.form ?? {}) as Array<{
      sourceId: string;
      entryKeys: string[];
    }>;
    expect(items).toHaveLength(2);
    expect(items.map((item) => item.entryKeys.length)).toEqual([100, 1]);
    expect(items.every((item) => item.sourceId === SOURCE_1)).toBe(true);
    expect(new Set(items.flatMap((item) => item.entryKeys)).size).toBe(101);

    await act(async () => pending[0]?.resolve({ ok: true }));
    await flush();
    expect(pending).toHaveLength(1);
  });

  it("dismisses 51 sources sequentially in requests of 50 and one", async () => {
    const sources = Array.from({ length: 51 }, (_, index) => ({
      sourceId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      label: `s${index}.json`,
      fragment: importFragmentSchema.parse({ skills: [{ name: `Skill ${index}` }] }),
    }));
    const wideReview = computeImportReview(profile, sources);
    expect(wideReview.news).toHaveLength(51);
    await mountPanel(wideReview, 7);

    await act(async () => click("import-review-dismiss-all"));
    expect(pending).toHaveLength(1);
    const firstItems = parsedItems(pending[0]?.form ?? {}) as Array<{
      sourceId: string;
      entryKeys: string[];
    }>;
    expect(firstItems).toHaveLength(50);
    expect(firstItems.map((item) => item.sourceId)).toEqual(
      sources.slice(0, 50).map((source) => source.sourceId),
    );

    await act(async () => pending[0]?.resolve({ ok: true }));
    await flush();
    expect(pending).toHaveLength(2);
    const secondItems = parsedItems(pending[1]?.form ?? {}) as Array<{
      sourceId: string;
      entryKeys: string[];
    }>;
    expect(secondItems).toHaveLength(1);
    expect(secondItems[0]?.sourceId).toBe(sources[50]?.sourceId);
    expect(new Set([...firstItems, ...secondItems].map((item) => item.sourceId))).toEqual(
      new Set(sources.map((source) => source.sourceId)),
    );

    await act(async () => pending[1]?.resolve({ ok: true }));
    await flush();
    expect(pending).toHaveLength(2);
  });

  it("stops and reports failure on the first dismissal batch of 101 sources", async () => {
    await expectDismissFailureStopsQueue(0);
  });

  it("stops and reports failure on the middle dismissal batch of 101 sources", async () => {
    await expectDismissFailureStopsQueue(1);
  });

  it.each([
    ["apply", "import-review-apply-all"],
    ["dismiss", "import-review-dismiss-all"],
  ])(
    "%s lets the active request finish without resubmitting an edited individual Apply while busy",
    async (_kind, bulkTestId) => {
      const fragment = importFragmentSchema.parse({
        work: [
          {
            name: "Delta LLC",
            position: "Engineer",
            startDate: "2025-01",
            summary: "Long achievement",
          },
        ],
      });
      const rewrittenReview = computeImportReview(profile, [
        { sourceId: SOURCE_1, label: "rewrite.json", fragment },
      ]);
      const workDraft = rewrittenReview.news.find((entry) => entry.section === "work");
      expect(workDraft).toBeDefined();
      await mountPanel(rewrittenReview, 7);

      await act(async () => click(`import-rewrite-${workDraft?.entryKey}-preset-concise`));
      await act(async () => click(`import-rewrite-${workDraft?.entryKey}-run`));
      expect(pending).toHaveLength(1);
      await act(async () => pending[0]?.resolve({ ok: true, text: "Revised achievement" }));
      await flush();
      expect(container.querySelector("[data-testid='import-rewrite-note']")).not.toBeNull();

      await act(async () => click(bulkTestId));
      expect(pending).toHaveLength(2);
      const firstRequest = pending[1];
      const rewrittenApply = container.querySelector<HTMLButtonElement>(
        `[data-testid='import-apply-${workDraft?.entryKey}']`,
      );
      expect(rewrittenApply?.disabled).toBe(true);

      // Exercise the handler invariant independently of the disabled DOM guard.
      await act(async () => {
        if (rewrittenApply === null) throw new Error("rewritten Apply button not rendered");
        rewrittenApply.disabled = false;
        rewrittenApply.click();
      });
      expect(pending).toHaveLength(2);

      await act(async () => firstRequest?.resolve({ ok: true, version: 8 }));
      await flush();
      expect(pending).toHaveLength(2);
      expect(
        container.querySelector<HTMLButtonElement>(`[data-testid='${bulkTestId}']`)?.disabled,
      ).toBe(false);
    },
  );

  // Rendering 101 draft cards is slow under the jsdom worker pool.
  it("applies 101 new items sequentially in batches of 100 and one with version propagation", async () => {
    const many = importFragmentSchema.parse({
      skills: Array.from({ length: 101 }, (_, index) => ({ name: `Skill ${index}` })),
    });
    const bigReview = computeImportReview(profile, [
      { sourceId: SOURCE_1, label: "big.json", fragment: many },
    ]);
    expect(bigReview.news).toHaveLength(101);
    await mountPanel(bigReview, 7);

    await act(async () => click("import-review-apply-all"));
    expect(pending).toHaveLength(1);
    expect(parsedItems(pending[0]?.form ?? {})).toHaveLength(100);
    expect(pending[0]?.form.expectedVersion).toBe("7");

    // The next chunk goes out only after the first lands, with its version.
    await act(async () => pending[0]?.resolve({ ok: true, version: 42 }));
    await flush();
    expect(pending).toHaveLength(2);
    const second = pending[1]?.form ?? {};
    expect(second._action).toBe("apply-import-entries");
    expect(second.expectedVersion).toBe("42");
    const secondItems = parsedItems(second);
    expect(secondItems).toHaveLength(1);
    // Every news entry appears across the two chunks, none twice.
    const allSent = [...parsedItems(pending[0]?.form ?? {}), ...secondItems] as Array<{
      entryKey: string;
    }>;
    expect(new Set(allSent.map((item) => item.entryKey)).size).toBe(101);

    await act(async () => pending[1]?.resolve({ ok: true, version: 43 }));
    await flush();
    expect(pending).toHaveLength(2);
  });
});

describe("ImportReviewPanel bulk actions including basics", () => {
  /** Blank basics: name/label/summary/url drafts all stand as fill-the-blank. */
  const blank: CandidateProfile = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: {} };
  /** One source: one skills news + all four basics drafts. */
  const fullFragment = importFragmentSchema.parse({
    skills: [{ name: "Go" }],
    basics: {
      name: "Hana Import",
      label: "Lead Payments Engineer",
      summary: "Five years in payments.",
      url: "https://hanako.example.com/",
    },
  });
  const fullReview = computeImportReview(blank, [
    { sourceId: SOURCE_1, label: "cv.pdf", fragment: fullFragment },
  ]);

  async function mountReview(reviewArg: typeof fullReview, current = blank): Promise<void> {
    await mount(
      <ImportReviewPanel
        review={reviewArg}
        reviewCounts={{ drafts: 1, conflicts: 0 }}
        profile={current}
        version={7}
      />,
    );
  }

  /** Resolve the last parked request and let the drain send the next one. */
  async function resolveLast(version: number): Promise<void> {
    await act(async () => pending[pending.length - 1]?.resolve({ ok: true, version }));
    await flush();
  }

  it("threads the version through new items then name, headline, introduction and links in order", async () => {
    await mountReview(fullReview);
    await act(async () => click("import-review-apply-all"));

    // 1st: the news chunk, with the page version.
    expect(pending).toHaveLength(1);
    expect(pending[0]?.form._action).toBe("apply-import-entries");
    expect(pending[0]?.form.expectedVersion).toBe("7");
    expect(parsedItems(pending[0]?.form ?? {})).toHaveLength(1);

    // Then each basics intent, one at a time, threading the returned version.
    const chain = [
      ["apply-import-name", "8"],
      ["apply-import-label", "9"],
      ["apply-import-summary", "10"],
      ["apply-import-url", "11"],
    ] as const;
    let version = 8;
    for (const [action, expectedVersion] of chain) {
      await resolveLast(version);
      version += 1;
      const lastPending = pending[pending.length - 1];
      const request = lastPending?.form ?? {};
      expect(request._action).toBe(action);
      expect(request.expectedVersion).toBe(expectedVersion);
    }
    await resolveLast(version);
    expect(pending).toHaveLength(5); // nothing after the url intent
  });

  it("excludes headline overwrites from bulk apply and keeps the row", async () => {
    // A FILLED current headline makes the label draft a replacement proposal.
    const headlined: CandidateProfile = {
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Hana Smith", label: "Current headline" },
    };
    const headlinedReview = computeImportReview(headlined, [
      {
        sourceId: SOURCE_1,
        label: "cv.pdf",
        fragment: importFragmentSchema.parse({
          skills: [{ name: "Go" }],
          basics: { label: "New headline", summary: "Five years in payments." },
        }),
      },
    ]);
    expect(headlinedReview.label?.overwrite).toBe(true);
    await mountReview(headlinedReview, headlined);
    await act(async () => click("import-review-apply-all"));

    expect(pending[0]?.form._action).toBe("apply-import-entries");
    await resolveLast(8);
    expect(pending[1]?.form._action).toBe("apply-import-summary");
    await resolveLast(9);
    // The chain ends without apply-import-label; the headline row stays.
    expect(pending).toHaveLength(2);
    expect(pending.map((request) => request.form._action)).not.toContain("apply-import-label");
    expect(container.querySelector("[data-testid='import-label-draft']")).not.toBeNull();
  });

  it("dismisses new items and all basics sentinel keys for every holder including overwrites by sourceId", async () => {
    // Source 2 holds a second label draft — the sentinel key must ride under
    // BOTH sourceIds. The current headline is filled, so the card is an
    // overwrite proposal — still dismissed in bulk.
    const headlined: CandidateProfile = {
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { label: "Current headline" },
    };
    const headlinedReview = computeImportReview(headlined, [
      {
        sourceId: SOURCE_1,
        label: "cv.pdf",
        fragment: importFragmentSchema.parse({
          skills: [{ name: "Go" }],
          basics: { name: "Hana Import", label: "New headline" },
        }),
      },
      {
        sourceId: SOURCE_2,
        label: "old.pdf",
        fragment: importFragmentSchema.parse({ basics: { label: "Another headline" } }),
      },
    ]);
    expect(headlinedReview.label?.sourceIds).toEqual([SOURCE_1, SOURCE_2]);
    await mountReview(headlinedReview, headlined);
    await act(async () => click("import-review-dismiss-all"));

    expect(pending).toHaveLength(1);
    expect(pending[0]?.form._action).toBe("dismiss-import-entries");
    const items = parsedItems(pending[0]?.form ?? {}) as Array<{
      sourceId: string;
      entryKeys: string[];
    }>;
    const sent = new Map(items.map((item) => [item.sourceId, [...item.entryKeys].sort()]));
    const skillsKey = headlinedReview.news[0]?.entryKey ?? "";
    expect(skillsKey).not.toBe("");
    expect(sent).toEqual(
      new Map([
        [SOURCE_1, ["basics:label", "basics:name", skillsKey].sort()],
        [SOURCE_2, ["basics:label"]],
      ]),
    );
  });

  it("stops on a failed basics intent and shows the existing error banner", async () => {
    await mountReview(fullReview);
    await act(async () => click("import-review-apply-all"));
    await resolveLast(8); // news chunk ok → apply-import-name goes out
    expect(pending[1]?.form._action).toBe("apply-import-name");

    await act(async () => pending[1]?.resolve({ error: "Could not apply changes" }));
    await flush();
    expect(pending).toHaveLength(2); // label/summary/url never go out
    expect(container.querySelector("[data-testid='import-review-error']")?.textContent).toBe(
      "Could not apply changes",
    );
    await flush();
    expect(pending).toHaveLength(2);
  });

  it("applies only basics intents excluding URL in sequence and dismisses only basics keys without touching new entries", async () => {
    await mountReview(fullReview);
    await act(async () => click("import-section-apply-basics"));

    // The chain starts at the name intent — no apply-import-entries at all.
    expect(pending).toHaveLength(1);
    expect(pending[0]?.form._action).toBe("apply-import-name");
    expect(pending[0]?.form.expectedVersion).toBe("7");
    // While the chain flies, the pressed section hand spins and its sibling is closed.
    expect(faceOf("import-section-apply-basics")).toBe("spinning");
    expect(faceOf("import-section-dismiss-basics")).toBe("closed");
    for (const [version, action] of [
      [8, "apply-import-label"],
      [9, "apply-import-summary"],
    ] as const) {
      await resolveLast(version);
      expect(pending[pending.length - 1]?.form._action).toBe(action);
    }
    await resolveLast(10);
    // The url draft belongs to the links section now: the basics
    // chain ends at the summary, touching neither news nor the url intent.
    expect(pending).toHaveLength(3);
    expect(pending.every((request) => request.form._action !== "apply-import-entries")).toBe(true);
    expect(pending.every((request) => request.form._action !== "apply-import-url")).toBe(true);

    // Dismiss: only the three basics sentinel keys, under the one source.
    await act(async () => click("import-section-dismiss-basics"));
    expect(pending).toHaveLength(4);
    expect(pending[3]?.form._action).toBe("dismiss-import-entries");
    const items = parsedItems(pending[3]?.form ?? {}) as Array<{
      sourceId: string;
      entryKeys: string[];
    }>;
    expect(items).toEqual([
      {
        sourceId: SOURCE_1,
        entryKeys: ["basics:name", "basics:label", "basics:summary"],
      },
    ]);
  });
});

describe("ImportReviewPanel bulk link actions and applying by reference", () => {
  const blank: CandidateProfile = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: {} };
  const linkFragment = importFragmentSchema.parse({
    basics: {
      url: "https://hanako.example.com/",
      profiles: [{ network: "GitHub", url: "https://github.com/hanako" }],
    },
  });
  const linkReview = computeImportReview(blank, [
    { sourceId: SOURCE_1, label: "resume.json", fragment: linkFragment },
    {
      sourceId: SOURCE_2,
      label: "old.json",
      fragment: importFragmentSchema.parse({
        basics: { profiles: [{ network: "GitHub", url: "https://GitHub.com/hanako" }] },
      }),
    },
  ]);
  const linkKey = "basics:profiles:https://github.com/hanako";

  async function mountLinks(): Promise<void> {
    await mount(
      <ImportReviewPanel
        review={linkReview}
        reviewCounts={{ drafts: 2, conflicts: 0 }}
        profile={blank}
        version={7}
      />,
    );
  }

  async function resolveLast(version: number): Promise<void> {
    await act(async () => pending[pending.length - 1]?.resolve({ ok: true, version }));
    await flush();
  }

  it("passes only the sentinel key to apply-import-link", async () => {
    await mountLinks();
    await act(async () => click(`import-apply-${linkKey}`));
    expect(pending).toHaveLength(1);
    expect(pending[0]?.form._action).toBe("apply-import-link");
    expect(pending[0]?.form.entryKey).toBe(linkKey);
    expect(pending[0]?.form.expectedVersion).toBe("7");
    // Reference passing: no URL value field rides the wire.
    expect(Object.keys(pending[0]?.form ?? {}).sort()).toEqual([
      "_action",
      "entryKey",
      "expectedVersion",
    ]);
  });

  it("applies the URL intent before link intents and forwards the version", async () => {
    await mountLinks();
    await act(async () => click("import-section-apply-links"));
    expect(pending).toHaveLength(1);
    expect(pending[0]?.form._action).toBe("apply-import-url");
    expect(pending[0]?.form.expectedVersion).toBe("7");
    await resolveLast(8);
    expect(pending).toHaveLength(2);
    expect(pending[1]?.form._action).toBe("apply-import-link");
    expect(pending[1]?.form.entryKey).toBe(linkKey);
    expect(pending[1]?.form.expectedVersion).toBe("8");
    await resolveLast(9);
    expect(pending).toHaveLength(2);
  });

  it("dismisses all holder sourceId and sentinel key pairs for both card and section", async () => {
    await mountLinks();
    await act(async () => click("import-section-dismiss-links"));
    expect(pending).toHaveLength(1);
    expect(pending[0]?.form._action).toBe("dismiss-import-entries");
    const items = parsedItems(pending[0]?.form ?? {}) as Array<{
      sourceId: string;
      entryKeys: string[];
    }>;
    const sent = new Map(items.map((item) => [item.sourceId, [...item.entryKeys].sort()]));
    // The url draft is held by SOURCE_1 alone; the link card folds BOTH
    // sources' respellings under the one normalized key.
    expect(sent).toEqual(
      new Map([
        [SOURCE_1, ["basics:url", linkKey].sort()],
        [SOURCE_2, [linkKey]],
      ]),
    );
  });
});

describe("ImportReviewPanel bulk actions with a single entry", () => {
  const skillsReviewOf = (names: string[]) =>
    computeImportReview(profile, [
      {
        sourceId: SOURCE_1,
        label: "a.json",
        fragment: importFragmentSchema.parse({ skills: names.map((name) => ({ name })) }),
      },
    ]);

  it("uses apply-import-entries with section items even for one new entry", async () => {
    const one = skillsReviewOf(["Go"]);
    await mount(
      <ImportReviewPanel
        review={one}
        reviewCounts={{ drafts: 1, conflicts: 0 }}
        profile={profile}
        version={7}
      />,
    );
    await act(async () => click("import-section-apply-skills"));
    expect(pending).toHaveLength(1);
    expect(pending[0]?.form._action).toBe("apply-import-entries");
    const oneItems = parsedItems(pending[0]?.form ?? {}) as Array<{
      kind: string;
      entryKey: string;
    }>;
    expect(oneItems).toEqual([
      { kind: "new", sourceId: SOURCE_1, entryKey: one.news[0]?.entryKey },
    ]);

    const two = skillsReviewOf(["Go", "Rust"]);
    await mount(
      <ImportReviewPanel
        review={two}
        reviewCounts={{ drafts: 2, conflicts: 0 }}
        profile={profile}
        version={7}
      />,
    );
    await act(async () => click("import-section-apply-skills"));
    const lastPending = pending[pending.length - 1];
    const request = lastPending?.form ?? {};
    expect(request._action).toBe("apply-import-entries");
    const twoItems = parsedItems(request) as Array<{ kind: string }>;
    // Same intent, same item shape — only the count follows the section.
    expect(twoItems).toHaveLength(2);
    expect(twoItems.every((item) => item.kind === "new")).toBe(true);
  });
});

describe("ImportReviewPanel skill spelling alignment", () => {
  /** Two skills news: typescript has an alignment, Rust does not. */
  const skillFragment = importFragmentSchema.parse({
    skills: [{ name: "typescript" }, { name: "Rust" }],
  });
  const skillReview = computeImportReview(profile, [
    { sourceId: SOURCE_1, label: "cv.json", fragment: skillFragment },
  ]);
  const alignedDraft = skillReview.news.find(
    (entry) =>
      entry.section === "skills" && (entry.entry as { name?: string }).name === "typescript",
  );

  async function mountAligned(): Promise<string> {
    if (alignedDraft === undefined) throw new Error("fixture");
    await mount(
      <ImportReviewPanel
        review={skillReview}
        reviewCounts={{ drafts: skillReview.news.length, conflicts: 0 }}
        profile={profile}
        version={7}
        skillAlignments={{ [alignedDraft.entryKey]: "TypeScript" }}
      />,
    );
    return alignedDraft.entryKey;
  }

  it("shows a note on suggestion selection and sends name=display to upsert-entry on apply (AC1)", async () => {
    const key = await mountAligned();
    await act(async () => click(`import-skill-align-${key}`));
    expect(container.querySelector("[data-testid='import-skill-align-note']")).not.toBeNull();
    // The suggestion button gives way to the note + revert pair.
    expect(container.querySelector(`[data-testid='import-skill-align-${key}']`)).toBeNull();

    await act(async () => click(`import-apply-${key}`));
    expect(pending).toHaveLength(1);
    const form = pending[0]?.form ?? {};
    expect(form._action).toBe("upsert-entry");
    expect(form.section).toBe("skills");
    expect(form.importSourceId).toBe(SOURCE_1);
    expect(form.importEntryKey).toBe(key);
    expect((JSON.parse(String(form.entry)) as { name?: string }).name).toBe("TypeScript");
  });

  it("focuses the replacement message after choosing the existing spelling", async () => {
    const key = await mountAligned();
    const align = container.querySelector<HTMLElement>(`[data-testid='import-skill-align-${key}']`);
    align?.focus();
    await act(async () => click(`import-skill-align-${key}`));
    const note = container.querySelector<HTMLElement>("[data-testid='import-skill-align-note']");
    expect(note?.tabIndex).toBe(-1);
    expect(document.activeElement).toBe(note);
  });

  it("focuses the card name after reverting spelling unless the user moved focus first", async () => {
    const key = await mountAligned();
    const revertOf = () =>
      container.querySelector<HTMLElement>(`[data-testid='import-skill-align-revert-${key}']`);
    container.querySelector<HTMLElement>(`[data-testid='import-skill-align-${key}']`)?.focus();
    await act(async () => click(`import-skill-align-${key}`));
    revertOf()?.focus();
    await act(async () => click(`import-skill-align-revert-${key}`));
    await settleOverlayOpenFocus();
    const card = container
      .querySelector(`[data-testid='import-skill-align-${key}']`)
      ?.closest("li");
    const title = card?.querySelector<HTMLElement>("[data-testid='import-draft-entry-title']");
    expect(title?.tabIndex).toBe(-1);
    expect(document.activeElement).toBe(title);

    // Taken up and taken back again, with the focus moved before the beat.
    container.querySelector<HTMLElement>(`[data-testid='import-skill-align-${key}']`)?.focus();
    await act(async () => click(`import-skill-align-${key}`));
    revertOf()?.focus();
    await act(async () => click(`import-skill-align-revert-${key}`));
    const apply = container.querySelector<HTMLElement>(`[data-testid='import-apply-${key}']`);
    apply?.focus();
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(apply);
  });

  it("uses apply-import-entries without an aligned name if the suggestion is untouched (AC2)", async () => {
    const key = await mountAligned();
    await act(async () => click(`import-apply-${key}`));
    expect(pending).toHaveLength(1);
    const form = pending[0]?.form ?? {};
    expect(form._action).toBe("apply-import-entries");
    expect(String(form.items)).not.toContain("TypeScript");
    expect(parsedItems(form)).toEqual([{ kind: "new", sourceId: SOURCE_1, entryKey: key }]);
  });

  it("restores the suggestion and apply-import-entries after reverting spelling", async () => {
    const key = await mountAligned();
    await act(async () => click(`import-skill-align-${key}`));
    await act(async () => click(`import-skill-align-revert-${key}`));
    expect(container.querySelector(`[data-testid='import-skill-align-${key}']`)).not.toBeNull();
    expect(container.querySelector("[data-testid='import-skill-align-note']")).toBeNull();

    await act(async () => click(`import-apply-${key}`));
    expect(pending).toHaveLength(1);
    expect(pending[0]?.form._action).toBe("apply-import-entries");
    expect(String(pending[0]?.form.items)).not.toContain("TypeScript");
  });

  it("ignores pending overrides and sends unchanged apply-import-entries batches on page-level apply", async () => {
    const key = await mountAligned();
    await act(async () => click(`import-skill-align-${key}`));
    await act(async () => click("import-review-apply-all"));

    expect(pending).toHaveLength(1);
    const form = pending[0]?.form ?? {};
    expect(form._action).toBe("apply-import-entries");
    expect(String(form.items)).not.toContain("TypeScript");
    expect(parsedItems(form)).toEqual(
      skillReview.news.map((entry) => ({
        kind: "new",
        sourceId: entry.sourceId,
        entryKey: entry.entryKey,
      })),
    );
    await act(async () => pending[0]?.resolve({ ok: true, version: 8 }));
    await flush();
    // Nothing follows — no upsert-entry rides a bulk apply.
    expect(pending).toHaveLength(1);
  });

  it("ignores pending overrides on section-level apply", async () => {
    await mountAligned();
    if (alignedDraft === undefined) throw new Error("fixture");
    await act(async () => click(`import-skill-align-${alignedDraft.entryKey}`));
    await act(async () => click("import-section-apply-skills"));

    expect(pending).toHaveLength(1);
    const form = pending[0]?.form ?? {};
    expect(form._action).toBe("apply-import-entries");
    expect(String(form.items)).not.toContain("TypeScript");
    expect((parsedItems(form) as Array<{ entryKey: string }>).map((item) => item.entryKey)).toEqual(
      skillReview.news.map((entry) => entry.entryKey),
    );
  });
});

function expectOwnNameSaved() {
  expect(pending).toHaveLength(1);
  expect(pending[0]?.form._action).toBe("upsert-entry");
  expect(pending[0]?.form.section).toBe("skills");
  expect((JSON.parse(String(pending[0]?.form.entry)) as { name?: string }).name).toBe("Rust");
}

describe("ImportReviewPanel skill editor duplicate prevention", () => {
  /** Two new skill drafts in one review: siblings of each other. */
  const twoSkillFragment = importFragmentSchema.parse({
    skills: [{ name: "typescript" }, { name: "Rust" }],
  });
  const twoSkillReview = computeImportReview(profile, [
    { sourceId: SOURCE_1, label: "cv.json", fragment: twoSkillFragment },
  ]);
  const rustDraft = twoSkillReview.news.find(
    (entry) => entry.section === "skills" && (entry.entry as { name?: string }).name === "Rust",
  );

  it("blocks creation and saving on a normalized name collision with another new skill in the review (B4)", async () => {
    if (rustDraft === undefined) throw new Error("fixture");
    await mount(
      <ImportReviewPanel
        review={twoSkillReview}
        reviewCounts={{ drafts: twoSkillReview.news.length, conflicts: 0 }}
        profile={profile}
        version={7}
      />,
    );
    await act(async () => click(`import-edit-${rustDraft.entryKey}`));
    const input = container.querySelector<HTMLInputElement>(
      "[data-testid='skills-form-name-input']",
    );
    if (input === null) throw new Error("skill name combobox input missing");

    // "Typescript" collides with the sibling draft "typescript" on the fold:
    // the register row is suppressed and the save stops client-side.
    await setValue(input, "Typescript");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    expect(container.querySelector("[data-testid='skills-form-name-create']")).toBeNull();
    await act(async () => click("skills-form-submit"));
    expect(pending).toHaveLength(0);
    expect(
      container.querySelector("[data-testid='skills-form-name-field'] .text-error-text")
        ?.textContent,
    ).toBe("同じスキルが既にあります。");

    // Its own draft name does not collide with itself: the save goes out.
    await setValue(input, "Rust");
    await act(async () => click("skills-form-submit"));
    await flush();
    expectOwnNameSaved();
  });
});

describe("applying multiple sources by reference with picks and sourceId", () => {
  /** Same-key news + same-entity conflict + differing basics summaries, two sources. */
  const gammaClaim = { name: "Gamma LLC", position: "Staff", startDate: "2024-01" };
  const multiReview = computeImportReview(profile, [
    {
      sourceId: SOURCE_1,
      label: "a.json",
      fragment: importFragmentSchema.parse({
        work: [
          { name: "Acme Inc.", position: "Senior Engineer", startDate: "2020-04" },
          { ...gammaClaim, summary: "Achievement A" },
        ],
        basics: { summary: "Introduction A" },
      }),
    },
    {
      sourceId: SOURCE_2,
      label: "b.json",
      fragment: importFragmentSchema.parse({
        work: [
          { name: "Acme Inc.", position: "Principal Engineer", startDate: "2020-04" },
          { ...gammaClaim, summary: "Achievement B" },
        ],
        basics: { summary: "Introduction B" },
      }),
    },
  ]);
  const conflictKey = importEntryKey("work", {
    name: "Acme Inc.",
    position: "Senior Engineer",
    startDate: "2020-04",
  } as never);
  const siblingConflictKey = importEntryKey("work", {
    name: "Acme Inc.",
    position: "Principal Engineer",
    startDate: "2020-04",
  } as never);
  const gammaKey = importEntryKey("work", gammaClaim as never);

  it("sends a sourceId and entryKey pick instead of the selected sibling value for conflicts", async () => {
    await mountPanel(multiReview, 7);
    // ONE card folds both sources onto the current entry; pick option #2.
    expect(document.querySelectorAll("[data-testid='import-conflict-entry']")).toHaveLength(1);
    await act(async () => click(`conflict-${conflictKey}-position-draft-1`));
    await act(async () => click(`import-apply-${conflictKey}`));
    expect(pending).toHaveLength(1);
    const form = pending[0]?.form ?? {};
    expect(form._action).toBe("apply-import-entries");
    expect(String(form.items)).not.toContain("Principal Engineer");
    expect(parsedItems(form)).toEqual([
      {
        kind: "conflict",
        sourceId: SOURCE_1,
        entryKey: conflictKey,
        index: 0,
        takeFields: [],
        picks: [{ field: "position", sourceId: SOURCE_2, entryKey: siblingConflictKey }],
      },
    ]);
  });

  it("includes picks on new items only when choosing a sibling variant", async () => {
    await mountPanel(multiReview, 7);
    await act(async () => click(`news-${gammaKey}-summary-draft-1`));
    await act(async () => click(`import-apply-${gammaKey}`));
    expect(pending).toHaveLength(1);
    const form = pending[0]?.form ?? {};
    expect(String(form.items)).not.toContain("Achievement B");
    expect(parsedItems(form)).toEqual([
      {
        kind: "new",
        sourceId: SOURCE_1,
        entryKey: gammaKey,
        picks: [{ field: "summary", sourceId: SOURCE_2, entryKey: gammaKey }],
      },
    ]);
  });

  it("dismisses every holder sourceId and entryKey pair for a new item", async () => {
    await mountPanel(multiReview, 7);
    await act(async () => click(`import-dismiss-${gammaKey}`));
    expect(pending).toHaveLength(1);
    const items = parsedItems(pending[0]?.form ?? {}) as Array<{
      sourceId: string;
      entryKeys: string[];
    }>;
    expect(items).toEqual([
      { sourceId: SOURCE_1, entryKeys: [gammaKey] },
      { sourceId: SOURCE_2, entryKeys: [gammaKey] },
    ]);
  });

  it("offers distinct summary values as radio choices and submits only the selected sourceId", async () => {
    await mountPanel(multiReview, 7);
    expect(document.querySelector("[data-testid='import-summary-draft-choices']")).not.toBeNull();
    await act(async () => click("basics-basics:summary-draft-1"));
    await act(async () => click("import-apply-basics:summary"));
    expect(pending).toHaveLength(1);
    const form = pending[0]?.form ?? {};
    expect(form._action).toBe("apply-import-summary");
    expect(form.sourceId).toBe(SOURCE_2);
    expect(form.expectedVersion).toBe("7");
  });
});

describe("error banner text without a name entry action", () => {
  it("shows only banner text even when fieldErrors includes basics.name", async () => {
    // The tray submits the stored name. It has no name input to focus after a refusal.
    const NAME_REQUIRED = "氏名を入力してください。";
    await mountPanel();
    await act(async () => click("import-review-apply-all"));
    expect(pending).toHaveLength(1);
    await act(async () =>
      pending[0]?.resolve({ fieldErrors: [{ path: "basics.name", message: NAME_REQUIRED }] }),
    );
    await flush();
    const banner = container.querySelector("[data-testid='import-review-error']");
    expect(banner?.textContent).toBe(NAME_REQUIRED);
    expect(banner?.querySelector("button, a")).toBeNull();
  });
});

describe("connection loss before a decision", () => {
  for (const [hand, testId] of [
    ["Dismiss all", "import-review-dismiss-all"],
    ["Apply all", "import-review-apply-all"],
  ] as const) {
    it(`${hand} leaves the page and action intact on disconnect without import-review-error and clears feedback on success`, async () => {
      await mountPanel();
      await act(async () => click(testId));
      expect(pending).toHaveLength(1);
      // The route's `clientAction` answers a cut-off send as `TransportFailed` on 503.
      await act(async () =>
        pending[0]?.resolve(data({ transportFailed: true as const }, { status: 503 })),
      );
      await flush();
      await flush();
      expect(container.querySelector("[data-testid='import-review-error']")).toBeNull();
      expect(container.querySelector("[data-testid='route-error']")).toBeNull();
      const button = container.querySelector<HTMLButtonElement>(`[data-testid='${testId}']`);
      expect(button).not.toBeNull();
      expect(button?.disabled).toBe(false);
      // A bulk send's tail is dropped: nothing more was sent on its own.
      expect(pending).toHaveLength(1);

      // The pressed hand is the retry: the line is back, the same send goes out again.
      await act(async () => click(testId));
      expect(pending).toHaveLength(2);
      expect(pending[1]?.form).toEqual(pending[0]?.form);
      await act(async () => pending[1]?.resolve({ ok: true, version: 8 }));
      await flush();
      expect(container.querySelector("[data-testid='import-review-error']")).toBeNull();
    });
  }
});

describe("spinning only the activated action and moving focus to section, import review or page heading on removal", () => {
  const blank: CandidateProfile = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: {} };
  type Review = ReturnType<typeof computeImportReview>;
  const reviewOf = (fragment: unknown): Review =>
    computeImportReview(blank, [
      { sourceId: SOURCE_1, label: "resume.json", fragment: importFragmentSchema.parse(fragment) },
    ]);
  /** Two skills, one language, and a place of residence the review can only show. */
  const walked = reviewOf({
    basics: { location: { countryCode: "JP" } },
    skills: [{ name: "Go" }, { name: "Rust" }],
    languages: [{ language: "en" }],
  });
  const keyOf = (shown: Review, section: string, position = 0): string => {
    const key = shown.news.filter((entry) => entry.section === section)[position]?.entryKey;
    if (key === undefined) throw new Error(`no ${section} draft at ${position}`);
    return key;
  };

  afterEach(async () => {
    // A watch still standing is ended by the next press, made from `body`.
    (document.activeElement as HTMLElement | null)?.blur();
    watchAnswerPressed();
    await settleOverlayOpenFocus();
  });

  /** The page around the review: its heading, and the review while a draft stands. */
  let show: (next: Review | null) => void = () => undefined;
  function Page({ first }: { first: Review }) {
    const [shown, setShown] = useState<Review | null>(first);
    show = setShown;
    return (
      <>
        <h1 tabIndex={-1} data-testid="page-heading">
          Profile
        </h1>
        <button type="button" data-testid="elsewhere">
          Other
        </button>
        {shown === null ? null : (
          <ImportReviewPanel
            review={shown}
            reviewCounts={{ drafts: shown.news.length, conflicts: 0 }}
            profile={blank}
            version={7}
          />
        )}
      </>
    );
  }

  /** Focus the hand and press it, the way Enter on a focused button does. */
  async function press(testId: string): Promise<void> {
    hand(testId).focus();
    await act(async () => click(testId));
  }

  /** The answer arrives, then the page's fresh read shows what is left. */
  async function answer(left: Review | null): Promise<void> {
    await act(async () => pending[pending.length - 1]?.resolve({ ok: true, version: 8 }));
    await flush();
    act(() => show(left));
    await flush();
    await settleOverlayOpenFocus();
  }

  const frame = (testId: string): Element | null =>
    container.querySelector(`[data-testid='${testId}']`);

  it("spins only Apply or Dismiss as activated and disables all other actions until the response", async () => {
    await mount(<Page first={walked} />);
    const go = keyOf(walked, "skills");
    const rust = keyOf(walked, "skills", 1);
    const closedBesides = (pressed: string) =>
      [
        `import-apply-${go}`,
        `import-edit-${go}`,
        `import-dismiss-${go}`,
        `import-apply-${rust}`,
        `import-dismiss-${rust}`,
        "import-section-apply-skills",
        "import-section-dismiss-skills",
        "import-section-dismiss-unclassified",
        "import-review-apply-all",
        "import-review-dismiss-all",
      ].filter((testId) => testId !== pressed);

    for (const pressed of [`import-apply-${go}`, `import-dismiss-${go}`]) {
      await press(pressed);
      expect(faceOf(pressed)).toBe("spinning");
      expect(document.activeElement).toBe(hand(pressed));
      for (const testId of closedBesides(pressed))
        expect([testId, faceOf(testId)]).toEqual([testId, "closed"]);
      // A refusal: the card stays, every hand opens again, the focus has not moved.
      await act(async () =>
        pending[pending.length - 1]?.resolve({ error: "Could not apply changes" }),
      );
      await flush();
      await settleOverlayOpenFocus();
      for (const testId of [pressed, ...closedBesides(pressed)]) {
        expect([testId, faceOf(testId)]).toEqual([testId, "open"]);
      }
      expect(document.activeElement).toBe(hand(pressed));
    }
  });

  it("keeps the section spinner active through the final response in a sequence", async () => {
    // 51 sources make a dismiss of two requests (50 items a request): the
    // fetcher idles between them, and the pressed hand must not.
    const many = computeImportReview(
      blank,
      Array.from({ length: 51 }, (_, index) => ({
        sourceId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
        label: `s-${index}.json`,
        fragment: importFragmentSchema.parse({ skills: [{ name: `Skill ${index}` }] }),
      })),
    );
    await mount(<Page first={many} />);
    for (const [testId, requests] of [
      ["import-section-dismiss-skills", 2],
      ["import-review-dismiss-all", 2],
    ] as const) {
      const sentBefore = pending.length;
      await press(testId);
      const pressed = hand(testId);
      let dropped = 0;
      const watcher = new MutationObserver(() => {
        if (pressed.getAttribute("aria-busy") !== "true" || pressed.disabled) dropped += 1;
      });
      watcher.observe(pressed, { attributes: true });
      for (let sent = 1; sent < requests; sent += 1) {
        expect(pending).toHaveLength(sentBefore + sent);
        await act(async () => pending[pending.length - 1]?.resolve({ ok: true }));
        await flush();
        expect(faceOf(testId)).toBe("spinning");
      }
      expect(pending).toHaveLength(sentBefore + requests);
      expect(dropped).toBe(0);
      watcher.disconnect();
      await act(async () => pending[pending.length - 1]?.resolve({ ok: true }));
      await flush();
      expect(faceOf(testId)).toBe("open");
      expect(document.activeElement).toBe(pressed);
    }
  });

  it("keeps bulk apply spinning across sequential requests", async () => {
    const basics = reviewOf({
      basics: { name: "Hana Import", label: "Engineer", summary: "Introduction" },
    });
    await mount(<Page first={basics} />);
    for (const testId of ["import-section-apply-basics", "import-review-apply-all"]) {
      await press(testId);
      const pressed = hand(testId);
      let dropped = 0;
      const watcher = new MutationObserver(() => {
        if (pressed.getAttribute("aria-busy") !== "true" || pressed.disabled) dropped += 1;
      });
      watcher.observe(pressed, { attributes: true });
      for (const version of [8, 9]) {
        await act(async () => pending[pending.length - 1]?.resolve({ ok: true, version }));
        await flush();
        expect(faceOf(testId)).toBe("spinning");
      }
      expect(dropped).toBe(0);
      watcher.disconnect();
      await act(async () => pending[pending.length - 1]?.resolve({ ok: true, version: 10 }));
      await flush();
      expect(faceOf(testId)).toBe("open");
    }
  });

  it("disables all three draft controls without spinning when the trigger is unspecified", async () => {
    await mount(
      <DraftActs
        entryKey="k"
        busy={true}
        onApply={() => undefined}
        onEdit={() => undefined}
        onDismiss={() => undefined}
      />,
    );
    for (const testId of ["import-apply-k", "import-edit-k", "import-dismiss-k"]) {
      expect(faceOf(testId)).toBe("closed");
    }
  });

  it("focuses the region named by its heading when cards remain in the section", async () => {
    await mount(<Page first={walked} />);
    await press(`import-apply-${keyOf(walked, "skills")}`);
    await answer(
      reviewOf({
        basics: { location: { countryCode: "JP" } },
        skills: [{ name: "Rust" }],
        languages: [{ language: "en" }],
      }),
    );
    const section = frame("import-review-skills");
    expect(document.activeElement).toBe(section);
    expect(section?.getAttribute("role")).toBe("group");
    const heading = document.getElementById(section?.getAttribute("aria-labelledby") ?? "");
    expect(heading?.textContent).toBe("スキル");
  });

  it("focuses the named import review region after removing a section via its final card or a bulk action", async () => {
    await mount(<Page first={walked} />);
    await press(`import-dismiss-${keyOf(walked, "languages")}`);
    const afterLanguage = reviewOf({
      basics: { location: { countryCode: "JP" } },
      skills: [{ name: "Go" }, { name: "Rust" }],
    });
    await answer(afterLanguage);
    const review = frame("import-review");
    expect(frame("import-review-languages")).toBeNull();
    expect(document.activeElement).toBe(review);
    expect(review?.getAttribute("aria-label")).toBe("取込の確認");

    await press("import-section-apply-skills");
    await answer(reviewOf({ basics: { location: { countryCode: "JP" } } }));
    expect(frame("import-review-skills")).toBeNull();
    expect(document.activeElement).toBe(frame("import-review"));
  });

  it("focuses the page heading after a top-level action or the last card removes the review", async () => {
    await mount(<Page first={walked} />);
    await press("import-review-dismiss-all");
    await answer(null);
    expect(document.activeElement).toBe(document.querySelector("[data-testid='page-heading']"));

    act(() => show(reviewOf({ skills: [{ name: "Go" }] })));
    await flush();
    await press(`import-apply-${keyOf(walked, "skills")}`);
    await answer(null);
    expect(document.activeElement).toBe(document.querySelector("[data-testid='page-heading']"));
  });

  it("spins only the activated dismissal for uncategorized drafts and follows the same focus order", async () => {
    const two = reviewOf({
      basics: { location: { countryCode: "JP" } },
      skills: [{ name: "Go" }],
    });
    const card = two.unclassified[0]?.entryKey ?? "";
    expect(card).not.toBe("");
    await mount(<Page first={two} />);

    await press(`import-dismiss-${card}`);
    expect(faceOf(`import-dismiss-${card}`)).toBe("spinning");
    expect(faceOf("import-section-dismiss-unclassified")).toBe("closed");
    await act(async () => pending[pending.length - 1]?.resolve({ error: "Could not discard" }));
    await flush();
    expect(document.activeElement).toBe(hand(`import-dismiss-${card}`));

    await press("import-section-dismiss-unclassified");
    expect(faceOf("import-section-dismiss-unclassified")).toBe("spinning");
    expect(faceOf(`import-dismiss-${card}`)).toBe("closed");
    await answer(reviewOf({ skills: [{ name: "Go" }] }));
    expect(frame("import-review-unclassified")).toBeNull();
    expect(document.activeElement).toBe(frame("import-review"));

    act(() => show(two));
    await flush();
    await press(`import-dismiss-${card}`);
    await answer(reviewOf({ skills: [{ name: "Go" }] }));
    expect(document.activeElement).toBe(frame("import-review"));
  });

  it("restores focus and retry on the same Apply button after network failure", async () => {
    await mount(<Page first={walked} />);
    const go = keyOf(walked, "skills");
    await press(`import-apply-${go}`);
    await act(async () =>
      pending[pending.length - 1]?.resolve(
        data({ transportFailed: true as const }, { status: 503 }),
      ),
    );
    await flush();
    await flush();
    await settleOverlayOpenFocus();
    expect(faceOf(`import-apply-${go}`)).toBe("open");
    expect(faceOf(`import-edit-${go}`)).toBe("open");
    expect(document.activeElement).toBe(hand(`import-apply-${go}`));
    const sent = pending.length;
    await press(`import-apply-${go}`);
    expect(pending).toHaveLength(sent + 1);
  });

  it("respects focus moved elsewhere while waiting", async () => {
    await mount(<Page first={walked} />);
    await press(`import-apply-${keyOf(walked, "skills")}`);
    const elsewhere = hand("elsewhere");
    elsewhere.focus();
    await answer(reviewOf({ skills: [{ name: "Rust" }] }));
    expect(document.activeElement).toBe(elsewhere);
  });

  it("returns focus to Edit and apply after canceling the edit form", async () => {
    await mount(<Page first={walked} />);
    const go = keyOf(walked, "skills");
    await press(`import-edit-${go}`);
    await settleOverlayOpenFocus();
    hand("skills-form-cancel").focus();
    await readBeforeOverlayOpenFocus(
      () => act(async () => click("skills-form-cancel")),
      () => expect(document.activeElement).toBe(document.body),
    );
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(hand(`import-edit-${go}`));
  });

  it("focuses the section instead of the opener when saving removes the card", async () => {
    await mount(<Page first={walked} />);
    const go = keyOf(walked, "skills");
    await press(`import-edit-${go}`);
    await settleOverlayOpenFocus();
    await press("skills-form-submit");
    expect(pending[pending.length - 1]?.form._action).toBe("upsert-entry");
    await act(async () => pending[pending.length - 1]?.resolve({ ok: true, version: 8 }));
    await flush();
    // The form has closed and the card still stands: the door is not taken.
    await settleOverlayOpenFocus();
    expect(frame("skills-form")).toBeNull();
    expect(document.activeElement).toBe(document.body);
    act(() => show(reviewOf({ skills: [{ name: "Rust" }] })));
    await flush();
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(frame("import-review-skills"));
  });
});
