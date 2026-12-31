// @vitest-environment jsdom
import type { Award } from "@matchwire/schema";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, data, RouterProvider } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import jaProfile from "../locales/ja/profile.json";
import { setInputValue } from "../testing/ime-interaction-test-utils";
import { AwardEntryForm } from "./profile-editor";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
let pending: Array<{ form: Record<string, unknown>; resolve: (value: unknown) => void }>;

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function mount(initial?: Award): Promise<void> {
  pending = [];
  const router = createMemoryRouter(
    [
      {
        path: "/profile",
        action: async ({ request }) => {
          const form = Object.fromEntries((await request.formData()).entries());
          return await new Promise((resolve) => pending.push({ form, resolve }));
        },
        element: <AwardEntryForm initial={initial} index={0} version={1} onClose={() => {}} />,
      },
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
  act(() => root.unmount());
  container.remove();
});

function selectOf(part: "year" | "month"): HTMLSelectElement {
  const select = container.querySelector<HTMLSelectElement>(
    `[data-testid='awards-form-date-${part}']`,
  );
  if (select === null) throw new Error(`award ${part} select not rendered`);
  return select;
}

async function select(part: "year" | "month", value: string): Promise<void> {
  const control = selectOf(part);
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(control, value);
    control.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function submit(): Promise<Record<string, unknown>> {
  const button = container.querySelector<HTMLButtonElement>("[data-testid='awards-form-submit']");
  if (button === null) throw new Error("award submit not rendered");
  await act(async () => button.click());
  await flush();
  const raw = pending[0]?.form.entry;
  if (typeof raw !== "string") throw new Error("award entry was not submitted");
  return JSON.parse(raw) as Record<string, unknown>;
}

describe("AwardEntryForm award year and month selectors", () => {
  it("labels each native select visibly and accessibly and disables month without a year", async () => {
    await mount();
    const group = container.querySelector<HTMLElement>("[data-testid='awards-form-date-group']");
    expect(group?.textContent).toContain(jaProfile.editor.field.awardDate);
    expect(group?.tagName).toBe("FIELDSET");
    expect(selectOf("year").tagName).toBe("SELECT");
    expect(selectOf("month").tagName).toBe("SELECT");
    expect(selectOf("year").getAttribute("aria-label")).toBe(jaProfile.editor.period.awardYearAria);
    expect(selectOf("month").getAttribute("aria-label")).toBe(
      jaProfile.editor.period.awardMonthAria,
    );
    expect(selectOf("month").disabled).toBe(true);
  });

  it.each([
    ["year only", [["year", "2024"]], "2024"],
    [
      "year and month",
      [
        ["year", "2024"],
        ["month", "7"],
      ],
      "2024-07",
    ],
    [
      "cleared month",
      [
        ["year", "2024"],
        ["month", "7"],
        ["month", ""],
      ],
      "2024",
    ],
    [
      "cleared year",
      [
        ["year", "2024"],
        ["month", "7"],
        ["year", ""],
      ],
      undefined,
    ],
  ] as const)(
    "maps %s to the contract's partial precision",
    async (_name, operations, expected) => {
      await mount();
      await setInputValue(
        container.querySelector<HTMLInputElement>("[data-testid='awards-form-title']")!,
        "MVP",
      );
      for (const [part, value] of operations) await select(part, value);
      const entry = await submit();
      if (expected === undefined) expect(entry).not.toHaveProperty("date");
      else expect(entry.date).toBe(expected);
    },
  );

  it("displays day-precision dates as year and month and preserves the raw value on unrelated edits", async () => {
    await mount({
      title: "MVP",
      awarder: "ACME",
      date: "2023-04-17",
      provenance: "provided",
    });
    expect(selectOf("year").value).toBe("2023");
    expect(selectOf("month").value).toBe("4");
    await setInputValue(
      container.querySelector<HTMLInputElement>("[data-testid='awards-form-awarder']")!,
      "Matchwire",
    );
    expect((await submit()).date).toBe("2023-04-17");
  });

  it.each([
    ["year", "2022", "2022-04"],
    ["month", "5", "2023-05"],
    ["month", "", "2023"],
  ] as const)(
    "regenerates an existing day-precision value only after explicitly changing %s",
    async (part, value, expected) => {
      await mount({ title: "MVP", date: "2023-04-17", provenance: "provided" });
      await select(part, value);
      expect((await submit()).date).toBe(expected);
    },
  );

  it("associates the group date error with both selects", async () => {
    await mount({ title: "MVP", date: "2023-04-17", provenance: "provided" });
    await submit();
    await act(async () =>
      pending[0]?.resolve(
        data(
          { fieldErrors: [{ path: "awards.0.date", message: "Check the date." }] },
          { status: 400 },
        ),
      ),
    );
    await flush();
    const describedBy = selectOf("year").getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(selectOf("month").getAttribute("aria-describedby")).toBe(describedBy);
    expect(selectOf("year").getAttribute("aria-invalid")).toBe("true");
    expect(container.querySelector(`#${describedBy}`)?.textContent).toBe("Check the date.");
  });
});
