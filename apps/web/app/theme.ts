/**
 * Theme persistence: one source of truth, the `mw_theme` cookie (the
 * `mw_locale` naming and attribute precedent). Pure module on purpose — the
 * root loader parses the request's Cookie header and bakes `<html data-theme>`
 * into SSR markup, while the client toggle reads/writes `document.cookie`;
 * both sides share the single parse below, which is what keeps server HTML,
 * hydration, and client re-renders structurally agreed on the attribute.
 * Absence (or any invalid value) means Auto: no attribute, CSS
 * `prefers-color-scheme` decides (`app.css` §12).
 */

export type ThemeMode = "auto" | "light" | "dark";

/** The two explicitly pinned modes — the only values the cookie may carry. */
export type PinnedTheme = Exclude<ThemeMode, "auto">;

const THEME_COOKIE_NAME = "mw_theme";

/**
 * Parse a pinned theme out of a Cookie header or `document.cookie` (both
 * carry the same `name=value; …` shape). Allowlist parsing like
 * `parseLocaleCookie`: anything but exact `light`/`dark` is null (Auto).
 */
export function parseThemeCookie(cookieSource: string | null): PinnedTheme | null {
  if (cookieSource === null) return null;
  for (const pair of cookieSource.split(";")) {
    const eq = pair.indexOf("=");
    if (eq === -1 || pair.slice(0, eq).trim() !== THEME_COOKIE_NAME) continue;
    const value = pair.slice(eq + 1).trim();
    if (value === "light" || value === "dark") return value;
  }
  return null;
}

/**
 * `document.cookie` assignment string pinning a theme for a year. Written on
 * explicit selection only (the ePrivacy functional-cookie posture shared
 * with `mw_locale`); no HttpOnly because immediate client application is the
 * design. `secure` is the caller's protocol check — an unconditional
 * `Secure` would make http dev writes silently dropped.
 */
export function themeCookieString(theme: PinnedTheme, secure: boolean): string {
  return `${THEME_COOKIE_NAME}=${theme}; Path=/; Max-Age=31536000; SameSite=Lax${secure ? "; Secure" : ""}`;
}

/** The Auto form: remove the pin with a matching-path expiry write. */
export function clearThemeCookieString(secure: boolean): string {
  return `${THEME_COOKIE_NAME}=; Path=/; Max-Age=0; SameSite=Lax${secure ? "; Secure" : ""}`;
}
