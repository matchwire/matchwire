import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { OG_FALLBACK } from "./i18n/og";
import { ogMeta } from "./i18n/og.server";
import { officialEntityScript } from "./official-entity";
import { Layout } from "./root";

const ORIGIN = "https://self-hosted.example.com";
// The legal name is not in the tree (it reaches the official deployment as
// `MW_OFFICIAL_LEGAL_NAME`); the fixture's operator is fictional.
const LEGAL_NAME = "Hoge Inc.";

const renderLayout = (
  hydrationData?: {
    loaderData: Record<string, ReturnType<typeof rootData>>;
  },
  childHandle?: Record<string, unknown>,
  pathname = "/",
) => {
  const Stub = createRoutesStub([
    {
      id: "root",
      path: "/",
      Component: () => (
        <Layout>
          <div />
        </Layout>
      ),
      children: [
        { index: true, handle: childHandle, Component: () => null },
        { path: "*", handle: childHandle, Component: () => null },
      ],
    },
  ]);
  return renderToStaticMarkup(<Stub initialEntries={[pathname]} hydrationData={hydrationData} />);
};

type Locale = "en" | "ja" | "zh-Hans" | "zh-Hant";

const rootData = (locale: Locale, official = false) => ({
  locale,
  i18nResources: {},
  i18nResourceLocales: locale,
  og: ogMeta(locale, ORIGIN),
  officialEntity: official ? officialEntityScript("app", undefined, LEGAL_NAME) : null,
});

const LD_JSON = /<script type="application\/ld\+json">(.*?)<\/script>/g;
const ldJsonScripts = (markup: string) => [...markup.matchAll(LD_JSON)].map((m) => m[1]);

describe("Layout og:* head output", () => {
  it("renders the resolved locale's card from loader data (ja)", () => {
    const markup = renderLayout({ loaderData: { root: rootData("ja") } });
    expect(markup).toContain(
      '<meta property="og:title" content="matchwire — あなたのキャリアに、代理人AIを。"/>',
    );
    // The app's single name="description" is the same locale-resolved value as og:description, so search
    // results and non-image unfurls cannot drift from the card.
    expect(markup).toContain(
      `<meta name="description" content="${ogMeta("ja", ORIGIN).ogDescription}"/>`,
    );
    expect(markup.match(/name="description"/g)).toHaveLength(1);
    expect(markup).toContain('<meta property="og:locale" content="ja_JP"/>');
    expect(markup).toContain('<meta property="og:locale:alternate" content="en_US"/>');
    expect(markup).toContain('<meta property="og:locale:alternate" content="zh_CN"/>');
    expect(markup).toContain('<meta property="og:locale:alternate" content="zh_TW"/>');
    expect(markup).toContain(`<meta property="og:image" content="${ORIGIN}/og-image-ja.png"/>`);
    expect(markup).not.toContain(`content="${ORIGIN}/og-image.png"`);
    // The production origin must never be hardcoded into the markup path.
    expect(markup).not.toContain("app.matchwire.ai");
  });

  it("renders the zh-Hant card with its og:locale declaration", () => {
    const markup = renderLayout({ loaderData: { root: rootData("zh-Hant") } });
    expect(markup).toContain('<meta property="og:locale" content="zh_TW"/>');
    expect(markup).toContain(
      `<meta property="og:image" content="${ORIGIN}/og-image-zh-hant.png"/>`,
    );
  });

  it("falls back to the static English card without loader data (ErrorBoundary rendering)", () => {
    const markup = renderLayout();
    expect(markup).toContain(
      '<meta property="og:title" content="matchwire — Your career, represented."/>',
    );
    expect(markup).toContain('<meta property="og:locale" content="en_US"/>');
    expect(markup).toContain('<meta property="og:locale:alternate" content="ja_JP"/>');
    // Without loader data the single name="description" degrades with the rest of the card.
    expect(markup).toContain(`<meta name="description" content="${OG_FALLBACK.ogDescription}"/>`);
    expect(markup.match(/name="description"/g)).toHaveLength(1);
    // Without loader data no origin can be derived, so the fallback og:image is root-relative —
    // degrade, never a fabricated absolute URL.
    expect(markup).toContain('<meta property="og:image" content="/og-image.png"/>');
    expect(markup).not.toContain("app.matchwire.ai");
  });
});

describe("Layout social-card handshake (the anonymous public job page)", () => {
  it("keeps one og:title / og:description / description on every ordinary route", () => {
    const markup = renderLayout({ loaderData: { root: rootData("ja") } });
    expect(markup.match(/property="og:title"/g)).toHaveLength(1);
    expect(markup.match(/property="og:description"/g)).toHaveLength(1);
    expect(markup.match(/name="description"/g)).toHaveLength(1);
  });

  it("steps the static trio aside for a matched route that declares handle.ownsSocialMeta — every other head tag stays", () => {
    const markup = renderLayout({ loaderData: { root: rootData("ja") } }, { ownsSocialMeta: true });
    expect(markup).not.toContain('property="og:title"');
    expect(markup).not.toContain('property="og:description"');
    expect(markup).not.toContain('name="description"');
    expect(markup).toContain('<meta property="og:site_name" content="matchwire"/>');
    expect(markup).toContain('<meta property="og:type" content="website"/>');
    expect(markup).toContain('<meta property="og:locale" content="ja_JP"/>');
    expect(markup).toContain(`<meta property="og:image" content="${ORIGIN}/og-image-ja.png"/>`);
    expect(markup).toContain('<meta name="twitter:card" content="summary_large_image"/>');
  });

  it("a handle without the flag, or with a non-true value, keeps the trio", () => {
    expect(renderLayout({ loaderData: { root: rootData("ja") } }, { other: true })).toContain(
      'property="og:title"',
    );
    expect(
      renderLayout({ loaderData: { root: rootData("ja") } }, { ownsSocialMeta: "yes" }),
    ).toContain('property="og:title"');
  });
});

describe("Layout official-entity JSON-LD (docs/decisions/0244)", () => {
  const OFFICIAL = { loaderData: { root: rootData("ja", true) } };

  it("emits exactly one ld+json script on the official origin, byte-identical across the four locales", () => {
    const scripts = (["en", "ja", "zh-Hans", "zh-Hant"] as const).map((locale) =>
      ldJsonScripts(renderLayout({ loaderData: { root: rootData(locale, true) } })),
    );
    for (const perLocale of scripts) {
      expect(perLocale).toHaveLength(1);
      expect(perLocale[0]).toBe(officialEntityScript("app", undefined, LEGAL_NAME));
    }
    expect(new Set(scripts.map(([script]) => script)).size).toBe(1);
    const graph = JSON.parse(scripts[0]?.[0] ?? "") as { "@graph": { "@id": string }[] };
    expect(graph["@graph"].map((node) => node["@id"])).toEqual([
      "https://matchwire.ai/#organization",
      "https://app.matchwire.ai/#app",
    ]);
  });

  it("emits it before <Meta />'s route tags, inside <head>", () => {
    const markup = renderLayout(OFFICIAL);
    const head = markup.slice(markup.indexOf("<head>"), markup.indexOf("</head>"));
    expect(ldJsonScripts(head)).toHaveLength(1);
    expect(head.indexOf('type="application/ld+json"')).toBeGreaterThan(
      head.indexOf('name="twitter:card"'),
    );
  });

  it("emits nothing on a self-hosted origin, and the markup still never names the production origin", () => {
    const markup = renderLayout({ loaderData: { root: rootData("ja") } });
    expect(markup).not.toContain("ld+json");
    expect(markup).not.toContain("app.matchwire.ai");
    expect(markup).not.toContain(LEGAL_NAME);
    // The same fixture does carry the name on the official origin, so the
    // absence above is the origin's doing, not an empty fixture's.
    expect(renderLayout(OFFICIAL)).toContain(LEGAL_NAME);
  });

  it("emits nothing without loader data (ErrorBoundary rendering)", () => {
    expect(renderLayout()).not.toContain("ld+json");
  });

  it("emits nothing on the public job documents even on the official origin — the path predicate alone decides", () => {
    for (const pathname of [
      "/public/jobs",
      "/public/jobs/",
      "/public/jobs/0f9d3c1a-4b8e-4c2d-9a1e-2f3b4c5d6e7f",
    ]) {
      expect(renderLayout(OFFICIAL, undefined, pathname)).not.toContain("ld+json");
      // Independent of the social-card handshake: a job page that also owns its
      // social meta stays without the entity graph, and one that does not too.
      expect(renderLayout(OFFICIAL, { ownsSocialMeta: true }, pathname)).not.toContain("ld+json");
    }
    for (const pathname of ["/", "/signin", "/org/signin", "/welcome", "/public/jobs/x/y"]) {
      expect(ldJsonScripts(renderLayout(OFFICIAL, undefined, pathname))).toHaveLength(1);
    }
  });
});
