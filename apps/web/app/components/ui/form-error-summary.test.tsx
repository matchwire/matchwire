// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { FormErrorSummary, type FormErrorSummaryItem } from "./form-error-summary";

/**
 * The form-level failure summary (D-215): the heading counts, every item names
 * its field, the items with a seat are links that move focus to the field, and
 * the box itself takes focus when a failure arrives — once per arrival.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;

const THREE: FormErrorSummaryItem[] = [
  { label: "Job title", message: "Enter a value.", targetTestId: "posting-title" },
  { label: "Required skills", message: "Duplicate.", targetTestId: "posting-skills" },
  { message: "Check the input before saving." },
];

/** A one-sentence refusal and the answer that carried it. */
type Refusal = { sentence: string; answer: object };

function Page({ items, refusal }: { items?: FormErrorSummaryItem[]; refusal?: Refusal }) {
  return (
    <>
      {refusal === undefined ? (
        <FormErrorSummary testId="summary" items={items} />
      ) : (
        <FormErrorSummary testId="summary" items={items} answer={refusal.answer}>
          {refusal.sentence}
        </FormErrorSummary>
      )}
      <input data-testid="posting-title" />
      <div data-testid="posting-skills">
        <button type="button" data-testid="posting-skills-first">
          Add
        </button>
      </div>
      <button type="button" data-testid="elsewhere">
        Save
      </button>
    </>
  );
}

async function render(items?: FormErrorSummaryItem[], refusal?: Refusal): Promise<void> {
  await act(async () => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <Page items={items} refusal={refusal} />
      </I18nextProvider>,
    );
  });
}

const byTestId = (id: string): HTMLElement | null =>
  container.querySelector(`[data-testid="${id}"]`);

function mountRoot(): void {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
}

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

describe("FormErrorSummary", () => {
  it("AC5: counts the items in the heading and links only the items with a seat", async () => {
    mountRoot();
    await render(THREE);
    const summary = byTestId("summary");
    expect(summary?.querySelector('[role="alert"]')).not.toBeNull();
    expect(summary?.querySelector("p")?.textContent).toBe("修正が必要な項目が3件あります");
    const items = Array.from(summary?.querySelectorAll("li") ?? []).map((item) => item.textContent);
    expect(items).toEqual([
      "Job title: Enter a value.",
      "Required skills: Duplicate.",
      "Check the input before saving.",
    ]);
    const links = Array.from(summary?.querySelectorAll("a.inline-link") ?? []);
    expect(links.map((link) => link.textContent)).toEqual([
      "Job title: Enter a value.",
      "Required skills: Duplicate.",
    ]);
  });

  it("each item's link stands alone in its line and wears the coarse hit box (D-212)", async () => {
    mountRoot();
    await render(THREE);
    const links = Array.from(byTestId("summary")?.querySelectorAll("li a") ?? []);
    expect(links).toHaveLength(2);
    for (const link of links) {
      for (const cls of ["inline-link", "coarse-hit-target", "inline-flex"]) {
        expect(link.classList.contains(cls), cls).toBe(true);
      }
    }
  });

  it("AC5: a link moves focus to its field — a composite seat at its first control", async () => {
    mountRoot();
    await render(THREE);
    const links = Array.from(byTestId("summary")?.querySelectorAll("a") ?? []);
    await act(async () => {
      links[0]?.click();
    });
    expect(document.activeElement).toBe(byTestId("posting-title"));
    await act(async () => {
      links[1]?.click();
    });
    expect(document.activeElement).toBe(byTestId("posting-skills-first"));
  });

  it("AC5: the box takes focus when the items go from empty to present, once per arrival", async () => {
    mountRoot();
    await render([]);
    expect(byTestId("summary")).toBeNull();
    expect(document.activeElement).toBe(document.body);

    await render(THREE);
    expect(document.activeElement).toBe(byTestId("summary"));

    // The same failure re-rendered leaves focus where the person put it.
    await act(async () => {
      byTestId("elsewhere")?.focus();
    });
    await render(THREE);
    expect(document.activeElement).toBe(byTestId("elsewhere"));

    // A new failure (a new array) is a new arrival.
    await render([...THREE]);
    expect(document.activeElement).toBe(byTestId("summary"));
  });

  it("a one-sentence refusal rides the same box without a heading and takes focus once per answer", async () => {
    mountRoot();
    const sentence = "This job was changed elsewhere.";
    const first = { error: sentence };
    await render(undefined, { sentence, answer: first });
    const summary = byTestId("summary");
    expect(summary?.textContent).toBe(sentence);
    expect(summary?.querySelector("p")).toBeNull();
    expect(summary?.querySelector("ul")).toBeNull();
    expect(document.activeElement).toBe(summary);

    // The same answer re-rendered (the editor re-renders on every keystroke
    // while a refusal stays on screen) leaves focus where the person put it.
    await act(async () => {
      byTestId("elsewhere")?.focus();
    });
    await render(undefined, { sentence, answer: first });
    expect(document.activeElement).toBe(byTestId("elsewhere"));

    // The person presses save again and the same sentence comes back in a new
    // answer: a new arrival, though the box and its words stay as they were.
    await render(undefined, { sentence, answer: { error: sentence } });
    expect(byTestId("summary")).toBe(summary);
    expect(document.activeElement).toBe(summary);
  });

  it("renders nothing with neither items nor a sentence", async () => {
    mountRoot();
    await render([]);
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
});
