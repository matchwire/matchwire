import {
  type BrandTokens,
  DEFAULT_THEME_COLOR_DARK,
  DEFAULT_THEME_COLOR_LIGHT,
  type ResolvedBrand,
} from "./brand";

/**
 * Instance brand override resolver (ADR-0123). Reads `MW_BRAND_*`
 * per request (the `MW_*` convention: tests stub the env, rotation needs no
 * code change) and derives the wire/bg custom-property bridge injected on
 * `<html>` by `root.tsx`. `@theme` in `app.css` stays the frozen default-theme
 * canon — this module only substitutes VALUES via the late cascade; the token
 * vocabulary and the amber (human-decision) color are never overridable.
 *
 * Degrade, never break: an invalid value (anything but `#rrggbb`) is ignored
 * with a once-per-process warning, and an unset instance produces
 * byte-identical default output (`tokens: null`, canon theme colors).
 */

const HEX_COLOR = /^#[0-9a-f]{6}$/i;

// Tint alphas mirror the §3 canon derivation (light .10/.17, dark .14/.22).
const TINT_ALPHA_LIGHT = 0.1;
const TINT_ALPHA_DARK = 0.14;
const TINT_STRONG_ALPHA_LIGHT = 0.17;
const TINT_STRONG_ALPHA_DARK = 0.22;

const warned = new Set<string>();

/** Warn once per env var per process; repeated requests stay silent. */
function warnOnce(key: string, message: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(message);
}

/** Test-only seam: forget which warnings fired. */
export function resetBrandWarnings(): void {
  warned.clear();
}

/** The env value as lowercase `#rrggbb`, or null (invalid warns once). */
function readBrandColor(name: string): string | null {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return null;
  if (!HEX_COLOR.test(raw)) {
    warnOnce(
      `${name}:invalid`,
      `${name}="${raw}" is not a #rrggbb color — ignoring it and keeping the default brand color`,
    );
    return null;
  }
  return raw.toLowerCase();
}

/** `#rrggbb` → `rgba(r, g, b, alpha)` in the @theme canon's notation. */
function rgba(hex: string, alpha: number): string {
  const r = Number.parseInt(hex.slice(1, 3), 16);
  const g = Number.parseInt(hex.slice(3, 5), 16);
  const b = Number.parseInt(hex.slice(5, 7), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function lightDark(light: string, dark: string): string {
  return `light-dark(${light}, ${dark})`;
}

function deriveWireTokens(wireDark: string | null, wire: string, tokens: BrandTokens) {
  const dark = wireDark ?? wire;
  tokens.wire = lightDark(wire, dark);
  tokens.wireText = lightDark(wire, dark);
  tokens.wireSolid = lightDark(wire, dark);
  tokens.wireTint = lightDark(rgba(wire, TINT_ALPHA_LIGHT), rgba(dark, TINT_ALPHA_DARK));
  tokens.wireTintStrong = lightDark(
    rgba(wire, TINT_STRONG_ALPHA_LIGHT),
    rgba(dark, TINT_STRONG_ALPHA_DARK),
  );
}

/**
 * Resolve the instance brand from `MW_BRAND_*`. The `_DARK` variants extend
 * their base variable and are ignored (with a warning) when the base is not
 * set — an operator overriding only the dark scheme would silently desync the
 * light one otherwise.
 */
export function resolveBrand(): ResolvedBrand {
  const wire = readBrandColor("MW_BRAND_WIRE");
  const wireDark = readBrandColor("MW_BRAND_WIRE_DARK");
  const bg = readBrandColor("MW_BRAND_BG");
  const bgDark = readBrandColor("MW_BRAND_BG_DARK");

  if (wire === null && wireDark !== null) {
    warnOnce(
      "MW_BRAND_WIRE_DARK:orphan",
      "MW_BRAND_WIRE_DARK is set without MW_BRAND_WIRE — ignoring it (set both to override the pair)",
    );
  }
  if (bg === null && bgDark !== null) {
    warnOnce(
      "MW_BRAND_BG_DARK:orphan",
      "MW_BRAND_BG_DARK is set without MW_BRAND_BG — ignoring it (set both to override the pair)",
    );
  }

  const tokens: BrandTokens = {};
  const hasWireOverride = wire !== null;
  if (hasWireOverride) {
    // Fixed derivation table: dark reuses the light value when
    // `_DARK` is unset; `--color-wire-on-solid` keeps its default.
    deriveWireTokens(wireDark, wire, tokens);
  }
  // An orphan _DARK is fully inert: it must reach neither the bridge nor the
  // theme-color meta (the warning above promises "ignoring it").
  const hasBgOverride = bg !== null;
  const bgPairDark = hasBgOverride ? (bgDark ?? bg) : null;
  if (hasBgOverride && bgPairDark !== null) {
    tokens.bg = lightDark(bg, bgPairDark);
  }

  return {
    tokens: hasWireOverride || hasBgOverride ? tokens : null,
    themeColorLight: bg ?? DEFAULT_THEME_COLOR_LIGHT,
    themeColorDark: bgPairDark ?? DEFAULT_THEME_COLOR_DARK,
  };
}
