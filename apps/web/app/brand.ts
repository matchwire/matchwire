/**
 * Default brand background pair (§3 canon values, ADR-0123). Browser-safe on
 * purpose: `root.tsx`'s Layout renders theme-color metas on the client too
 * (ErrorBoundary rendering has no loader data), so the fallback constants
 * cannot live in the server-only resolver (`brand.server.ts`). These are the
 * only raw hex literals allowed in product code (design:check rule 1
 * allowlist): the browser chrome color cannot read CSS variables.
 */
export const DEFAULT_THEME_COLOR_LIGHT = "#fafafa";
export const DEFAULT_THEME_COLOR_DARK = "#12122a";

/** Custom-property overrides for the `<html>` bridge; absent key = default. */
export type BrandTokens = {
  wire?: string;
  wireText?: string;
  wireSolid?: string;
  wireTint?: string;
  wireTintStrong?: string;
  bg?: string;
};

/** Resolved instance brand: `tokens: null` = pristine default output. */
export type ResolvedBrand = {
  tokens: BrandTokens | null;
  themeColorLight: string;
  themeColorDark: string;
};
