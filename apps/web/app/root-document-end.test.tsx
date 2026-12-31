import type { documentEndPoint, WebFragmentProps } from "@matchwire/edition";
import { type ComponentType, useContext } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nContext } from "react-i18next";
import { createRoutesStub, Outlet, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_THEME_COLOR_DARK, DEFAULT_THEME_COLOR_LIGHT } from "./brand";
import { ogMeta } from "./i18n/og.server";
import { Layout } from "./root";

const table = vi.hoisted(() => ({ components: {} as Record<string, unknown> }));

vi.mock("./edition-web-fragment-table", () => ({
  get editionWebFragmentComponents() {
    return table.components;
  },
}));

afterEach(() => {
  table.components = {};
});

/**
 * Says where and in which language it was rendered, and what it was handed.
 * The language comes from the provider around it alone: outside the provider
 * there is none to say.
 */
function Marker(props: WebFragmentProps<typeof documentEndPoint>) {
  const { pathname } = useLocation();
  const language = useContext(I18nContext)?.i18n?.language ?? "none";
  return <aside data-marker={`${pathname}|${language}|${Object.keys(props).length}`}>marker</aside>;
}

const markerAt = (path: string) => `<aside data-marker="${path}|ja|0">marker</aside>`;

const withMarker = () => {
  table.components = { "document.end": Marker as ComponentType<never> };
};

const rootData = {
  locale: "ja",
  i18nResources: {},
  i18nResourceLocales: "ja",
  og: ogMeta("ja", "https://app.example.com"),
  brand: {
    tokens: null,
    themeColorLight: DEFAULT_THEME_COLOR_LIGHT,
    themeColorDark: DEFAULT_THEME_COLOR_DARK,
  },
  theme: null,
};

const page = (path: string) => ({ path, Component: () => <main>page</main> });

/**
 * The root as the framework builds it: `Layout` around the page, and around
 * the root boundary's face when an error reaches it.
 */
const renderDocument = (
  path: string,
  { root = true, forbidden = false }: { root?: boolean; forbidden?: boolean } = {},
) => {
  const Stub = createRoutesStub([
    {
      id: "root",
      path: "/",
      Component: () => (
        <Layout>
          <Outlet />
        </Layout>
      ),
      ErrorBoundary: () => (
        <Layout>
          <main>error</main>
        </Layout>
      ),
      children: [
        { index: true, Component: () => <main>page</main> },
        page("signin"),
        page("public/jobs"),
        page("profile"),
        page("pools"),
        page("*"),
      ],
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={[path]}
      hydrationData={{
        loaderData: root ? { root: rootData } : {},
        errors: forbidden
          ? { root: { status: 403, statusText: "Forbidden", internal: false, data: null } }
          : null,
      }}
    />,
  );
};

/** Signed-out pages, signed-in pages, and a path that only the catch-all route answers. */
const PATHS = ["/signin", "/", "/public/jobs", "/profile", "/pools", "/nowhere"];

/** The layout's own residents render no markup at rest, so the component directly follows the page. */
describe("the document's end", () => {
  it.each(PATHS)("renders the build's component once, after the page: %s", (path) => {
    withMarker();
    const markup = renderDocument(path);
    expect(markup.split("data-marker=")).toHaveLength(2);
    expect(markup).toContain(`<main>page</main>${markerAt(path)}`);
  });

  it("renders the component after the root boundary's page too", () => {
    withMarker();
    const markup = renderDocument("/profile", { forbidden: true });
    expect(markup.split("data-marker=")).toHaveLength(2);
    expect(markup).toContain(`<main>error</main>${markerAt("/profile")}`);
  });

  it.each(PATHS)("changes nothing else in the document: %s", (path) => {
    const without = renderDocument(path);
    expect(without).not.toContain("data-marker=");
    withMarker();
    expect(renderDocument(path).replace(markerAt(path), "")).toBe(without);
  });

  it("renders nothing in a document that has no root data", () => {
    const without = renderDocument("/", { root: false });
    withMarker();
    expect(renderDocument("/", { root: false })).toBe(without);
    expect(without).not.toContain("data-marker=");
  });
});
