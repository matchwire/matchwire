import {
  DEFAULT_LOCALE,
  isSupportedLocale,
  LOCALE_COOKIE_NAME,
  OG_LOCALE,
  SUPPORTED_LOCALES,
  type SupportedLocale,
} from "./config";
import { matchAcceptLanguage } from "@matchwire/schema";

/**
 * Prefer the person's locale cookie, then a single URL hint, the platform header, browser
 * preferences and finally English. Normalize Chinese script and region variants. Only an
 * explicit language switch may write the cookie.
 */

/** Parse a supported `mw_locale` cookie; ignore other values and continue detection. */
export function parseLocaleCookie(cookieHeader: string | null): SupportedLocale | null {
  if (cookieHeader === null) return null;
  for (const pair of cookieHeader.split(";")) {
    const eq = pair.indexOf("=");
    if (eq === -1 || pair.slice(0, eq).trim() !== LOCALE_COOKIE_NAME) continue;
    const value = pair.slice(eq + 1).trim();
    if (isSupportedLocale(value)) return value;
  }
  return null;
}

/**
 * Parse an `X-Facebook-Locale` header (og:locale form, e.g. `ja_JP`) through the `OG_LOCALE` reverse lookup;
 * unknown values are ignored so detection continues down the chain.
 */
export function parseXFacebookLocale(header: string | null): SupportedLocale | null {
  if (header === null) return null;
  const value = header.trim();
  for (const locale of SUPPORTED_LOCALES) {
    if (OG_LOCALE[locale] === value) return locale;
  }
  return null;
}

/** Read exactly one canonical `locale` query hint. Missing, duplicate, alias, and unknown values fail closed. */
export function parseLocaleHint(url: string | URL): SupportedLocale | null {
  const values = (typeof url === "string" ? new URL(url) : url).searchParams.getAll("locale");
  return values.length === 1 && isSupportedLocale(values[0]) ? values[0] : null;
}

function resolvePassiveLocale(request: Request): SupportedLocale {
  const crawlerLocale = parseXFacebookLocale(request.headers.get("x-facebook-locale"));
  return (
    crawlerLocale ?? matchAcceptLanguage(request.headers.get("accept-language")) ?? DEFAULT_LOCALE
  );
}

/** Resolve one request's display locale: cookie > canonical URL hint > X-Facebook-Locale > Accept-Language > en. */
export function resolveLocale(request: Request): SupportedLocale {
  const chosenLocale = parseLocaleCookie(request.headers.get("cookie"));
  return chosenLocale ?? parseLocaleHint(request.url) ?? resolvePassiveLocale(request);
}

/**
 * Resolve a locale that will seed durable recipient state. A one-shot URL hint is deliberately excluded so
 * external navigation cannot become a stored preference.
 */
export function resolvePersistentLocale(request: Request): SupportedLocale {
  const switchedLocale = parseLocaleCookie(request.headers.get("cookie"));
  return switchedLocale ?? resolvePassiveLocale(request);
}

/**
 * Sanitize the post-switch return path: allow same-origin relative paths only. External URLs,
 * protocol-relative `//`, and backslash forms are open-redirect attempts and land on `fallback`. Reject C0
 * controls and DEL too: WHATWG URL parsing strips tabs/newlines, so `/\t/evil` could otherwise become
 * scheme-relative `//evil`.
 *
 * `fallback` is required and has no default: the two faces have different homes (ADR-0240), and a default would
 * let the next caller drop a staff viewer onto the candidate home without noticing.
 */
export function sanitizeReturnTo(value: unknown, fallback: string): string {
  if (typeof value !== "string" || value === "" || !value.startsWith("/")) return fallback;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the purpose
  if (/[\u0000-\u001f\u007f]/.test(value)) return fallback;
  if (value.startsWith("//") || value.startsWith("/\\")) return fallback;
  return value;
}

/** Set-Cookie value emitted only by explicit switching (one year, Lax, HttpOnly, Secure in production). */
export function localeCookieHeader(locale: SupportedLocale): string {
  const attributes = ["Path=/", "Max-Age=31536000", "SameSite=Lax", "HttpOnly"];
  if (process.env.NODE_ENV === "production") attributes.push("Secure");
  return `${LOCALE_COOKIE_NAME}=${locale}; ${attributes.join("; ")}`;
}
