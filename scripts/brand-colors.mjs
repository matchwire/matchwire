// Brand asset color resolution (ADR-0123). `pnpm brand` reads
// `MW_BRAND_WIRE` / `MW_BRAND_WIRE_DARK` so a self-hosted operator can
// re-generate favicon / PWA / apple-touch icons in the instance's accent
// color; the committed repo assets stay the default wire pair. Mirrors the
// web resolver's contract (apps/web/app/brand.server.ts): `#rrggbb` only,
// invalid values warn and fall back, `_DARK` without its base is ignored,
// `_DARK` unset reuses the base for both schemes.

export const DEFAULT_WIRE = "#4a6cf7";
export const DEFAULT_WIRE_DARK = "#8ba0ff";

const HEX_COLOR = /^#[0-9a-f]{6}$/i;

/** The env value as lowercase `#rrggbb`, or null (invalid warns). */
function readBrandColor(env, name, warn) {
  const raw = env[name];
  if (raw === undefined || raw === "") return null;
  if (!HEX_COLOR.test(raw)) {
    warn(`${name}="${raw}" is not a #rrggbb color — ignoring it and keeping the default`);
    return null;
  }
  return raw.toLowerCase();
}

/**
 * Resolve `{ wire, wireDark }` for asset generation from `env`.
 * @param {NodeJS.ProcessEnv} env
 * @param {(message: string) => void} warn
 */
export function resolveBrandAssetColors(env = process.env, warn = console.warn) {
  const wire = readBrandColor(env, "MW_BRAND_WIRE", warn);
  const wireDark = readBrandColor(env, "MW_BRAND_WIRE_DARK", warn);
  if (wire === null && wireDark !== null) {
    warn("MW_BRAND_WIRE_DARK is set without MW_BRAND_WIRE — ignoring it (set both)");
    return { wire: DEFAULT_WIRE, wireDark: DEFAULT_WIRE_DARK };
  }
  if (wire === null) return { wire: DEFAULT_WIRE, wireDark: DEFAULT_WIRE_DARK };
  return { wire, wireDark: wireDark ?? wire };
}
