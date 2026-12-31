// @vitest-environment jsdom
import type { WorkEntry } from "@matchwire/schema";
import { act, type ReactNode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import {
  expectImeEnterContract,
  inputByTestId,
  setInputValue,
  withMountedDom,
} from "../testing/ime-interaction-test-utils";
import { createMemoryRouter, RouterProvider } from "react-router";
import { WorkRewritePanel, WorkSection } from "./profile-work-section";
import { readBeforeOverlayOpenFocus } from "./ui/overlay-open-focus.test-helper";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/** The IME and face cases read the sent fields off a fake fetcher; the focus cases run a real router. */
const fake = vi.hoisted(() => ({ on: true }));
const submit = vi.hoisted(() => vi.fn());
vi.mock("react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router")>();
  return {
    ...actual,
    useFetcher: (...args: Parameters<typeof actual.useFetcher>) => {
      if (fake.on) return { state: "idle", data: undefined, submit };
      // biome-ignore lint/correctness/useHookAtTopLevel: `fake.on` is fixed for a mount's whole life, so a component's hook order never changes.
      return actual.useFetcher(...args);
    },
    useRevalidator: () => {
      if (fake.on) return { state: "idle", revalidate: vi.fn() };
      // biome-ignore lint/correctness/useHookAtTopLevel: as above.
      return actual.useRevalidator();
    },
  };
});

const entries: readonly WorkEntry[] = [
  {
    name: "Acme Inc.",
    position: "Engineer",
    summary: "Built a payment API in TypeScript.",
    provenance: "provided",
  },
];
const INSTRUCTION = "Lead with the result";

it("WorkRewritePanel rewrites only on plain Enter and ignores three IME sequences (AC4)", async () => {
  await expectImeEnterContract({
    view: () => (
      <I18nextProvider i18n={jaTestInstance()}>
        <WorkRewritePanel entries={entries} version={3} onDraft={vi.fn()} onClose={vi.fn()} />
      </I18nextProvider>
    ),
    inputTestId: "work-rewrite-instruction",
    value: INSTRUCTION,
    reset: () => submit.mockClear(),
    assertBlocked: () => expect(submit).not.toHaveBeenCalled(),
    assertAllowed: (_container, input) => {
      expect(submit).toHaveBeenCalledExactlyOnceWith(
        {
          _action: "rewrite-field",
          kind: "instructed",
          field: "work.summary",
          text: "Built a payment API in TypeScript.",
          instruction: INSTRUCTION,
        },
        { method: "post", action: "/profile" },
      );
      expect(input.value).toBe(INSTRUCTION);
    },
  });
});

it("shows outline and emptyHint without instructions and switches to solid without hints on input (AC4)", async () => {
  await withMountedDom(
    <I18nextProvider i18n={jaTestInstance()}>
      <WorkRewritePanel entries={entries} version={3} onDraft={vi.fn()} onClose={vi.fn()} />
    </I18nextProvider>,
    async (container) => {
      const input = inputByTestId(container, "work-rewrite-instruction");
      const run = container.querySelector<HTMLButtonElement>("[data-testid='work-rewrite-run']");
      if (run === null) throw new Error("run button missing");
      expect(run.disabled).toBe(true);
      expect(run.className).not.toContain("bg-wire-solid");
      expect(input.getAttribute("aria-describedby")).toBe("work-rewrite-empty-hint");
      expect(container.querySelector("[data-testid='work-rewrite-empty-hint']")).not.toBeNull();
      await setInputValue(input, "Be concise");
      expect(run.disabled).toBe(false);
      expect(run.className).toContain("bg-wire-solid");
      expect(input.getAttribute("aria-describedby")).toBeNull();
      expect(container.querySelector("[data-testid='work-rewrite-empty-hint']")).toBeNull();
    },
  );
});

it("selects the first role with achievements or index zero when the entry count changes", async () => {
  const empty: WorkEntry = { name: "Empty Company", position: "Engineer", provenance: "provided" };
  const filled: WorkEntry = {
    name: "Acme Inc.",
    position: "Engineer",
    summary: "Built a payment API in TypeScript.",
    provenance: "provided",
  };
  let redraw: (next: readonly WorkEntry[]) => void = () => {};
  function Host() {
    const [current, setCurrent] = useState<readonly WorkEntry[]>([empty, filled]);
    redraw = setCurrent;
    return <WorkRewritePanel entries={current} version={3} onDraft={vi.fn()} onClose={vi.fn()} />;
  }
  await withMountedDom(
    <I18nextProvider i18n={jaTestInstance()}>
      <Host />
    </I18nextProvider>,
    async (container) => {
      const target = () =>
        container.querySelector<HTMLSelectElement>("[data-testid='work-rewrite-target']")?.value;
      expect(target()).toBe("1");
      await act(async () => redraw([filled]));
      expect(target()).toBe("0");
      await act(async () => redraw([empty, empty, filled]));
      expect(target()).toBe("2");
      await act(async () => redraw([empty, empty]));
      expect(target()).toBe("0");
    },
  );
});

describe("focus after removing work forms and fact cards", () => {
  let container: HTMLElement;
  let root: Root;
  let pending: Array<{ form: Record<string, unknown>; resolve: (value: unknown) => void }>;

  async function mount(children: ReactNode): Promise<void> {
    fake.on = false;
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
          element: children,
        },
        { path: "/api/companies", loader: () => ({ hits: [] }) },
      ],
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
    await flush();
  }

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    fake.on = true;
  });

  async function flush(): Promise<void> {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  /** One opening beat (`OVERLAY_OPEN_FOCUS_DELAY`) and the task after it. */
  async function beat(): Promise<void> {
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  const byTestId = (testId: string): HTMLElement => {
    const element = container.querySelector<HTMLElement>(`[data-testid='${testId}']`);
    if (element === null) throw new Error(`${testId} not rendered`);
    return element;
  };

  async function press(testId: string): Promise<HTMLElement> {
    const hand = byTestId(testId);
    hand.focus();
    await act(async () => hand.click());
    return hand;
  }

  it("restores the original work Edit button one frame after saving", async () => {
    await mount(<WorkSection entries={entries} version={3} />);
    await press("work-edit-0");
    const save = await press("work-form-submit");
    expect(save.getAttribute("aria-busy")).toBe("true");
    expect(document.activeElement).toBe(save);
    await act(async () => pending[0]?.resolve({ ok: true, version: 4 }));
    await flush();
    await beat();
    expect(container.querySelector("[data-testid='work-form']")).toBeNull();
    expect(document.activeElement).toBe(byTestId("work-edit-0"));
  });

  it("focuses company name after opening Add work or Edit", async () => {
    await mount(<WorkSection entries={entries} version={3} />);
    await readBeforeOverlayOpenFocus(
      () => press("work-add"),
      () => expect(document.activeElement).toBe(document.body),
    );
    await beat();
    expect(document.activeElement?.getAttribute("data-testid")).toBe("work-form-name-input");

    await press("work-form-cancel");
    await beat();
    await press("work-edit-0");
    await beat();
    expect(document.activeElement?.getAttribute("data-testid")).toBe("work-form-name-input");
  });

  it("returns to draft Edit on cancellation or work Edit after saving removes the rewrite draft", async () => {
    await mount(<WorkSection entries={entries} version={3} />);
    await press("work-rewrite-open");
    await setInputValue(inputByTestId(container, "work-rewrite-instruction"), INSTRUCTION);
    await press("work-rewrite-run");
    await act(async () => pending[0]?.resolve({ ok: true, text: "Result: Built a payment API." }));
    await flush();
    await press("import-edit-rewrite-0");
    await press("work-form-cancel");
    await beat();
    expect(document.activeElement).toBe(byTestId("import-edit-rewrite-0"));

    await press("import-edit-rewrite-0");
    await press("work-form-submit");
    await act(async () => pending[1]?.resolve({ ok: true, version: 4 }));
    await flush();
    await beat();
    expect(container.querySelector("[data-testid='import-edit-rewrite-0']")).toBeNull();
    expect(document.activeElement).toBe(byTestId("work-edit-0"));
  });

  async function askForFact(): Promise<void> {
    await setInputValue(inputByTestId(container, "work-rewrite-instruction"), INSTRUCTION);
    await press("work-rewrite-run");
    await act(async () =>
      pending[0]?.resolve({
        ok: true,
        factNeeded: true,
        question: "How many cases did you handle?",
      }),
    );
    await flush();
  }

  it("spins only Add fact and focuses Request rewrite after the card leaves", async () => {
    await mount(
      <WorkRewritePanel entries={entries} version={3} onDraft={vi.fn()} onClose={vi.fn()} />,
    );
    await askForFact();
    await setInputValue(inputByTestId(container, "work-rewrite-fact-ask-input"), "3 items");
    const add = await press("work-rewrite-fact-ask-add");
    expect(add.getAttribute("aria-busy")).toBe("true");
    expect(add.hasAttribute("disabled")).toBe(false);
    expect(document.activeElement).toBe(add);
    const later = byTestId("work-rewrite-fact-ask-later");
    expect(later.hasAttribute("disabled")).toBe(true);
    expect(later.hasAttribute("aria-busy")).toBe(false);
    expect(pending[1]?.form._action).toBe("upsert-entry");
    await act(async () => pending[1]?.resolve({ ok: true, version: 4 }));
    await flush();
    await beat();
    expect(container.querySelector("[data-testid='work-rewrite-fact-ask']")).toBeNull();
    expect(document.activeElement).toBe(byTestId("work-rewrite-run"));
  });

  it("uses the same focus target on Later or the instruction field when empty", async () => {
    await mount(
      <WorkRewritePanel entries={entries} version={3} onDraft={vi.fn()} onClose={vi.fn()} />,
    );
    await askForFact();
    await press("work-rewrite-fact-ask-later");
    await beat();
    expect(document.activeElement).toBe(byTestId("work-rewrite-run"));

    await act(async () => byTestId("work-rewrite-run").click());
    await act(async () =>
      pending[1]?.resolve({
        ok: true,
        factNeeded: true,
        question: "How many cases did you handle?",
      }),
    );
    await flush();
    await setInputValue(inputByTestId(container, "work-rewrite-instruction"), "");
    await press("work-rewrite-fact-ask-later");
    await beat();
    expect(document.activeElement).toBe(byTestId("work-rewrite-instruction"));
  });
});
