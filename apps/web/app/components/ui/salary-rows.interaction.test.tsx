// @vitest-environment jsdom
import type { DesiredSalaryRow } from "@matchwire/schema";
import { act, useState } from "react";
import { createRoot, hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, it } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { setInputValue } from "../../testing/ime-interaction-test-utils";
import { SalaryRows } from "./salary-rows";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

/** Controlled harness: emits round-trip into `value` like a real consumer. */
function Harness({
  initial,
  onEmit,
  locations = ["JP"],
}: {
  initial: DesiredSalaryRow[];
  onEmit: (next: DesiredSalaryRow[]) => void;
  locations?: string[];
}) {
  const [rows, setRows] = useState<DesiredSalaryRow[]>(initial);
  return (
    <I18nextProvider i18n={jaTestInstance()}>
      <SalaryRows
        value={rows}
        onChange={(next) => {
          setRows(next);
          onEmit(next);
        }}
        locations={locations}
      />
    </I18nextProvider>
  );
}

async function mountHarness(
  initial: DesiredSalaryRow[],
  onEmit: (next: DesiredSalaryRow[]) => void,
): Promise<void> {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<Harness initial={initial} onEmit={onEmit} />);
  });
}

async function typeInto(input: HTMLInputElement, text: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  if (setter === undefined) throw new Error("no value setter");
  await setInputValue(input, text);
}

function minInput(): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>('[data-testid="salary-rows-min-JPY"]');
  if (input === null) throw new Error("min input not rendered");
  return input;
}

it("keeps both lower bounds typed before the page's code has loaded", async () => {
  const emits: DesiredSalaryRow[][] = [];
  const page = (
    <Harness initial={[]} onEmit={(next) => emits.push(next)} locations={["JP", "US"]} />
  );
  container = document.createElement("div");
  document.body.append(container);
  container.innerHTML = renderToString(page);
  const [yen, dollars] = container.querySelectorAll("input");
  if (yen === undefined || dollars === undefined) throw new Error("two rows not rendered");
  yen.value = "5000000";
  dollars.value = "90000";
  await act(async () => {
    root = hydrateRoot(container, page);
  });
  expect(emits.at(-1)).toEqual([
    { currency: "JPY", min: 5_000_000, unit: "YEAR" },
    { currency: "USD", min: 90_000, unit: "YEAR" },
  ]);
  expect([yen.value, dollars.value]).toEqual(["5000000", "90000"]);
});

it("does not bring back a currency that the caller removed", async () => {
  const yen: DesiredSalaryRow = { currency: "JPY", min: 5_000_000, unit: "YEAR" };
  const dollars: DesiredSalaryRow = { currency: "USD", min: 90_000, unit: "YEAR" };
  const emits: DesiredSalaryRow[][] = [];
  const page = (value: DesiredSalaryRow[], locations: string[]) => (
    <I18nextProvider i18n={jaTestInstance()}>
      <SalaryRows value={value} onChange={(next) => emits.push(next)} locations={locations} />
    </I18nextProvider>
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(page([yen, dollars], ["JP", "US"])));
  await act(async () => root.render(page([yen], ["JP"])));
  await typeInto(minInput(), "6000000");
  expect(emits.at(-1)).toEqual([{ currency: "JPY", min: 6_000_000, unit: "YEAR" }]);
});

// A browser that put an old amount back on Back would save it over a newer one.
it("asks the browser not to put an old amount back", async () => {
  await mountHarness([], () => {});
  expect(minInput().getAttribute("autocomplete")).toBe("off");
});

it("emits an aligned value, creates a row and hides the unset note", async () => {
  const emits: DesiredSalaryRow[][] = [];
  await mountHarness([], (next) => emits.push(next));
  await typeInto(minInput(), "5000000");
  expect(emits).toEqual([[{ currency: "JPY", min: 5_000_000, unit: "YEAR" }]]);
  expect(container.querySelector('[data-testid="salary-rows-note-JPY"]')).toBeNull();
  expect(container.querySelector('[data-testid="salary-rows-step-invalid-JPY"]')).toBeNull();
});

it("rejects off-step text and shows the step requirement until corrected", async () => {
  const emits: DesiredSalaryRow[][] = [];
  await mountHarness([], (next) => emits.push(next));
  // 5,050,000 is off the JPY 100,000 grid.
  await typeInto(minInput(), "5050000");
  expect(emits).toEqual([]);
  const reason = container.querySelector('[data-testid="salary-rows-step-invalid-JPY"]');
  expect(reason?.textContent).toBe("10万円単位で入力してください。");
  expect(minInput().getAttribute("aria-invalid")).toBe("true");
  // Correcting onto the grid emits and clears the reason.
  await typeInto(minInput(), "5100000");
  expect(emits).toEqual([[{ currency: "JPY", min: 5_100_000, unit: "YEAR" }]]);
  expect(container.querySelector('[data-testid="salary-rows-step-invalid-JPY"]')).toBeNull();
});

it("preserves invalid text and explains the step 1 integer requirement for an unsupported currency (KWD)", async () => {
  const emits: DesiredSalaryRow[][] = [];
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <SalaryRows
          value={[{ currency: "KWD", min: 20_000, unit: "YEAR" }]}
          onChange={(next) => emits.push(next)}
          locations={[]}
        />
      </I18nextProvider>,
    );
  });
  const input = container.querySelector<HTMLInputElement>('[data-testid="salary-rows-min-KWD"]');
  if (input === null) throw new Error("KWD min input not rendered");
  await typeInto(input, "1.5");
  expect(emits).toEqual([]);
  const reason = container.querySelector('[data-testid="salary-rows-step-invalid-KWD"]');
  expect(reason).not.toBeNull();
  expect(input.getAttribute("aria-invalid")).toBe("true");
});

it("removes the row and restores the unset note when an empty input is committed", async () => {
  const emits: DesiredSalaryRow[][] = [];
  await mountHarness([{ currency: "JPY", min: 5_000_000, unit: "YEAR" }], (next) =>
    emits.push(next),
  );
  await typeInto(minInput(), "");
  expect(emits).toEqual([[]]);
  expect(container.querySelector('[data-testid="salary-rows-note-JPY"]')).not.toBeNull();
});

it("switches from compact mode to two rows with currency codes when a suggested currency is added", async () => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <SalaryRows
          value={[]}
          onChange={() => {}}
          locations={["JP"]}
          suggestions={[{ currency: "EUR", count: 3 }]}
        />
      </I18nextProvider>,
    );
  });

  // Collapsed: the derived JPY row stands without a currency header, and the
  // suggestion row is visible in this mode too.
  expect(container.querySelector('[data-testid="salary-rows-row-JPY"]')).not.toBeNull();
  expect(container.querySelector("strong")).toBeNull();
  const add = container.querySelector('[data-testid="salary-rows-add-EUR"]');
  if (add === null) throw new Error("suggestion add button not rendered");

  await act(async () => {
    add.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });

  // Two rows: both now carry the per-currency header (nothing was stored —
  // the pending row is unset until its lower bound is confirmed).
  expect(container.querySelector('[data-testid="salary-rows-row-EUR"]')).not.toBeNull();
  const currencies = [...container.querySelectorAll("strong")].map((node) => node.textContent);
  expect(currencies).toContain("JPY");
  expect(currencies).toContain("EUR");
  expect(container.textContent).toContain("JPY建ての求人に年収の条件はかかりません。");
});
