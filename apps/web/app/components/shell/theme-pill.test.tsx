import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { enTestInstance, jaTestInstance } from "../../i18n/test-instance";
import { classesByTestId } from "../../testing/tag-classes";
import type { ThemeMode } from "../../theme";
import { ThemePill } from "./theme-pill";
import { InitialThemeContext } from "./theme-toggle";

// The visible theme must appear in “Theme: {mode}” before hydration to avoid a layout shift.
function render(theme: ThemeMode | null, locale: "ja" | "en" = "ja"): string {
  const Stub = createRoutesStub([{ path: "/signin", Component: () => <ThemePill /> }]);
  const tree = <Stub initialEntries={["/signin"]} />;
  return renderToStaticMarkup(
    <I18nextProvider i18n={locale === "ja" ? jaTestInstance() : enTestInstance()}>
      {theme === null ? (
        tree
      ) : (
        <InitialThemeContext.Provider value={theme}>{tree}</InitialThemeContext.Provider>
      )}
    </I18nextProvider>,
  );
}

/** The pill button's start tag through its closing tag. */
function pill(markup: string): string {
  const at = markup.indexOf('data-testid="theme-pill"');
  expect(at).toBeGreaterThan(-1);
  const start = markup.lastIndexOf("<button", at);
  return markup.slice(start, markup.indexOf("</button>", start) + "</button>".length);
}

/** The face opens with a drawn icon, then the mode's word, then the chevron: no character stands in for the icon. */
function ICON_THEN_WORD(word: string): RegExp {
  return new RegExp(`^<button[^>]*><svg[^>]*aria-hidden="true"[^>]*>.*?</svg>${word}<svg`);
}

describe("ThemePill", () => {
  it("shows the light theme name with a matching accessible label from loader data (AC5)", () => {
    const button = pill(render("light"));
    expect(button).toContain('aria-label="テーマ: ライト"');
    expect(button).toMatch(ICON_THEN_WORD("ライト"));
    expect(button).not.toContain('aria-label="テーマ"');
  });

  it("shows the dark theme label and icon from loader data", () => {
    const button = pill(render("dark"));
    expect(button).toContain('aria-label="テーマ: ダーク"');
    expect(button).toMatch(ICON_THEN_WORD("ダーク"));
  });

  it("no loader data (an ErrorBoundary render) → the Auto default, as before", () => {
    const button = pill(render(null));
    expect(button).toContain('aria-label="テーマ: 自動"');
    expect(button).toMatch(ICON_THEN_WORD("自動"));
  });

  it("en: the visible word Light is contained in the name Theme: Light (WCAG 2.5.3)", () => {
    const button = pill(render("light", "en"));
    expect(button).toContain('aria-label="Theme: Light"');
    expect(button).toMatch(/<\/svg>Light<svg/);
  });

  it("the pill is its own coarse hit box and keeps its face (D-273)", () => {
    const classes = classesByTestId(render("light"), "theme-pill");
    for (const token of ["coarse-hit-target", "rounded-full", "text-fg-muted", "text-meta"]) {
      expect(classes).toContain(token);
    }
  });

  it("never falls back to the unqualified theme heading for the trigger", () => {
    const markup = render("dark");
    // The content is portalled by Radix and not in the static markup; the
    // trigger alone is what SSR carries, so the pin here is that the trigger
    // never falls back to the bare section label.
    expect(markup.match(/aria-label="テーマ"/g)).toBeNull();
  });
});
