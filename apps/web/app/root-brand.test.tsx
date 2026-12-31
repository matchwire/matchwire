import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import type { ResolvedBrand } from "./brand";
import { ogMeta } from "./i18n/og.server";
import { Layout } from "./root";

const DEFAULT_BRAND: ResolvedBrand = {
  tokens: null,
  themeColorLight: "#fafafa",
  themeColorDark: "#12122a",
};

const rootData = (brand: ResolvedBrand, theme: "light" | "dark" | null = null) => ({
  locale: "ja",
  i18nResources: {},
  i18nResourceLocales: "ja",
  og: ogMeta("ja", "https://app.example.com"),
  brand,
  theme,
});

const renderLayout = (hydrationData?: { loaderData: Record<string, unknown> }) => {
  const Stub = createRoutesStub([
    {
      id: "root",
      path: "/",
      Component: () => (
        <Layout>
          <div />
        </Layout>
      ),
    },
  ]);
  return renderToStaticMarkup(<Stub initialEntries={["/"]} hydrationData={hydrationData} />);
};

/** The opening <html …> tag — style assertions must not leak to children. */
const htmlTag = (markup: string) => markup.slice(0, markup.indexOf(">") + 1);

describe("Layout brand output", () => {
  it("renders no style attribute and the canon theme-color pair when unset", () => {
    const markup = renderLayout({ loaderData: { root: rootData(DEFAULT_BRAND) } });
    expect(htmlTag(markup)).not.toContain("style=");
    expect(markup).toContain(
      '<meta name="theme-color" media="(prefers-color-scheme: light)" content="#fafafa"/>',
    );
    expect(markup).toContain(
      '<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#12122a"/>',
    );
  });

  it("injects the wire bridge on <html> when the resolver returns tokens", () => {
    const markup = renderLayout({
      loaderData: {
        root: rootData({
          tokens: {
            wire: "light-dark(#10b981, #10b981)",
            wireText: "light-dark(#10b981, #10b981)",
            wireSolid: "light-dark(#10b981, #10b981)",
            wireTint: "light-dark(rgba(16, 185, 129, 0.1), rgba(16, 185, 129, 0.14))",
            wireTintStrong: "light-dark(rgba(16, 185, 129, 0.17), rgba(16, 185, 129, 0.22))",
          },
          themeColorLight: "#fafafa",
          themeColorDark: "#12122a",
        }),
      },
    });
    const tag = htmlTag(markup);
    expect(tag).toContain("--color-wire:light-dark(#10b981, #10b981)");
    expect(tag).toContain("--color-wire-tint:light-dark(rgba(16, 185, 129, 0.1)");
    expect(tag).not.toContain("--color-bg");
    expect(tag).not.toContain("--color-wire-on-solid");
  });

  it("renders resolved theme-color metas and the bg bridge from a bg override", () => {
    const markup = renderLayout({
      loaderData: {
        root: rootData({
          tokens: { bg: "light-dark(#10b981, #10b981)" },
          themeColorLight: "#10b981",
          themeColorDark: "#10b981",
        }),
      },
    });
    expect(htmlTag(markup)).toContain("--color-bg:light-dark(#10b981, #10b981)");
    expect(markup).toContain(
      '<meta name="theme-color" media="(prefers-color-scheme: light)" content="#10b981"/>',
    );
    expect(markup).toContain(
      '<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#10b981"/>',
    );
  });

  it("falls back to no bridge and the canon pair without loader data (ErrorBoundary)", () => {
    const markup = renderLayout();
    expect(htmlTag(markup)).not.toContain("style=");
    expect(markup).toContain(
      '<meta name="theme-color" media="(prefers-color-scheme: light)" content="#fafafa"/>',
    );
  });
});

describe("Layout theme output", () => {
  it.each(["light", "dark"] as const)("bakes theme: %s into the opening <html> tag", (theme) => {
    const markup = renderLayout({ loaderData: { root: rootData(DEFAULT_BRAND, theme) } });
    expect(htmlTag(markup)).toContain(`data-theme="${theme}"`);
  });

  it("renders no data-theme and no boot script without a pin", () => {
    const markup = renderLayout({ loaderData: { root: rootData(DEFAULT_BRAND) } });
    expect(htmlTag(markup)).not.toContain("data-theme");
    // The FOUC boot script is retired: SSR itself carries the pin, so no
    // inline script (and no localStorage vocabulary) may appear.
    expect(markup).not.toContain("localStorage");
  });

  it("renders no data-theme without loader data (ErrorBoundary)", () => {
    const markup = renderLayout();
    expect(htmlTag(markup)).not.toContain("data-theme");
  });
});
