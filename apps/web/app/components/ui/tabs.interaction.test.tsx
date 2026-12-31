// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./tabs";

/**
 * `Tabs` defaults to manual activation (D-252): moving focus along the rail
 * never selects, Enter/Space does. Static markup cannot show the mode, so
 * the keys run in jsdom. The override prop keeps Radix's automatic grammar
 * reachable for a consumer that asks for it.
 */

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root !== null) act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function mount(node: React.ReactNode): void {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root?.render(node));
}

function trigger(value: string): HTMLButtonElement {
  const element = document.querySelector<HTMLButtonElement>(`[data-testid="tab-${value}"]`);
  if (element === null) throw new Error(`tab ${value} not rendered`);
  return element;
}

function keyDown(target: HTMLElement, key: string): void {
  act(() => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
}

/** Radix's roving focus moves focus in a `setTimeout`, so the move settles a tick later. */
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function rail(activationMode?: "manual" | "automatic", onValueChange = vi.fn()) {
  mount(
    <Tabs defaultValue="first" onValueChange={onValueChange} activationMode={activationMode}>
      <TabsList>
        <TabsTrigger value="first" data-testid="tab-first">
          Schedule
        </TabsTrigger>
        <TabsTrigger value="second" data-testid="tab-second">
          Reply
        </TabsTrigger>
      </TabsList>
      <TabsContent value="first">Schedule list</TabsContent>
      <TabsContent value="second">Reply list</TabsContent>
    </Tabs>,
  );
  return onValueChange;
}

describe("Tabs activation", () => {
  it("by default, ArrowRight moves focus without selecting; Enter selects the focused tab", async () => {
    const onValueChange = rail();
    act(() => trigger("first").focus());
    keyDown(trigger("first"), "ArrowRight");
    await settle();
    expect(document.activeElement).toBe(trigger("second"));
    expect(trigger("second").getAttribute("aria-selected")).toBe("false");
    expect(trigger("first").getAttribute("aria-selected")).toBe("true");
    expect(onValueChange).not.toHaveBeenCalled();
    expect(container?.textContent).toContain("Schedule list");

    keyDown(trigger("second"), "Enter");
    expect(onValueChange).toHaveBeenCalledTimes(1);
    expect(onValueChange).toHaveBeenCalledWith("second");
    expect(trigger("second").getAttribute("aria-selected")).toBe("true");
    expect(container?.textContent).toContain("Reply list");
  });

  it("Space also selects the focused tab", async () => {
    const onValueChange = rail();
    act(() => trigger("first").focus());
    keyDown(trigger("first"), "ArrowRight");
    await settle();
    keyDown(trigger("second"), " ");
    expect(onValueChange).toHaveBeenCalledWith("second");
  });

  it('activationMode="automatic" keeps Radix\'s select-on-focus for a consumer that asks', async () => {
    const onValueChange = rail("automatic");
    act(() => trigger("first").focus());
    keyDown(trigger("first"), "ArrowRight");
    await settle();
    expect(document.activeElement).toBe(trigger("second"));
    expect(onValueChange).toHaveBeenCalledWith("second");
    expect(trigger("second").getAttribute("aria-selected")).toBe("true");
  });
});
