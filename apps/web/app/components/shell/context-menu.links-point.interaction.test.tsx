// @vitest-environment jsdom
import type { accountMenuLinksPoint, WebFragmentProps } from "@matchwire/edition";
import { act, type ComponentProps, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { OperatorHelpContext } from "../operator-help";
import { DropdownMenuItem } from "../ui/dropdown-menu";
import type { AppShellIdentity } from "./app-shell";
import { ShellContextMenu } from "./context-menu";

/**
 * The place for a module's link in the account menu: where it stands, and
 * that the menu's keys reach it. The order of the keys is Radix's own, so the
 * menu here is the real one, opened in jsdom.
 */

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// Radix Popper observes the anchor with ResizeObserver, which jsdom lacks.
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
vi.stubGlobal("ResizeObserver", ResizeObserverStub);

const table = vi.hoisted(() => ({ components: {} as Record<string, unknown> }));

vi.mock("../../edition-web-fragment-table", () => ({
  get editionWebFragmentComponents() {
    return table.components;
  },
}));

/** A module's item, which says how many props it was handed. */
function ModuleItem(props: WebFragmentProps<typeof accountMenuLinksPoint>) {
  return (
    <DropdownMenuItem asChild>
      <a href="#module" data-testid="module-item" data-props={Object.keys(props).length}>
        module
      </a>
    </DropdownMenuItem>
  );
}

const candidate: AppShellIdentity = {
  realm: "candidate",
  name: "Minato Aizawa",
  email: "minato@example.com",
  onboarded: true,
  avatarUrl: null,
};

const staff: AppShellIdentity = {
  realm: "staff",
  name: "Hana Staff",
  email: "staff@example.com",
  orgName: "Example Corp",
  isAdmin: true,
  isEvaluator: false,
  decisionCount: 0,
  onboarded: true,
  avatarUrl: null,
  editionNavItems: [],
};

const evaluator: AppShellIdentity = { ...staff, isAdmin: false, isEvaluator: true };

type OperatorLinks = ComponentProps<typeof OperatorHelpContext.Provider>["value"];

const links = {
  help: "https://operator.example/help",
  support: "https://operator.example/support",
};
const HELP: OperatorLinks = { visitor: links, candidate: links, employer: links };

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
});

afterEach(() => {
  close();
  container?.remove();
  container = null;
  table.components = {};
  window.location.hash = "";
});

function close(): void {
  if (root !== null) act(() => root?.unmount());
  root = null;
}

/** Opens the menu from the keyboard and returns its content. */
function openMenu(
  identity: AppShellIdentity,
  { help, module }: { help: OperatorLinks; module: boolean },
): HTMLElement {
  close();
  table.components = module ? { "account-menu.links": ModuleItem as ComponentType<never> } : {};
  if (container === null) throw new Error("no container");
  root = createRoot(container);
  act(() => {
    root?.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <OperatorHelpContext.Provider value={help}>
          <MemoryRouter initialEntries={["/profile"]}>
            <ShellContextMenu identity={identity} />
          </MemoryRouter>
        </OperatorHelpContext.Provider>
      </I18nextProvider>,
    );
  });
  keyDown(trigger(), "Enter");
  const menu = document.querySelector<HTMLElement>('[role="menu"]');
  if (menu === null) throw new Error("menu not open");
  return menu;
}

function trigger(): HTMLElement {
  const element = document.querySelector<HTMLElement>('[data-testid="shell-context-trigger"]');
  if (element === null) throw new Error("trigger not rendered");
  return element;
}

function keyDown(target: Element | null, key: string): void {
  act(() => {
    target?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
}

/** Presses a key where the focus is and waits for the roving focus, which moves on a timer. */
async function press(key: string): Promise<string | null | undefined> {
  keyDown(document.activeElement, key);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return document.activeElement?.textContent;
}

/** The rows below the realm switch: an item as its text, a separator as "line". */
function rowsBelowRealmSwitch(menu: HTMLElement): string[] {
  const rows = [...menu.querySelectorAll('[role="menuitem"], [role="separator"]')];
  const from = rows.findIndex((row) => row.matches('[data-testid="shell-switch-realm"]'));
  if (from < 0) throw new Error("realm switch not rendered");
  return rows
    .slice(from + 1)
    .map((row) => (row.getAttribute("role") === "separator" ? "line" : (row.textContent ?? "")));
}

/** The menu's markup without the ids Radix counts up from one opening to the next. */
const markupOf = (menu: HTMLElement): string => menu.outerHTML.replaceAll(/\bradix-\w+/g, "radix");

const VIEWERS: [string, AppShellIdentity][] = [
  ["a candidate", candidate],
  ["a member of staff", staff],
  ["an evaluator", evaluator],
];

describe.each(VIEWERS)("the account menu's place for a link, for %s", (_name, identity) => {
  it("stands after Support and before the line above Sign out", () => {
    const menu = openMenu(identity, { help: HELP, module: true });
    expect(rowsBelowRealmSwitch(menu)).toEqual([
      "ヘルプ",
      "運営者に問い合わせる",
      "module",
      "line",
      "サインアウト",
    ]);
    expect(menu.querySelector("[data-props]")?.getAttribute("data-props")).toBe("0");
  });

  it("stands before the line when the operator configured no help", () => {
    const menu = openMenu(identity, { help: undefined, module: true });
    expect(rowsBelowRealmSwitch(menu)).toEqual(["module", "line", "サインアウト"]);
  });

  it.each([
    ["with", HELP],
    ["without", undefined],
  ])("changes nothing else in a menu %s help", (_case, help) => {
    const without = markupOf(openMenu(identity, { help, module: false }));
    const menu = openMenu(identity, { help, module: true });
    menu.querySelector('[data-testid="module-item"]')?.remove();
    expect(markupOf(menu)).toBe(without);
  });
});

describe("the keys in the account menu", () => {
  it("↓ goes from Support to the module's item and on to Sign out, ↑ comes back", async () => {
    openMenu(candidate, { help: HELP, module: true });
    expect(await press("End")).toBe("サインアウト");
    expect(await press("ArrowUp")).toBe("module");
    expect(await press("ArrowUp")).toBe("運営者に問い合わせる");
    expect(await press("ArrowDown")).toBe("module");
    expect(await press("ArrowDown")).toBe("サインアウト");
  });

  it("Enter follows the link, closes the menu and returns focus to its button", async () => {
    openMenu(candidate, { help: HELP, module: true });
    await press("End");
    expect(await press("ArrowUp")).toBe("module");
    await press("Enter");
    expect(window.location.hash).toBe("#module");
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });
});
