// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider, useParams } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { setInputValue as setValue } from "../../testing/ime-interaction-test-utils";
import { JobSwitcher } from "./job-switcher";
import { settleOverlayOpenFocus } from "../ui/overlay-open-focus.test-helper";

/**
 * The switcher in a real (memory) router: Cmd/Ctrl+K opens — editable focus
 * included, bare keys never; the default face lists only pending jobs in row
 * order under the cap, each with the countless neutral marker, plus the
 * ledger door; the search face filters the full set client-side with the
 * publication words on unpublished rows; opening and an empty field select
 * no row (no `aria-activedescendant`, a bare Enter does nothing), ↓ selects
 * the first row and ↑ from it returns to none, typing selects the first hit;
 * ↑/↓ move `aria-activedescendant` and Enter on the selected row is the
 * single navigation path (D-456); Escape closes; every open runs
 * exactly one resource read. Focus return to the trigger is Radix's restore,
 * asserted in e2e only (the jsdom precedent), and the trigger's per-realm
 * presence is pinned in the shell's own tests.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

interface SwitcherRow {
  jobId: string;
  title: string;
  published: boolean;
  requisitionState: string;
  hasPendingDecisions: boolean;
}

function row(n: number, overrides: Partial<SwitcherRow> = {}): SwitcherRow {
  return {
    jobId: `job-${n}`,
    title: `Job ${n}`,
    published: true,
    requisitionState: "open",
    hasPendingDecisions: false,
    ...overrides,
  };
}

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;
let switcherRows: SwitcherRow[] = [];
let switcherLoadCount = 0;
/** When set, the resource read waits on it — rows that arrive after the open. */
let switcherGate: Promise<void> | null = null;

function JobRoomMarker() {
  const params = useParams();
  return <span data-testid="job-room">{params.jobId}</span>;
}

async function mount(rows: SwitcherRow[]): Promise<void> {
  switcherRows = rows;
  router = createMemoryRouter(
    [
      {
        path: "/",
        Component: () => (
          <main>
            <input data-testid="outside-input" defaultValue="Draft" />
            <JobSwitcher />
          </main>
        ),
      },
      {
        path: "/api/job-switcher",
        loader: async () => {
          switcherLoadCount += 1;
          if (switcherGate !== null) await switcherGate;
          return { rows: switcherRows };
        },
      },
      { path: "/jobs", Component: () => <span data-testid="jobs-ledger" /> },
      { path: "/jobs/:jobId", Component: JobRoomMarker },
    ],
    { initialEntries: ["/"] },
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <RouterProvider router={router} />
      </I18nextProvider>,
    );
  });
}

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  switcherRows = [];
  switcherLoadCount = 0;
  switcherGate = null;
});

const byTestId = (testId: string): HTMLElement | null =>
  document.querySelector<HTMLElement>(`[data-testid='${testId}']`);

async function pressKey(
  target: EventTarget,
  key: string,
  init: KeyboardEventInit = {},
): Promise<void> {
  await act(async () => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }),
    );
  });
}

async function openWithKeyboard(init: KeyboardEventInit = { metaKey: true }): Promise<void> {
  await pressKey(document, "k", init);
}

function input(): HTMLInputElement {
  const element = byTestId("job-switcher-input");
  if (element === null) throw new Error("switcher input missing");
  return element as HTMLInputElement;
}

describe("opening the switcher (R1)", () => {
  it("opens on Cmd+K or Ctrl+K and ignores plain k and ordinary typing in fields", async () => {
    await mount([row(1)]);
    expect(byTestId("job-switcher-input")).toBeNull();

    // A bare key never opens — the walk keys stay free.
    await pressKey(document, "k");
    expect(byTestId("job-switcher-input")).toBeNull();

    await openWithKeyboard({ metaKey: true });
    expect(byTestId("job-switcher-input")).not.toBeNull();
    // The search field takes the opening focus one deferral after the paint
    // (D-245, AC7); the async `act` above may already span that tick, so only
    // the destination is pinned here (the timing lives in `dialog.test.tsx`).
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(input());
    await pressKey(document, "Escape");
    expect(byTestId("job-switcher-input")).toBeNull();

    await openWithKeyboard({ ctrlKey: true });
    expect(byTestId("job-switcher-input")).not.toBeNull();
  });

  it("accepts Cmd+K even when an input has focus", async () => {
    await mount([row(1)]);
    const outside = byTestId("outside-input") as HTMLInputElement;
    await act(async () => {
      outside.focus();
    });
    await pressKey(outside, "k", { metaKey: true });
    expect(byTestId("job-switcher-input")).not.toBeNull();
  });

  it("centers the symbol in a 44px circle below sm with coarse-hit-target and justify-center", async () => {
    await mount([row(1)]);
    const trigger = byTestId("job-switcher-trigger");
    if (trigger === null) throw new Error("trigger missing");
    expect(trigger.classList.contains("coarse-hit-target")).toBe(true);
    expect(trigger.classList.contains("justify-center")).toBe(true);
    // The trigger never yields its width or folds its word in a short header row.
    expect(trigger.classList.contains("shrink-0")).toBe(true);
    expect(trigger.classList.contains("whitespace-nowrap")).toBe(true);
  });

  it("reserves 112px beside Close for the search row with an sr-only heading (D-237)", async () => {
    await mount([row(1)]);
    const trigger = byTestId("job-switcher-trigger");
    if (trigger === null) throw new Error("trigger missing");
    await act(async () => {
      trigger.click();
    });
    const searchRow = byTestId("job-switcher-search-row");
    expect(searchRow?.className.split(" ")).toContain("pr-22");
    expect(byTestId("job-switcher-input")?.closest("[data-testid='job-switcher-search-row']")).toBe(
      searchRow,
    );
  });

  it("opens on trigger click and closes on Escape without removing the trigger", async () => {
    await mount([row(1)]);
    const trigger = byTestId("job-switcher-trigger");
    if (trigger === null) throw new Error("trigger missing");
    await act(async () => {
      trigger.focus();
      trigger.click();
    });
    expect(byTestId("job-switcher-input")).not.toBeNull();

    await pressKey(document, "Escape");
    // Focus return to the trigger is Radix's restore — e2e asserts it.
    expect(byTestId("job-switcher-input")).toBeNull();
    expect(byTestId("job-switcher-trigger")).not.toBeNull();
  });
});

describe("default view (R4)", () => {
  it("shows at most seven pending jobs in ledger order with unnumbered chips and a /jobs link", async () => {
    const rows = [
      ...Array.from({ length: 4 }, (_, i) => row(i + 1, { hasPendingDecisions: true })),
      row(5),
      ...Array.from({ length: 4 }, (_, i) => row(i + 6, { hasPendingDecisions: true })),
    ];
    await mount(rows); // 8 pending rows (1-4, 6-9) + 1 without (5)
    await openWithKeyboard();

    const listbox = byTestId("job-switcher-listbox");
    const options = [...(listbox?.querySelectorAll("[role='option']") ?? [])];
    expect(options).toHaveLength(7);
    // Row order verbatim, the row without decisions skipped, the 8th pending row capped away.
    expect(options.map((option) => option.textContent?.replace("判断待ち", ""))).toEqual([
      "Job 1",
      "Job 2",
      "Job 3",
      "Job 4",
      "Job 6",
      "Job 7",
      "Job 8",
    ]);
    // Each row is its own 44×44 seat on a coarse pointer, the face unchanged (D-278).
    for (const option of options) {
      expect(option.tagName).toBe("BUTTON");
      expect(option.getAttribute("data-testid")).toMatch(/^job-switcher-option-job-\d+$/);
      expect(option.className.split(" ")).toEqual(
        expect.arrayContaining(["coarse-hit-target", "w-full", "items-center", "text-body"]),
      );
    }
    // The countless neutral marker on every listed row — the registry word, no digits appended.
    for (const option of options) {
      const chip = option.querySelector("[data-testid^='job-switcher-decision-pending-']");
      expect(chip?.textContent).toBe("判断待ち");
    }
    expect(byTestId("job-switcher-pending-heading")).not.toBeNull();
    expect(byTestId("job-switcher-option-job-5")).toBeNull();
    expect(byTestId("job-switcher-all-jobs")?.getAttribute("href")).toBe("/jobs");
  });

  it("shows guidance without unrelated jobs when none are pending", async () => {
    await mount([row(1), row(2)]);
    await openWithKeyboard();

    expect(byTestId("job-switcher-pending-empty")?.textContent).toContain(
      "判断待ちの求人はありません。",
    );
    expect(document.querySelectorAll("[role='option']")).toHaveLength(0);
    expect(byTestId("job-switcher-all-jobs")).not.toBeNull();
  });

  it("gives the standalone All jobs link a coarse pointer target (D-212)", async () => {
    await mount([row(1)]);
    await openWithKeyboard();
    const door = byTestId("job-switcher-all-jobs");
    expect(door?.getAttribute("href")).toBe("/jobs");
    expect(door?.classList.contains("inline-link")).toBe(true);
    expect(door?.classList.contains("coarse-hit-target")).toBe(true);
    expect(door?.classList.contains("inline-flex")).toBe(true);
    expect(door?.classList.contains("text-meta")).toBe(true);
  });
});

/** What is selected: the combobox's `aria-activedescendant` and every selected-looking row. */
function selection(): { activeDescendant: string | null; selected: string[]; tinted: string[] } {
  const options = [...document.querySelectorAll<HTMLElement>("[role='option']")];
  return {
    activeDescendant: input().getAttribute("aria-activedescendant"),
    selected: options
      .filter((option) => option.getAttribute("aria-selected") === "true")
      .map((option) => option.id),
    // `hover:bg-ink-tint` is the hover tint, a different class from the selection's.
    tinted: options
      .filter((option) => option.className.split(" ").includes("bg-ink-tint"))
      .map((option) => option.id),
  };
}

const NOTHING_SELECTED = { activeDescendant: null, selected: [], tinted: [] };

function selected(testId: string): ReturnType<typeof selection> {
  const option = byTestId(testId);
  if (option === null) throw new Error(`${testId} missing`);
  return { activeDescendant: option.id, selected: [option.id], tinted: [option.id] };
}

describe("opening without an initial selection (D-456)", () => {
  const PENDING = [
    row(1, { title: "Sales Engineer", hasPendingDecisions: true }),
    row(2, { title: "SRE Lead", hasPendingDecisions: true }),
    row(3, { title: "Sales" }),
  ];

  it("starts unselected on both Cmd+K and trigger click", async () => {
    await mount(PENDING);
    await openWithKeyboard();
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(input());
    expect(document.querySelectorAll("[role='option']")).toHaveLength(2);
    expect(selection()).toEqual(NOTHING_SELECTED);
    await pressKey(document, "Escape");

    const trigger = byTestId("job-switcher-trigger");
    if (trigger === null) throw new Error("trigger missing");
    await act(async () => {
      trigger.click();
    });
    expect(document.querySelectorAll("[role='option']")).toHaveLength(2);
    expect(selection()).toEqual(NOTHING_SELECTED);
  });

  it("keeps late-arriving rows unselected", async () => {
    let arrive = () => {};
    switcherGate = new Promise<void>((resolve) => {
      arrive = resolve;
    });
    await mount(PENDING);
    await openWithKeyboard();
    expect(document.querySelectorAll("[role='option']")).toHaveLength(0);

    await act(async () => {
      arrive();
    });
    expect(document.querySelectorAll("[role='option']")).toHaveLength(2);
    expect(selection()).toEqual(NOTHING_SELECTED);
  });

  it("ignores Enter and Up without a selection and keeps the dialog open", async () => {
    await mount(PENDING);
    await openWithKeyboard();

    await pressKey(input(), "Enter");
    expect(router.state.location.pathname).toBe("/");
    expect(byTestId("job-switcher-input")).not.toBeNull();

    await pressKey(input(), "ArrowUp");
    expect(selection()).toEqual(NOTHING_SELECTED);
  });

  it("moves Down from the first to the last row without wrapping and clears selection on Up from the first", async () => {
    await mount(PENDING);
    await openWithKeyboard();

    await pressKey(input(), "ArrowDown");
    expect(selection()).toEqual(selected("job-switcher-option-job-1"));
    await pressKey(input(), "ArrowDown");
    await pressKey(input(), "ArrowDown");
    expect(selection()).toEqual(selected("job-switcher-option-job-2"));

    await pressKey(input(), "ArrowUp");
    expect(selection()).toEqual(selected("job-switcher-option-job-1"));
    await pressKey(input(), "ArrowUp");
    expect(selection()).toEqual(NOTHING_SELECTED);
    await pressKey(input(), "Enter");
    expect(router.state.location.pathname).toBe("/");
  });

  it("opens the first job selected with Down and closes the dialog on Enter", async () => {
    await mount(PENDING);
    await openWithKeyboard();

    await pressKey(input(), "ArrowDown");
    await pressKey(input(), "Enter");
    expect(router.state.location.pathname).toBe("/jobs/job-1");
    expect(byTestId("job-switcher-input")).toBeNull();
  });

  it("selects the first match while typing and clears selection with the query", async () => {
    await mount(PENDING);
    await openWithKeyboard();

    await setValue(input(), "sre");
    expect(selection()).toEqual(selected("job-switcher-option-job-2"));
    // After typing, the walk rests on the first hit and ↑ stops there, as before.
    await pressKey(input(), "ArrowUp");
    expect(selection()).toEqual(selected("job-switcher-option-job-2"));

    await setValue(input(), "");
    expect(document.querySelectorAll("[role='option']")).toHaveLength(2);
    expect(selection()).toEqual(NOTHING_SELECTED);

    // Spaces alone show the default face, so they select nothing either.
    await setValue(input(), "  ");
    expect(selection()).toEqual(NOTHING_SELECTED);
  });
});

describe("search view (R5)", () => {
  const CORPUS = [
    row(1, { title: "SRE Lead", hasPendingDecisions: true }),
    row(2, { title: "SRE Assistant", published: false }),
    row(3, { title: "SRE Manage", published: false, requisitionState: "filled" }),
    row(4, { title: "Sales" }),
  ];

  it("filters all jobs by case-insensitive substring and labels unpublished rows and empty results", async () => {
    await mount(CORPUS);
    await openWithKeyboard();
    await setValue(input(), "sre");

    const options = [...document.querySelectorAll("[role='option']")];
    expect(options).toHaveLength(3);
    // The draft and the ended posting wear the ledger's existing words only.
    expect(byTestId("job-switcher-option-job-2")?.textContent).toContain("下書き");
    expect(byTestId("job-switcher-option-job-3")?.textContent).toContain("掲載終了");
    expect(byTestId("job-switcher-option-job-3")?.textContent).not.toContain("下書き");
    // The state word rides a row that tints under hover and selection: muted, never faint (§4, D-206).
    for (const jobId of ["job-2", "job-3"]) {
      const option = byTestId(`job-switcher-option-${jobId}`);
      expect(option?.innerHTML, jobId).not.toContain("text-fg-faint");
      expect(option?.querySelector("span.text-fg-muted")?.className, jobId).toContain("text-sub");
    }
    // The marker keeps its shape in search results.
    expect(
      byTestId("job-switcher-option-job-1")?.querySelector(
        "[data-testid='job-switcher-decision-pending-job-1']",
      )?.textContent,
    ).toBe("判断待ち");

    await setValue(input(), "Nonexistent job");
    expect(document.querySelectorAll("[role='option']")).toHaveLength(0);
    expect(byTestId("job-switcher-no-matches")?.textContent).toContain(
      "該当する求人はありません。",
    );
  });

  it("updates aria-activedescendant on arrow keys and opens /jobs/:jobId on Enter before closing", async () => {
    await mount(CORPUS);
    await openWithKeyboard();
    await setValue(input(), "sre");

    const combo = input();
    const first = byTestId("job-switcher-option-job-1");
    const second = byTestId("job-switcher-option-job-2");
    expect(combo.getAttribute("aria-expanded")).toBe("true");
    expect(combo.getAttribute("aria-activedescendant")).toBe(first?.id);
    expect(first?.getAttribute("aria-selected")).toBe("true");

    await pressKey(combo, "ArrowDown");
    expect(combo.getAttribute("aria-activedescendant")).toBe(second?.id);
    expect(second?.getAttribute("aria-selected")).toBe("true");
    expect(first?.getAttribute("aria-selected")).toBe("false");

    await pressKey(combo, "ArrowUp");
    expect(combo.getAttribute("aria-activedescendant")).toBe(first?.id);

    await pressKey(combo, "ArrowDown");
    await pressKey(combo, "Enter");
    expect(router.state.location.pathname).toBe("/jobs/job-2");
    expect(byTestId("job-room")?.textContent).toBe("job-2");
    expect(byTestId("job-switcher-input")).toBeNull();
  });

  it("ignores IME Enter with isComposing or keyCode 229", async () => {
    await mount(CORPUS);
    await openWithKeyboard();
    await setValue(input(), "sre");
    const combo = input();

    // Chrome shape: the confirming Enter fires while still composing.
    await pressKey(combo, "Enter", { isComposing: true });
    expect(router.state.location.pathname).toBe("/");

    // Legacy IME-processed marker: keyCode 229 with isComposing already false.
    const commit = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    Object.defineProperty(commit, "keyCode", { get: () => 229 });
    await act(async () => {
      combo.dispatchEvent(commit);
    });
    expect(router.state.location.pathname).toBe("/");
    expect(byTestId("job-switcher-input")).not.toBeNull();
  });
});

describe("data loading (R3)", () => {
  it("reads the resource once per opening", async () => {
    await mount([row(1, { hasPendingDecisions: true })]);
    expect(switcherLoadCount).toBe(0);

    await openWithKeyboard();
    expect(switcherLoadCount).toBe(1);
    await pressKey(document, "Escape");

    await openWithKeyboard();
    expect(switcherLoadCount).toBe(2);
  });
});
