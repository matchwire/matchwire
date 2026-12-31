/**
 * Server-side OGP builder and og:image origin resolver. The root loader resolves the request
 * locale once (middleware), derives the og:image origin once per request, and calls `ogMeta` to fill the static
 * head's og:* values: catalog title/description, the `og:locale` declaration plus the three alternates (FB
 * re-scrapes each alternate with `X-Facebook-Locale`, which `resolveLocale` maps back to a SupportedLocale),
 * and the locale's og-image file on the derived origin.
 *
 * Origin derivation: `MW_PUBLIC_WEB_URL` when it parses as an http(s) URL (normalized to its origin);
 * otherwise `publicOriginFromRequest` (shared with auth mail, which needs the same public origin for its
 * links). A set-but-unparseable env value warns once per process and degrades to the request derivation,
 * never breaks.
 */

import { publicOriginFromRequest } from "../auth/request-origin.server";
import { OG_LOCALE, SUPPORTED_LOCALES, type SupportedLocale } from "./config";
import { getFixedTForLocale } from "./i18next.server";
import type { OgMeta } from "./og";

const warned = new Set<string>();

/** Warn once per key per process; repeated requests stay silent (same pattern as `brand.server.ts`). */
function warnOnce(key: string, message: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(message);
}

/** Test-only seam: forget which warnings fired. */
export function resetOgWarnings(): void {
  warned.clear();
}

/** `MW_PUBLIC_WEB_URL` normalized to its http(s) origin, or null (set-but-unparseable warns once). */
function envOrigin(): string | null {
  const raw = process.env.MW_PUBLIC_WEB_URL;
  if (raw === undefined || raw === "") return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    warnOnce(
      "MW_PUBLIC_WEB_URL:unparseable",
      `MW_PUBLIC_WEB_URL="${raw}" is not a valid URL — deriving the og:image origin from the request instead`,
    );
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    warnOnce(
      "MW_PUBLIC_WEB_URL:non-http",
      `MW_PUBLIC_WEB_URL="${raw}" is not an http(s) URL — deriving the og:image origin from the request instead`,
    );
    return null;
  }
  // `.origin` drops trailing slash, path, and credentials — only the origin axis survives.
  return url.origin;
}

/**
 * The origin for og:image absolute URLs, derived once per request by the root
 * loader: `MW_PUBLIC_WEB_URL`'s origin when set and valid, otherwise the
 * request's own origin (validated X-Forwarded-Host ?? Host with the
 * X-Forwarded-Proto scheme), otherwise `new URL(request.url).origin`.
 */
export function ogImageOrigin(request: Request): string {
  const pinned = envOrigin();
  if (pinned !== null) return pinned;
  return publicOriginFromRequest(request);
}

/** en keeps the historical `/og-image.png`; other locales use `/og-image-<lowercased locale>.png`. */
export function ogImageUrl(locale: SupportedLocale, origin: string): string {
  return locale === "en"
    ? `${origin}/og-image.png`
    : `${origin}/og-image-${locale.toLowerCase()}.png`;
}

export function ogMeta(locale: SupportedLocale, origin: string): OgMeta {
  const t = getFixedTForLocale(locale);
  return {
    ogTitle: t("common:og.title"),
    ogDescription: t("common:og.description"),
    ogLocale: OG_LOCALE[locale],
    ogLocaleAlternates: SUPPORTED_LOCALES.filter((other) => other !== locale).map(
      (other) => OG_LOCALE[other],
    ),
    ogImageUrl: ogImageUrl(locale, origin),
  };
}
