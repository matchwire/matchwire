// @vitest-environment jsdom
import { normalizeOccupationQuery } from "@matchwire/schema";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createRoutesStub } from "react-router";
import { afterEach, describe, expect, it, type Mock, vi } from "vitest";
import { setInputValue as setValue } from "../../testing/ime-interaction-test-utils";
import { COMPOSITION_END_GUARD_MS } from "../search/ime-guard";
import { BLUR_CLOSE_MS, TermCombobox, type TermComboboxHit } from "./term-combobox";

/**
 * Keyboard interaction through real DOM events: the ↑↓/Enter walk with
 * `aria-activedescendant` sync, the create-row gate (partial hits only → row;
 * exact normalized hit → no row; empty input → closed), the IME
 * commit-Enter guard (all three browser shapes are unreproducible in
 * Playwright), Escape closing without moving focus, and the single-value
 * mode's controlled input. Consumer-flavored rendering (chips, notes,
 * ceilings) is pinned by the occupation combobox tests.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const SRE_HIT: TermComboboxHit = {
  id: "hit-sre",
  label: "Site Reliability Engineer",
  sublabel: "Matched SRE",
  matchTexts: ["Site Reliability Engineer", "SRE"],
};
const SE_HIT: TermComboboxHit = {
  id: "hit-se",
  label: "Software Engineer",
  matchTexts: ["Software Engineer"],
};
const HITS: TermComboboxHit[] = [SRE_HIT, SE_HIT];

let container: HTMLElement;
let root: Root;
let onPick: Mock<(hit: TermComboboxHit) => void>;
let onCreate: Mock<(text: string) => void>;
let onValueChange: Mock<(next: string) => void>;

interface MountOptions {
  mode?: "multi" | "single";
  createLabel?: ((text: string) => string) | undefined;
  canCreate?: (text: string) => boolean;
  /** Stubbed search payload; empty pins the settled-empty rendering. */
  hits?: TermComboboxHit[];
  emptyNote?: string;
  createPosition?: "leading" | "trailing";
  /** Single mode only: where the walk rests before any ↑↓. */
  restOn?: "firstHit" | "input";
}

async function mount({
  mode = "multi",
  createLabel = (text) => `Add ${text}`,
  canCreate,
  hits = HITS,
  emptyNote,
  createPosition,
  restOn,
}: MountOptions = {}): Promise<void> {
  onPick = vi.fn<(hit: TermComboboxHit) => void>();
  onCreate = vi.fn<(text: string) => void>();
  onValueChange = vi.fn<(next: string) => void>();
  function SingleHost() {
    // Single mode: the consumer owns the input text; a pick settles the label.
    const [value, setValue] = useState("");
    return (
      <TermCombobox
        mode="single"
        value={value}
        onValueChange={(next) => {
          onValueChange(next);
          setValue(next);
        }}
        searchPath="/api/terms"
        parseHits={(data) => (data as { hits: TermComboboxHit[] }).hits}
        normalizeTerm={normalizeOccupationQuery}
        onPick={(hit) => {
          onPick(hit);
          setValue(hit.label);
        }}
        restOn={restOn}
        ariaLabel="Find a term"
        data-testid="term"
      />
    );
  }
  // useFetcher needs a data router — stub the host route plus the search API.
  const Stub = createRoutesStub([
    {
      path: "/styleguide",
      Component: () =>
        mode === "single" ? (
          <SingleHost />
        ) : (
          <TermCombobox
            mode="multi"
            searchPath="/api/terms"
            parseHits={(data) => (data as { hits: TermComboboxHit[] }).hits}
            normalizeTerm={normalizeOccupationQuery}
            onPick={onPick}
            createLabel={createLabel}
            createSublabel="Excluded from the count"
            canCreate={canCreate}
            onCreate={onCreate}
            createPosition={createPosition}
            emptyNote={emptyNote}
            ariaLabel="Find a term"
            data-testid="term"
          />
        ),
    },
    { path: "/api/terms", loader: () => ({ hits }) },
  ]);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<Stub initialEntries={["/styleguide"]} />);
  });
}

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  vi.useRealTimers();
});

const byTestId = (testId: string): HTMLElement | null =>
  document.querySelector<HTMLElement>(`[data-testid='${testId}']`);

function input(): HTMLInputElement {
  const element = byTestId("term-input");
  if (element === null) throw new Error("term combobox input missing");
  return element as HTMLInputElement;
}

async function pressKey(
  target: EventTarget,
  key: string,
  init: KeyboardEventInit = {},
): Promise<KeyboardEvent> {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  await act(async () => {
    target.dispatchEvent(event);
  });
  return event;
}

async function endComposition(element: HTMLInputElement): Promise<void> {
  await act(async () => {
    element.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
  });
}

async function focusInput(): Promise<void> {
  await act(async () => {
    input().focus();
    input().dispatchEvent(new FocusEvent("focus", { bubbles: false }));
  });
}

/** Real-timer wait until the stubbed hits settle into the listbox. */
async function settleHits(): Promise<void> {
  const deadline = Date.now() + 3000;
  while (byTestId("term-listbox")?.textContent?.includes(SRE_HIT.label) !== true) {
    if (Date.now() > deadline) throw new Error("term hits never settled");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
  }
}

function expectWalkedOptionSelected(optionIds: string[], options: Element[]) {
  expect(input().getAttribute("aria-activedescendant")).toBe(optionIds[1]);
  expect(options[1]?.getAttribute("aria-selected")).toBe("true");
  expect(options[0]?.getAttribute("aria-selected")).toBe("false");
}

describe("keyboard navigation and ARIA relationships", () => {
  it("tracks activedescendant across two hits and the create row with arrow keys (AC1)", async () => {
    await mount();
    await setValue(input(), "Engineer");
    await settleHits();

    const listbox = byTestId("term-listbox");
    expect(listbox).not.toBeNull();
    expect(input().getAttribute("aria-controls")).toBe(listbox?.id);
    const options = [...(listbox?.querySelectorAll("[role='option']") ?? [])];
    const optionIds = options.map((option) => option.id);
    expect(optionIds).toHaveLength(3);
    // The walk starts on the first hit: virtual focus points at its id.
    expect(input().getAttribute("aria-activedescendant")).toBe(optionIds[0]);
    await pressKey(input(), "ArrowDown");
    expect(input().getAttribute("aria-activedescendant")).toBe(optionIds[1]);
    await pressKey(input(), "ArrowDown");
    expect(input().getAttribute("aria-activedescendant")).toBe(optionIds[2]);
    // The walk clamps at the last row (the create row, trailing by default).
    await pressKey(input(), "ArrowDown");
    expect(input().getAttribute("aria-activedescendant")).toBe(optionIds[2]);
    await pressKey(input(), "ArrowUp");
    expectWalkedOptionSelected(optionIds, options);
  });

  it("gives result and create rows 44×44 coarse targets with baseline-aligned names and descriptions (D-278)", async () => {
    await mount();
    await setValue(input(), "Engineer");
    await settleHits();

    const rows = ["term-option-0", "term-option-1", "term-create"].map((testId) =>
      byTestId(testId),
    );
    for (const row of rows) {
      expect(row).not.toBeNull();
      expect(row?.tagName).toBe("BUTTON");
      expect(row?.getAttribute("role")).toBe("option");
      expect(row?.hasAttribute("aria-selected")).toBe(true);
      expect(row?.getAttribute("tabindex")).toBe("-1");
      const classes = row?.className.split(" ") ?? [];
      // The row owns the seat and the vertical centre; the baseline lives one level down.
      expect(classes).toEqual(expect.arrayContaining(["coarse-hit-target", "items-center"]));
      expect(classes).not.toContain("items-baseline");
      expect(classes).not.toContain("justify-between");
      // One line inside the row, holding every piece of text the row draws.
      expect(row?.children).toHaveLength(1);
      const line = row?.firstElementChild;
      expect(line?.tagName).toBe("SPAN");
      expect(line?.className.split(" ")).toEqual(
        expect.arrayContaining(["flex-1", "items-baseline", "justify-between"]),
      );
    }
    // The hit with a sublabel: its name and its sublabel are siblings on that one line.
    const line = rows[0]?.firstElementChild;
    expect([...(line?.children ?? [])].map((piece) => piece.textContent)).toEqual([
      SRE_HIT.label,
      SRE_HIT.sublabel,
    ]);
  });

  it("selects the active row on Enter and prevents the enclosing form from submitting (AC1)", async () => {
    await mount();
    await setValue(input(), "Engineer");
    await settleHits();

    await pressKey(input(), "ArrowDown");
    const enter = await pressKey(input(), "Enter");

    expect(enter.defaultPrevented).toBe(true);
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ id: SE_HIT.id }));
    expect(onCreate).not.toHaveBeenCalled();
    // Multi mode clears the input and closes the list after a pick.
    expect(input().value).toBe("");
    expect(byTestId("term-listbox")).toBeNull();
  });

  it("calls onCreate on Enter at the create row (AC1)", async () => {
    await mount();
    await setValue(input(), "Engineer");
    await settleHits();

    await pressKey(input(), "ArrowDown");
    await pressKey(input(), "ArrowDown");
    await pressKey(input(), "Enter");

    expect(onCreate).toHaveBeenCalledTimes(1);
    expect(onCreate).toHaveBeenCalledWith("Engineer");
    expect(onPick).not.toHaveBeenCalled();
  });
});

describe('leading create row (createPosition="leading")', () => {
  function options(): HTMLElement[] {
    return [...(byTestId("term-listbox")?.querySelectorAll<HTMLElement>("[role='option']") ?? [])];
  }

  it("orders create before both hits, defaults Enter to the first hit and numbers only hits in test ids (A6)", async () => {
    await mount({ createPosition: "leading" });
    await setValue(input(), "Engineer");
    await settleHits();

    const rows = options();
    expect(rows.map((row) => row.getAttribute("data-testid"))).toEqual([
      "term-create",
      "term-option-0",
      "term-option-1",
    ]);
    expect(rows[1]?.textContent).toContain(SRE_HIT.label);
    // The walk rests on the first HIT (row 2), not the create row above it.
    expect(input().getAttribute("aria-activedescendant")).toBe(rows[1]?.id);
    expect(rows[1]?.getAttribute("aria-selected")).toBe("true");
    expect(rows[0]?.getAttribute("aria-selected")).toBe("false");

    await pressKey(input(), "Enter");
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ id: SRE_HIT.id }));
    expect(onCreate).not.toHaveBeenCalled();
  });

  it("reaches create with one Up, invokes onCreate on Enter and stops Down at the end (A6)", async () => {
    await mount({ createPosition: "leading" });
    await setValue(input(), "Engineer");
    await settleHits();
    const rows = options();

    await pressKey(input(), "ArrowDown");
    expect(input().getAttribute("aria-activedescendant")).toBe(rows[2]?.id);
    // The last row clamps.
    await pressKey(input(), "ArrowDown");
    expect(input().getAttribute("aria-activedescendant")).toBe(rows[2]?.id);
    await pressKey(input(), "ArrowUp");
    await pressKey(input(), "ArrowUp");
    expect(input().getAttribute("aria-activedescendant")).toBe(rows[0]?.id);
    expect(rows[0]?.getAttribute("data-testid")).toBe("term-create");
    // The create row clamps at the top too.
    await pressKey(input(), "ArrowUp");
    expect(input().getAttribute("aria-activedescendant")).toBe(rows[0]?.id);

    await pressKey(input(), "Enter");
    expect(onCreate).toHaveBeenCalledTimes(1);
    expect(onCreate).toHaveBeenCalledWith("Engineer");
    expect(onPick).not.toHaveBeenCalled();
  });

  it("defaults to the create row and invokes onCreate on Enter when there are no hits (A6)", async () => {
    await mount({ createPosition: "leading", hits: [] });
    await setValue(input(), "Engineer");
    const deadline = Date.now() + 3000;
    while (byTestId("term-create") === null) {
      if (Date.now() > deadline) throw new Error("create row never settled");
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
      });
    }
    expect(options().map((row) => row.getAttribute("data-testid"))).toEqual(["term-create"]);
    expect(input().getAttribute("aria-activedescendant")).toBe(options()[0]?.id);

    await pressKey(input(), "Enter");
    expect(onCreate).toHaveBeenCalledWith("Engineer");
    expect(onPick).not.toHaveBeenCalled();
  });

  it("ignores Up during debounce so Enter still picks the first hit once settled (A6)", async () => {
    await mount({ createPosition: "leading" });
    await setValue(input(), "Engineer");
    // Under the debounce (no `createAfterSettle` here): the create row is the
    // only row and therefore the resting one; ↑ has nowhere else to go.
    expect(options().map((row) => row.getAttribute("data-testid"))).toEqual(["term-create"]);
    await pressKey(input(), "ArrowUp");
    await settleHits();

    // The list settled on its first HIT, not on a pinned create row.
    expect(input().getAttribute("aria-activedescendant")).toBe(options()[1]?.id);
    await pressKey(input(), "Enter");
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ id: SRE_HIT.id }));
    expect(onCreate).not.toHaveBeenCalled();
  });

  it("resets to the first hit on typing after navigating up to create (A6)", async () => {
    await mount({ createPosition: "leading" });
    await setValue(input(), "Engineer");
    await settleHits();
    await pressKey(input(), "ArrowUp");
    expect(input().getAttribute("aria-activedescendant")).toBe(options()[0]?.id);

    await setValue(input(), "Engineeri");
    await settleHits();
    expect(input().getAttribute("aria-activedescendant")).toBe(options()[1]?.id);
    await pressKey(input(), "Enter");
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ id: SRE_HIT.id }));
    expect(onCreate).not.toHaveBeenCalled();
  });
});

describe("create row visibility", () => {
  it("offers creation for partial matches only (AC2)", async () => {
    await mount();
    await setValue(input(), "Engineer");
    await settleHits();

    const create = byTestId("term-create");
    expect(create).not.toBeNull();
    expect(create?.textContent).toContain("Add Engineer");
    expect(create?.textContent).toContain("Excluded from the count");
  });

  it("hides creation for an exact normalized key match (AC2)", async () => {
    await mount();
    // "sre" normalizes to SRE_HIT's matched alias exactly.
    await setValue(input(), "sre");
    await settleHits();

    expect(byTestId("term-create")).toBeNull();
    expect(byTestId("term-listbox")).not.toBeNull();
  });

  it("opens neither list nor create row for empty input (AC2)", async () => {
    await mount();
    await focusInput();

    expect(byTestId("term-listbox")).toBeNull();
    expect(byTestId("term-create")).toBeNull();
    expect(input().getAttribute("aria-expanded")).toBe("false");
  });

  it("suppresses creation with canCreate=false (AC2)", async () => {
    await mount({ canCreate: () => false });
    await setValue(input(), "Engineer");
    await settleHits();

    expect(byTestId("term-create")).toBeNull();
  });
});

describe("Enter during IME composition", () => {
  it("Chrome: skips selection on Enter while isComposing (AC3)", async () => {
    await mount();
    await setValue(input(), "エンジニア");
    await settleHits();

    const enter = await pressKey(input(), "Enter", { isComposing: true });

    expect(onPick).not.toHaveBeenCalled();
    expect(onCreate).not.toHaveBeenCalled();
    expect(enter.defaultPrevented).toBe(true);
    expect(input().value).toBe("エンジニア");
  });

  it("skips selection for keyCode 229 even with isComposing false (AC3)", async () => {
    await mount();
    await setValue(input(), "エンジニア");
    await settleHits();

    const commit = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    Object.defineProperty(commit, "keyCode", { get: () => 229 });
    await act(async () => {
      input().dispatchEvent(commit);
    });

    expect(onPick).not.toHaveBeenCalled();
    expect(onCreate).not.toHaveBeenCalled();
    // The guarded Enter is still swallowed before any wrapping form.
    expect(commit.defaultPrevented).toBe(true);
  });

  it("Safari: ignores Enter immediately after compositionend and accepts it after the guard expires (AC3)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await mount();
    await setValue(input(), "エンジニア");
    await endComposition(input());

    await act(async () => {
      vi.advanceTimersByTime(COMPOSITION_END_GUARD_MS - 1);
    });
    const guarded = await pressKey(input(), "Enter");
    expect(onPick).not.toHaveBeenCalled();
    expect(onCreate).not.toHaveBeenCalled();
    expect(guarded.defaultPrevented).toBe(true);

    // Past the guard window (still under the search debounce): a deliberate
    // Enter activates — hits are unsettled, so the create row is what fires.
    await act(async () => {
      vi.advanceTimersByTime(COMPOSITION_END_GUARD_MS);
    });
    await pressKey(input(), "Enter");
    expect(onCreate).toHaveBeenCalledTimes(1);
    expect(onCreate).toHaveBeenCalledWith("エンジニア");
  });
});

describe("scrolls the active option into view and stays open on list clicks", () => {
  /** jsdom lays nothing out: the call and the row it is made on are what is seen. */
  function watchScrolls(): string[] {
    const scrolled: string[] = [];
    const seat = Element.prototype as { scrollIntoView?: unknown };
    seat.scrollIntoView = function (this: Element, options?: ScrollIntoViewOptions) {
      scrolled.push(`${this.id}:${options?.block}`);
    };
    return scrolled;
  }
  afterEach(() => {
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  });

  it("scrolls only on actual arrow navigation, never on open, edits or Down at the end", async () => {
    const scrolled = watchScrolls();
    await mount();
    await focusInput();
    await setValue(input(), "Engineer");
    await settleHits();
    const ids = [...document.querySelectorAll("[role='option']")].map((option) => option.id);
    expect(ids).toHaveLength(3);
    // Opening and settling move nothing.
    expect(scrolled).toEqual([]);

    await pressKey(input(), "ArrowDown");
    expect(scrolled).toEqual([`${ids[1]}:nearest`]);
    await pressKey(input(), "ArrowDown");
    expect(scrolled).toEqual([`${ids[1]}:nearest`, `${ids[2]}:nearest`]);
    // ↓ on the last row moves nothing — and owes no scroll to the next draw.
    await pressKey(input(), "ArrowDown");
    await setValue(input(), "Engineer ");
    await setValue(input(), "Engineer");
    await settleHits();
    expect(scrolled).toHaveLength(2);

    await pressKey(input(), "ArrowDown");
    await pressKey(input(), "ArrowUp");
    expect(scrolled.slice(2)).toEqual([`${ids[1]}:nearest`, `${ids[0]}:nearest`]);
  });

  it("prevents focus transfer and keeps the list open on a click in the container", async () => {
    await mount();
    await focusInput();
    await setValue(input(), "Engineer");
    await settleHits();
    const listbox = byTestId("term-listbox");
    if (listbox === null) throw new Error("listbox missing");

    const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    await act(async () => {
      listbox.dispatchEvent(press);
    });

    expect(press.defaultPrevented).toBe(true);
    expect(byTestId("term-listbox")).not.toBeNull();
    expect(document.activeElement).toBe(input());
  });
});

describe("Escape and focus", () => {
  it("closes the list on Escape and keeps focus on the input (AC4)", async () => {
    await mount();
    await focusInput();
    await setValue(input(), "Engineer");
    await settleHits();

    const escapeEvent = await pressKey(input(), "Escape");

    expect(escapeEvent.defaultPrevented).toBe(true);
    expect(byTestId("term-listbox")).toBeNull();
    expect(input().getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(input());
  });

  it("leaves Escape to the IME while composing and keeps the list open (AC4)", async () => {
    await mount();
    await setValue(input(), "エンジニア");
    await settleHits();

    await pressKey(input(), "Escape", { isComposing: true });
    expect(byTestId("term-listbox")).not.toBeNull();
  });
});

describe("immediate refocus", () => {
  it("preserves the list, options and selection beyond the close delay when focus returns in time", async () => {
    await mount({ mode: "single" });
    await focusInput();
    await setValue(input(), "Engineer");
    await settleHits();
    // Typed, so the walk rests on the first hit; coming back must not reset it.
    const walkedTo = input().getAttribute("aria-activedescendant");
    expect(walkedTo).not.toBeNull();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    await act(async () => {
      input().blur();
    });
    await act(async () => {
      input().focus();
    });
    await act(async () => {
      vi.advanceTimersByTime(BLUR_CLOSE_MS);
    });

    expect(document.activeElement).toBe(input());
    expect(byTestId("term-listbox")).not.toBeNull();
    expect(document.querySelectorAll("[role='option']")).toHaveLength(2);
    expect(input().getAttribute("aria-expanded")).toBe("true");
    expect(input().getAttribute("aria-activedescendant")).toBe(walkedTo);
  });

  it("reopens a multi-select with uncommitted text at its default position after refocus", async () => {
    await mount({ createPosition: "leading" });
    await focusInput();
    await setValue(input(), "Engineer");
    await settleHits();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await act(async () => {
      input().blur();
      vi.advanceTimersByTime(BLUR_CLOSE_MS);
    });
    expect(byTestId("term-listbox")).toBeNull();
    vi.useRealTimers();

    await focusInput();

    // The first hit, after the leading create row, as before the blur.
    expect(input().getAttribute("aria-activedescendant")).toBe(byTestId("term-option-0")?.id);
    await pressKey(input(), "Enter");
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ id: SRE_HIT.id }));
    expect(onCreate).not.toHaveBeenCalled();
  });
});

describe("confirmed empty results", () => {
  /** Real-timer wait until the settled-empty note renders. */
  async function settleEmptyNote(): Promise<void> {
    const deadline = Date.now() + 3000;
    while (byTestId("term-empty-note") === null) {
      if (Date.now() > deadline) throw new Error("empty note never settled");
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
      });
    }
  }

  it("shows emptyNote only after a search returns no hits with creation disabled, never while pending", async () => {
    await mount({ hits: [], canCreate: () => false, emptyNote: "No matching results" });
    await setValue(input(), "Engineer");

    // Pre-settle (inside the 300ms debounce window): rows are merely
    // unknown, so neither the note nor the listbox may appear yet.
    expect(byTestId("term-empty-note")).toBeNull();
    expect(byTestId("term-listbox")).toBeNull();

    await settleEmptyNote();

    // Settled at zero: the listbox stays mounted with the note, no rows.
    const listbox = byTestId("term-listbox");
    expect(listbox).not.toBeNull();
    expect(listbox?.querySelectorAll("[role='option']")).toHaveLength(0);
    expect(byTestId("term-create")).toBeNull();
    expect(byTestId("term-empty-note")?.textContent).toBe("No matching results");
    expect(input().getAttribute("aria-expanded")).toBe("true");
  });

  it("keeps the list hidden for no hits without emptyNote", async () => {
    await mount({ hits: [], canCreate: () => false });
    await setValue(input(), "Engineer");

    // Past the debounce plus a settle margin: still no list, no note.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 700));
    });
    expect(byTestId("term-listbox")).toBeNull();
    expect(byTestId("term-empty-note")).toBeNull();
    expect(input().getAttribute("aria-expanded")).toBe("false");
  });
});

describe("single value mode", () => {
  it("calls onValueChange on typing and commits the selected string before closing (AC5)", async () => {
    await mount({ mode: "single" });
    await setValue(input(), "Engineer");
    expect(onValueChange).toHaveBeenCalledWith("Engineer");
    await settleHits();

    // Single mode offers no create row (the typed text is already the value).
    expect(byTestId("term-create")).toBeNull();
    await pressKey(input(), "Enter");

    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ id: SRE_HIT.id }));
    expect(input().value).toBe(SRE_HIT.label);
    expect(byTestId("term-listbox")).toBeNull();
  });
});

describe('use the typed value by default (restOn="input")', () => {
  const selectedRows = () => document.querySelectorAll("[role='option'][aria-selected='true']");

  async function openWithHits(): Promise<void> {
    await mount({ mode: "single", restOn: "input" });
    await focusInput();
    await setValue(input(), "Engineer");
    await settleHits();
  }

  it("opens without a selection and keeps the typed text on Enter while closing", async () => {
    await openWithHits();

    expect(input().hasAttribute("aria-activedescendant")).toBe(false);
    expect(selectedRows()).toHaveLength(0);

    const enter = await pressKey(input(), "Enter");

    expect(onPick).not.toHaveBeenCalled();
    expect(enter.defaultPrevented).toBe(true);
    expect(input().value).toBe("Engineer");
    expect(byTestId("term-listbox")).toBeNull();
    expect(input().getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(input());
  });

  it("selects the first row on Down and commits on Enter, stopping navigation at the last row", async () => {
    await openWithHits();

    await pressKey(input(), "ArrowDown");
    const options = [...document.querySelectorAll("[role='option']")];
    expect(input().getAttribute("aria-activedescendant")).toBe(options[0]?.id);
    expect(options[0]?.getAttribute("aria-selected")).toBe("true");
    expect(selectedRows()).toHaveLength(1);

    await pressKey(input(), "ArrowDown");
    await pressKey(input(), "ArrowDown");
    expect(input().getAttribute("aria-activedescendant")).toBe(options[1]?.id);

    await pressKey(input(), "Enter");
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ id: SE_HIT.id }));
    expect(input().value).toBe(SE_HIT.label);
    expect(byTestId("term-listbox")).toBeNull();
  });

  it("clears selection on Up from the first row, ignores further Up and retains typed text on Enter", async () => {
    await openWithHits();

    await pressKey(input(), "ArrowDown");
    await pressKey(input(), "ArrowUp");
    expect(input().hasAttribute("aria-activedescendant")).toBe(false);
    expect(selectedRows()).toHaveLength(0);

    await pressKey(input(), "ArrowUp");
    expect(selectedRows()).toHaveLength(0);
    expect(byTestId("term-listbox")).not.toBeNull();

    await pressKey(input(), "Enter");
    expect(onPick).not.toHaveBeenCalled();
    expect(input().value).toBe("Engineer");
  });

  it("clears selection on editing", async () => {
    await openWithHits();
    await pressKey(input(), "ArrowDown");
    expect(selectedRows()).toHaveLength(1);

    await setValue(input(), "Enginee");
    await settleHits();

    expect(input().hasAttribute("aria-activedescendant")).toBe(false);
    expect(selectedRows()).toHaveLength(0);
    await pressKey(input(), "Enter");
    expect(onPick).not.toHaveBeenCalled();
    expect(input().value).toBe("Enginee");
  });

  it("ignores IME confirmation without closing or selecting", async () => {
    await openWithHits();

    const commit = await pressKey(input(), "Enter", { isComposing: true });

    expect(commit.defaultPrevented).toBe(true);
    expect(onPick).not.toHaveBeenCalled();
    expect(byTestId("term-listbox")).not.toBeNull();
    expect(input().value).toBe("Engineer");
  });

  it("stays closed when results arrive after Enter", async () => {
    await mount({ mode: "single", restOn: "input" });
    await focusInput();
    await setValue(input(), "Engineer");

    await pressKey(input(), "Enter");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 700));
    });

    expect(byTestId("term-listbox")).toBeNull();
    expect(input().value).toBe("Engineer");
  });
});

describe("opening before typing", () => {
  const IDLE_ROWS: TermComboboxHit[] = [
    { id: "idle-en", label: "English", matchTexts: ["English"] },
    { id: "idle-ja", label: "Japanese", matchTexts: ["Japanese"] },
  ];
  const selectedRows = () => document.querySelectorAll("[role='option'][aria-selected='true']");
  const options = () => [...document.querySelectorAll<HTMLElement>("[role='option']")];

  interface RestMountOptions {
    /** The value already in the field when it takes the focus. */
    initial?: string;
    /** Client-side rows (with idle rows) instead of the search route with a create row. */
    client?: boolean;
  }

  /** A single-value field of each shape the focus opens: idle rows, a value's rows, a value's create row. */
  async function mountAtRest({ initial = "", client = true }: RestMountOptions = {}) {
    onPick = vi.fn<(hit: TermComboboxHit) => void>();
    onCreate = vi.fn<(text: string) => void>();
    onValueChange = vi.fn<(next: string) => void>();
    function Host() {
      const [value, setValue] = useState(initial);
      const shared = {
        mode: "single" as const,
        value,
        onValueChange: (next: string) => {
          onValueChange(next);
          setValue(next);
        },
        normalizeTerm: normalizeOccupationQuery,
        onPick: (hit: TermComboboxHit) => {
          onPick(hit);
          setValue(hit.label);
        },
        ariaLabel: "Language",
        "data-testid": "term",
      };
      return client ? (
        <TermCombobox
          {...shared}
          searchRows={(query) => HITS.filter((hit) => hit.label.includes(query))}
          idleRows={IDLE_ROWS}
        />
      ) : (
        <TermCombobox
          {...shared}
          searchPath="/api/terms"
          parseHits={(data) => (data as { hits: TermComboboxHit[] }).hits}
          createLabel={(text) => `Add ${text}`}
          onCreate={onCreate}
        />
      );
    }
    const Stub = createRoutesStub([
      { path: "/styleguide", Component: Host },
      { path: "/api/terms", loader: () => ({ hits: HITS }) },
    ]);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(<Stub initialEntries={["/styleguide"]} />);
    });
    await focusInput();
  }

  function expectNoRowSelected() {
    expect(byTestId("term-listbox")).not.toBeNull();
    expect(input().hasAttribute("aria-activedescendant")).toBe(false);
    expect(selectedRows()).toHaveLength(0);
    expect(options().filter((row) => row.className.split(" ").includes("bg-ink-tint"))).toEqual([]);
  }

  it("opens an empty field with no selection, then selects the first row on Down and commits on Enter", async () => {
    await mountAtRest();
    expect(options().map((row) => row.textContent)).toEqual(["English", "Japanese"]);
    expectNoRowSelected();

    await pressKey(input(), "ArrowDown");
    expect(input().getAttribute("aria-activedescendant")).toBe(options()[0]?.id);
    expect(selectedRows()).toHaveLength(1);
    await pressKey(input(), "ArrowUp");
    expectNoRowSelected();

    await pressKey(input(), "ArrowDown");
    await pressKey(input(), "Enter");
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ id: "idle-en" }));
    expect(input().value).toBe("English");
  });

  it("swallows Enter without a selection, keeping the list open and the form unsubmitted", async () => {
    await mountAtRest();

    const enter = await pressKey(input(), "Enter");

    expect(enter.defaultPrevented).toBe(true);
    expect(onPick).not.toHaveBeenCalled();
    expect(input().value).toBe("");
    expectNoRowSelected();
  });

  it("opens a populated field without a selection, selects the first match on typing and clears selection on emptying", async () => {
    await mountAtRest({ initial: "Engineer" });
    expect(options()).toHaveLength(2);
    expectNoRowSelected();
    await pressKey(input(), "Enter");
    expect(onPick).not.toHaveBeenCalled();

    await setValue(input(), "Software Engineer");
    expect(input().getAttribute("aria-activedescendant")).toBe(options()[0]?.id);
    expect(options()[0]?.textContent).toBe(SE_HIT.label);

    await setValue(input(), "");
    expect(options().map((row) => row.textContent)).toEqual(["English", "Japanese"]);
    expectNoRowSelected();
  });

  it("requires Down before Enter can create from a prefilled field opened by focus", async () => {
    await mountAtRest({ initial: "Engineer", client: false });
    expect(byTestId("term-create")).not.toBeNull();
    expectNoRowSelected();

    await pressKey(input(), "Enter");
    expect(onCreate).not.toHaveBeenCalled();
    expect(byTestId("term-listbox")).not.toBeNull();

    await pressKey(input(), "ArrowDown");
    expect(input().getAttribute("aria-activedescendant")).toBe(byTestId("term-create")?.id);
    await pressKey(input(), "Enter");
    expect(onCreate).toHaveBeenCalledWith("Engineer");
  });
});
