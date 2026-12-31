import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, RouterContextProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { thrownRouteError } from "./components/shell/route-error-test-fixture";
import { I18N_NAMESPACES } from "./i18n/config";
import { ENTRANCE_NAMESPACES, ENTRANCE_PATHS } from "./i18n/entrance";
import { i18nextMiddleware } from "./i18n/i18next.server";
import { resetOgWarnings } from "./i18n/og.server";
import { I18nProvider } from "./i18n/provider";
import { restCatalogVersion } from "./i18n/resources.server";
import { officialEntityScript } from "./official-entity";
import {
  officialEntityScriptForOrigin,
  resetOfficialEntityWarnings,
} from "./official-entity.server";
import {
  entranceCatalogFake,
  restCatalogFake,
  writtenEditionCatalogs,
} from "./testing/edition-catalogs-written";
import { ErrorBoundary, loader } from "./root";

vi.mock("@sentry/react-router", () => ({ captureException: vi.fn() }));

type ErrorBoundaryProps = Parameters<typeof ErrorBoundary>[0];

/**
 * Mirror the root-loader failure path: initialize an empty English catalog and
 * render the boundary inside router context because its home action is a Link.
 */
function renderRootBoundary(error: unknown): string {
  return renderToStaticMarkup(
    <I18nProvider locale={undefined} resources={undefined}>
      <MemoryRouter>
        <ErrorBoundary {...({ error } as ErrorBoundaryProps)} />
      </MemoryRouter>
    </I18nProvider>,
  );
}

describe("root ErrorBoundary", () => {
  it("uses English defaultValue without exposing raw keys in an empty catalog", async () => {
    const error = await thrownRouteError({}, { status: 404 });
    const html = renderRootBoundary(error);
    expect(html).toContain("Page not found");
    expect(html).toContain("The requested page could not be found.");
    expect(html).not.toContain("notFound.title");
    expect(html).not.toContain("notFound.message");
    expect(html).not.toContain("error.title");
  });

  it("prefers server-localized error.data text", async () => {
    const error = await thrownRouteError("The server could not find this page.", {
      status: 404,
    });
    const html = renderRootBoundary(error);
    expect(html).toContain("The server could not find this page.");
  });

  it("uses design tokens instead of bare HTML", async () => {
    const error = await thrownRouteError({}, { status: 404 });
    const html = renderRootBoundary(error);
    expect(html).toContain('<main class="');
    expect(html).toContain("text-page");
    expect(html).toContain("text-fg-muted");
    expect(html).not.toContain("<main><h1>");
  });
});

/** Run the root loader under the i18n middleware, the way the router does. */
async function runRootLoader(url: string, headers: Record<string, string> = {}) {
  const request = new Request(url, { headers });
  const context = new RouterContextProvider();
  let result: Awaited<ReturnType<typeof loader>> | undefined;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await loader({ request, context, params: {} } as unknown as Parameters<
      typeof loader
    >[0]);
    return new Response(null);
  });
  if (result === undefined) throw new Error("loader produced no result");
  return result;
}

describe("root loader — officialEntity follows the og:image origin (docs/decisions/0244)", () => {
  // The legal name is not in the tree; the fixture's operator is fictional.
  const LEGAL_NAME = "Hoge Inc.";

  beforeEach(() => {
    // An exported MW_PUBLIC_WEB_URL on a dev machine must not leak into the env-unset cases,
    // and neither may an exported legal name.
    vi.stubEnv("MW_PUBLIC_WEB_URL", "");
    vi.stubEnv("MW_OFFICIAL_LEGAL_NAME", LEGAL_NAME);
    resetOgWarnings();
    resetOfficialEntityWarnings();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("is the script when MW_PUBLIC_WEB_URL normalizes to the official origin (trailing slash and all)", async () => {
    vi.stubEnv("MW_PUBLIC_WEB_URL", "https://app.matchwire.ai/");
    const data = await runRootLoader("http://internal:3000/");
    expect(data.officialEntity).toBe(officialEntityScript("app"));
    expect(data.officialEntity).toContain(`"legalName":"${LEGAL_NAME}"`);
    expect(data.og.ogImageUrl).toBe("https://app.matchwire.ai/og-image.png");
  });

  it("on the official origin without MW_OFFICIAL_LEGAL_NAME: the script without legalName, and one warning per process", async () => {
    vi.stubEnv("MW_PUBLIC_WEB_URL", "https://app.matchwire.ai");
    vi.stubEnv("MW_OFFICIAL_LEGAL_NAME", "");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const first = await runRootLoader("http://internal:3000/");
    expect(first.officialEntity).toBe(officialEntityScript("app", undefined, undefined));
    expect(first.officialEntity).not.toContain("legalName");
    expect(JSON.parse(first.officialEntity ?? "")["@graph"][0]).toMatchObject({
      "@type": "Organization",
      name: "matchwire",
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("MW_OFFICIAL_LEGAL_NAME");
    expect(warn.mock.calls[0]?.[0]).not.toContain(LEGAL_NAME);
    const second = await runRootLoader("http://internal:3000/signin");
    expect(second.officialEntity).toBe(first.officialEntity);
    expect(warn).toHaveBeenCalledTimes(1);
    // The variable is read per request: set between two requests, the next script carries it.
    vi.stubEnv("MW_OFFICIAL_LEGAL_NAME", LEGAL_NAME);
    expect((await runRootLoader("http://internal:3000/")).officialEntity).toContain(LEGAL_NAME);
  });

  it("is null on a self-hosted MW_PUBLIC_WEB_URL, and no warning is raised there even without the legal name", async () => {
    vi.stubEnv("MW_PUBLIC_WEB_URL", "https://self-hosted.example.com");
    vi.stubEnv("MW_OFFICIAL_LEGAL_NAME", "");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await runRootLoader("http://internal:3000/")).officialEntity).toBeNull();
    expect(officialEntityScriptForOrigin("https://self-hosted.example.com")).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  it("without the env, follows the request's own origin: the official host gets the script, localhost null", async () => {
    expect(
      (
        await runRootLoader("http://internal:3000/", {
          host: "app.matchwire.ai",
          "x-forwarded-proto": "https",
        })
      ).officialEntity,
    ).toBe(officialEntityScript("app"));
    expect(
      (await runRootLoader("http://localhost:5173/", { host: "localhost:5173" })).officialEntity,
    ).toBeNull();
    // Same host on plain http is another origin — the match is the whole origin, not the host.
    expect(
      (await runRootLoader("http://app.matchwire.ai/", { host: "app.matchwire.ai" }))
        .officialEntity,
    ).toBeNull();
  });
});

describe("root loader — a sign-up entrance carries the entrance namespaces only (ADR-0099)", () => {
  const LOCALES = ["en", "ja", "zh-Hans", "zh-Hant"] as const;
  const load = (path: string, locale: string) =>
    runRootLoader(`http://internal:3000${path}`, { cookie: `mw_locale=${locale}` });
  const namespacesOf = (data: Awaited<ReturnType<typeof runRootLoader>>, locale: string) =>
    Object.keys(data.i18nResources[locale as keyof typeof data.i18nResources] ?? {}).sort();

  it.each(ENTRANCE_PATHS.flatMap((path) => LOCALES.map((locale) => [path, locale] as const)))(
    "%s in %s: the entrance namespaces for the locale and en, and the address of the rest",
    async (path, locale) => {
      const data = await load(path, locale);
      expect(data.locale).toBe(locale);
      expect(data.i18nTier).toBe("entrance");
      expect(data.i18nResourceLocales).toBe(locale === "en" ? "en" : `${locale},en`);
      expect(namespacesOf(data, locale)).toEqual([...ENTRANCE_NAMESPACES].sort());
      expect(namespacesOf(data, "en")).toEqual([...ENTRANCE_NAMESPACES].sort());
      expect(data.i18nRestHref).toBe(`/api/i18n/${locale}/${restCatalogVersion(locale)}`);
    },
  );

  it.each(["/signin/"])("%s: a trailing slash is the same entrance", async (path) => {
    expect((await load(path, "ja")).i18nTier).toBe("entrance");
  });

  it.each([
    ...LOCALES.map((locale) => ["/", locale] as const),
    ["/signin/extra", "zh-Hans"],
    ["/org/signup/other", "zh-Hant"],
    ["/org/invite?token=x", "ja"],
    ["/public/jobs", "ja"],
    ["/nowhere", "en"],
  ] as const)("%s in %s: every namespace, and nothing left to fetch", async (path, locale) => {
    const data = await load(path, locale);
    expect(data.i18nTier).toBe("full");
    expect(data.i18nRestHref).toBeNull();
    expect(namespacesOf(data, locale)).toEqual([...I18N_NAMESPACES].sort());
    expect(namespacesOf(data, "en")).toEqual([...I18N_NAMESPACES].sort());
  });
});

describe("root loader — in a build made with an EE web module, a namespace travels in its tier", () => {
  const LOCALES = ["en", "ja", "zh-Hans", "zh-Hant"] as const;

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  /** The namespaces a document carries per language, from a root evaluated afresh as that build's. */
  async function documentNamespaces(entries: readonly unknown[], path: string, locale: string) {
    vi.resetModules();
    vi.stubEnv("MW_EDITION_WEB_CATALOGS", writtenEditionCatalogs(entries));
    const root = await import("./root");
    const { i18nextMiddleware: middleware } = await import("./i18n/i18next.server");
    const { restCatalogVersion: version } = await import("./i18n/resources.server");
    const request = new Request(`http://internal:3000${path}`, {
      headers: { cookie: `mw_locale=${locale}` },
    });
    const context = new RouterContextProvider();
    let data: Awaited<ReturnType<typeof root.loader>> | undefined;
    await middleware({ request, context, params: {} } as never, async () => {
      data = await root.loader({ request, context, params: {} } as unknown as Parameters<
        typeof root.loader
      >[0]);
      return new Response(null);
    });
    if (data === undefined) throw new Error("loader produced no result");
    const resources: Record<string, Record<string, unknown>> = data.i18nResources;
    return { data, resources, restVersion: version(locale as (typeof LOCALES)[number]) };
  }

  it.each(LOCALES)(
    "%s: a namespace written for the rest is not in the entrance document, whose rest address names it",
    async (locale) => {
      const { data, resources, restVersion } = await documentNamespaces(
        [restCatalogFake()],
        "/signin",
        locale,
      );
      expect(data.i18nTier).toBe("entrance");
      for (const namespaces of Object.values(resources)) {
        expect(Object.keys(namespaces).sort()).toEqual([...ENTRANCE_NAMESPACES].sort());
      }
      expect(restVersion).not.toBe(restCatalogVersion(locale));
      expect(data.i18nRestHref).toBe(`/api/i18n/${locale}/${restVersion}`);
    },
  );

  it.each(LOCALES)(
    "%s: the same namespace is in a document outside the entrance",
    async (locale) => {
      const { data, resources } = await documentNamespaces([restCatalogFake()], "/", locale);
      expect(data.i18nTier).toBe("full");
      expect(Object.keys(resources).sort()).toEqual(
        locale === "en" ? ["en"] : ["en", locale].sort(),
      );
      for (const [chainLocale, namespaces] of Object.entries(resources)) {
        expect(Object.keys(namespaces).sort()).toEqual(
          [...I18N_NAMESPACES, "testEeCatalog"].sort(),
        );
        expect(namespaces.testEeCatalog).toStrictEqual({ word: `test-ee word (${chainLocale})` });
      }
    },
  );

  it.each(ENTRANCE_PATHS.flatMap((path) => LOCALES.map((locale) => [path, locale] as const)))(
    "%s in %s: a namespace written for the entrance is in the entrance document",
    async (path, locale) => {
      const { data, resources, restVersion } = await documentNamespaces(
        [restCatalogFake(), entranceCatalogFake()],
        path,
        locale,
      );
      expect(data.i18nTier).toBe("entrance");
      for (const [chainLocale, namespaces] of Object.entries(resources)) {
        expect(Object.keys(namespaces).sort()).toEqual(
          [...ENTRANCE_NAMESPACES, "testEeEntrance"].sort(),
        );
        expect(namespaces.testEeEntrance).toStrictEqual({ word: `test-ee word (${chainLocale})` });
      }
      expect(data.i18nRestHref).toBe(`/api/i18n/${locale}/${restVersion}`);
    },
  );
});
