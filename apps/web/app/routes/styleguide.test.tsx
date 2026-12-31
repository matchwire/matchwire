// @vitest-environment jsdom
import { styleguideSectionsPoint } from "@matchwire/edition";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import TestEeFragment from "../testing/edition-web-fragment-fixture";
import Styleguide from "./styleguide";

/**
 * The style guide ends with the one point the app declares. A build pointed
 * at a module shows the module's fragment after the last section; a build
 * without one ends with that section, as it did before the point was there.
 */

const table = vi.hoisted(() => ({ components: {} as Record<string, unknown> }));
vi.mock("../edition-web-fragment-table", () => ({
  get editionWebFragmentComponents() {
    return table.components;
  },
}));

/** The style guide's `main`, rendered as the server renders it. */
function renderedMain(): Element {
  const Stub = createRoutesStub([{ path: "/styleguide", Component: Styleguide }]);
  const markup = renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/styleguide"]} />
    </I18nextProvider>,
  );
  const main = new DOMParser().parseFromString(markup, "text/html").querySelector("main");
  if (main === null) throw new Error("the style guide rendered no <main>");
  return main;
}

/** The style guide's own sections, in order: the direct children of main named `sg-*`. */
function sectionsOf(main: Element): Element[] {
  return [...main.querySelectorAll(":scope > section[id^='sg-']")];
}

describe("the card section's heading levels", () => {
  it("the section's h2 is followed by h3 card titles — no h2 inside a card, no level skipped", () => {
    const card = renderedMain().querySelector("#sg-card");
    if (card === null) throw new Error("the card section is missing");
    const levels = [...card.querySelectorAll("h1, h2, h3, h4, h5, h6")].map((node) =>
      Number(node.tagName.slice(1)),
    );
    expect(levels[0]).toBe(2);
    expect(levels.filter((level) => level === 2)).toHaveLength(1);
    expect(levels.filter((level) => level === 3)).toHaveLength(2);
    for (let index = 1; index < levels.length; index += 1) {
      expect(levels[index]).toBeLessThanOrEqual((levels[index - 1] as number) + 1);
    }
  });
});

describe("the style guide's last place is a fragment point", () => {
  it("in a build without a module, main ends with its last section", async () => {
    const actual = await vi.importActual<typeof import("../edition-web-fragment-table")>(
      "../edition-web-fragment-table",
    );
    table.components = actual.editionWebFragmentComponents;
    const main = renderedMain();
    const sections = sectionsOf(main);
    // Not vacuous: the sections are there.
    expect(sections.length).toBeGreaterThan(30);
    expect(main.lastElementChild).toBe(sections.at(-1));
    expect(main.querySelector("[data-testid='test-ee-fragment']")).toBeNull();
  });

  it("with a fragment at the point, the fragment is main's last child, after that section", () => {
    table.components = { [styleguideSectionsPoint.id]: TestEeFragment };
    const main = renderedMain();
    const sections = sectionsOf(main);
    expect(sections.length).toBeGreaterThan(30);
    expect(main.lastElementChild?.getAttribute("data-testid")).toBe("test-ee-fragment");
    expect(main.lastElementChild?.previousElementSibling).toBe(sections.at(-1));
    expect(main.querySelectorAll("[data-testid='test-ee-fragment']")).toHaveLength(1);
  });

  it("the point adds no section and moves none: both builds list the same sections", async () => {
    table.components = { [styleguideSectionsPoint.id]: TestEeFragment };
    const withFragment = sectionsOf(renderedMain()).map((section) => section.id);
    table.components = {};
    expect(sectionsOf(renderedMain()).map((section) => section.id)).toEqual(withFragment);
  });
});
