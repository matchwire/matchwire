// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { useRedraft } from "./match-note-box";
import { useRewriteField } from "./rewrite-parts";
import { Toaster } from "./ui/toast";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
let pending: Array<{ resolve: (value: unknown) => void }>;

function Probe() {
  const [value, setValue] = useState("Original");
  const [question, setQuestion] = useState("");
  const control = useRewriteField({
    field: "basics.summary",
    value,
    onReplace: setValue,
    action: "/profile",
    onFactNeeded: setQuestion,
  });
  return (
    <div>
      <span data-testid="value">{value}</span>
      <span data-testid="question">{question}</span>
      <button type="button" data-testid="beautify" onClick={control.beautify}>
        Rewrite
      </button>
      <button type="button" data-testid="instructed" onClick={() => control.instructed("Briefly")}>
        Instructions
      </button>
    </div>
  );
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function click(testId: string): void {
  container.querySelector<HTMLButtonElement>(`[data-testid='${testId}']`)?.click();
}

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

it("coalesces same-tick clicks and rearms after success, error or fact_needed", async () => {
  pending = [];
  const router = createMemoryRouter(
    [
      {
        path: "/profile",
        action: async () => await new Promise((resolve) => pending.push({ resolve })),
        HydrateFallback: () => null,
        element: <Probe />,
      },
    ],
    { initialEntries: ["/profile"] },
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <RouterProvider router={router} />
      </I18nextProvider>,
    ),
  );
  await flush();

  await act(async () => {
    click("beautify");
    click("beautify");
  });
  expect(pending).toHaveLength(1);
  await act(async () => pending[0]?.resolve({ ok: true, text: "Revised text" }));
  await flush();
  expect(container.querySelector("[data-testid='value']")?.textContent).toBe("Revised text");

  await act(async () => {
    click("beautify");
    click("beautify");
  });
  expect(pending).toHaveLength(2);
  await act(async () => pending[1]?.resolve({ error: "Failure" }));
  await flush();
  expect(container.querySelector("[data-testid='value']")?.textContent).toBe("Revised text");

  await act(async () => {
    click("instructed");
    click("instructed");
  });
  expect(pending).toHaveLength(3);
  await act(async () =>
    pending[2]?.resolve({ ok: true, factNeeded: true, question: "Any figures?" }),
  );
  await flush();
  expect(container.querySelector("[data-testid='question']")?.textContent).toBe("Any figures?");
});

/** The “Make a draft” hook on a box, as the chat's reply box mounts it. */
function RedraftProbe() {
  const [value, setValue] = useState("Original text");
  const control = useRedraft({
    fields: {},
    value,
    setValue,
    action: "/conversations/x",
    toasts: { redrafted: "Draft ready.", empty: "Could not create a draft." },
  });
  return (
    <div>
      <span data-testid="value">{value}</span>
      <button type="button" data-testid="redraft" onClick={control.run}>
        Draft
      </button>
    </div>
  );
}

it("useRedraft shows an error toast without changing the text for transportFailed: true", async () => {
  pending = [];
  const router = createMemoryRouter(
    [
      {
        path: "/conversations/x",
        action: async () => await new Promise((resolve) => pending.push({ resolve })),
        HydrateFallback: () => null,
        element: <RedraftProbe />,
      },
    ],
    { initialEntries: ["/conversations/x"] },
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <RouterProvider router={router} />
        <Toaster />
      </I18nextProvider>,
    ),
  );
  await flush();

  await act(async () => click("redraft"));
  expect(pending).toHaveLength(1);
  await act(async () => pending[0]?.resolve({ transportFailed: true }));
  await flush();
  expect(container.querySelector("[data-testid='value']")?.textContent).toBe("Original text");
  // The store is module-level: the sibling test's toasts are still in it, so
  // count only this failure's sentence.
  expect(
    Array.from(container.querySelectorAll("[data-testid='toast']")).filter(
      (node) =>
        node.textContent?.includes("送れませんでした。通信を確認して、もう一度お試しください。") ===
        true,
    ),
  ).toHaveLength(1);
  // Drain the module-level toast store so nothing leaks into a sibling test.
  for (const close of Array.from(
    container.querySelectorAll<HTMLElement>("[data-testid='toast'] > button"),
  )) {
    await act(async () => close.click());
  }
});
