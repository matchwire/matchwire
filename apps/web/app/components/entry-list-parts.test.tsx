// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  ENTRY_CLASSES,
  ENTRY_VERBS_CLASSES,
  EntryAddButton,
  EntryBox,
  EntryVerbs,
} from "./entry-list-parts";

/**
 * The shared entry-list look (D-159): the box and the verb row are plain divs
 * wearing one class each, and the add button is the sm outline face inside a
 * block wrapper. Everything else — testid, type, onClick, label — passes
 * through untouched, because both realms address their entries differently.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

describe("entry-list-parts", () => {
  it("renders EntryBox as an ENTRY_CLASSES div forwarding test ID and additional classes", () => {
    const markup = renderToStaticMarkup(
      <EntryBox data-testid="box-0" className="mt-3.5">
        <span>Content</span>
      </EntryBox>,
    );
    expect(markup).toBe(
      `<div class="${ENTRY_CLASSES} mt-3.5" data-testid="box-0"><span>Content</span></div>`,
    );
  });

  it("renders EntryVerbs as an ENTRY_VERBS_CLASSES div preserving child order", () => {
    const markup = renderToStaticMarkup(
      <EntryVerbs data-testid="verbs">
        <button type="button">Edit</button>
        <button type="button">Delete</button>
      </EntryVerbs>,
    );
    expect(ENTRY_VERBS_CLASSES).toBe("flex flex-wrap items-center gap-2");
    expect(markup).toBe(
      `<div class="${ENTRY_VERBS_CLASSES}" data-testid="verbs"><button type="button">Edit</button><button type="button">Delete</button></div>`,
    );
  });

  it("wraps a small outline EntryAddButton in a div and forwards type, test ID and label", () => {
    const markup = renderToStaticMarkup(
      <EntryAddButton type="button" data-testid="facts-add">
        Add a fact
      </EntryAddButton>,
    );
    expect(markup).toMatch(
      /^<div><button type="button" class="[^"]*"[^>]*>Add a fact<\/button><\/div>$/,
    );
    const face = markup.match(/class="([^"]*)"/)?.[1] ?? "";
    // The outline face at size sm — never ghost (border-transparent).
    for (const token of ["border-border", "bg-surface", "px-3.5", "py-1.5", "text-meta"]) {
      expect(face.split(" ")).toContain(token);
    }
    expect(face).not.toContain("border-transparent");
    expect(markup).toContain('data-testid="facts-add"');
  });

  it("calls the supplied EntryAddButton onClick handler", () => {
    let clickCount = 0;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <EntryAddButton
          type="button"
          onClick={() => {
            clickCount += 1;
          }}
          data-testid="facts-add"
        >
          Add a fact
        </EntryAddButton>,
      );
    });
    act(() => {
      container.querySelector<HTMLButtonElement>("[data-testid='facts-add']")?.click();
    });
    expect(clickCount).toBe(1);
    act(() => {
      root.unmount();
    });
    container.remove();
  });
});
