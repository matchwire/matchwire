// @vitest-environment jsdom
import type { CurrentSalary } from "@matchwire/schema";
import { act } from "react";
import { hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { expect, it } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import {
  inputByTestId,
  setInputValue,
  withMountedDom,
} from "../../testing/ime-interaction-test-utils";
import { CurrentSalaryRow } from "./conditions-module";

/**
 * The current-salary currency never defaults beyond the candidate's own
 * signals: without one the select starts unselected, an amount saves only
 * after a currency is chosen, and the inline error explains why nothing
 * saved. The display-compat currency option stays state-derived:
 * it exists exactly while the stored out-of-market currency is the current
 * selection, and picking a market currency removes it from the DOM — the
 * saved value never blanks, and no phantom option lingers.
 */

function currencySelect(container: HTMLElement): HTMLSelectElement {
  const select = container.querySelector<HTMLSelectElement>(
    '[data-testid="conditions-current-salary-currency"]',
  );
  if (select === null) throw new Error("currency select missing");
  return select;
}

async function chooseCurrency(select: HTMLSelectElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

it("updates the amount step with the currency, defaulting to 1 without restricting integer values", async () => {
  const changes: Array<CurrentSalary | null> = [];
  await withMountedDom(
    <I18nextProvider i18n={jaTestInstance()}>
      <CurrentSalaryRow
        value={{ currency: "JPY", amount: 5_500_000, provenance: "provided" }}
        onChange={(next) => changes.push(next)}
      />
    </I18nextProvider>,
    async (container) => {
      const amount = inputByTestId(container, "conditions-current-salary-amount");
      // The desired-salary rows' increment, shared as a spinner step.
      expect(amount.getAttribute("step")).toBe("100000");
      await chooseCurrency(currencySelect(container), "USD");
      expect(amount.getAttribute("step")).toBe("1000");
      // The write stays a free integer: an off-grid amount still emits.
      await setInputValue(amount, "123456");
      expect(changes.at(-1)).toEqual({ currency: "USD", amount: 123_456, provenance: "provided" });
    },
  );
  // A stored uncompiled currency (display-compat option) falls back to 1.
  await withMountedDom(
    <I18nextProvider i18n={jaTestInstance()}>
      <CurrentSalaryRow
        value={{ currency: "KWD", amount: 20_000, provenance: "provided" }}
        onChange={() => {}}
      />
    </I18nextProvider>,
    async (container) => {
      expect(
        inputByTestId(container, "conditions-current-salary-amount").getAttribute("step"),
      ).toBe("1");
    },
  );
});

function expectStoredCurrencyPrepended(select: HTMLSelectElement) {
  expect(select.value).toBe("EUR");
  expect(select.options).toHaveLength(5);
  expect(select.options[0]?.value).toBe("EUR");
}

it("removes the saved EUR option from the DOM after switching to USD and saves USD", async () => {
  const changes: Array<CurrentSalary | null> = [];
  await withMountedDom(
    <I18nextProvider i18n={jaTestInstance()}>
      <CurrentSalaryRow
        value={{ currency: "EUR", amount: 60000, provenance: "provided" }}
        onChange={(next) => changes.push(next)}
      />
    </I18nextProvider>,
    async (container) => {
      const select = currencySelect(container);
      // The stored out-of-market currency holds its selection through one
      // prepended option (4 market options + 1 legacy).
      expectStoredCurrencyPrepended(select);

      await chooseCurrency(select, "USD");
      expect(select.value).toBe("USD");
      expect([...select.options].map((option) => option.value)).toEqual([
        "CNY",
        "JPY",
        "TWD",
        "USD",
      ]);
      expect(changes).toEqual([{ currency: "USD", amount: 60000, provenance: "provided" }]);
    },
  );
});

function expectPlaceholderHoldsSelection(select: HTMLSelectElement, container: HTMLElement) {
  expect(select.value).toBe("");
  expect(select.options[0]?.value).toBe("");
  expect(select.options[0]?.disabled).toBe(true);
  expect(select.options).toHaveLength(5);
  expect(
    container.querySelector('[data-testid="conditions-current-salary-currency-required"]'),
  ).toBeNull();
}

function expectCurrencyRequiredError(
  changes: Array<CurrentSalary | null>,
  container: HTMLElement,
  select: HTMLSelectElement,
) {
  expect(changes).toEqual([]);
  const error = container.querySelector(
    '[data-testid="conditions-current-salary-currency-required"]',
  );
  expect(error?.textContent).toBe("通貨を選ぶまで保存されません。");
  expect(select.getAttribute("aria-invalid")).toBe("true");
  expect(select.getAttribute("aria-describedby")).toBe(error?.id);
}

it("waits for a currency before saving an amount and clears the error and placeholder on selection", async () => {
  const changes: Array<CurrentSalary | null> = [];
  await withMountedDom(
    <I18nextProvider i18n={jaTestInstance()}>
      <CurrentSalaryRow value={null} onChange={(next) => changes.push(next)} />
    </I18nextProvider>,
    async (container) => {
      const select = currencySelect(container);
      expectPlaceholderHoldsSelection(select, container);

      await setInputValue(inputByTestId(container, "conditions-current-salary-amount"), "8000000");
      // No save without a currency; the inline error names the consequence
      // and the select carries the invalid state pointing at it.
      expectCurrencyRequiredError(changes, container, select);

      await chooseCurrency(select, "JPY");
      // The pending amount saves immediately through the existing emit path.
      expect(changes).toEqual([{ currency: "JPY", amount: 8000000, provenance: "provided" }]);
      expect(
        container.querySelector('[data-testid="conditions-current-salary-currency-required"]'),
      ).toBeNull();
      expect(select.getAttribute("aria-invalid")).toBeNull();
      expect([...select.options].map((option) => option.value)).toEqual([
        "CNY",
        "JPY",
        "TWD",
        "USD",
      ]);
    },
  );
});

it("sends null only when clearing a saved amount and omits errors while empty", async () => {
  // Unsaved: typing then clearing dispatches nothing, and the empty amount
  // clears the currency-required error even while no currency is selected.
  const unsavedChanges: Array<CurrentSalary | null> = [];
  await withMountedDom(
    <I18nextProvider i18n={jaTestInstance()}>
      <CurrentSalaryRow value={null} onChange={(next) => unsavedChanges.push(next)} />
    </I18nextProvider>,
    async (container) => {
      const amount = inputByTestId(container, "conditions-current-salary-amount");
      await setInputValue(amount, "8000000");
      await setInputValue(amount, "");
      expect(unsavedChanges).toEqual([]);
      expect(
        container.querySelector('[data-testid="conditions-current-salary-currency-required"]'),
      ).toBeNull();
    },
  );

  // Saved: clearing the amount still deletes the key.
  const savedChanges: Array<CurrentSalary | null> = [];
  await withMountedDom(
    <I18nextProvider i18n={jaTestInstance()}>
      <CurrentSalaryRow
        value={{ currency: "USD", amount: 120000, provenance: "provided" }}
        onChange={(next) => savedChanges.push(next)}
      />
    </I18nextProvider>,
    async (container) => {
      await setInputValue(inputByTestId(container, "conditions-current-salary-amount"), "");
      expect(savedChanges).toEqual([null]);
    },
  );
});

// A browser that put an old amount back on Back would save it over a newer one.
it("asks the browser not to put an old amount back", async () => {
  await withMountedDom(
    <I18nextProvider i18n={jaTestInstance()}>
      <CurrentSalaryRow value={null} onChange={() => {}} />
    </I18nextProvider>,
    async (container) => {
      const amount = inputByTestId(container, "conditions-current-salary-amount");
      expect(amount.getAttribute("autocomplete")).toBe("off");
    },
  );
});

it.each(["JPY", "USD"])(
  "saves an early amount with the displayed %s currency",
  async (currency) => {
    const changes: Array<CurrentSalary | null> = [];
    const page = (
      <I18nextProvider i18n={jaTestInstance()}>
        <CurrentSalaryRow
          value={{ currency: "JPY", amount: 5_500_000, provenance: "provided" }}
          onChange={(next) => changes.push(next)}
        />
      </I18nextProvider>
    );
    const container = document.createElement("div");
    document.body.append(container);
    container.innerHTML = renderToString(page);
    const select = currencySelect(container);
    expect(select.disabled).toBe(true);
    expect(select.getAttribute("autocomplete")).toBe("off");
    // Also exercise a value written programmatically while the select is disabled.
    if (currency === "USD") select.value = currency;
    expect(inputByTestId(container, "conditions-current-salary-amount").disabled).toBe(false);
    inputByTestId(container, "conditions-current-salary-amount").value = "90000";
    let root: Root | undefined;
    await act(async () => {
      root = hydrateRoot(container, page);
    });
    expect(changes).toEqual([{ currency, amount: 90_000, provenance: "provided" }]);
    expect(currencySelect(container).value).toBe(currency);
    expect(currencySelect(container).disabled).toBe(false);
    await act(async () => root?.unmount());
    container.remove();
  },
);
