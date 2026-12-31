import { OperatorHelpContext } from "./components/operator-help";
import { operatorHelp } from "./operator-help.server";
import "./app.css";
import { documentEndPoint } from "@matchwire/edition";
import type { CSSProperties, ReactNode } from "react";
import {
  Links,
  Meta,
  Outlet,
  Scripts,
  ScrollRestoration,
  useMatches,
  useLocation,
  useRouteLoaderData,
} from "react-router";
import type { Route } from "./+types/root";
import { DecisionUndoSender } from "./components/decision-undo-sender";
import { DraftDiscardSender } from "./components/draft-discard-sender";
import { FragmentPoint } from "./components/fragment-point";
import { LandingFocus } from "./components/landing-focus";
import { NavigationProgress } from "./components/navigation-progress";
import { PolicyLinksContext } from "./components/policy-links";
import { RouteErrorContent, shellErrorTitle } from "./components/shell/route-error";
import { Toaster } from "./components/ui/toast";
import { wholeCatalogBeforeLeavingEntrance } from "./i18n/client-catalog";
import { DEFAULT_LOCALE } from "./i18n/config";
import { catalogTierFor, restCatalogHref } from "./i18n/entrance";
import { getFixedTForLocale, getLocale, i18nextMiddleware } from "./i18n/i18next.server";
import { OG_FALLBACK } from "./i18n/og";
import { ogImageOrigin, ogMeta } from "./i18n/og.server";
import { I18nProvider } from "./i18n/provider";
import { WholeCatalogGate } from "./i18n/whole-catalog-gate";
import { outerRedirectWins } from "./lib/outer-redirect";
import { RouteCodeAhead } from "./lib/route-code-ahead";
import { ForgetLeftSend } from "./lib/use-send-failed";
import { DEFAULT_THEME_COLOR_DARK, DEFAULT_THEME_COLOR_LIGHT } from "./brand";
import { resolveBrand } from "./brand.server";
import { formContentTypeGate } from "./content-type-gate.server";
import { idPathCasing } from "./id-path-casing.server";
import {
  clientChainResources,
  entranceChainResources,
  restCatalogVersion,
} from "./i18n/resources.server";
import { previewGate } from "./preview-gate.server";
import { isPublicIndexingPath } from "./indexing";
import { indexingPolicy } from "./indexing.server";
import { configuredLegalDocuments } from "./legal-documents.server";
import { officialEntityScriptForOrigin } from "./official-entity.server";
import { InitialThemeContext } from "./components/shell/theme-toggle";
import { anonymousProfileResponse } from "./anonymous-profile-return.server";
import { parseThemeCookie } from "./theme";

// The indexing boundary wraps early gates as well as route responses. Deployment gate
// (ADR-0094): inert unless MW_BASIC_AUTH is set. The Content-Type gate rejects non-form bodies
// with 415 before an action can turn `formData()` TypeError into a 500. A path that spells a uuid with a
// capital is then sent to its lower-case address, after the gates that refuse whatever the spelling and
// before anything of the app runs. The i18n middleware (ADR-0099) then resolves locale once per request.
export const middleware: Route.MiddlewareFunction[] = [
  anonymousProfileResponse,
  indexingPolicy,
  previewGate,
  formContentTypeGate,
  idPathCasing,
  i18nextMiddleware,
];

// A document that opened on a sign-up entrance holds the entrance namespaces only. Before the first page
// outside the entrance renders, the rest arrives once; a destination inside the entrance waits for nothing.
// A move whose reads split across requests follows the outer redirect, as one request does (lib/outer-redirect).
export const clientMiddleware: Route.ClientMiddlewareFunction[] = [
  wholeCatalogBeforeLeavingEntrance,
  outerRedirectWins("root"),
];

// Send only the resolved locale and its fallback chain (`zh-Hant` visit = `zh-Hant` + `en`); unrelated catalogs
// never reach the client. A sign-up entrance (`i18n/entrance.ts`) receives that chain's entrance namespaces
// and the address of the rest; every other path receives every namespace.
export async function loader({ request, context }: Route.LoaderArgs) {
  const locale = getLocale(context);
  const i18nTier = catalogTierFor(new URL(request.url).pathname);
  const isEntranceDocument = i18nTier === "entrance";
  const i18nResources = isEntranceDocument
    ? entranceChainResources(locale)
    : clientChainResources(locale);
  // MW_PUBLIC_WEB_URL's origin, else the request's own — share one origin across public links and metadata.
  const origin = ogImageOrigin(request);
  const { links } = operatorHelp(origin, locale);
  const t = getFixedTForLocale(locale);
  return {
    locale,
    i18nResources,
    // og:* head values for the resolved locale. FB sees the alternates below and re-scrapes each
    // locale with `X-Facebook-Locale`, which `resolveLocale` honours after cookie and a canonical URL hint.
    // The og:image origin derives from MW_PUBLIC_WEB_URL ?? the request's own origin — no hardcoded
    // production origin, so a self-hosted instance's card points at itself.
    og: ogMeta(locale, origin),
    operatorHelp: { visitor: links(), candidate: links("candidate"), employer: links("employer") },
    // The operator's policies for the pages without a session. The versions stay on the server.
    policyLinks: configuredLegalDocuments().map(({ kind, url }) => ({ kind, url })),
    // The official entity's JSON-LD names the operator by legal name, so only
    // the official origin emits it: a self-hosted instance, a dev, PR or local
    // instance serves another operator (or none) and gets null
    // (docs/decisions/0244). The origin match is a fact, not a setting — the
    // `@id`s ARE the official origins. The text rides loader data so the
    // constants stay out of the client bundle.
    officialEntity: officialEntityScriptForOrigin(origin),
    // Expose the resource slice received by SSR and hydration for DOM verification. This contains only public
    // locale names, never catalog contents or personal data.
    i18nResourceLocales: Object.keys(i18nResources).join(","),
    // Which tier the document carries, and where the rest of an entrance document's catalog is served.
    i18nTier,
    i18nRestHref: isEntranceDocument ? restCatalogHref(locale, restCatalogVersion(locale)) : null,
    // Instance brand override (ADR-0123): resolved server-side from
    // MW_BRAND_*; null tokens on an unset instance keep output byte-identical.
    brand: resolveBrand(),
    // A pinned theme rides the request cookie into `<html data-theme>` below:
    // declared in the React tree, the attribute survives hydration and any
    // client tree regeneration. null (absent/invalid cookie) renders no
    // attribute and leaves Auto to CSS `prefers-color-scheme`.
    theme: parseThemeCookie(request.headers.get("cookie")),
    // The tab titles of the faces this module's boundary draws (`meta` below).
    errorTitles: {
      notFound: t("common:notFound.metaTitle"),
      forbidden: t("common:forbidden.metaTitle"),
      failed: t("common:error.metaTitle"),
    },
  };
}

/**
 * The tab title of the faces the root boundary draws — the pages outside both
 * shells. A thrown response binds to the nearest boundary and `<Meta>` then
 * reads the matches only up to it, so the title of those faces comes from
 * here: the three the shells name (D-345). This module's own loader failing
 * leaves no catalog in hand and keeps the bare product name. Without an error
 * it returns nothing: `<Meta>` hands a parent's `meta` to a child that has
 * none, so a title here would change the pages that set no title of their own.
 */
export function meta({ loaderData, error }: Route.MetaArgs) {
  // `<Meta>` hands `null` when nothing was thrown.
  if (error === null || error === undefined) return [];
  if (loaderData === undefined) return [{ title: "matchwire" }];
  return [{ title: shellErrorTitle(error, loaderData.errorTitles) }];
}

// Locale changes only through document navigation (`/api/locale` → redirect), so client transitions need not
// revalidate root and resend catalogs.
export const shouldRevalidate = () => false;

export function Layout({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  // An error boundary can render without loader data. Use English for both the document
  // and its preview card in that case.
  const data = useRouteLoaderData<typeof loader>("root");
  const og = data?.og ?? OG_FALLBACK;
  const brand = data?.brand;
  const officialEntity = data?.officialEntity ?? null;
  // A route that describes ONE entity (the anonymous public job page) owns
  // the social card: it declares `handle.ownsSocialMeta` and emits its own
  // og:title / og:description / description, so the static trio below steps
  // aside for it — every other head tag stays. Without the handshake the
  // page would carry two og:title tags and scrapers pick either.
  const routeOwnsSocialMeta = useMatches().some(
    (match) => (match.handle as { ownsSocialMeta?: unknown } | undefined)?.ownsSocialMeta === true,
  );
  return (
    <html
      lang={data?.locale ?? DEFAULT_LOCALE}
      data-i18n-resources={data?.i18nResourceLocales ?? DEFAULT_LOCALE}
      data-i18n-tier={data?.i18nTier ?? "full"}
      // §12 pin, SSR-baked: server HTML itself carries the pinned theme (no
      // FOUC, no boot script), and ErrorBoundary rendering without loader
      // data falls back to Auto like `lang`'s en fallback.
      data-theme={data?.theme ?? undefined}
      // The instance-brand bridge (guard rule 3's permanently allowed form,
      // ADR-0123): value substitution rides the cascade after @theme, so every
      // wire/bg utility follows without @theme edits. All-undefined values
      // render NO style attribute — an unset instance stays byte-identical.
      style={
        {
          "--color-wire": brand?.tokens?.wire,
          "--color-wire-text": brand?.tokens?.wireText,
          "--color-wire-solid": brand?.tokens?.wireSolid,
          "--color-wire-tint": brand?.tokens?.wireTint,
          "--color-wire-tint-strong": brand?.tokens?.wireTintStrong,
          "--color-bg": brand?.tokens?.bg,
        } as CSSProperties
      }
    >
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        {isPublicIndexingPath(pathname) ? null : <meta name="robots" content="noindex" />}
        {/* Brand tags are static here, not a root meta export: in React Router 7 a
            route's meta replaces its ancestors', so a root export would drop these
            on every route that sets its own title. */}
        <link rel="icon" href="/favicon.ico" sizes="32x32" />
        <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
        <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
        <link rel="manifest" href="/site.webmanifest" />
        {/* §3 background pair, brand-resolvable: the browser chrome
            color cannot read CSS tokens, so the loader passes the resolved
            values; ErrorBoundary rendering falls back to the canon pair. */}
        <meta
          name="theme-color"
          media="(prefers-color-scheme: light)"
          content={brand?.themeColorLight ?? DEFAULT_THEME_COLOR_LIGHT}
        />
        <meta
          name="theme-color"
          media="(prefers-color-scheme: dark)"
          content={brand?.themeColorDark ?? DEFAULT_THEME_COLOR_DARK}
        />
        <meta property="og:site_name" content="matchwire" />
        <meta property="og:type" content="website" />
        {routeOwnsSocialMeta ? null : (
          <>
            <meta property="og:title" content={og.ogTitle} />
            {/* `honest-landing-copy.test.ts` guards these `common:og.*` values against
                promising the direct-deal engine docs/decisions/0119 abandoned — same
                line as landing.lead. That guard scans this file whole, so the retired
                feature is named by ADR number here, never by its own word. og:image
                points at THIS app's own origin (apps/web/public/og-image*.png), not
                the marketing site's. */}
            <meta property="og:description" content={og.ogDescription} />
            {/* The app's only name="description", locale-resolved from the same catalog
                value so search results cannot drift from the card. A route `meta` export
                emitting a second one would render both — which is exactly why the
                owning route above takes the trio over instead. */}
            <meta name="description" content={og.ogDescription} />
          </>
        )}
        <meta property="og:locale" content={og.ogLocale} />
        {og.ogLocaleAlternates.map((alternate) => (
          <meta key={alternate} property="og:locale:alternate" content={alternate} />
        ))}
        <meta property="og:image" content={og.ogImageUrl} />
        <meta property="og:image:width" content="1200" />
        <meta property="og:image:height" content="630" />
        <meta name="twitter:card" content="summary_large_image" />
        {/* The official entity's JSON-LD (docs/decisions/0244): the organization
            and the product under the site's `@id`s. Only on the official origin
            (loader-decided; ErrorBoundary rendering without loader data
            degrades to none, like `lang`), and never on the public job
            documents, whose own JobPosting is the one JSON-LD they carry. */}
        {officialEntity !== null && !isPublicIndexingPath(pathname) ? (
          <script
            type="application/ld+json"
            // biome-ignore lint/security/noDangerouslySetInnerHtml: This embeds JSON.stringify output of constants with `<` escaped (officialEntityScript, server-side).
            dangerouslySetInnerHTML={{ __html: officialEntity }}
          />
        ) : null}
        <Meta />
        <Links />
      </head>
      <body>
        {/*
         * Rendering i18n is created synchronously on both server and client from the same root-loader data
         * (`provider.tsx`), structurally preventing hydration mismatch.
         */}
        <I18nProvider
          locale={data?.locale}
          resources={data?.i18nResources}
          tier={data?.i18nTier}
          restHref={data?.i18nRestHref}
        >
          {/* The cookie's pin, read once above, so the theme pill's first
              render names the same mode the SSR `data-theme` carries (D-234). */}
          <InitialThemeContext.Provider value={data?.theme ?? null}>
            <OperatorHelpContext.Provider value={data?.operatorHelp}>
              <PolicyLinksContext.Provider value={data?.policyLinks}>
                <WholeCatalogGate>{children}</WholeCatalogGate>
              </PolicyLinksContext.Provider>
            </OperatorHelpContext.Provider>
          </InitialThemeContext.Provider>
          {/* The single global navigation indicator is a blocking
              overlay; the signal runs the wire between the two pads. */}
          <NavigationProgress />
          {/* The landing after a submission that changed the page: focus moves
              to the destination's heading so the place is read. */}
          <LandingFocus />
          {/* A send cut off on a page is forgotten once that page is left,
              whatever page the move lands on (D-248). */}
          <ForgetLeftSend />
          {/* Code is read ahead once the document has loaded, the router
              has none of the page's own reads or moves out and the browser
              is idle — the routes without a page, and every route of the
              role on screen — so a first use while the line is down never
              reloads the document (docs/decisions/0261). */}
          <RouteCodeAhead />
          {/* The resident decision-undo sender: delivers toast undo after
              the issuing surface unmounts (docs/decisions/0138 rule 3). */}
          <DecisionUndoSender />
          {/* The duplicate's undo: the same rule for a job's new draft. */}
          <DraftDiscardSender />
          {/* The end of the document: the one place a module's component rides
              every page. It stays mounted across client moves between pages,
              except a move onto or off the root boundary's page. A document
              without root data has no catalog, so nothing is drawn. */}
          {data ? <FragmentPoint point={documentEndPoint} /> : null}
        </I18nProvider>
        {/* The single toast outlet receives every route's toast(). */}
        <Toaster />
        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
}

export default function App() {
  return <Outlet />;
}

/**
 * Root boundary: the final defense for errors not caught by shell boundaries (`layouts/*-shell.tsx`). If the
 * root loader fails, `I18nProvider` initializes with an empty catalog, but `RouteErrorContent` uses
 * `defaultValue` to prevent raw key exposure (ADR-0099). It also centralizes Sentry reporting for non-route
 * errors.
 */
export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  return <RouteErrorContent error={error} />;
}
