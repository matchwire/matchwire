// @vitest-environment jsdom
import { normalizeOccupationQuery, type OccupationSemanticHitWire } from "@matchwire/schema";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub, data } from "react-router";
import { afterEach, describe, expect, it, type Mock, vi } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { clientAction } from "../../routes/api-occupations";
import { setInputValue as setValue } from "../../testing/ime-interaction-test-utils";
import { OccupationCombobox, type OccupationSelection } from "./occupation-combobox";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const SRE_HIT: OccupationSemanticHitWire = {
  id: "00000000-0000-4000-8000-00000000a001",
  name: "Site Reliability Engineer",
  exact: false,
};
const SE_HIT: OccupationSemanticHitWire = {
  id: "00000000-0000-4000-8000-00000000a002",
  name: "Software Engineer",
  exact: false,
};
const HITS: OccupationSemanticHitWire[] = [SRE_HIT, SE_HIT];
/** What the stubbed search answers for a non-miss query; a test swaps it for a pinned-exact or a broken payload. */
let answerSearch: (query: string) => unknown = () => ({ mode: "semantic", hits: HITS });

let container: HTMLElement;
let root: Root;
let onChange: Mock<(next: OccupationSelection[]) => void>;

/** A query the stubbed search settles at zero hits for (vocabulary miss). */
const MISS_TEXT = "IT generalist";
/** The number the stubbed "add as typed" action hands back. */
const CREATED_ID = "00000000-0000-4000-8000-00000000c001";

/** Every word the stubbed action received, in order — one activation is one POST. */
let createCalls: string[] = [];
/** What the stubbed action answers; a test swaps it for a deferred or a refused answer. */
let answerCreate: (text: string) => unknown = (text) => ({
  id: CREATED_ID,
  name: text,
  created: true,
});

/** A host that keeps the value, so answers that land one after another stack up as chips. */
function ControlledHost({
  initial,
  maxSelected,
}: {
  initial: OccupationSelection[];
  maxSelected?: number;
}) {
  const [value, setValue] = useState<OccupationSelection[]>(initial);
  return (
    <OccupationCombobox
      value={value}
      onChange={(next) => {
        onChange(next);
        setValue(next);
      }}
      maxSelected={maxSelected}
      data-testid="occ"
    />
  );
}

async function mount({
  value = [],
  controlled = false,
  maxSelected,
}: {
  value?: OccupationSelection[];
  controlled?: boolean;
  maxSelected?: number;
} = {}): Promise<void> {
  onChange = vi.fn<(next: OccupationSelection[]) => void>();
  createCalls = [];
  answerCreate = (text) => ({ id: CREATED_ID, name: text, created: true });
  answerSearch = () => ({ mode: "semantic", hits: HITS });
  // The fetcher requires a data router even when the write is stubbed.
  const Stub = createRoutesStub([
    {
      path: "/styleguide",
      Component: () =>
        controlled ? (
          <ControlledHost initial={value} maxSelected={maxSelected} />
        ) : (
          <OccupationCombobox value={value} onChange={onChange} data-testid="occ" />
        ),
      ErrorBoundary: () => <div data-testid="host-error-boundary" />,
    },
    {
      path: "/api/occupations",
      loader: ({ request }) => {
        const query = new URL(request.url).searchParams.get("q") ?? "";
        return normalizeOccupationQuery(query) === normalizeOccupationQuery(MISS_TEXT)
          ? { mode: "semantic", hits: [] }
          : answerSearch(query);
      },
      action: ({ request, params, context }) =>
        clientAction({
          request,
          params,
          context,
          serverAction: async () => {
            const text = String((await request.formData()).get("text"));
            createCalls.push(text);
            return await answerCreate(text);
          },
        } as unknown as Parameters<typeof clientAction>[0]),
    },
  ]);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={["/styleguide"]} />
      </I18nextProvider>,
    );
  });
}

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

const byTestId = (testId: string): HTMLElement | null =>
  document.querySelector<HTMLElement>(`[data-testid='${testId}']`);

function input(): HTMLInputElement {
  const element = byTestId("occ-input");
  if (element === null) throw new Error("occupation combobox input missing");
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

/** Real-timer wait until the canonical hits settle into the listbox. */
async function settleHits(): Promise<void> {
  const deadline = Date.now() + 3000;
  while (byTestId("occ-listbox")?.textContent?.includes(SRE_HIT.name) !== true) {
    if (Date.now() > deadline) throw new Error("occupation hits never settled");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
  }
}

function optionLabels(): string[] {
  return [...(byTestId("occ-listbox")?.querySelectorAll("[role='option']") ?? [])].map(
    (option) => option.textContent ?? "",
  );
}

/** Real-timer wait until `probe` holds (a settled search, an answered action). */
async function waitFor(probe: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error(`${what} never happened`);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
  }
}

/** Type a vocabulary miss and wait for the create row (the search has settled at zero hits). */
async function searchMissAndSettleCreate(text = MISS_TEXT): Promise<void> {
  await setValue(input(), text);
  await waitFor(() => byTestId("occ-create") !== null, "create row");
}

function expectCreateRowLeading() {
  expect(byTestId("occ-create")?.textContent).toBe("「Engineer」をこの言葉のまま追加");
  expect(optionLabels().at(0)).toBe("「Engineer」をこの言葉のまま追加");
  expect(optionLabels().at(1)).toBe(SRE_HIT.name);
}

describe("ignores Enter before results settle", () => {
  // A word is a stored occupation only once a row exists for it (ADR-0237):
  // the create row waits for the search to SETTLE (`createAfterSettle`), so
  // an Enter under the debounce or in flight selects nothing and creates
  // nothing — no POST leaves. After settle, the create row opens the list
  // and the partial hits follow it; Enter still picks the first hit.
  it("AC13 — Enter before the search settles does nothing (no selection, no create row, no POST); after settle it picks the first hit", async () => {
    await mount();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await setValue(input(), "Engineer");
      expect(byTestId("occ-create")).toBeNull();
      expect(optionLabels()).toHaveLength(0);

      const early = await pressKey(input(), "Enter");

      expect(onChange).not.toHaveBeenCalled();
      expect(createCalls).toEqual([]);
      expect(early.defaultPrevented).toBe(true);
      expect(input().value).toBe("Engineer");
      expect(byTestId("occ-create")).toBeNull();

      await act(async () => {
        vi.advanceTimersByTime(300);
      });
    } finally {
      vi.useRealTimers();
    }

    await settleHits();
    // Partial hits: the create row leads them (`createPosition="leading"`),
    // the walk starts on the first hit.
    expectCreateRowLeading();
    await pressKey(input(), "Enter");
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith([{ id: SRE_HIT.id, name: SRE_HIT.name }]);
    expect(createCalls).toEqual([]);
  });

  it("AC15 — an exact hit by display name hides the create row; Enter adds the hit", async () => {
    await mount();
    await setValue(input(), "Site Reliability Engineer");
    await settleHits();
    expect(byTestId("occ-create")).toBeNull();
    await pressKey(input(), "Enter");
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith([{ id: SRE_HIT.id, name: SRE_HIT.name }]);
    expect(createCalls).toEqual([]);
  });
});

describe("reading semantic search responses", () => {
  it("AC10 — a hit the route pinned as exact hides the create row even when the typed word is not the shown name (an English name typed on the ja screen); Enter adds it", async () => {
    await mount();
    answerSearch = () => ({ mode: "semantic", hits: [{ ...SRE_HIT, exact: true }, SE_HIT] });
    await setValue(input(), "site reliability engineer");
    await settleHits();
    expect(optionLabels()).toEqual([SRE_HIT.name, SE_HIT.name]);
    expect(byTestId("occ-create")).toBeNull();
    // No sub-line says which spelling matched.
    expect(byTestId("occ-listbox")?.textContent).not.toContain("でヒット");
    await pressKey(input(), "Enter");
    expect(onChange).toHaveBeenCalledWith([{ id: SRE_HIT.id, name: SRE_HIT.name }]);
    expect(createCalls).toEqual([]);
  });

  it("AC10 — exact_only lists the exact rows the same way; without one the create row follows the usual gate", async () => {
    await mount();
    answerSearch = () => ({ mode: "exact_only", hits: [{ ...SRE_HIT, exact: true }] });
    await setValue(input(), "Site Reliability Engineer");
    await settleHits();
    expect(optionLabels()).toEqual([SRE_HIT.name]);
    expect(byTestId("occ-create")).toBeNull();

    answerSearch = () => ({ mode: "exact_only", hits: [] });
    await setValue(input(), "Engineer");
    await waitFor(() => byTestId("occ-create") !== null, "create row");
    expect(optionLabels()).toEqual(["「Engineer」をこの言葉のまま追加"]);
  });

  it("AC10 — a payload that is not the wire shape reads as no rows (no throw): the search settles at the create row", async () => {
    await mount();
    answerSearch = () => ({ hits: [{ id: 1 }] });
    await setValue(input(), "Engineer");
    await waitFor(() => byTestId("occ-create") !== null, "create row");
    expect(optionLabels()).toEqual(["「Engineer」をこの言葉のまま追加"]);
    expect(document.body.textContent).not.toContain("Error");
  });
});

describe("adding the exact input as a new term", () => {
  it("AC14 — a settled zero-hit search offers the create row (no empty note); Enter POSTs once and the answer lands as the chip, the input already empty", async () => {
    await mount();
    await searchMissAndSettleCreate();
    expect(optionLabels()).toEqual(["「IT generalist」をこの言葉のまま追加"]);
    expect(byTestId("occ-empty-note")).toBeNull();

    await pressKey(input(), "Enter");
    expect(input().value).toBe("");
    expect(byTestId("occ-listbox")).toBeNull();
    await waitFor(() => onChange.mock.calls.length > 0, "the answer");
    expect(createCalls).toEqual([MISS_TEXT]);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith([{ id: CREATED_ID, name: MISS_TEXT }]);
  });

  it("AC14 — clicking the create row is the same activation", async () => {
    await mount();
    await searchMissAndSettleCreate();
    await act(async () => {
      byTestId("occ-create")?.click();
    });
    await waitFor(() => onChange.mock.calls.length > 0, "the answer");
    expect(createCalls).toEqual([MISS_TEXT]);
    expect(onChange).toHaveBeenCalledWith([{ id: CREATED_ID, name: MISS_TEXT }]);
  });

  it("AC16 — the same word activated again while its answer is in flight is not sent again (it would be the same chip): one POST, the answer lands once", async () => {
    await mount();
    let release: (value: unknown) => void = () => {};
    answerCreate = (text) =>
      new Promise((resolve) => {
        release = () => resolve({ id: CREATED_ID, name: text, created: true });
      });
    await searchMissAndSettleCreate();
    await pressKey(input(), "Enter");
    expect(createCalls).toEqual([MISS_TEXT]);

    // The word typed again settles at the create row while the first POST is
    // still pending; its key is already out, so activating it sends nothing.
    await searchMissAndSettleCreate();
    await pressKey(input(), "Enter");
    expect(createCalls).toEqual([MISS_TEXT]);
    expect(onChange).not.toHaveBeenCalled();

    await act(async () => {
      release(undefined);
    });
    await waitFor(() => onChange.mock.calls.length > 0, "the answer");
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith([{ id: CREATED_ID, name: MISS_TEXT }]);
    // Nothing was waiting behind the answer: the same word never goes out.
    expect(createCalls).toEqual([MISS_TEXT]);
  });

  it("AC16 — a refused answer (4xx) adds no chip and shows nothing; the input stays empty and the word can be typed again (the RETURNED refusal passes the real clientAction untouched)", async () => {
    await mount();
    answerCreate = () => data({ error: "invalid_text", reason: "no_key" }, { status: 400 });
    await searchMissAndSettleCreate();
    await pressKey(input(), "Enter");
    await waitFor(() => createCalls.length === 1, "the POST");
    // Let the refused answer settle: nothing lands, nothing is shown.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 120));
    });
    expect(onChange).not.toHaveBeenCalled();
    expect(input().value).toBe("");
    expect(byTestId("occ-listbox")).toBeNull();
    expect(document.body.textContent).not.toContain("invalid_text");

    // Typing again is the retry: the next activation POSTs again.
    answerCreate = (text) => ({ id: CREATED_ID, name: text, created: true });
    await searchMissAndSettleCreate();
    await pressKey(input(), "Enter");
    await waitFor(() => onChange.mock.calls.length > 0, "the retried answer");
    expect(createCalls).toEqual([MISS_TEXT, MISS_TEXT]);
    expect(onChange).toHaveBeenCalledWith([{ id: CREATED_ID, name: MISS_TEXT }]);
  });

  it("a send cut off before the server's verdict (a fetch TypeError through the real clientAction) keeps the combobox and its host in the DOM: no chip, no boundary, nothing said here, and the word typed again POSTs again", async () => {
    await mount();
    answerCreate = () => {
      throw new TypeError("Failed to fetch");
    };
    await searchMissAndSettleCreate();
    await pressKey(input(), "Enter");
    await waitFor(() => createCalls.length === 1, "the POST");
    // Let the cut-off answer settle: the face stays, nothing lands, nothing is shown.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 120));
    });
    expect(onChange).not.toHaveBeenCalled();
    expect(byTestId("host-error-boundary")).toBeNull();
    expect(byTestId("occ")).not.toBeNull();
    expect(input().value).toBe("");
    expect(byTestId("occ-listbox")).toBeNull();
    expect(document.body.textContent).not.toContain("transportFailed");

    // Typing again is the retry: the next activation POSTs again and lands.
    answerCreate = (text) => ({ id: CREATED_ID, name: text, created: true });
    await searchMissAndSettleCreate();
    await pressKey(input(), "Enter");
    await waitFor(() => onChange.mock.calls.length > 0, "the retried answer");
    expect(createCalls).toEqual([MISS_TEXT, MISS_TEXT]);
    expect(onChange).toHaveBeenCalledWith([{ id: CREATED_ID, name: MISS_TEXT }]);
  });

  it("AC17 — a word whose key is already a chip gets no create row: the search settles at the empty note instead", async () => {
    await mount({ value: [{ id: CREATED_ID, name: MISS_TEXT }] });
    await setValue(input(), "IT　generalist");
    await waitFor(() => byTestId("occ-empty-note") !== null, "the empty note");
    expect(byTestId("occ-create")).toBeNull();
    expect(optionLabels()).toHaveLength(0);
    await pressKey(input(), "Enter");
    expect(createCalls).toEqual([]);
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe("terms added while awaiting a response", () => {
  /** A second vocabulary miss: the search settles at zero hits for it too. */
  const SECOND_TEXT = "Office generalist";
  const idOf = (text: string) =>
    text === MISS_TEXT ? CREATED_ID : "00000000-0000-4000-8000-00000000c002";
  /** The held answers, one per POST in order; `answer(i)` lets the i-th one through. */
  let held: Array<() => void> = [];
  function holdEveryAnswer(refuse: (text: string) => boolean = () => false): void {
    held = [];
    answerCreate = (text) =>
      new Promise((resolve) => {
        held.push(() =>
          resolve(
            refuse(text)
              ? data({ error: "invalid_text", reason: "no_key" }, { status: 400 })
              : { id: idOf(text), name: text, created: true },
          ),
        );
      });
  }
  async function answer(index: number): Promise<void> {
    await act(async () => {
      held[index]?.();
    });
  }
  async function addSecondWord(): Promise<void> {
    answerSearch = () => ({ mode: "semantic", hits: [] });
    await searchMissAndSettleCreate(SECOND_TEXT);
    await pressKey(input(), "Enter");
  }
  const chips = () =>
    [0, 1, 2].map((index) => byTestId(`occ-chip-${index}`)?.textContent ?? null).filter(Boolean);

  it("a word added while the first answer is out waits its turn: the field empties, it goes out after the first answer, and the chips land in the order the words were added", async () => {
    await mount({ controlled: true });
    holdEveryAnswer();
    await searchMissAndSettleCreate();
    await pressKey(input(), "Enter");
    expect(createCalls).toEqual([MISS_TEXT]);

    await addSecondWord();
    expect(input().value).toBe("");
    expect(byTestId("occ-listbox")).toBeNull();
    expect(createCalls).toEqual([MISS_TEXT]);

    await answer(0);
    await waitFor(() => createCalls.length === 2, "the second POST");
    expect(createCalls).toEqual([MISS_TEXT, SECOND_TEXT]);
    await answer(1);
    await waitFor(() => chips().length === 2, "the second chip");
    expect(onChange.mock.lastCall?.[0]).toEqual([
      { id: CREATED_ID, name: MISS_TEXT },
      { id: idOf(SECOND_TEXT), name: SECOND_TEXT },
    ]);
  });

  it("a refused answer adds no chip, and the word waiting behind it still goes out and lands", async () => {
    await mount({ controlled: true });
    holdEveryAnswer((text) => text === MISS_TEXT);
    await searchMissAndSettleCreate();
    await pressKey(input(), "Enter");
    await addSecondWord();

    await answer(0);
    await waitFor(() => createCalls.length === 2, "the second POST");
    await answer(1);
    await waitFor(() => chips().length === 1, "the chip");
    expect(onChange.mock.lastCall?.[0]).toEqual([{ id: idOf(SECOND_TEXT), name: SECOND_TEXT }]);
  });

  it("a word out counts toward the cap with the chips: one short of it, a word out disables the field", async () => {
    await mount({
      controlled: true,
      value: [{ id: SRE_HIT.id, name: SRE_HIT.name }],
      maxSelected: 2,
    });
    holdEveryAnswer();
    await searchMissAndSettleCreate();
    expect(input().disabled).toBe(false);
    await pressKey(input(), "Enter");
    expect(input().disabled).toBe(true);

    await answer(0);
    await waitFor(() => chips().length === 2, "the chip");
    expect(input().disabled).toBe(true);
  });

  it("a refused word that had reached the cap hands the field back while it still holds the focus", async () => {
    await mount({
      controlled: true,
      value: [{ id: SRE_HIT.id, name: SRE_HIT.name }],
      maxSelected: 2,
    });
    holdEveryAnswer(() => true);
    await focusInput();
    await searchMissAndSettleCreate();
    await pressKey(input(), "Enter");
    // The word is out and counts toward the cap: the field is held, not disabled.
    expect(input().hasAttribute("disabled")).toBe(false);
    expect(input().getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(input());

    await answer(0);
    await waitFor(() => !input().hasAttribute("aria-disabled"), "the field handed back");
    expect(chips()).toHaveLength(1);
    expect(input().readOnly).toBe(false);
    expect(input().disabled).toBe(false);
    expect(document.activeElement).toBe(input());
  });
});

describe("selecting the final item allowed by the limit", () => {
  it("keeps the focus without the native attribute, and no further key picks or sends anything", async () => {
    await mount({
      controlled: true,
      value: [{ id: SE_HIT.id, name: SE_HIT.name }],
      maxSelected: 2,
    });
    await focusInput();
    await setValue(input(), "Engineer");
    await settleHits();
    await pressKey(input(), "Enter");
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(byTestId("occ-chip-1")?.textContent).toContain(SRE_HIT.name);

    expect(document.activeElement).toBe(input());
    expect(input().hasAttribute("disabled")).toBe(false);
    expect(input().getAttribute("aria-disabled")).toBe("true");

    for (const key of ["Enter", "ArrowDown", "a"]) {
      expect((await pressKey(input(), key)).defaultPrevented).toBe(true);
    }
    expect((await pressKey(input(), "Enter", { repeat: true })).defaultPrevented).toBe(true);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(createCalls).toEqual([]);
    expect(byTestId("occ-listbox")).toBeNull();
    expect(document.activeElement).toBe(input());
  });
});

async function focusInput(): Promise<void> {
  await act(async () => {
    input().focus();
    // React delegates onFocus through `focusin`; a refocus of the
    // already-focused input (post-Escape) moves no real focus, so fire it.
    input().dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
  });
}

describe("keeping empty search inputs closed", () => {
  it("keeps the listbox closed on focus or click with empty input", async () => {
    await mount();
    await focusInput();

    // No category rows, no create row — the empty chip line is the only guidance.
    expect(byTestId("occ-listbox")).toBeNull();
    expect(byTestId("occ-create")).toBeNull();
  });
});

describe("returning to empty input", () => {
  it("closes the list when clearing the input", async () => {
    await mount();
    await setValue(input(), "Engineer");
    await settleHits();

    await setValue(input(), "");

    expect(byTestId("occ-listbox")).toBeNull();
  });
});

describe("settled searches with no matches", () => {
  // With the typed word already a chip, the create row is gated off
  // (`canCreate`), so a zero-hit search genuinely settles empty.
  const missValue: OccupationSelection[] = [{ id: CREATED_ID, name: MISS_TEXT }];

  async function searchMissAndSettleEmpty(): Promise<void> {
    await setValue(input(), MISS_TEXT);
    await waitFor(() => byTestId("occ-empty-note") !== null, "the empty note");
  }

  it("keeps the list open with an empty note after receiving hits:[]", async () => {
    await mount({ value: missValue });
    await searchMissAndSettleEmpty();

    expect(byTestId("occ-listbox")).not.toBeNull();
    expect(optionLabels()).toHaveLength(0);
    expect(byTestId("occ-empty-note")?.textContent).toBe("該当する職種がありません");
  });

  it("closes on blur after empty results and shows suggestions on the next search", async () => {
    await mount({ value: missValue });
    await searchMissAndSettleEmpty();

    // Blur closes through close() → the list never wedges open.
    await act(async () => {
      input().blur();
      input().dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    const deadline = Date.now() + 3000;
    while (byTestId("occ-listbox") !== null) {
      if (Date.now() > deadline) throw new Error("listbox never closed on blur");
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
      });
    }

    // Recovery in place: a new search reopens the list with options.
    await focusInput();
    await setValue(input(), "Engineer");
    await settleHits();
    expect(optionLabels().some((label) => label.includes(SRE_HIT.name))).toBe(true);
    expect(byTestId("occ-empty-note")).toBeNull();
  });
});

/** A controlled host: pressing a suggestion must move it into the value and out of the row. */
function SuggestionsHost({
  initial,
  maxSelected,
}: {
  initial: OccupationSelection[];
  maxSelected?: number;
}) {
  const [value, setValue] = useState<OccupationSelection[]>(initial);
  return (
    <OccupationCombobox
      value={value}
      onChange={(next) => {
        onChange(next);
        setValue(next);
      }}
      suggestions={HITS.map(({ id, name }) => ({ id, name }))}
      suggestionsLabel="Suggestions from title"
      maxSelected={maxSelected}
      data-testid="occ"
    />
  );
}

async function mountWithSuggestions(
  initial: OccupationSelection[] = [],
  maxSelected?: number,
): Promise<void> {
  onChange = vi.fn<(next: OccupationSelection[]) => void>();
  const Stub = createRoutesStub([
    {
      path: "/styleguide",
      Component: () => <SuggestionsHost initial={initial} maxSelected={maxSelected} />,
    },
    { path: "/api/occupations", loader: () => ({ mode: "semantic", hits: HITS }) },
  ]);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={["/styleguide"]} />
      </I18nextProvider>,
    );
  });
}

describe("title-based suggestions", () => {
  it("passes { id, name } to onChange, removes the selected chip by ID and hides the row after the last selection", async () => {
    await mountWithSuggestions();
    expect(byTestId("occ-suggestions")?.textContent).toContain("Suggestions from title");
    expect(byTestId("occ-suggestion-0")?.textContent).toContain(SRE_HIT.name);
    expect(byTestId("occ-suggestion-1")?.textContent).toContain(SE_HIT.name);

    await act(async () => {
      byTestId("occ-suggestion-0")?.click();
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith([{ id: SRE_HIT.id, name: SRE_HIT.name }]);
    // The pressed candidate is now a selected chip and no longer offered.
    expect(byTestId("occ-chip-0")?.textContent).toContain(SRE_HIT.name);
    expect(byTestId("occ-suggestion-0")?.textContent).toContain(SE_HIT.name);
    expect(byTestId("occ-suggestion-1")).toBeNull();
    // Nothing else moved: the search input stays empty and closed.
    expect(input().value).toBe("");
    expect(byTestId("occ-listbox")).toBeNull();

    await act(async () => {
      byTestId("occ-suggestion-0")?.click();
    });
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(byTestId("occ-suggestions")).toBeNull();
  });

  /** A press with the focus on the suggestion, as a key press or a Chromium click leaves it. */
  async function pressSuggestion(index: number, { focused = true } = {}): Promise<void> {
    await act(async () => {
      const suggestion = byTestId(`occ-suggestion-${index}`);
      if (focused) suggestion?.focus();
      suggestion?.click();
    });
  }

  it("the chip a pressed suggestion made takes the focus the suggestion held, short of the cap", async () => {
    await mountWithSuggestions();
    await pressSuggestion(0);

    const chip = byTestId("occ-chip-0");
    expect(chip?.textContent).toContain(SRE_HIT.name);
    expect(document.activeElement).toBe(chip);
    // No control: reachable by script only, and it draws no ring.
    expect(chip?.getAttribute("tabindex")).toBe("-1");
    expect(chip?.className.split(" ")).toContain("outline-none");
    // The row stays for the suggestion that is left.
    expect(byTestId("occ-suggestion-0")?.textContent).toContain(SE_HIT.name);
  });

  it("the chip takes the focus at the cap too, where the whole row leaves", async () => {
    await mountWithSuggestions([{ id: SE_HIT.id, name: SE_HIT.name }], 2);
    await pressSuggestion(0);

    expect(byTestId("occ-suggestions")).toBeNull();
    expect(byTestId("occ-chip-1")?.textContent).toContain(SRE_HIT.name);
    expect(document.activeElement).toBe(byTestId("occ-chip-1"));
  });

  it("a press that held no focus (a browser that leaves it where it was at a click) moves none", async () => {
    await mountWithSuggestions();
    await focusInput();
    await pressSuggestion(0, { focused: false });

    expect(byTestId("occ-chip-0")?.textContent).toContain(SRE_HIT.name);
    expect(document.activeElement).toBe(input());
  });

  it("a chip removed by its × hands the focus the × held to the chip that follows, and the last one to the search field", async () => {
    await mount({
      controlled: true,
      value: [
        { id: SRE_HIT.id, name: SRE_HIT.name },
        { id: SE_HIT.id, name: SE_HIT.name },
      ],
    });
    const pressRemove = async (): Promise<void> => {
      await act(async () => {
        const remove = byTestId("occ-chip-0")?.querySelector("button");
        remove?.focus();
        remove?.click();
      });
    };

    await pressRemove();
    // The chip that followed now stands first; its row holds the focus and is no control.
    const seat = byTestId("occ-chip-0");
    expect(seat?.textContent).toContain(SE_HIT.name);
    expect(document.activeElement).toBe(seat);
    expect(seat?.getAttribute("tabindex")).toBe("-1");
    expect(seat?.className.split(" ")).toContain("outline-none");

    await pressRemove();
    expect(byTestId("occ-chip-0")).toBeNull();
    expect(document.activeElement).toBe(input());
  });

  it("keeps empty inputs closed even with title suggestions", async () => {
    await mountWithSuggestions();
    await focusInput();
    expect(byTestId("occ-listbox")).toBeNull();
    expect(byTestId("occ-suggestions")).not.toBeNull();
  });
});
