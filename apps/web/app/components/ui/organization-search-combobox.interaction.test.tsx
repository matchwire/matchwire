// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { setInputValue as setValue } from "../../testing/ime-interaction-test-utils";
import {
  OrganizationSearchCombobox,
  type OrganizationSearchSelection,
} from "./organization-search-combobox";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const HOGE = { id: "org-hoge", name: "HogeCorp" };
const LABS = { id: "org-labs", name: "Hoge Labs Inc." };

let container: HTMLElement;
let root: Root;

async function mount(
  hits: Array<{ id: string; name: string; matchedName?: string }> = [HOGE, LABS],
  options: { searchOrAdd?: boolean } = {},
): Promise<void> {
  function Host() {
    const [selected, setSelected] = useState<OrganizationSearchSelection | null>(null);
    return (
      <OrganizationSearchCombobox
        orgFieldName="refusedOrgId"
        {...(options.searchOrAdd === true && {
          nameFieldName: "companyName",
          createLabel: (text: string) => `Add “${text}” as entered`,
        })}
        value={selected}
        onChange={setSelected}
        label="Company to exclude"
        placeholder="Search by company name"
        emptyNote="No matching companies found"
        data-testid="picker"
      />
    );
  }
  // useFetcher needs a data router — stub the host route plus the search API.
  const Stub = createRoutesStub([
    { path: "/privacy", Component: Host },
    { path: "/api/organizations", loader: () => ({ hits }) },
  ]);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={["/privacy"]} />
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
  const element = byTestId("picker-input");
  if (element === null) throw new Error("picker input missing");
  return element as HTMLInputElement;
}

function hiddenField(): HTMLInputElement {
  const element = byTestId("picker-value");
  if (element === null) throw new Error("picker hidden field missing");
  return element as HTMLInputElement;
}

/** Real-timer wait (debounce + stub loader) until the listbox settles on `text`. */
async function settleOn(text: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (byTestId("picker-listbox")?.textContent?.includes(text) !== true) {
    if (Date.now() > deadline) throw new Error(`picker hits never settled on ${text}`);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
  }
}

async function clickOption(index: number): Promise<void> {
  const option = byTestId(`picker-option-${index}`);
  if (option === null) throw new Error(`picker option ${index} missing`);
  await act(async () => {
    option.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

describe("OrganizationSearchCombobox", () => {
  it("sets hidden refusedOrgId and the official name on selecting a settled result", async () => {
    await mount();
    expect(hiddenField().value).toBe("");
    await setValue(input(), "Hoge");
    await settleOn(HOGE.name);

    // Hits are the route's rows in the route's order — index-addressed rows.
    expect(byTestId("picker-option-0")?.textContent).toContain(HOGE.name);
    await clickOption(0);

    expect(hiddenField().value).toBe(HOGE.id);
    expect(input().value).toBe(HOGE.name);
    expect(byTestId("picker-listbox")).toBeNull();
  });

  it("clears the selection and ID on editing the chosen name", async () => {
    await mount();
    await setValue(input(), "Hoge");
    await settleOn(HOGE.name);
    await clickOption(0);
    expect(hiddenField().value).toBe(HOGE.id);

    await setValue(input(), "Prot Inc.");

    expect(hiddenField().value).toBe("");
    expect(input().value).toBe("Prot Inc.");
  });

  it("shows the consumer emptyNote without a creation row for settled empty pick-only results", async () => {
    await mount([]);
    await setValue(input(), "Nonexistent company");
    const deadline = Date.now() + 3000;
    while (byTestId("picker-empty-note") === null) {
      if (Date.now() > deadline) throw new Error("empty note never settled");
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
      });
    }
    expect(byTestId("picker-empty-note")?.textContent).toBe("No matching companies found");
    // Pick-only surface: a free-typed name is not a value (no create row).
    expect(byTestId("picker-create")).toBeNull();
    expect(hiddenField().value).toBe("");
  });

  it("search-or-add offers creation only for unmatched names and sets only companyName on selection", async () => {
    await mount([HOGE, LABS], { searchOrAdd: true });
    await setValue(input(), "Unregistered Trading");
    // Wait for the SEARCH to settle: the candidates the route returned show
    // above the create row, which survives them (no exact key hit).
    await settleOn(HOGE.name);
    expect(byTestId("picker-option-0")?.textContent).toContain(HOGE.name);
    expect(byTestId("picker-create")?.textContent).toContain(
      "Add “Unregistered Trading” as entered",
    );
    const create = byTestId("picker-create");
    if (create === null) throw new Error("create row missing");
    await act(async () => {
      create.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });

    // The typed-name arm posts alone: no org field renders at all.
    expect(byTestId("picker-value")).toBeNull();
    const typedField = byTestId("picker-typed-name") as HTMLInputElement | null;
    expect(typedField?.value).toBe("Unregistered Trading");
    expect(input().value).toBe("Unregistered Trading");
  });

  it("search-or-add hides creation for matches after normalizing width, whitespace and case", async () => {
    await mount([HOGE, LABS], { searchOrAdd: true });
    // Width/whitespace variance of a shown candidate — covered, no create row.
    await setValue(input(), "ｈｏｇｅ　Corp");
    await settleOn(HOGE.name);
    expect(byTestId("picker-create")).toBeNull();
  });

  it("shows the official name with the matching alias, hides creation and selects the organization id", async () => {
    const BURGER = { id: "org-burger", name: "Big Burger Inc.", matchedName: "Big Burger" };
    await mount([BURGER], { searchOrAdd: true });
    await setValue(input(), "Big Burger");
    await settleOn(BURGER.name);

    // Official name primary, the declared name a quiet attribution below it.
    const option = byTestId("picker-option-0");
    expect(option?.textContent).toContain(BURGER.name);
    expect(option?.textContent).toContain("Big Burgerとして");
    // The matched declared name counts as covered text — the person is not
    // naming a different company, so no create row.
    expect(byTestId("picker-create")).toBeNull();

    await clickOption(0);
    expect(hiddenField().value).toBe(BURGER.id);
    expect(input().value).toBe(BURGER.name);
  });

  it("omits the alias annotation for an official name match without matchedName", async () => {
    await mount([HOGE]);
    await setValue(input(), "Hoge");
    await settleOn(HOGE.name);
    expect(byTestId("picker-option-0")?.textContent).not.toContain("として");
  });
});
