// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { Button } from "./button";
import { FOCUS_RING } from "./cn";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuItemSlot,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./dropdown-menu";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/**
 * DropdownMenu static render covers the trigger contract
 * renders (aria-haspopup, closed state). Open/Esc-close/focus-return are
 * browser behavior asserted on the shell's user menu (app-shell.spec.ts).
 */
describe("DropdownMenu", () => {
  it("renders the trigger with the menu contract while closed", () => {
    const markup = renderToStaticMarkup(
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline">Example Corp</Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuLabel>demo@example.com</DropdownMenuLabel>
          <DropdownMenuSeparator />
          <DropdownMenuItem>Switch to candidate account</DropdownMenuItem>
          <DropdownMenuItem>Sign out</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>,
    );
    expect(markup).toContain('aria-haspopup="menu"');
    expect(markup).toContain('data-state="closed"');
    expect(markup).toContain("Example Corp");
    // Portal content stays out of static markup — the e2e opens it for real.
    expect(markup).not.toContain("Sign out");
  });

  it("DropdownMenuItemSlot registers the child Button as a menu item and leaves its face alone", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <DropdownMenu open>
          <DropdownMenuTrigger asChild>
            <button type="button">⋯</button>
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem data-testid="plain">plain</DropdownMenuItem>
            <DropdownMenuItemSlot>
              <Button variant="danger" size="sm" className="w-full" data-testid="confirm">
                Confirm deletion
              </Button>
            </DropdownMenuItemSlot>
          </DropdownMenuContent>
        </DropdownMenu>,
      );
    });
    const confirm = document.querySelector<HTMLButtonElement>("[data-testid='confirm']");
    const plain = document.querySelector<HTMLElement>("[data-testid='plain']");
    if (confirm === null || plain === null) throw new Error("menu not rendered");
    // The item grammar: the one element is the button itself, in the roving set.
    expect(confirm.tagName).toBe("BUTTON");
    expect(confirm.getAttribute("role")).toBe("menuitem");
    expect(confirm.hasAttribute("tabindex")).toBe(true);
    // The Button's own face survives: variant colors and the focus ring.
    const classes = confirm.className.split(/\s+/);
    expect(classes).toContain("text-error-text");
    for (const token of FOCUS_RING.split(/\s+/)) expect(classes).toContain(token);
    // None of the plain item's decoration reaches the slot's child.
    const plainClasses = plain.className.split(/\s+/);
    for (const token of ["px-3", "text-fg", "outline-none"]) {
      expect(plainClasses).toContain(token);
      expect(classes).not.toContain(token);
    }
    // The plain item is its own coarse hit box (D-273); the slot's child
    // already is one through `Button`.
    expect(plainClasses).toContain("coarse-hit-target");
    expect(classes).toContain("coarse-hit-height");
    // The content is capped at the room Radix measured, both ways, and
    // scrolls inside when it is taller.
    const content = plain.closest<HTMLElement>("[role='menu']");
    if (content === null) throw new Error("menu content not rendered");
    const contentClasses = content.className.split(/\s+/);
    expect(contentClasses).toContain("max-h-(--radix-dropdown-menu-content-available-height)");
    expect(contentClasses).toContain("max-w-(--radix-dropdown-menu-content-available-width)");
    expect(contentClasses).toContain("overflow-y-auto");
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("the Enter and Space that opened the menu do not choose the first item with their repeats; a fresh press does", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const onSelect = vi.fn();
    const menu = (open: boolean) => (
      <DropdownMenu open={open}>
        <DropdownMenuTrigger asChild>
          <button type="button">⋯</button>
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem data-testid="first" onSelect={onSelect}>
            first
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    );
    const press = (key: string, repeat: boolean): void => {
      const first = document.querySelector<HTMLElement>("[data-testid='first']");
      if (first === null) throw new Error("menu not rendered");
      act(() => {
        first.dispatchEvent(
          new KeyboardEvent("keydown", { key, repeat, bubbles: true, cancelable: true }),
        );
      });
    };
    for (const key of ["Enter", " "]) {
      onSelect.mockClear();
      await act(async () => {
        root.render(menu(true));
      });
      press(key, true);
      press(key, true);
      expect(onSelect).not.toHaveBeenCalled();
      press(key, false);
      expect(onSelect).toHaveBeenCalledTimes(1);
      await act(async () => {
        root.render(menu(false));
      });
    }
    act(() => {
      root.unmount();
    });
    container.remove();
  });
});
