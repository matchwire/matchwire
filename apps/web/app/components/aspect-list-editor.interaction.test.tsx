// @vitest-environment jsdom
import type { JobEvalAspect } from "@matchwire/schema";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, data, RouterProvider, useLoaderData } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { AspectListEditor } from "./aspect-list-editor";
import { pressImeEscape, waitPastSamePressWindow } from "./ui/overlay-escape.test-helper";
import { readBeforeOverlayOpenFocus } from "./ui/overlay-open-focus.test-helper";
import { Toaster } from "./ui/toast";
import { unpressable } from "../testing/unpressable";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let serverAspects: JobEvalAspect[] = [];
/** When set, the move action refuses with this sentence (the live region's negative arm). */
let refuseMove: string | null = null;
let refuseRemove: string | null = null;
/** When true, the remove action answers as a cut-off send (`TransportFailed`, D-248). */
let removeCutOff = false;
/** When set, every POST's answer waits on it — the in-flight face is read meanwhile. */
let actionGate: Promise<void> | null = null;
let actionBodies: Record<string, string>[] = [];
let actionOptionLists: string[][] = [];
let router: ReturnType<typeof createMemoryRouter>;
let container: HTMLElement;
let root: Root;

function Harness() {
  const aspects = useLoaderData() as JobEvalAspect[];
  return (
    <>
      <AspectListEditor
        stage="doc"
        aspects={aspects}
        empty="Add a screening criterion to show it in decisions and evaluations."
        placeholder="Does the resume show experience running distributed systems?"
        data-testid="doc-aspects"
      />
      <Toaster />
    </>
  );
}

function captureBodyFields(form: FormData, body: Record<string, string>) {
  for (const [name, value] of form.entries()) {
    // Options are captured as a LIST in actionOptionLists (a Record
    // would keep only the last repeated field).
    if (typeof value === "string" && name !== "option") body[name] = value;
  }
}

async function mount(): Promise<void> {
  router = createMemoryRouter(
    [
      {
        path: "/",
        Component: Harness,
        loader: () => serverAspects.map((aspect) => ({ ...aspect })),
        action: async ({ request }) => {
          const form = await request.formData();
          const body: Record<string, string> = {};
          captureBodyFields(form, body);
          actionBodies.push(body);
          actionOptionLists.push(
            form.getAll("option").filter((v): v is string => typeof v === "string"),
          );
          if (actionGate !== null) await actionGate;
          const label = (body.label ?? "").trim();
          const aspect: JobEvalAspect =
            body.type === "text"
              ? { type: "text", label, required: body.required === "true" }
              : {
                  type: body.type === "multi" ? "multi" : "choice",
                  label,
                  required: body.required === "true",
                  options: form.getAll("option").filter((v): v is string => typeof v === "string"),
                };
          if (body.intent === "evaluation-aspect-move") {
            if (refuseMove !== null) return data({ error: refuseMove }, { status: 400 });
            const [moved] = serverAspects.splice(Number(body.from), 1);
            if (moved !== undefined) serverAspects.splice(Number(body.to), 0, moved);
            return { ok: true, intent: body.intent, aspect: "" };
          }
          if (body.intent === "evaluation-aspect-remove") {
            if (refuseRemove !== null) return data({ error: refuseRemove }, { status: 400 });
            if (removeCutOff) return data({ transportFailed: true }, { status: 503 });
            serverAspects.splice(Number(body.index), 1);
            return { ok: true, intent: body.intent, aspect: label };
          }
          const duplicate = (excluding: number | null) =>
            serverAspects.some((row, at) => at !== excluding && row.label === label);
          if (body.intent === "evaluation-aspect-add") {
            if (duplicate(null)) {
              return data(
                {
                  error: jaTestInstance().t("jobs:settingsTab.evalForm.duplicate", {
                    aspect: label,
                  }),
                },
                { status: 400 },
              );
            }
            serverAspects.push(aspect);
            return { ok: true, intent: body.intent, aspect: label };
          }
          if (body.intent === "evaluation-aspect-restore") {
            if (duplicate(null)) {
              return data(
                {
                  error: jaTestInstance().t("jobs:settingsTab.evalForm.duplicate", {
                    aspect: label,
                  }),
                },
                { status: 400 },
              );
            }
            serverAspects.splice(Math.min(Number(body.index), serverAspects.length), 0, aspect);
            return { ok: true, intent: body.intent, aspect: label };
          }
          const index = Number(body.index);
          if (duplicate(index)) {
            return data(
              {
                error: jaTestInstance().t("jobs:settingsTab.evalForm.duplicate", { aspect: label }),
              },
              { status: 400 },
            );
          }
          serverAspects[index] = aspect;
          return { ok: true, intent: body.intent, aspect: label };
        },
      },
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
  serverAspects = [];
  refuseMove = null;
  refuseRemove = null;
  removeCutOff = false;
  actionGate = null;
  actionBodies = [];
  actionOptionLists = [];
});

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const byTestId = (testId: string): HTMLElement | null =>
  document.querySelector<HTMLElement>(`[data-testid='${testId}']`);

async function click(testId: string): Promise<void> {
  await act(async () => {
    byTestId(testId)?.click();
  });
  await flush();
}

async function setInput(testId: string, text: string): Promise<void> {
  const input = byTestId(testId) as HTMLInputElement;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function setType(value: "choice" | "multi" | "text"): Promise<void> {
  await act(async () => {
    const select = byTestId("doc-aspects-type") as HTMLSelectElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
    setter?.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

/** Dispatch a keydown with an explicit composition state (the IME guard's axis). */
async function keydown(target: HTMLElement, key: string, isComposing = false): Promise<void> {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, isComposing }));
  });
  await flush();
}

const rowLabels = (): string[] =>
  Array.from(document.querySelectorAll<HTMLElement>("[data-testid='doc-aspects-row']")).map(
    // The edit button's first line, first text node only — a required row's
    // span also carries the legend.
    (node) =>
      node.querySelector("[data-testid^='doc-aspects-edit-'] > span")?.childNodes[0]?.textContent ??
      "",
  );

const optionValues = (): string[] =>
  Array.from(document.querySelectorAll<HTMLInputElement>("[data-testid^='doc-aspects-option-']"))
    .filter((node) => /doc-aspects-option-\d+$/.test(node.dataset.testid ?? ""))
    .map((node) => node.value);

/** The standing reorder live region (D-210) and its current span. */
const live = (testId: string): HTMLElement => byTestId(`${testId}-live`) as HTMLElement;
const liveSpan = (testId: string): Element | null => live(testId).querySelector("span");

const toasts = (): string[] =>
  Array.from(container.querySelectorAll<HTMLElement>("[data-testid='toast']")).map(
    (node) => node.textContent ?? "",
  );

const TWO: JobEvalAspect[] = [
  {
    type: "choice",
    label: "Design rationale",
    required: true,
    options: ["Clear", "Needs support"],
  },
  { type: "text", label: "Interview feedback", required: false },
];

function expectSavePostsAdd() {
  expect(actionBodies).toEqual([
    {
      intent: "evaluation-aspect-add",
      stage: "doc",
      type: "choice",
      label: "Design rationale",
      required: "false",
    },
  ]);
  expect(actionOptionLists).toEqual([["Clear", "Needs support"]]);
  expect(rowLabels()).toEqual(["Design rationale"]);
}

describe("editing options on the edit card (AC3)", () => {
  it("commits on empty-line Enter or blur, rejects duplicates and more than five inline and ignores IME confirmation", async () => {
    await mount();
    await click("doc-aspects-add");
    const addInput = () => byTestId("doc-aspects-option-add") as HTMLInputElement;
    // Enter commits (the IME guard's negative arm below).
    await setInput("doc-aspects-option-add", "Clear");
    await keydown(addInput(), "Enter");
    expect(optionValues()).toEqual(["Clear"]);
    // An IME-composing Enter never commits.
    await setInput("doc-aspects-option-add", "Support");
    await keydown(addInput(), "Enter", true);
    expect(optionValues()).toEqual(["Clear"]);
    // Blur commits the same draft.
    await act(async () => {
      // React binds onBlur through the bubbling focusout.
      addInput().dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    await flush();
    expect(optionValues()).toEqual(["Clear", "Support"]);
    // A duplicate is refused inline with the sentence; the list stays.
    await setInput("doc-aspects-option-add", "Clear");
    await keydown(addInput(), "Enter");
    expect(optionValues()).toEqual(["Clear", "Support"]);
    expect(toasts().some((text) => text.includes("「Clear」は、もう選択肢にあります。"))).toBe(
      true,
    );
    // The sixth option is refused with the ceiling sentence.
    for (const name of ["Three", "Four", "Five"]) {
      await setInput("doc-aspects-option-add", name);
      await keydown(addInput(), "Enter");
    }
    expect(optionValues()).toHaveLength(5);
    await setInput("doc-aspects-option-add", "Six");
    await keydown(addInput(), "Enter");
    expect(optionValues()).toHaveLength(5);
    expect(toasts().some((text) => text.includes("選択肢は5つまでです。"))).toBe(true);
  });

  it("shows the same validation before posting, checking empty questions before too few options", async () => {
    await mount();
    await click("doc-aspects-add");
    await click("doc-aspects-save");
    expect(toasts().some((text) => text.includes("観点の問いを入れてください。"))).toBe(true);
    await setInput("doc-aspects-question", "Design rationale");
    await click("doc-aspects-save");
    expect(toasts().some((text) => text.includes("選択肢を2つ以上入れてください。"))).toBe(true);
    expect(actionBodies).toEqual([]);
    // With two options the save posts add — options in draft order, required off.
    await setInput("doc-aspects-option-add", "Clear");
    await keydown(byTestId("doc-aspects-option-add") as HTMLElement, "Enter");
    await setInput("doc-aspects-option-add", "Needs support");
    await keydown(byTestId("doc-aspects-option-add") as HTMLElement, "Enter");
    await click("doc-aspects-save");
    expectSavePostsAdd();
  });

  it("saves the required switch and omits options after switching to text", async () => {
    serverAspects = [...TWO];
    await mount();
    await click("doc-aspects-edit-0");
    expect(byTestId("doc-aspects-card")).not.toBeNull();
    // The switch speaks the shared legend's state (aria-checked from the definition).
    expect(byTestId("doc-aspects-required")?.getAttribute("aria-checked")).toBe("true");
    await click("doc-aspects-required");
    expect(byTestId("doc-aspects-required")?.getAttribute("aria-checked")).toBe("false");
    // Switching to text folds the options editor away; the draft keeps them.
    await setType("text");
    expect(byTestId("doc-aspects-options")).toBeNull();
    await setType("choice");
    expect(optionValues()).toEqual(["Clear", "Needs support"]);
    await setType("text");
    await click("doc-aspects-save");
    expect(actionBodies).toEqual([
      {
        intent: "evaluation-aspect-update",
        stage: "doc",
        index: "0",
        type: "text",
        label: "Design rationale",
        required: "false",
      },
    ]);
    // The contract's strict arm: a text aspect posts NO option key at all.
    expect(actionOptionLists).toEqual([[]]);
  });
});

describe("detecting duplicates by folded key", () => {
  it("rejects questions that differ only in case, character width or whitespace before POST", async () => {
    serverAspects = [
      {
        type: "choice",
        label: "Design reasoning",
        required: false,
        options: ["Clear", "Needs support"],
      },
    ];
    await mount();
    await click("doc-aspects-add");
    // A full-width space collapses to the sibling's single-space key
    // (normalizeForIdentity) — refused before options are even asked for.
    await setInput("doc-aspects-question", "Design　reasoning");
    await click("doc-aspects-save");
    expect(
      toasts().some((text) =>
        text.includes(
          jaTestInstance().t("jobs:settingsTab.evalForm.duplicate", {
            aspect: "Design　reasoning",
          }),
        ),
      ),
    ).toBe(true);
    expect(actionBodies).toEqual([]);
  });

  it("allows unchanged labels on existing duplicate rows by excluding their own key", async () => {
    serverAspects = [
      { type: "text", label: "Design reasoning", required: false },
      { type: "text", label: "Design　reasoning", required: false },
    ];
    await mount();
    await click("doc-aspects-edit-1");
    await flush();
    await click("doc-aspects-save");
    expect(actionBodies).toEqual([
      {
        intent: "evaluation-aspect-update",
        stage: "doc",
        index: "1",
        type: "text",
        label: "Design　reasoning",
        required: "false",
      },
    ]);
  });

  it("rejects options differing only in case or character width inline using folded keys", async () => {
    await mount();
    await click("doc-aspects-add");
    const addInput = () => byTestId("doc-aspects-option-add") as HTMLInputElement;
    await setInput("doc-aspects-option-add", "Ｐｌａｎ Ａ");
    await keydown(addInput(), "Enter");
    expect(optionValues()).toEqual(["Ｐｌａｎ Ａ"]);
    // NFKC + casefold: "plan a" is the stored "Ｐｌａｎ Ａ" respelled.
    await setInput("doc-aspects-option-add", "plan a");
    await keydown(addInput(), "Enter");
    expect(optionValues()).toEqual(["Ｐｌａｎ Ａ"]);
    expect(toasts().some((text) => text.includes("「plan a」は、もう選択肢にあります。"))).toBe(
      true,
    );
  });
});

describe("Escape handling in the edit card (AC8)", () => {
  it("closes on Escape except during IME composition", async () => {
    serverAspects = [...TWO];
    await mount();
    await click("doc-aspects-edit-0");
    const question = byTestId("doc-aspects-question") as HTMLElement;
    await keydown(question, "Escape", true);
    expect(byTestId("doc-aspects-card")).not.toBeNull();
    await keydown(question, "Escape");
    expect(byTestId("doc-aspects-card")).toBeNull();
    expect(actionBodies).toEqual([]);
  });

  it.each([
    ["Chrome", "chrome", 27],
    ["Safari", "safari", 27],
    ["Safari(229)", "safari", 229],
  ] as const)(
    "ignores the Escape sent after Japanese composition ends (%s sequence) and closes on the next Escape",
    async (_name, shape, code) => {
      serverAspects = [...TWO];
      await mount();
      await click("doc-aspects-edit-0");
      const question = byTestId("doc-aspects-question") as HTMLElement;
      act(() => question.focus());
      await pressImeEscape(shape, { code });
      await flush();
      expect(byTestId("doc-aspects-card")).not.toBeNull();
      await waitPastSamePressWindow();
      await keydown(question, "Escape");
      expect(byTestId("doc-aspects-card")).toBeNull();
      expect(actionBodies).toEqual([]);
    },
  );
});

describe("drag handles and keyboard reordering (AC6)", () => {
  it("maps arrow keys to move actions with two items and substitutes an equal-width spacer with one", async () => {
    serverAspects = [...TWO];
    await mount();
    expect(byTestId("doc-aspects-handle-0")).not.toBeNull();
    expect(byTestId("doc-aspects-handle-1")).not.toBeNull();
    await keydown(byTestId("doc-aspects-handle-0") as HTMLElement, "ArrowDown");
    expect(actionBodies).toEqual([
      { intent: "evaluation-aspect-move", stage: "doc", from: "0", to: "1" },
    ]);
    expect(rowLabels()).toEqual(["Interview feedback", "Design rationale"]);
    // The first row cannot move further up: no second POST.
    await keydown(byTestId("doc-aspects-handle-0") as HTMLElement, "ArrowUp");
    expect(actionBodies).toHaveLength(1);
    // One row: the handle leaves, its same-width seat stays (v15.11).
    serverAspects = [TWO[0] as JobEvalAspect];
    await act(async () => {
      await router.revalidate();
    });
    expect(byTestId("doc-aspects-handle-0")).toBeNull();
    const row = byTestId("doc-aspects-row") as HTMLElement;
    const spacer = row.querySelector("span[aria-hidden='true'].size-6.coarse-hit-target");
    expect(spacer).not.toBeNull();
    // The seat sits at the row's top like the handle's wrapper: a baseline-less
    // box in the baseline-aligned row would otherwise push the content down.
    expect(spacer?.classList.contains("self-start")).toBe(true);
  });
});

describe("drag handle bounds and reorder announcements (D-210)", () => {
  it("uses coarse-hit-target and size-6 inline-flex without w-2.5 or pt-0.5 for handles and aligns the new option spacer (AC1)", async () => {
    serverAspects = [...TWO];
    await mount();
    const handle = byTestId("doc-aspects-handle-0") as HTMLElement;
    for (const seat of [
      "coarse-hit-target",
      "size-6",
      "inline-flex",
      "items-center",
      "justify-center",
    ])
      expect(handle.classList.contains(seat), seat).toBe(true);
    expect(handle.classList.contains("w-2.5")).toBe(false);
    expect(handle.classList.contains("pt-0.5")).toBe(false);
    await click("doc-aspects-edit-0");
    const card = byTestId("doc-aspects-card") as HTMLElement;
    const optionHandles = Array.from(card.querySelectorAll<HTMLElement>("[data-drag-handle]"));
    expect(optionHandles).toHaveLength(2);
    for (const optionHandle of optionHandles) {
      expect(optionHandle.className).toBe(handle.className);
    }
    // The add row's spacer wears the same seat constant.
    const spacers = card.querySelectorAll("span[aria-hidden='true'].size-6.coarse-hit-target");
    expect(spacers).toHaveLength(1);
    expect(card.querySelector(".w-2\\.5")).toBeNull();
  });

  it("updates the persistent status span with the criterion and new position after arrow moves, remaining silent at boundaries (AC2)", async () => {
    serverAspects = [...TWO];
    await mount();
    const region = live("doc-aspects");
    expect(region.getAttribute("role")).toBe("status");
    expect(region.getAttribute("aria-live")).toBe("polite");
    expect(region.getAttribute("aria-atomic")).toBe("true");
    expect(region.classList.contains("sr-only")).toBe(true);
    expect(region.textContent).toBe("");
    const first = liveSpan("doc-aspects");
    await keydown(byTestId("doc-aspects-handle-0") as HTMLElement, "ArrowDown");
    expect(region.textContent).toBe("観点「Design rationale」を2番目に移動しました。");
    const second = liveSpan("doc-aspects");
    expect(second).not.toBe(first);
    await keydown(byTestId("doc-aspects-handle-1") as HTMLElement, "ArrowUp");
    expect(region.textContent).toBe("観点「Design rationale」を1番目に移動しました。");
    const third = liveSpan("doc-aspects");
    expect(third).not.toBe(second);
    expect(rowLabels()).toEqual(["Design rationale", "Interview feedback"]);
    // The top row's ArrowUp is an edge: no POST, no announcement, same span.
    await keydown(byTestId("doc-aspects-handle-0") as HTMLElement, "ArrowUp");
    expect(actionBodies).toHaveLength(2);
    expect(region.textContent).toBe("観点「Design rationale」を1番目に移動しました。");
    expect(liveSpan("doc-aspects")).toBe(third);
  });

  it("shows only an error toast on refusal and leaves the live region empty (AC3)", async () => {
    serverAspects = [...TWO];
    refuseMove = "Could not reorder the criteria.";
    await mount();
    await keydown(byTestId("doc-aspects-handle-0") as HTMLElement, "ArrowDown");
    expect(actionBodies).toHaveLength(1);
    expect(toasts().some((text) => text.includes("Could not reorder the criteria."))).toBe(true);
    expect(live("doc-aspects").textContent).toBe("");
    expect(rowLabels()).toEqual(["Design rationale", "Interview feedback"]);
  });

  it("swaps draft options on ArrowDown and announces the new position in the card live region (AC4)", async () => {
    await mount();
    await click("doc-aspects-add");
    const addInput = () => byTestId("doc-aspects-option-add") as HTMLInputElement;
    await setInput("doc-aspects-option-add", "Clear");
    await keydown(addInput(), "Enter");
    await setInput("doc-aspects-option-add", "Needs support");
    await keydown(addInput(), "Enter");
    expect(optionValues()).toEqual(["Clear", "Needs support"]);
    const region = live("doc-aspects-card");
    expect(region.getAttribute("role")).toBe("status");
    expect(region.getAttribute("aria-live")).toBe("polite");
    expect(region.classList.contains("sr-only")).toBe(true);
    expect(region.textContent).toBe("");
    const card = byTestId("doc-aspects-card") as HTMLElement;
    const [firstHandle] = Array.from(card.querySelectorAll<HTMLElement>("[data-drag-handle]"));
    await keydown(firstHandle as HTMLElement, "ArrowDown");
    expect(region.textContent).toBe("選択肢「Clear」を2番目に移動しました。");
    expect(optionValues()).toEqual(["Needs support", "Clear"]);
    // The list's own region stays silent: the card's move is draft-local.
    expect(live("doc-aspects").textContent).toBe("");
    expect(actionBodies).toEqual([]);
  });
});

describe("secondary text on tinted backgrounds (D-206)", () => {
  it("uses fg-muted on handles, required markers and text previews over ink-tint and fg on handle hover", async () => {
    serverAspects = [...TWO];
    await mount();
    const rows = Array.from(
      document.querySelectorAll<HTMLElement>("[data-testid='doc-aspects-row']"),
    );
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.className).toContain("hover:bg-ink-tint");
      expect(row.innerHTML).not.toContain("text-fg-faint");
    }
    const handle = byTestId("doc-aspects-handle-0") as HTMLElement;
    expect(handle.className).toContain("text-fg-muted");
    expect(handle.className).toContain("hover:text-fg ");
    expect(handle.className).not.toContain("hover:text-fg-muted");
    // The required legend beside the first (required) row's label, which sits in a span of its own.
    const legend = rows[0]?.querySelector(
      "[data-testid='doc-aspects-edit-0'] > span > span:not([data-testid])",
    );
    expect(legend?.textContent).toBe("必須");
    expect(legend?.className).toBe("font-normal text-fg-muted text-legend");
    // The free-text miniature under the second (text) row's label.
    const miniature = rows[1]?.querySelector("[data-testid='doc-aspects-edit-1'] .text-sub");
    expect(miniature?.className).toContain("text-fg-muted");
  });
});

describe("undoing deletion (AC7)", () => {
  it("shows the refusal toast without restoring a row when its destination is occupied", async () => {
    serverAspects = [...TWO];
    await mount();
    await click("doc-aspects-edit-0");
    await click("doc-aspects-delete");
    // Another writer takes the label while the toast is up.
    serverAspects.push({ type: "text", label: "Design rationale", required: false });
    await click("toast-action");
    expect(
      toasts().some((text) =>
        text.includes(
          jaTestInstance().t("jobs:settingsTab.evalForm.duplicate", { aspect: "Design rationale" }),
        ),
      ),
    ).toBe(true);
  });
});

describe("avoiding icon-only buttons (AC10)", () => {
  it("wraps row content in a rowEdit button beside the handle without giving the row a button role", async () => {
    serverAspects = [...TWO];
    await mount();
    const rows = document.querySelectorAll<HTMLElement>("[data-testid='doc-aspects-row']");
    expect(rows.length).toBe(2);
    for (const row of rows) {
      expect(row.getAttribute("role")).toBeNull();
      expect(row.getAttribute("tabindex")).toBeNull();
      expect(row.getAttribute("aria-label")).toBeNull();
    }
    const edit = byTestId("doc-aspects-edit-0") as HTMLButtonElement;
    expect(edit.tagName).toBe("BUTTON");
    expect(edit.getAttribute("type")).toBe("button");
    expect(edit.getAttribute("aria-label")).toBe("観点「Design rationale」を編集");
    expect(edit.textContent).toContain("Design rationale");
    const handle = byTestId("doc-aspects-handle-0") as HTMLElement;
    expect(handle.getAttribute("aria-label")).toBe(
      "観点「Design rationale」をドラッグか矢印キーで並べ替え",
    );
    // Siblings: the handle is not inside the edit button, and no interactive
    // element contains another (axe nested-interactive).
    expect(edit.contains(handle)).toBe(false);
    expect(handle.closest("[data-testid='doc-aspects-row']")).toBe(rows[0]);
    expect(edit.closest("[data-testid='doc-aspects-row']")).toBe(rows[0]);
    expect(edit.querySelector("button, a, [tabindex]")).toBeNull();
    // The edit button's own click opens the editor card for that row; the
    // handle's arrow keys still reorder (the sibling split changed nothing).
    await click("doc-aspects-edit-1");
    expect(byTestId("doc-aspects-card")).not.toBeNull();
    expect((byTestId("doc-aspects-question") as HTMLInputElement).value).toBe("Interview feedback");
    await click("doc-aspects-cancel");
    expect(byTestId("doc-aspects-card")).toBeNull();
    await keydown(byTestId("doc-aspects-handle-0") as HTMLElement, "ArrowDown");
    expect(rowLabels()).toEqual(["Interview feedback", "Design rationale"]);
  });

  it("labels every list and edit button with words except drag handles", async () => {
    serverAspects = [...TWO];
    await mount();
    await click("doc-aspects-edit-0");
    const editor = byTestId("doc-aspects") as HTMLElement;
    const buttons = Array.from(editor.querySelectorAll<HTMLButtonElement>("button"));
    expect(buttons.length).toBeGreaterThan(3);
    for (const button of buttons) {
      if (button.dataset.dragHandle !== undefined) {
        // The grab seat: not an action button (v15.8), and it still names
        // itself to the reader.
        expect(button.getAttribute("aria-label") ?? "").toContain("並べ替え");
        continue;
      }
      if (button.getAttribute("role") === "switch") {
        // The required Switch is a state control whose word sits beside it,
        // and it carries the same word itself.
        expect(button.getAttribute("aria-label")).toBe("必須");
        continue;
      }
      // Every other button speaks words, not a glyph (the ⠿ is the ONLY
      // permitted glyph seat — asserted by the branches above).
      const text = (button.textContent ?? "").trim();
      expect(text, `icon-only button: ${button.outerHTML.slice(0, 120)}`).not.toBe("");
      expect(text).not.toBe("⠿");
    }
  });
});

/** Hold every answer until `release()` — the in-flight face is read meanwhile. */
function holdAnswers(): () => Promise<void> {
  let open: () => void = () => {};
  actionGate = new Promise((resolve) => {
    open = resolve;
  });
  return async () => {
    actionGate = null;
    await act(async () => {
      open();
    });
    await flush();
  };
}

const busyCount = (): number => document.querySelectorAll("[aria-busy='true']").length;

/** The toasts raised after `mark` — the Toaster keeps earlier tests' toasts in its list. */
const toastsSince = (mark: number): string[] => toasts().slice(mark);

/** The pressed hand: `aria-busy="true"` with a Spinner, and disabled. */
function expectBusy(testId: string): void {
  const node = byTestId(testId) as HTMLButtonElement;
  expect(node, testId).not.toBeNull();
  expect(node.getAttribute("aria-busy"), testId).toBe("true");
  expect(unpressable(node), testId).toBe(true);
  expect(node.querySelector(".animate-spin"), testId).not.toBeNull();
}

/** A held hand or field: disabled, and not spinning. */
function expectHeld(testId: string): void {
  const node = byTestId(testId) as HTMLButtonElement | HTMLInputElement;
  expect(node, testId).not.toBeNull();
  expect(unpressable(node), testId).toBe(true);
  expect(node.getAttribute("aria-busy"), testId).toBeNull();
}

/** Back to idle: enabled, not spinning. */
function expectIdle(testId: string): void {
  const node = byTestId(testId) as HTMLButtonElement | HTMLInputElement;
  expect(node, testId).not.toBeNull();
  expect(unpressable(node), testId).toBe(false);
  expect(node.getAttribute("aria-busy"), testId).toBeNull();
}

const THREE: JobEvalAspect[] = [
  ...TWO,
  { type: "choice", label: "Shared values", required: false, options: ["Fits", "Does not fit"] },
];

describe("pending submissions (D-255)", () => {
  it("spins Save, disables cancellation and editing, prevents duplicate additions and restores controls on success (AC1)", async () => {
    await mount();
    await click("doc-aspects-add");
    await setInput("doc-aspects-question", "Design rationale");
    await setInput("doc-aspects-option-add", "Clear");
    await keydown(byTestId("doc-aspects-option-add") as HTMLElement, "Enter");
    await setInput("doc-aspects-option-add", "Needs support");
    await keydown(byTestId("doc-aspects-option-add") as HTMLElement, "Enter");
    const mark = toasts().length;
    const release = holdAnswers();
    await click("doc-aspects-save");
    expectBusy("doc-aspects-save");
    expectHeld("doc-aspects-cancel");
    for (const field of [
      "doc-aspects-question",
      "doc-aspects-type",
      "doc-aspects-required",
      "doc-aspects-option-0",
      "doc-aspects-option-1",
      "doc-aspects-option-add",
      "doc-aspects-option-remove-0",
    ])
      expectHeld(field);
    // The card's option ⠿ are held too (draft-local, nothing to spin).
    const card = byTestId("doc-aspects-card") as HTMLElement;
    for (const handle of card.querySelectorAll<HTMLButtonElement>("[data-drag-handle]")) {
      expect(unpressable(handle)).toBe(true);
      expect(handle.getAttribute("draggable")).toBeNull();
    }
    expect(busyCount()).toBe(1);
    // A second press does not fire: the button is disabled, one POST leaves.
    await click("doc-aspects-save");
    expect(actionBodies).toHaveLength(1);
    expect(actionBodies[0]?.intent).toBe("evaluation-aspect-add");
    expect(toastsSince(mark)).toEqual([]);
    await release();
    expect(byTestId("doc-aspects-card")).toBeNull();
    expect(toastsSince(mark).filter((text) => text.includes("を足しました。"))).toHaveLength(1);
    expect(busyCount()).toBe(0);
    expectIdle("doc-aspects-add");
    expectSavePostsAdd();
  });

  it("spins Save and disables deletion, other edits and dragging until the update completes (AC2)", async () => {
    serverAspects = [...TWO];
    await mount();
    await click("doc-aspects-edit-0");
    const mark = toasts().length;
    const release = holdAnswers();
    await click("doc-aspects-save");
    expectBusy("doc-aspects-save");
    expectHeld("doc-aspects-delete");
    expectHeld("doc-aspects-cancel");
    // Row 0 is the card itself; the other row's hands are held, its ⠿ keeps
    // the glyph and loses `draggable`.
    expectHeld("doc-aspects-edit-1");
    expectHeld("doc-aspects-handle-1");
    expect(byTestId("doc-aspects-handle-1")?.getAttribute("draggable")).toBeNull();
    expect(byTestId("doc-aspects-handle-1")?.textContent).toBe("⠿");
    // The card is open, so the add button is not drawn at all.
    expect(byTestId("doc-aspects-add")).toBeNull();
    expect(actionBodies).toHaveLength(1);
    expect(actionBodies[0]?.intent).toBe("evaluation-aspect-update");
    await release();
    expect(byTestId("doc-aspects-card")).toBeNull();
    expect(toastsSince(mark).filter((text) => text.includes("を直しました。"))).toHaveLength(1);
    expect(busyCount()).toBe(0);
    expectIdle("doc-aspects-add");
    expectIdle("doc-aspects-edit-0");
    expectIdle("doc-aspects-edit-1");
    for (const handle of ["doc-aspects-handle-0", "doc-aspects-handle-1"]) {
      expectIdle(handle);
      expect(byTestId(handle)?.getAttribute("draggable")).toBe("true");
    }
  });

  it("keeps the card open with Delete spinning and Save and Cancel disabled until success, then offers undo to restore (AC3)", async () => {
    serverAspects = [...TWO];
    await mount();
    await click("doc-aspects-edit-0");
    const release = holdAnswers();
    await click("doc-aspects-delete");
    expect(byTestId("doc-aspects-card")).not.toBeNull();
    expectBusy("doc-aspects-delete");
    expectHeld("doc-aspects-save");
    expectHeld("doc-aspects-cancel");
    expect(busyCount()).toBe(1);
    expect(actionBodies).toEqual([
      {
        intent: "evaluation-aspect-remove",
        stage: "doc",
        index: "0",
        label: "Design rationale",
      },
    ]);
    // Esc is the card's Cancel: held with it.
    await keydown(byTestId("doc-aspects-question") as HTMLElement, "Escape");
    expect(byTestId("doc-aspects-card")).not.toBeNull();
    await release();
    expect(byTestId("doc-aspects-card")).toBeNull();
    expect(rowLabels()).toEqual(["Interview feedback"]);
    expect(toasts().some((text) => text.includes("観点「Design rationale」を削除しました。"))).toBe(
      true,
    );
    expect(busyCount()).toBe(0);
    await click("toast-action");
    expect(actionBodies.at(-1)).toEqual({
      intent: "evaluation-aspect-restore",
      stage: "doc",
      index: "0",
      type: "choice",
      label: "Design rationale",
      required: "true",
    });
    expect(actionOptionLists.at(-1)).toEqual(["Clear", "Needs support"]);
    expect(rowLabels()).toEqual(["Design rationale", "Interview feedback"]);
  });

  it("keeps the draft and allows retry with one toast on refusal and none on network failure (AC4)", async () => {
    serverAspects = [...TWO];
    refuseRemove = "Could not delete the criterion.";
    await mount();
    await click("doc-aspects-edit-0");
    await setInput("doc-aspects-question", "Revised design rationale");
    let mark = toasts().length;
    await click("doc-aspects-delete");
    expect(byTestId("doc-aspects-card")).not.toBeNull();
    expect(toastsSince(mark)).toEqual(["Could not delete the criterion.閉じる"]);
    expectIdle("doc-aspects-delete");
    expect(busyCount()).toBe(0);
    // A cut-off send: no toast claims a deletion, the draft survives, the
    // same button is the retry.
    refuseRemove = null;
    removeCutOff = true;
    mark = toasts().length;
    await click("doc-aspects-delete");
    expect(byTestId("doc-aspects-card")).not.toBeNull();
    expect((byTestId("doc-aspects-question") as HTMLInputElement).value).toBe(
      "Revised design rationale",
    );
    expect(toastsSince(mark)).toEqual([]);
    expect(busyCount()).toBe(0);
    expectIdle("doc-aspects-delete");
    // Row 0 is still the open card; the server kept both aspects.
    expect(rowLabels()).toEqual(["Interview feedback"]);
    expect(serverAspects).toHaveLength(2);
    expect(actionBodies).toHaveLength(2);
    removeCutOff = false;
    await click("doc-aspects-delete");
    expect(byTestId("doc-aspects-card")).toBeNull();
    expect(rowLabels()).toEqual(["Interview feedback"]);
  });

  it("spins only the moving handle on ArrowDown, blocks other changes and restores focus after announcing the move (AC5)", async () => {
    serverAspects = [...TWO];
    await mount();
    const release = holdAnswers();
    await keydown(byTestId("doc-aspects-handle-0") as HTMLElement, "ArrowDown");
    const moving = byTestId("doc-aspects-handle-0") as HTMLButtonElement;
    expectBusy("doc-aspects-handle-0");
    expect(moving.textContent).not.toContain("⠿");
    expect(moving.getAttribute("aria-label")).toBe(
      "観点「Design rationale」をドラッグか矢印キーで並べ替え",
    );
    expect(moving.querySelector(".animate-spin")?.getAttribute("aria-hidden")).toBe("true");
    expect(moving.parentElement?.classList.contains("opacity-100")).toBe(true);
    // The seat itself is unchanged: same box classes, same accessible name.
    for (const seat of ["coarse-hit-target", "size-6", "inline-flex"])
      expect(moving.classList.contains(seat), seat).toBe(true);
    expectHeld("doc-aspects-handle-1");
    expect(byTestId("doc-aspects-handle-1")?.textContent).toBe("⠿");
    expect(byTestId("doc-aspects-handle-1")?.parentElement?.classList.contains("opacity-100")).toBe(
      false,
    );
    expectHeld("doc-aspects-edit-0");
    expectHeld("doc-aspects-edit-1");
    expectHeld("doc-aspects-add");
    expect(busyCount()).toBe(1);
    // A second arrow while the move travels sends nothing.
    await keydown(byTestId("doc-aspects-handle-0") as HTMLElement, "ArrowDown");
    expect(actionBodies).toHaveLength(1);
    await release();
    expect(live("doc-aspects").textContent).toBe("観点「Design rationale」を2番目に移動しました。");
    expect(rowLabels()).toEqual(["Interview feedback", "Design rationale"]);
    expect(document.activeElement).toBe(byTestId("doc-aspects-handle-1"));
    expect(busyCount()).toBe(0);
    expect(byTestId("doc-aspects-handle-0")?.textContent).toBe("⠿");
    expectIdle("doc-aspects-handle-0");
    expectIdle("doc-aspects-handle-1");
    expectIdle("doc-aspects-edit-0");
    expectIdle("doc-aspects-add");
  });

  it("spins the dragged handle but not the drop target and announces the same result as a keyboard move (AC6)", async () => {
    serverAspects = [...TWO];
    await mount();
    const handle = byTestId("doc-aspects-handle-0") as HTMLElement;
    const rows = document.querySelectorAll<HTMLElement>("[data-testid='doc-aspects-row']");
    const target = rows[1] as HTMLElement;
    target.getBoundingClientRect = () => ({ top: 100, height: 40 }) as DOMRect;
    const dataTransfer = { effectAllowed: "", setDragImage: () => {} } as unknown as DataTransfer;
    const dragEvent = (type: string, clientY: number): Event => {
      const event = new Event(type, { bubbles: true, cancelable: true }) as Event & {
        dataTransfer: DataTransfer;
        clientY: number;
      };
      event.dataTransfer = dataTransfer;
      event.clientY = clientY;
      return event;
    };
    const release = holdAnswers();
    await act(async () => {
      handle.dispatchEvent(dragEvent("dragstart", 0));
      target.dispatchEvent(dragEvent("dragover", 130));
      target.dispatchEvent(dragEvent("drop", 130));
    });
    await flush();
    expect(actionBodies).toEqual([
      { intent: "evaluation-aspect-move", stage: "doc", from: "0", to: "1" },
    ]);
    expectBusy("doc-aspects-handle-0");
    expectHeld("doc-aspects-handle-1");
    expect(busyCount()).toBe(1);
    await release();
    expect(rowLabels()).toEqual(["Interview feedback", "Design rationale"]);
    // The drop speaks the same sentence as the arrow keys (D-210).
    expect(live("doc-aspects").textContent).toBe("観点「Design rationale」を2番目に移動しました。");
    expect(busyCount()).toBe(0);
  });

  it("disables adding, editing and dragging without a spinner until undo restores the row (AC7)", async () => {
    serverAspects = [...THREE];
    await mount();
    await click("doc-aspects-edit-0");
    await click("doc-aspects-delete");
    expect(rowLabels()).toEqual(["Interview feedback", "Shared values"]);
    const release = holdAnswers();
    // The newest undo toast is this test's (the Toaster keeps earlier ones).
    const undo = Array.from(document.querySelectorAll<HTMLElement>("[data-testid='toast-action']"));
    await act(async () => {
      undo.at(-1)?.click();
    });
    await flush();
    expect(actionBodies.at(-1)?.intent).toBe("evaluation-aspect-restore");
    expect(busyCount()).toBe(0);
    expectHeld("doc-aspects-add");
    expectHeld("doc-aspects-edit-0");
    expectHeld("doc-aspects-edit-1");
    expectHeld("doc-aspects-handle-0");
    expectHeld("doc-aspects-handle-1");
    await release();
    expect(rowLabels()).toEqual(["Design rationale", "Interview feedback", "Shared values"]);
    expect(busyCount()).toBe(0);
    expectIdle("doc-aspects-add");
    expectIdle("doc-aspects-edit-0");
    expectIdle("doc-aspects-handle-0");
  });

  it("spins only the moved handle after releasing a pending update without reusing stale keys (AC8)", async () => {
    serverAspects = [...TWO];
    await mount();
    await click("doc-aspects-edit-0");
    let release = holdAnswers();
    await click("doc-aspects-save");
    expectBusy("doc-aspects-save");
    await release();
    expect(busyCount()).toBe(0);
    release = holdAnswers();
    await keydown(byTestId("doc-aspects-handle-0") as HTMLElement, "ArrowDown");
    const spinning = Array.from(document.querySelectorAll<HTMLElement>("[aria-busy='true']"));
    expect(spinning.map((node) => node.dataset.testid)).toEqual(["doc-aspects-handle-0"]);
    await release();
    expect(busyCount()).toBe(0);
  });
});

/** One opening beat (`OVERLAY_OPEN_FOCUS_DELAY`) and the task after it. */
async function beat(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** A press as the keyboard makes it: the hand holds the focus when it is pressed. */
async function press(testId: string): Promise<void> {
  const hand = byTestId(testId) as HTMLElement;
  hand.focus();
  await act(async () => hand.click());
}

describe("initial card focus and return to the opener", () => {
  it("focuses the question after opening and returns to the add or edit trigger on cancel, Escape or save", async () => {
    serverAspects = [];
    await mount();
    await readBeforeOverlayOpenFocus(
      () => press("doc-aspects-add"),
      () => expect(document.activeElement).toBe(document.body),
    );
    await beat();
    expect(document.activeElement).toBe(byTestId("doc-aspects-question"));
    await click("doc-aspects-cancel");
    await beat();
    expect(document.activeElement).toBe(byTestId("doc-aspects-add"));

    await press("doc-aspects-add");
    await beat();
    await setInput("doc-aspects-question", "Interview feedback");
    await setType("text");
    await click("doc-aspects-save");
    await flush();
    await beat();
    expect(rowLabels()).toEqual(["Interview feedback"]);
    expect(document.activeElement).toBe(byTestId("doc-aspects-add"));

    await press("doc-aspects-edit-0");
    await beat();
    expect(document.activeElement).toBe(byTestId("doc-aspects-question"));
    await keydown(byTestId("doc-aspects-question") as HTMLElement, "Escape");
    await beat();
    expect(document.activeElement).toBe(byTestId("doc-aspects-edit-0"));

    await press("doc-aspects-edit-0");
    await beat();
    await setInput("doc-aspects-question", "Interview feedback (revised)");
    await click("doc-aspects-save");
    await flush();
    await beat();
    expect(rowLabels()).toEqual(["Interview feedback (revised)"]);
    expect(document.activeElement).toBe(byTestId("doc-aspects-edit-0"));
  });

  it("focuses Add criterion after deletion instead of editing the next row at that index", async () => {
    serverAspects = [...TWO];
    await mount();
    await press("doc-aspects-edit-0");
    await beat();
    await click("doc-aspects-delete");
    await flush();
    await beat();
    expect(rowLabels()).toEqual(["Interview feedback"]);
    expect(byTestId("doc-aspects-edit-0")).not.toBeNull();
    expect(document.activeElement).toBe(byTestId("doc-aspects-add"));
  });
});

/** A key event as the document's capture listeners and the element under the focus hear it. */
function pressKey(type: "keydown" | "keyup", key: string, repeat = false): KeyboardEvent {
  const event = new KeyboardEvent(type, { key, repeat, bubbles: true, cancelable: true });
  (document.activeElement ?? document.body).dispatchEvent(event);
  return event;
}

/**
 * A Delete press as a key makes it (the hand holds the focus, the click counts
 * no pointer press: `detail` 0), or as a pointer makes it (`detail` 1).
 */
async function pressRemove(at: number, { focused = true, pointer = false } = {}): Promise<void> {
  const hand = byTestId(`doc-aspects-option-remove-${at}`) as HTMLElement;
  if (focused) hand.focus();
  await act(async () => {
    hand.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true, detail: pointer ? 1 : 0 }),
    );
  });
}

async function openCardWith(options: string[]): Promise<void> {
  await mount();
  await press("doc-aspects-add");
  await beat();
  for (const option of options) {
    await setInput("doc-aspects-option-add", option);
    await keydown(byTestId("doc-aspects-option-add") as HTMLElement, "Enter");
  }
  expect(optionValues()).toEqual(options);
}

const optionRows = (): HTMLElement[] =>
  Array.from(document.querySelectorAll<HTMLElement>("[data-testid='doc-aspects-option-row']"));

/** The option row that holds the focus, read as the value its field shows; anything else fails. */
function focusedOptionRow(): { at: number; value: string } {
  const active = document.activeElement as HTMLElement;
  const at = optionRows().indexOf(active);
  expect(at, `focus is on ${active.tagName} ${active.dataset.testid ?? ""}`).toBeGreaterThanOrEqual(
    0,
  );
  // A seat, not a hand: no key the person still holds can press anything there.
  expect(active.tagName).toBe("DIV");
  expect(active.getAttribute("role")).toBe("group");
  expect(active.getAttribute("aria-label")).toBe(`選択肢${at + 1}`);
  expect(active.getAttribute("tabindex")).toBe("-1");
  expect(active.className.split(" ")).toContain("outline-none");
  return { at, value: (active.querySelector("input") as HTMLInputElement).value };
}

afterEach(() => {
  vi.restoreAllMocks();
  // End a hold a case left standing: a fresh press of the key releases it.
  pressKey("keydown", "Enter");
});

describe("removing one option and focusing its neighbor (D-422)", () => {
  it("focuses the next row or the previous one when deleting the last item, preserves order and tabs to the handle", async () => {
    await openCardWith(["Alpha", "Beta", "Gamma"]);
    await pressRemove(0);
    expect(optionValues()).toEqual(["Beta", "Gamma"]);
    expect(focusedOptionRow()).toEqual({ at: 0, value: "Beta" });
    // The first tabbable thing inside the seat is the row's own ⠿.
    expect((document.activeElement as HTMLElement).querySelector("button")).toBe(
      (document.activeElement as HTMLElement).querySelector("[data-drag-handle]"),
    );
    await act(async () => root.unmount());
    container.remove();

    await openCardWith(["Alpha", "Beta", "Gamma"]);
    await pressRemove(1);
    expect(optionValues()).toEqual(["Alpha", "Gamma"]);
    expect(focusedOptionRow()).toEqual({ at: 1, value: "Gamma" });
    await act(async () => root.unmount());
    container.remove();

    await openCardWith(["Alpha", "Beta", "Gamma"]);
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    await pressRemove(2);
    expect(optionValues()).toEqual(["Alpha", "Beta"]);
    expect(focusedOptionRow()).toEqual({ at: 1, value: "Beta" });
    // The test's own focus on the hand, then the one landing: the page is not scrolled to it.
    expect(focus).toHaveBeenCalledTimes(2);
    expect(focus.mock.calls.at(-1)).toEqual([{ preventScroll: true }]);
  });

  it("ignores held Enter in the newly focused row to prevent a second deletion", async () => {
    await openCardWith(["Alpha", "Beta", "Gamma"]);
    await pressRemove(0);
    // The repeats arrive where the focus now is: the seat, which presses nothing.
    for (let repeat = 0; repeat < 3; repeat += 1) {
      await act(async () => {
        pressKey("keydown", "Enter", true);
      });
    }
    pressKey("keyup", "Enter");
    expect(optionValues()).toEqual(["Beta", "Gamma"]);
    expect(focusedOptionRow()).toEqual({ at: 0, value: "Beta" });
  });

  it("focuses the add field after removing the last option and ignores Enter until keyup", async () => {
    await openCardWith(["Alpha"]);
    // A draft waits in the field: an Enter that reaches its hand would add it.
    await setInput("doc-aspects-option-add", "Delta");
    await pressRemove(0);
    expect(optionValues()).toEqual([]);
    const field = byTestId("doc-aspects-option-add") as HTMLInputElement;
    expect(document.activeElement).toBe(field);

    let repeated: KeyboardEvent | undefined;
    await act(async () => {
      repeated = pressKey("keydown", "Enter", true);
    });
    expect(repeated?.defaultPrevented).toBe(true);
    expect(optionValues()).toEqual([]);

    pressKey("keyup", "Enter");
    await act(async () => {
      pressKey("keydown", "Enter");
    });
    expect(optionValues()).toEqual(["Delta"]);
  });

  it("removes the row without calling focus() for pointer or unfocused activation", async () => {
    await openCardWith(["Alpha", "Beta", "Gamma"]);
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    await pressRemove(0, { focused: false });
    expect(optionValues()).toEqual(["Beta", "Gamma"]);
    expect(focus).not.toHaveBeenCalled();

    byTestId("doc-aspects-option-remove-0")?.focus();
    focus.mockClear();
    await pressRemove(0, { focused: false, pointer: true });
    expect(optionValues()).toEqual(["Gamma"]);
    await pressRemove(0, { focused: false, pointer: true });
    expect(optionValues()).toEqual([]);
    expect(focus).not.toHaveBeenCalled();
  });

  it("preserves unsaved text across deletion and reordering of other rows", async () => {
    await openCardWith(["Alpha", "Beta", "Gamma"]);
    await setInput("doc-aspects-option-1", "Beta revised");
    await pressRemove(0);
    expect(optionValues()).toEqual(["Beta revised", "Gamma"]);
    const [firstHandle] = Array.from(document.querySelectorAll<HTMLElement>("[data-drag-handle]"));
    firstHandle?.focus();
    await keydown(firstHandle as HTMLElement, "ArrowDown");
    expect(optionValues()).toEqual(["Gamma", "Beta revised"]);
  });
});

describe("keeping the option handle with its row", () => {
  it("moves the first row to third with two ArrowDown presses, retaining handle focus and announcing the second move", async () => {
    await openCardWith(["Alpha", "Beta", "Gamma"]);
    const card = byTestId("doc-aspects-card") as HTMLElement;
    const [firstHandle] = Array.from(card.querySelectorAll<HTMLElement>("[data-drag-handle]"));
    firstHandle?.focus();
    // Each press goes where the focus is now, as a person's next key does.
    await keydown(document.activeElement as HTMLElement, "ArrowDown");
    await keydown(document.activeElement as HTMLElement, "ArrowDown");
    expect(optionValues()).toEqual(["Beta", "Gamma", "Alpha"]);
    const handles = Array.from(card.querySelectorAll<HTMLElement>("[data-drag-handle]"));
    expect(document.activeElement).toBe(handles[2]);
    expect(live("doc-aspects-card").textContent).toBe("選択肢「Alpha」を3番目に移動しました。");

    await keydown(document.activeElement as HTMLElement, "ArrowUp");
    await keydown(document.activeElement as HTMLElement, "ArrowUp");
    expect(optionValues()).toEqual(["Alpha", "Beta", "Gamma"]);
    expect(document.activeElement).toBe(card.querySelector("[data-drag-handle]"));
    expect(live("doc-aspects-card").textContent).toBe("選択肢「Alpha」を1番目に移動しました。");
  });
});
