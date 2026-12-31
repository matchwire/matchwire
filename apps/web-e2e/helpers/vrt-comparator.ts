// A zero pixel budget still allows color differences below the comparator threshold. The
// default can miss an entire text color step. Use 0.05 to tolerate small rendering noise
// while detecting changes from faint to muted text. Keep the YIQ calculation aligned with
// Playwright's bundled pixelmatch and check both boundaries against the live color tokens
// (ADR-0097).

/** `threshold` handed to `toHaveScreenshot` — the per-pixel colour tolerance. */
export const VRT_PIXEL_THRESHOLD = 0.05;

/** pixelmatch's scale: the largest possible YIQ distance between two colours. */
export const PIXELMATCH_MAX_DELTA = 35215;

export type Rgb = readonly [red: number, green: number, blue: number];

/** The largest colour distance a pixel can have and still NOT count as different. */
export const vrtMaxColorDelta = (threshold: number = VRT_PIXEL_THRESHOLD): number =>
  PIXELMATCH_MAX_DELTA * threshold * threshold;

const rgb2y = ([r, g, b]: Rgb) => r * 0.29889531 + g * 0.58662247 + b * 0.11448223;
const rgb2i = ([r, g, b]: Rgb) => r * 0.59597799 - g * 0.2741761 - b * 0.32180189;
const rgb2q = ([r, g, b]: Rgb) => r * 0.21147017 - g * 0.52261711 + b * 0.31114694;

/**
 * pixelmatch's YIQ colour distance between two opaque pixels — the magnitude
 * the comparator measures against `vrtMaxColorDelta()`.
 */
export const pixelmatchColorDelta = (a: Rgb, b: Rgb): number => {
  const y = rgb2y(a) - rgb2y(b);
  const i = rgb2i(a) - rgb2i(b);
  const q = rgb2q(a) - rgb2q(b);
  return 0.5053 * y * y + 0.299 * i * i + 0.1957 * q * q;
};

/** `#rrggbb` → channels; the shape the `@theme` tokens in app.css are written in. */
export const hexToRgb = (hex: string): Rgb => {
  const match = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!match) throw new Error(`not a 6-digit hex colour: ${hex}`);
  const value = Number.parseInt(match[1] as string, 16);
  return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
};
