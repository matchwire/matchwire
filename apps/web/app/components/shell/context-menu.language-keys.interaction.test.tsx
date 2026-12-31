// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import type { AppShellIdentity } from "./app-shell";
import { ShellContextMenu } from "./context-menu";

/**
 * The inline language section's submenu keys (D-251): → opens the options and
 * enters the first one, ← closes and returns to the toggle, and ← on a closed
 * toggle leaves the menu itself open. Static markup shows no handlers, so the
 * keys run in jsdom against the real Radix menu.
 */

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// Radix Popper positions through floating-ui, which observes the anchor with
// ResizeObserver — absent from jsdom, stubbed as inert.
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
vi.stubGlobal("ResizeObserver", ResizeObserverStub);

const identity: AppShellIdentity = {
  realm: "candidate",
  name: "Minato Aizawa",
  email: "minato@example.com",
  onboarded: true,
  avatarUrl: null,
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <MemoryRouter initialEntries={["/profile"]}>
          <ShellContextMenu identity={identity} />
        </MemoryRouter>
      </I18nextProvider>,
    );
  });
  // Open the menu from the keyboard, as a keyboard user does.
  keyDown(byTestId("shell-context-trigger"), "Enter");
});

afterEach(() => {
  if (root !== null) act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function byTestId(testId: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  if (element === null) throw new Error(`${testId} not rendered`);
  return element;
}

function keyDown(target: HTMLElement, key: string): void {
  act(() => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
}

async function rovingFocusSettled(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function optionsOpen(): boolean {
  return byTestId("shell-language-options").getAttribute("data-state") === "open";
}

describe("ShellContextMenu language keys", () => {
  it("→ on the closed toggle opens the options and focuses the first locale", () => {
    const toggle = byTestId("shell-language-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.hasAttribute("aria-haspopup")).toBe(false);
    act(() => toggle.focus());
    keyDown(toggle, "ArrowRight");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(optionsOpen()).toBe(true);
    expect(document.activeElement).toBe(byTestId("shell-locale-option-en"));
    // A second → inside the open section changes nothing.
    keyDown(byTestId("shell-locale-option-en"), "ArrowRight");
    expect(optionsOpen()).toBe(true);
    expect(document.activeElement).toBe(byTestId("shell-locale-option-en"));
  });

  it("← on an option closes the section and returns focus to the toggle", () => {
    const toggle = byTestId("shell-language-toggle");
    act(() => toggle.focus());
    keyDown(toggle, "ArrowRight");
    keyDown(byTestId("shell-locale-option-en"), "ArrowLeft");
    expect(optionsOpen()).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(toggle);
    // The menu itself stays open.
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
  });

  it("← on the open toggle closes the section; ← on the closed toggle does nothing", () => {
    const toggle = byTestId("shell-language-toggle");
    act(() => toggle.focus());
    keyDown(toggle, "ArrowRight");
    act(() => toggle.focus());
    keyDown(toggle, "ArrowLeft");
    expect(optionsOpen()).toBe(false);
    expect(document.activeElement).toBe(toggle);
    keyDown(toggle, "ArrowLeft");
    expect(optionsOpen()).toBe(false);
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    expect(document.activeElement).toBe(toggle);
  });

  it("every row of the open menu is a coarse hit box, inside a content that scrolls within itself", async () => {
    const toggle = byTestId("shell-language-toggle");
    act(() => toggle.focus());
    keyDown(toggle, "ArrowRight");
    for (const testId of [
      "shell-language-toggle",
      "shell-locale-option-en",
      "shell-settings",
      "shell-switch-realm",
      "shell-signout",
    ]) {
      expect(byTestId(testId).className.split(/\s+/), testId).toContain("coarse-hit-target");
    }
    const content = byTestId("shell-signout").closest<HTMLElement>("[role='menu']");
    if (content === null) throw new Error("menu content not rendered");
    const classes = content.className.split(/\s+/);
    expect(classes).toContain("max-h-(--radix-dropdown-menu-content-available-height)");
    expect(classes).toContain("overflow-y-auto");
    // The scroll box joins neither the tab order nor the roving set, which
    // moves on a timer: End reaches the last row, Home the first.
    expect(content.hasAttribute("tabindex") && content.tabIndex >= 0).toBe(false);
    keyDown(byTestId("shell-locale-option-en"), "End");
    await rovingFocusSettled();
    expect(document.activeElement?.getAttribute("data-testid")).toBe("shell-signout");
    keyDown(byTestId("shell-signout"), "Home");
    await rovingFocusSettled();
    expect(document.activeElement?.getAttribute("data-testid")).toBe("shell-theme-option-auto");
  });

  it("Space on the toggle still toggles the section through the menu item's click", () => {
    const toggle = byTestId("shell-language-toggle");
    act(() => toggle.focus());
    keyDown(toggle, " ");
    expect(optionsOpen()).toBe(true);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(toggle);
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
  });
});
