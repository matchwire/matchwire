// @vitest-environment jsdom
import { act, useState } from "react";
import { I18nextProvider } from "react-i18next";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ImportTraySourceView } from "../import-tray.server";
import { jaTestInstance } from "../i18n/test-instance";
import { isTimedRereadMarked } from "../lib/timed-reread-mark";
import {
  inputByTestId,
  pressEnter,
  setInputValue,
  withMountedDom,
} from "../testing/ime-interaction-test-utils";
import { ImportRail, type ImportRailSourceView } from "./import-rail";
import { MaterialsShelf } from "./materials-shelf";
import { settleOverlayOpenFocus } from "./ui/overlay-open-focus.test-helper";

/**
 * Where the focus goes after a hand of the import rail or the materials shelf
 * is pressed (D-437): “Bulk import” and “Search” spin and keep it through
 * their send, and “Bulk import” keeps it after the staged rows emptied;
 * Retry hands it to the row's state; a “Delete” that takes its row away hands
 * it to the tray. One fetcher stands in for every fetcher of the faces. A
 * refused Retry re-reads the page once (D-457): the revalidator is a stand-in
 * that counts the re-reads, and the test draws what the re-read brought.
 * Like the router's, the stand-in carries what it sent as `formData` until it
 * is idle again; that is how Retry knows the hand that sent (D-463).
 */

type Fetcher = {
  state: "idle" | "submitting" | "loading";
  data:
    | { ok: true; registered: number }
    | { ok: true; intent: string }
    | { error: string }
    | { transportFailed: true }
    | undefined;
  formData?: FormData;
  submit: (payload?: Record<string, string>) => void;
};

/** What the last press sent, as the router hands it back while the road is out. */
let sent: FormData | undefined;
const submit = () =>
  vi.fn((payload?: Record<string, string>) => {
    sent = new FormData();
    for (const [name, value] of Object.entries(payload ?? {})) sent.set(name, value);
  });
let fetcher: Fetcher = { state: "idle", data: undefined, submit: submit() };
/** Whether the clock's mark stood at each re-read the faces asked for. */
const markedAtReread: boolean[] = [];
const revalidator = {
  state: "idle" as const,
  revalidate: vi.fn(async () => {
    markedAtReread.push(isTimedRereadMarked());
  }),
};
/** The router the mark is raised on; nothing here reads its state. */
const router = vi.hoisted(() => ({ state: {} }));

vi.mock("react-router", async (importOriginal) => {
  const { createContext } = await import("react");
  return {
    ...(await importOriginal<typeof import("react-router")>()),
    useFetcher: () => fetcher,
    // A fresh object at every render, as the router's own changes with its state.
    useRevalidator: () => ({ ...revalidator }),
    UNSAFE_DataRouterContext: createContext({ router }),
    Link: ({ children }: { children: unknown }) => children,
  };
});

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
vi.stubGlobal("ResizeObserver", ResizeObserverStub);

const ID = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const failedRow: ImportRailSourceView = {
  id: ID,
  label: "https://import.example.com/fails",
  status: "failed",
  stage: null,
  error: "fetch_failed",
  draftCount: 0,
  resolvedCount: 0,
};
const otherRow: ImportRailSourceView = {
  ...failedRow,
  id: OTHER,
  label: "https://import.example.com/other",
  status: "queued",
  error: null,
};

/** Both failed rows use the same retry handler. */
const otherFailedRow: ImportRailSourceView = {
  ...failedRow,
  id: OTHER,
  label: "https://import.example.com/other",
};

let sources: ImportRailSourceView[] = [];
let storage = false;
let rerender: () => void = () => {};

function Rail() {
  const [, setTick] = useState(0);
  rerender = () => setTick((tick) => tick + 1);
  return (
    <I18nextProvider i18n={jaTestInstance()}>
      <ImportRail
        sources={sources}
        hasPending={false}
        storageConfigured={storage}
        acceptJson={false}
        allowPaste
        allowRetry
        connectors={[{ provider: "notion", connected: true, invalid: false }]}
      />
    </I18nextProvider>
  );
}

beforeEach(() => {
  sent = undefined;
  fetcher = { state: "idle", data: undefined, submit: submit() };
  revalidator.revalidate.mockClear();
  markedAtReread.length = 0;
  sources = [];
  storage = false;
});

const byTestId = (container: ParentNode, id: string): HTMLElement => {
  const node = container.querySelector<HTMLElement>(`[data-testid='${id}']`);
  if (node === null) throw new Error(`${id} missing`);
  return node;
};

/** The fetcher moves on, and the face reads it again. */
async function answer(next: Partial<Fetcher>): Promise<void> {
  const state = next.state ?? fetcher.state;
  fetcher = { ...fetcher, formData: state === "idle" ? undefined : sent, ...next };
  await act(async () => rerender());
}

/** Focus the hand and press it the way Enter does. */
async function press(hand: HTMLElement): Promise<void> {
  hand.focus();
  await act(async () => hand.click());
}

function enter(target: HTMLElement, repeat: boolean): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    key: "Enter",
    repeat,
    bubbles: true,
    cancelable: true,
  });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

/** While the request is pending, the retry button stays busy and focused without a spinner (D-463). */
function expectHeld(hand: HTMLElement): void {
  expect((hand as HTMLButtonElement).disabled).toBe(false);
  expect(hand.getAttribute("aria-disabled")).toBe("true");
  expect(hand.getAttribute("aria-busy")).toBe("true");
  expect(hand.querySelector(".animate-spin")).toBeNull();
  expect(hand.classList).toContain("aria-disabled:opacity-50");
  expect(document.activeElement).toBe(hand);
}

/** The retry button regains its enabled state and retains focus. */
function expectPressable(hand: HTMLElement): void {
  expect(hand.isConnected).toBe(true);
  expect((hand as HTMLButtonElement).disabled).toBe(false);
  expect(hand.hasAttribute("aria-disabled")).toBe(false);
  expect(hand.hasAttribute("aria-busy")).toBe(false);
  expect(document.activeElement).toBe(hand);
}

async function stagePastes(container: HTMLElement, texts: string[]): Promise<void> {
  const paste = byTestId(container, "import-paste-input") as HTMLTextAreaElement;
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  for (const text of texts) {
    await act(async () => {
      setValue?.call(paste, text);
      paste.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => byTestId(container, "import-paste-add").click());
  }
}

describe("spins during bulk import and retains focus after success until the user moves it (D-395, D-437)", () => {
  it("keeps focus after the queue empties and applies native disabled on blur", async () => {
    await withMountedDom(<Rail />, async (container) => {
      const input = inputByTestId(container, "import-url-input");
      await setInputValue(input, "https://import.example.com/a");
      await pressEnter(input);
      const submit = byTestId(container, "import-submit") as HTMLButtonElement;
      await press(submit);
      expect(fetcher.submit).toHaveBeenCalledTimes(1);

      await answer({ state: "submitting" });
      expect(submit.getAttribute("aria-busy")).toBe("true");
      expect(submit.querySelector(".animate-spin")).not.toBeNull();
      expect(submit.disabled).toBe(false);
      expect(document.activeElement).toBe(submit);

      await answer({ state: "idle", data: { ok: true, registered: 1 } });
      expect(container.querySelector("[data-testid='import-staged']")).toBeNull();
      expect(submit.getAttribute("aria-disabled")).toBe("true");
      expect(submit.disabled).toBe(false);
      expect(submit.querySelector(".animate-spin")).toBeNull();
      expect(document.activeElement).toBe(submit);

      await act(async () => input.focus());
      expect(submit.disabled).toBe(true);
    });
  });

  it("keeps rows and restores the focused action after refusal", async () => {
    await withMountedDom(<Rail />, async (container) => {
      const input = inputByTestId(container, "import-url-input");
      await setInputValue(input, "https://import.example.com/a");
      await pressEnter(input);
      const submit = byTestId(container, "import-submit") as HTMLButtonElement;
      await press(submit);
      await answer({ state: "submitting" });
      await answer({ state: "idle", data: { error: "refused" } });
      expect(submit.disabled).toBe(false);
      expect(submit.hasAttribute("aria-disabled")).toBe(false);
      expect(document.activeElement).toBe(submit);
    });
  });
});

it("spins and retains focus during integration search (D-393, D-437)", async () => {
  await withMountedDom(<Rail />, async (container) => {
    await act(async () => byTestId(container, "connector-pick-notion").click());
    const field = inputByTestId(document.body, "connector-search-input");
    await setInputValue(field, "Recruiting");
    const run = byTestId(document, "connector-search-run") as HTMLButtonElement;
    await press(run);
    await answer({ state: "submitting" });
    expect(run.getAttribute("aria-busy")).toBe("true");
    expect(run.querySelector(".animate-spin")).not.toBeNull();
    expect(run.disabled).toBe(false);
    expect(document.activeElement).toBe(run);
  });
});

it("focuses the company rail status badge when retry returns a row to pending (D-396, D-437)", async () => {
  sources = [failedRow, otherRow];
  await withMountedDom(<Rail />, async (container) => {
    const retry = byTestId(container, `import-row-retry-${ID}`);
    await press(retry);
    expect(fetcher.submit).toHaveBeenCalledTimes(1);
    await answer({ state: "submitting" });
    sources = [{ ...failedRow, status: "queued", error: null }, otherRow];
    await answer({ state: "idle" });
    expect(retry.isConnected).toBe(false);
    const state = byTestId(container, `import-row-status-${ID}`);
    expect(document.activeElement).toBe(state);
    expect(state.tabIndex).toBe(-1);
    expect(state.classList).toContain("outline-none");
    // The worker moves the row on: the same node keeps the focus.
    sources = [{ ...failedRow, status: "processing", error: null }, otherRow];
    await act(async () => rerender());
    expect(document.activeElement).toBe(byTestId(container, `import-row-status-${ID}`));
  });
});

it("preserves focus moved to Delete in the same company row when the badge appears (D-396, D-437)", async () => {
  sources = [failedRow, otherRow];
  await withMountedDom(<Rail />, async (container) => {
    await press(byTestId(container, `import-row-retry-${ID}`));
    await answer({ state: "submitting" });
    const remove = byTestId(container, `import-row-remove-${ID}`);
    remove.focus();
    sources = [{ ...failedRow, status: "queued", error: null }, otherRow];
    await answer({ state: "idle" });
    expect(document.activeElement).toBe(remove);
  });
});

describe("keeps only the activated company retry control focusable while pending (D-463)", () => {
  it("retains focus with aria-disabled and aria-busy without spinning and natively disables other retries", async () => {
    sources = [failedRow, otherFailedRow];
    await withMountedDom(<Rail />, async (container) => {
      const retry = byTestId(container, `import-row-retry-${ID}`);
      const other = byTestId(container, `import-row-retry-${OTHER}`) as HTMLButtonElement;
      await press(retry);
      await answer({ state: "submitting" });
      expectHeld(retry);
      expect(other.disabled).toBe(true);
      expect(other.hasAttribute("aria-busy")).toBe(false);
      // The answer is in and the page re-reads: the road is still out.
      await answer({ state: "loading" });
      expectHeld(retry);
      expect(other.disabled).toBe(true);
    });
  });

  it("prevents repeat clicks and Enter from sending a second request", async () => {
    sources = [failedRow, otherFailedRow];
    await withMountedDom(<Rail />, async (container) => {
      const retry = byTestId(container, `import-row-retry-${ID}`);
      retry.focus();
      expect(enter(retry, false).defaultPrevented).toBe(false);
      await act(async () => retry.click());
      await answer({ state: "submitting" });
      expect(enter(retry, true).defaultPrevented).toBe(true);
      await act(async () => retry.click());
      expect(fetcher.submit).toHaveBeenCalledTimes(1);
    });
  });

  it("restores the focused action after a network failure", async () => {
    sources = [failedRow, otherFailedRow];
    await withMountedDom(<Rail />, async (container) => {
      const retry = byTestId(container, `import-row-retry-${ID}`);
      await press(retry);
      await answer({ state: "submitting" });
      await answer({ state: "idle", data: { transportFailed: true } });
      expectPressable(retry);
      expect((byTestId(container, `import-row-retry-${OTHER}`) as HTMLButtonElement).disabled).toBe(
        false,
      );
    });
  });

  it("keeps retry enabled and focused before refresh and after a refused row remains failed", async () => {
    sources = [failedRow, otherFailedRow];
    await withMountedDom(<Rail />, async (container) => {
      const retry = byTestId(container, `import-row-retry-${ID}`);
      await press(retry);
      await answer({ state: "submitting" });
      await answer({ state: "idle", data: { error: "There is a problem with your submission." } });
      expect(revalidator.revalidate).toHaveBeenCalledTimes(1);
      expectPressable(retry);
      sources = [{ ...failedRow }, otherFailedRow];
      await act(async () => rerender());
      expectPressable(retry);
    });
  });
});

describe("refreshes the company rail once after a refused retry to show current status (D-457)", () => {
  const REFUSED = { error: "There is a problem with your submission." };

  it.each([
    { name: "refusal", data: REFUSED, rereads: 1 },
    { name: "success", data: { ok: true as const, intent: "retry-import-source" }, rereads: 0 },
    { name: "network failure", data: { transportFailed: true as const }, rereads: 0 },
  ])("$name: refreshes $rereads times", async ({ data, rereads }) => {
    sources = [failedRow, otherRow];
    await withMountedDom(<Rail />, async (container) => {
      await press(byTestId(container, `import-row-retry-${ID}`));
      await answer({ state: "submitting" });
      await answer({ state: "idle", data });
      // The same answer drawn again is not a new one.
      await act(async () => rerender());
      expect(revalidator.revalidate).toHaveBeenCalledTimes(rereads);
    });
  });

  it("shares the five-second polling indicator and clears it after refresh", async () => {
    sources = [failedRow, otherRow];
    await withMountedDom(<Rail />, async (container) => {
      await press(byTestId(container, `import-row-retry-${ID}`));
      await answer({ state: "submitting" });
      await answer({ state: "idle", data: REFUSED });
      expect(markedAtReread).toEqual([true]);
      expect(isTimedRereadMarked()).toBe(false);
    });
  });

  it("focuses the status badge when refresh shows a pending row", async () => {
    sources = [failedRow, otherRow];
    await withMountedDom(<Rail />, async (container) => {
      await press(byTestId(container, `import-row-retry-${ID}`));
      await answer({ state: "submitting" });
      await answer({ state: "idle", data: REFUSED });
      sources = [{ ...failedRow, status: "queued", error: null }, otherRow];
      await act(async () => rerender());
      expect(document.activeElement).toBe(byTestId(container, `import-row-status-${ID}`));
    });
  });

  it("focuses the rail section after a tick if refresh removes the row", async () => {
    sources = [failedRow, otherRow];
    await withMountedDom(<Rail />, async (container) => {
      await press(byTestId(container, `import-row-retry-${ID}`));
      await answer({ state: "submitting" });
      await answer({ state: "idle", data: REFUSED });
      sources = [otherRow];
      await act(async () => rerender());
      await settleOverlayOpenFocus();
      expect(document.activeElement).toBe(byTestId(container, "import-tray"));
    });
  });
});

it("focuses the rail section after deleting a registered row (D-376, D-437)", async () => {
  sources = [failedRow, otherRow];
  await withMountedDom(<Rail />, async (container) => {
    await press(byTestId(container, `import-row-remove-${ID}`));
    sources = [otherRow];
    await act(async () => rerender());
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(byTestId(container, "import-tray"));
  });
});

it("moves focus to the rail without reusing the deleted staged row button on its successor (D-437)", async () => {
  await withMountedDom(<Rail />, async (container) => {
    await stagePastes(container, ["First", "Second", "Third"]);
    const rows = () => [...container.querySelectorAll("[data-testid='import-staged'] li")];
    const first = rows()[0]?.querySelector("button");
    if (first === null || first === undefined) throw new Error("staged remove missing");
    await press(first);
    expect(rows()).toHaveLength(2);
    expect(first.isConnected).toBe(false);
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(byTestId(container, "import-tray"));
  });
});

it("keeps delete buttons distinct even for files with identical names (D-437)", async () => {
  storage = true;
  await withMountedDom(<Rail />, async (container) => {
    const files = ["Same name.txt", "Same name.txt", "Same name.txt"].map(
      (name) => new File(["x"], name),
    );
    const input = inputByTestId(container, "import-file");
    Object.defineProperty(input, "files", { configurable: true, value: files });
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const rows = () => [...container.querySelectorAll("[data-testid='import-staged'] li")];
    expect(rows()).toHaveLength(3);
    const first = rows()[0]?.querySelector("button");
    if (first === null || first === undefined) throw new Error("staged remove missing");
    await press(first);
    expect(rows()).toHaveLength(2);
    expect(first.isConnected).toBe(false);
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(byTestId(container, "import-tray"));
  });
});

describe("document library retries (D-396, D-437)", () => {
  const shelfRow = (over: Partial<ImportTraySourceView>): ImportTraySourceView => ({
    id: ID,
    kind: "url",
    label: "https://import.example.com/fails",
    status: "failed",
    stage: null,
    error: "fetch_failed",
    draftCount: 0,
    resolvedCount: 0,
    sectionCounts: [],
    createdAt: "2026-08-01T09:00:00.000Z",
    thumbnailUrl: null,
    url: "https://import.example.com/fails",
    hasFile: false,
    canShare: false,
    disclosure: { policy: "private", shares: [] },
    ...over,
  });
  let shelf: ImportTraySourceView[] = [];
  function Shelf() {
    const [, setTick] = useState(0);
    rerender = () => setTick((tick) => tick + 1);
    return (
      <I18nextProvider i18n={jaTestInstance()}>
        <MaterialsShelf sources={shelf} hasPending={false} storageConfigured action="/profile" />
      </I18nextProvider>
    );
  }

  it("focuses the document status badge on return to pending", async () => {
    shelf = [shelfRow({})];
    await withMountedDom(<Shelf />, async (container) => {
      await press(byTestId(container, `import-row-retry-${ID}`));
      await answer({ state: "submitting" });
      shelf = [shelfRow({ status: "queued", error: null })];
      await answer({ state: "idle" });
      expect(document.activeElement).toBe(byTestId(container, `import-row-status-${ID}`));
    });
  });

  it("keeps only the activated action focusable while pending and enables it on network failure (D-463)", async () => {
    const OTHER_SHELF = "33333333-3333-4333-8333-333333333333";
    shelf = [shelfRow({}), shelfRow({ id: OTHER_SHELF, label: "https://import.example.com/b" })];
    await withMountedDom(<Shelf />, async (container) => {
      const retry = byTestId(container, `import-row-retry-${ID}`);
      const other = byTestId(container, `import-row-retry-${OTHER_SHELF}`) as HTMLButtonElement;
      await press(retry);
      await answer({ state: "submitting" });
      expectHeld(retry);
      expect(other.disabled).toBe(true);
      // The page re-reads after the answer: the road is still out.
      await answer({ state: "loading" });
      expectHeld(retry);
      expect(other.disabled).toBe(true);
      expect(enter(retry, true).defaultPrevented).toBe(true);
      await act(async () => retry.click());
      expect(fetcher.submit).toHaveBeenCalledTimes(1);
      await answer({ state: "idle", data: { transportFailed: true } });
      expectPressable(retry);
      expect(other.disabled).toBe(false);
    });
  });

  it("restores an enabled focused retry when the document remains failed after refusal and refresh (D-463)", async () => {
    shelf = [shelfRow({})];
    await withMountedDom(<Shelf />, async (container) => {
      const retry = byTestId(container, `import-row-retry-${ID}`);
      await press(retry);
      await answer({ state: "submitting" });
      await answer({ state: "idle", data: { error: "There is a problem with your submission." } });
      expectPressable(retry);
      shelf = [shelfRow({})];
      await act(async () => rerender());
      expectPressable(retry);
    });
  });

  it("refreshes the page once on refusal (D-457)", async () => {
    shelf = [shelfRow({})];
    await withMountedDom(<Shelf />, async (container) => {
      await press(byTestId(container, `import-row-retry-${ID}`));
      await answer({ state: "submitting" });
      await answer({ state: "idle", data: { error: "There is a problem with your submission." } });
      await act(async () => rerender());
      expect(revalidator.revalidate).toHaveBeenCalledTimes(1);
    });
  });

  it("focuses the status badge when refresh shows the document pending after refusal (D-457)", async () => {
    shelf = [shelfRow({})];
    await withMountedDom(<Shelf />, async (container) => {
      await press(byTestId(container, `import-row-retry-${ID}`));
      await answer({ state: "submitting" });
      await answer({ state: "idle", data: { error: "There is a problem with your submission." } });
      shelf = [shelfRow({ status: "queued", error: null })];
      await act(async () => rerender());
      expect(document.activeElement).toBe(byTestId(container, `import-row-status-${ID}`));
    });
  });

  it("focuses the library section after a tick when refresh removes a refused document (D-457)", async () => {
    shelf = [shelfRow({})];
    await withMountedDom(<Shelf />, async (container) => {
      await press(byTestId(container, `import-row-retry-${ID}`));
      await answer({ state: "submitting" });
      await answer({ state: "idle", data: { error: "There is a problem with your submission." } });
      shelf = [];
      await act(async () => rerender());
      await settleOverlayOpenFocus();
      expect(document.activeElement).toBe(byTestId(container, "import-tray"));
    });
  });

  it("preserves focus moved to the document name link before the badge appears", async () => {
    shelf = [shelfRow({})];
    await withMountedDom(<Shelf />, async (container) => {
      await press(byTestId(container, `import-row-retry-${ID}`));
      await answer({ state: "submitting" });
      // The one fetcher stands in for Delete's too, so Delete is off while it
      // sends; the material's own link is the hand the person moves to.
      const name = byTestId(container, `material-label-${ID}`);
      expect(name.tagName).toBe("A");
      name.focus();
      expect(document.activeElement).toBe(name);
      shelf = [shelfRow({ status: "queued", error: null })];
      await answer({ state: "idle" });
      expect(document.activeElement).toBe(name);
    });
  });
});
