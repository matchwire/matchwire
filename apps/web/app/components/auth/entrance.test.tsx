import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { ENTRANCE_END_ID, EntranceFrame } from "./entrance";

const APP_CSS = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../../app.css"),
  "utf8",
);

function render(wide: boolean): string {
  const Stub = createRoutesStub([
    {
      path: "/signin",
      Component: () => (
        <EntranceFrame wide={wide}>
          <p data-testid="entrance-content">Body</p>
        </EntranceFrame>
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/signin"]} />
    </I18nextProvider>,
  );
}

/** The `<main data-testid="entrance-frame">` element, opening tag to closing tag. */
function frame(markup: string): string {
  const start = markup.lastIndexOf("<main", markup.indexOf('data-testid="entrance-frame"'));
  const end = markup.indexOf("</main>", start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return markup.slice(start, end + "</main>".length);
}

describe.each([
  ["default", false],
  ["wide", true],
] as const)("EntranceFrame (%s)", (_name, wide) => {
  const markup = render(wide);
  const main = frame(markup);
  const marker = `<div id="${ENTRANCE_END_ID}" hidden=""></div>`;

  it('targets the end marker with a render-blocking <link rel="expect">', () => {
    const links = markup.match(/<link [^>]*>/g) ?? [];
    const expectLinks = links.filter((link) => link.includes('rel="expect"'));
    expect(expectLinks).toHaveLength(1);
    expect(expectLinks[0]).toContain(`href="#${ENTRANCE_END_ID}"`);
    expect(expectLinks[0]).toContain('blocking="render"');
  });

  it("places the hidden marker last inside main", () => {
    expect(main.endsWith(`${marker}</main>`)).toBe(true);
    expect(main.match(new RegExp(`id="${ENTRANCE_END_ID}"`, "g"))).toHaveLength(1);
  });

  it("places the card before the marker with data-entrance-card for the fallback rule", () => {
    const card = main.indexOf("data-entrance-card");
    expect(card).toBeGreaterThan(-1);
    expect(card).toBeLessThan(main.indexOf('data-testid="entrance-content"'));
    expect(main.indexOf('data-testid="entrance-content"')).toBeLessThan(main.indexOf(marker));
    expect(main).toContain(wide ? "lg:max-w-4xl" : 'max-w-md flex-col items-center gap-5 py-8"');
  });
});

describe("app.css fallback rule (R2)", () => {
  it("hides the card with visibility: hidden until the marker follows it", () => {
    const rule = APP_CSS.match(
      /\[data-entrance-card\]:not\(:has\(~ #([a-z-]+)\)\)\s*\{\s*visibility:\s*hidden;\s*\}/,
    );
    expect(rule).not.toBeNull();
    expect(rule?.[1]).toBe(ENTRANCE_END_ID);
  });
});
