// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ImportTraySourceView } from "../import-tray.server";
import { jaTestInstance } from "../i18n/test-instance";
import { IMPORT_DOCUMENT_MAX_BYTES } from "../lib/import-documents";
import { MaterialsShelf } from "./materials-shelf";
import { settleOverlayOpenFocus } from "./ui/overlay-open-focus.test-helper";
import { settleReturnedFocus } from "./ui/overlay-open-focus.test-helper";

type FetcherFace = { state: "idle" | "submitting" | "loading"; data: unknown };
/**
 * A stand-in for the shelf's `remove` fetcher, off unless a test turns it on:
 * the real router cannot be made to skip the `submitting` and `loading`
 * renders on demand. The shelf asks for `remove` first, before its other
 * fetchers and before any row mounts, so the first fetcher asked for while
 * the stand-in is on is `remove` — remembered by its real `submit` (stable
 * per fetcher); every other fetcher sits inert. One MOUNT's memory.
 */
const standIn = vi.hoisted(() => ({
  face: null as FetcherFace | null,
  submit: null as ((...args: unknown[]) => void) | null,
  removeSubmit: null as unknown,
}));

vi.mock("react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router")>();
  const inert = { state: "idle", data: undefined, submit: () => undefined, load: () => undefined };
  return {
    ...actual,
    useFetcher: ((...args: Parameters<typeof actual.useFetcher>) => {
      const real = actual.useFetcher(...args);
      if (standIn.face === null) return real;
      standIn.removeSubmit ??= real.submit;
      return real.submit === standIn.removeSubmit
        ? { ...standIn.face, submit: standIn.submit }
        : inert;
    }) as typeof actual.useFetcher,
  };
});

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
vi.stubGlobal("ResizeObserver", ResizeObserverStub);

const SOURCE_ID = "11111111-1111-4111-8111-111111111111";
const ROW: ImportTraySourceView = {
  id: SOURCE_ID,
  kind: "file_document",
  label: "Resume.pdf",
  status: "drafted",
  stage: null,
  error: null,
  draftCount: 1,
  resolvedCount: 0,
  sectionCounts: [],
  createdAt: "2026-08-01T09:00:00.000Z",
  thumbnailUrl: null,
  url: null,
  hasFile: true,
  canShare: true,
  disclosure: { policy: "private", shares: [] },
};

let container: HTMLDivElement;
let root: Root;
let received: Array<Record<string, FormDataEntryValue>>;

async function mount(): Promise<void> {
  const router = createMemoryRouter(
    [
      {
        path: "/profile",
        action: async ({ request }) => {
          received.push(Object.fromEntries((await request.formData()).entries()));
          return { ok: true };
        },
        HydrateFallback: () => null,
        Component: () => (
          <MaterialsShelf sources={[ROW]} hasPending={false} storageConfigured action="/profile" />
        ),
      },
    ],
    { initialEntries: ["/profile"] },
  );
  root = createRoot(container);
  await act(async () => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <RouterProvider router={router} />
      </I18nextProvider>,
    );
  });
}

function byTestId(id: string, rootNode: ParentNode = document): HTMLElement {
  const node = rootNode.querySelector(`[data-testid="${id}"]`);
  if (!(node instanceof HTMLElement)) throw new Error(`missing ${id}`);
  return node;
}

async function click(element: HTMLElement): Promise<void> {
  await act(async () => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

async function flushFocusReturn(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function openDelete(): Promise<HTMLButtonElement> {
  const trigger = byTestId(`import-row-remove-${SOURCE_ID}`) as HTMLButtonElement;
  trigger.focus();
  await click(trigger);
  return trigger;
}

beforeEach(async () => {
  received = [];
  container = document.createElement("div");
  document.body.appendChild(container);
  await mount();
});

it("wraps library names without truncation, popovers or extra focus stops (D-327)", async () => {
  const label = byTestId(`material-label-${SOURCE_ID}`);
  expect(label.classList).toContain("wrap-anywhere");
  expect(label.outerHTML).not.toContain("truncate");
  expect(label.textContent).toBe(ROW.label);
  expect(label.hasAttribute("tabindex")).toBe(false);
  await act(async () => {
    label.focus();
    label.dispatchEvent(new MouseEvent("pointermove", { bubbles: true }));
    label.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
  });
  expect(document.querySelector("[role='tooltip']")).toBeNull();
  expect(document.querySelector("[data-radix-popper-content-wrapper]")).toBeNull();
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  await settleReturnedFocus();
});

describe("MaterialsShelf receives staging refusals from ImportIntake", () => {
  it("names and rejects files one byte over 10 MiB including JSON without staging or sending", async () => {
    const input = byTestId("import-file") as HTMLInputElement;
    const oversized = (name: string) =>
      new File([new Uint8Array(IMPORT_DOCUMENT_MAX_BYTES + 1)], name);
    Object.defineProperty(input, "files", {
      configurable: true,
      value: [oversized("too-big.pdf"), oversized("too-big.json")],
    });
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const refusal = byTestId("import-error");
    expect(refusal.getAttribute("role")).toBe("alert");
    expect(Array.from(refusal.querySelectorAll("p")).map((line) => line.textContent)).toEqual([
      "「too-big.pdf」は大きすぎます。ファイルの上限は10MBです。",
      "「too-big.json」は大きすぎます。ファイルの上限は10MBです。",
    ]);
    expect(document.querySelector('[data-testid="import-staged"]')).toBeNull();
    expect(received).toEqual([]);
  });
});

describe("MaterialsShelf receives format refusals from ImportIntake", () => {
  it("names photo.png and accepted formats without staging or submitting the file", async () => {
    const input = byTestId("import-file") as HTMLInputElement;
    Object.defineProperty(input, "files", {
      configurable: true,
      value: [new File([new Uint8Array(16)], "photo.png")],
    });
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const refusal = byTestId("import-error");
    expect(refusal.getAttribute("role")).toBe("alert");
    expect(Array.from(refusal.querySelectorAll("p")).map((line) => line.textContent)).toEqual([
      "「photo.png」は対応していないファイル形式です。使える形式は.json / .pdf / .docx / .txt / .mdです。",
    ]);
    expect(document.querySelector('[data-testid="import-staged"]')).toBeNull();
    expect(received).toEqual([]);
  });
});

describe("MaterialsShelf material-card actions", () => {
  it("opens deletion without writing, focuses cancel, and confirms one exact payload once", async () => {
    await openDelete();
    expect(received).toEqual([]);
    const cancel = document.querySelector<HTMLButtonElement>("[data-confirm-popover-cancel]");
    // Cancel takes the opening focus one deferral after the paint (D-245).
    // The "still on the trigger" half is pinned where the open is synchronous
    // (`confirm-popover.test.tsx`); an async `act` may already span the tick.
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(cancel);
    expect(document.querySelector("[data-confirm-popover]")?.className).toContain(
      "border-error-text",
    );

    const confirm = byTestId(`import-row-remove-confirm-${SOURCE_ID}`);
    await act(async () => {
      confirm.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      confirm.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await act(async () => {});

    expect(received).toEqual([{ _action: "delete-import-source", sourceId: SOURCE_ID }]);
    expect(document.querySelector("[data-confirm-popover]")).toBeNull();
  });

  it("cancel dismisses without writing and returns focus", async () => {
    const trigger = await openDelete();
    const cancel = document.querySelector<HTMLButtonElement>("[data-confirm-popover-cancel]");
    if (cancel === null) throw new Error("missing cancel");
    await click(cancel);
    await flushFocusReturn();
    expect(received).toEqual([]);
    expect(document.activeElement).toBe(trigger);
  });

  it("Escape dismisses without writing and returns focus", async () => {
    const trigger = await openDelete();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await flushFocusReturn();
    });
    expect(received).toEqual([]);
    expect(document.activeElement).toBe(trigger);
  });

  it("outside press dismisses without writing and returns focus", async () => {
    const trigger = await openDelete();
    await act(async () => {
      await flushFocusReturn();
    });
    await act(async () => {
      document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
      document.body.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await flushFocusReturn();
    });
    expect(received).toEqual([]);
    expect(document.querySelector("[data-confirm-popover]")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("uses the current disclosure pill as the aria-wired entrance", async () => {
    const trigger = byTestId(`material-disclosure-toggle-${SOURCE_ID}`);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.textContent).toContain("自動共有なし");
    await click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const contentId = trigger.getAttribute("aria-controls");
    expect(contentId).toBeTruthy();
    expect(document.getElementById(contentId ?? "")?.getAttribute("data-state")).toBe("open");
    expect(received).toEqual([]);
  });
});

describe("retrying deletion after a refusal without intermediate renders", () => {
  let redraw: (() => void) | null = null;

  function Host() {
    const [, setDrawn] = useState(0);
    redraw = () => setDrawn((count) => count + 1);
    return (
      <MaterialsShelf sources={[ROW]} hasPending={false} storageConfigured action="/profile" />
    );
  }

  async function mountWithStandIn(): Promise<void> {
    // The file's own mount (real fetchers) goes; this describe's comes up.
    await act(async () => {
      root.unmount();
    });
    container.remove();
    standIn.face = { state: "idle", data: undefined };
    standIn.submit = vi.fn();
    const router = createMemoryRouter(
      [{ path: "/profile", HydrateFallback: () => null, Component: Host }],
      { initialEntries: ["/profile"] },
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

  /** Show the remove fetcher's next face and let the effects run. */
  async function show(face: FetcherFace): Promise<void> {
    standIn.face = face;
    await act(async () => {
      redraw?.();
    });
  }

  async function confirmDelete(): Promise<void> {
    await openDelete();
    await click(byTestId(`import-row-remove-confirm-${SOURCE_ID}`));
  }

  beforeEach(mountWithStandIn);

  afterEach(() => {
    standIn.face = null;
    standIn.submit = null;
    standIn.removeSubmit = null;
    redraw = null;
  });

  it("sends a second confirmation after reaching idle with an error without submitting or refreshing renders", async () => {
    await confirmDelete();
    expect(standIn.submit).toHaveBeenCalledTimes(1);

    await show({ state: "idle", data: { error: "Cannot delete" } });
    expect(byTestId(`import-row-remove-${SOURCE_ID}`).hasAttribute("disabled")).toBe(false);

    await confirmDelete();
    expect(standIn.submit).toHaveBeenCalledTimes(2);
  });

  it("allows a second request after the normal submitting, refreshing and idle error sequence", async () => {
    await confirmDelete();
    expect(standIn.submit).toHaveBeenCalledTimes(1);

    const refused = { error: "Cannot delete" };
    await show({ state: "submitting", data: undefined });
    await show({ state: "loading", data: refused });
    await show({ state: "idle", data: refused });

    await confirmDelete();
    expect(standIn.submit).toHaveBeenCalledTimes(2);
  });

  it("ignores confirmations before the response and repeated idle renders of the same response", async () => {
    await confirmDelete();
    expect(standIn.submit).toHaveBeenCalledTimes(1);

    // The send is out; the fetcher still shows the face it had at the press.
    await show({ state: "idle", data: undefined });
    await confirmDelete();
    expect(standIn.submit).toHaveBeenCalledTimes(1);
  });
});
