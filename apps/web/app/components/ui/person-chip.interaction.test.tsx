// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { PersonChip } from "./person-chip";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root !== null) act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe("PersonChip fallback", () => {
  it("an image load error falls back to the initials chip; the name stays", () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(
        <PersonChip
          avatarUrl="https://signed.example/avatars/p/display-2b3c4d5e.jpg"
          name="Minato Mashiba"
        />,
      );
    });
    const image = container.querySelector('[data-testid="person-chip-image"]');
    expect(image).not.toBeNull();
    act(() => {
      image?.dispatchEvent(new Event("error"));
    });
    expect(container.querySelector('[data-testid="person-chip-image"]')).toBeNull();
    expect(container.querySelector('[data-testid="person-chip-initial"]')?.textContent).toBe("M");
    expect(container.textContent).toContain("Minato Mashiba");
  });
});
