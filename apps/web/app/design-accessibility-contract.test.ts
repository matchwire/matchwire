import { readdirSync, readFileSync } from "node:fs";
import { extname } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./app.css", import.meta.url), "utf8");
const appRoot = new URL(".", import.meta.url);

function productionSources(directory: URL): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = new URL(`${entry.name}${entry.isDirectory() ? "/" : ""}`, directory);
    if (entry.isDirectory()) return productionSources(path);
    const isNonProductionSource =
      ![".ts", ".tsx"].includes(extname(entry.name)) ||
      entry.name.includes(".test.") ||
      entry.name.includes(".stories.");
    if (isNonProductionSource) {
      return [];
    }
    return [readFileSync(path, "utf8")];
  });
}

// Read during collection so filesystem latency stays outside each test's timeout.
const PRODUCTION_SOURCES = productionSources(appRoot);

type Scheme = "light" | "dark";
type Color = { channels: [number, number, number]; alpha: number };

function tokenValue(name: string): string {
  const value = css.match(new RegExp(`--color-${name}:\\s*([^;]+);`))?.[1]?.trim();
  if (value === undefined) throw new Error(`missing color token: ${name}`);
  return value;
}

function splitLightDark(value: string): [string, string] {
  const inner = value.match(/^light-dark\((.*)\)$/)?.[1];
  if (inner === undefined) return [value, value];
  let depth = 0;
  for (let index = 0; index < inner.length; index++) {
    const char = inner[index];
    if (char === "(") depth++;
    if (char === ")") depth--;
    if (char === "," && depth === 0) {
      return [inner.slice(0, index).trim(), inner.slice(index + 1).trim()];
    }
  }
  throw new Error(`invalid light-dark token: ${value}`);
}

function hexChannel(hex: string, index: number) {
  return Number.parseInt(hex.slice(index, index + 2), 16) / 255;
}

function parseColor(value: string): Color {
  const hex = value.match(/^#([0-9a-f]{6})$/i)?.[1];
  if (hex !== undefined) {
    return {
      channels: [0, 2, 4].map((index) => hexChannel(hex, index)) as [number, number, number],
      alpha: 1,
    };
  }
  const rgba = value.match(/^rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)$/);
  if (rgba === null) throw new Error(`unsupported color: ${value}`);
  return {
    channels: [Number(rgba[1]) / 255, Number(rgba[2]) / 255, Number(rgba[3]) / 255],
    alpha: Number(rgba[4]),
  };
}

function channelOverBackground(channel: number, color: Color, background: Color, index: number) {
  return channel * color.alpha + (background.channels[index] ?? 0) * (1 - color.alpha);
}

/**
 * A token's opaque color in one scheme. A translucent token (a `*-tint`) is
 * composited over `canvas`: one token name, or the stack of tokens it sits on,
 * listed top-down the way the DOM nests them (`["ink-tint", "wire-tint",
 * "surface"]` is the nav badge inside a selected item on a card), each layer
 * resolved over the ones beneath it. The bottom of every stack rests on `bg`.
 */
function resolve(
  name: string,
  scheme: Scheme,
  canvas: string | readonly string[] = "surface-2",
): Color {
  const pair = splitLightDark(tokenValue(name));
  const color = parseColor(pair[scheme === "light" ? 0 : 1]);
  if (color.alpha === 1) return color;
  const [below = "bg", ...rest] = typeof canvas === "string" ? [canvas] : canvas;
  const background = resolve(below, scheme, rest.length === 0 ? "bg" : rest);
  return {
    channels: color.channels.map((channel, index) =>
      channelOverBackground(channel, color, background, index),
    ) as [number, number, number],
    alpha: 1,
  };
}

/** Contrast of a text token over a ground stack (top-down), see {@link resolve}. */
function contrastOn(foreground: string, ground: readonly string[], scheme: Scheme): number {
  const [top = "bg", ...rest] = ground;
  return contrast(
    resolve(foreground, scheme),
    resolve(top, scheme, rest.length === 0 ? "bg" : rest),
  );
}

function linearChannel(channel: number) {
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
}

function luminance(color: Color): number {
  const linear = color.channels.map((channel) => linearChannel(channel));
  const [red = 0, green = 0, blue = 0] = linear;
  return red * 0.2126 + green * 0.7152 + blue * 0.0722;
}

function contrast(foreground: Color, background: Color): number {
  const values = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  return ((values[0] ?? 0) + 0.05) / ((values[1] ?? 0) + 0.05);
}

describe("design accessibility contracts", () => {
  it.each(["light", "dark"] as const)("%s text token pairs meet 4.5:1", (scheme) => {
    const pairs = [
      ["fg-faint", "surface-2"],
      ["wire-text", "wire-tint-strong"],
      ["wire-on-solid", "wire-solid"],
    ] as const;
    for (const [foreground, background] of pairs) {
      expect(
        contrast(resolve(foreground, scheme), resolve(background, scheme)),
        `${foreground} on ${background} (${scheme})`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  const TINT_GROUNDS = [
    ["ink-tint", "wire-tint", "surface"], // nav badge inside the selected nav item
    ["ink-tint", "surface"], // nav badge inside a header item
    ["ink-tint", "surface-2"], // a badge on the surface-2 rail: no face today, the ground the subnav would give one
    ["success-tint", "surface"], // the positive fit chip's axis name
    ["wire-tint", "bg"], // the selected inbox row
    ["ink-tint", "bg"], // an inbox or jobs row under hover
    ["wire-tint", "surface"], // the own-side message bubble's attribution line
    ["wire-tint", "surface-2"], // the count in the rail tab's selected pill: no face today, the ground the variant draws
  ] as const;

  it.each(["light", "dark"] as const)(
    "%s fg-muted clears 4.5:1 on every tinted ground",
    (scheme) => {
      for (const ground of TINT_GROUNDS) {
        expect(
          contrastOn("fg-muted", ground, scheme),
          `fg-muted on ${ground.join(" over ")} (${scheme})`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    },
  );

  it("fg-faint falls under 4.5:1 on the tinted grounds the rule exists for — the rule's own evidence", () => {
    // Light: the badge in the selected item and the fit chip. Dark: the same
    // badge and the own-side bubble. Were the tokens to move so these pass, the
    // §4 sentence would have lost its reason and this pin says so.
    expect(contrastOn("fg-faint", ["ink-tint", "wire-tint", "surface"], "light")).toBeLessThan(4.5);
    expect(contrastOn("fg-faint", ["success-tint", "surface"], "light")).toBeLessThan(4.5);
    expect(contrastOn("fg-faint", ["ink-tint", "wire-tint", "surface"], "dark")).toBeLessThan(4.5);
    expect(contrastOn("fg-faint", ["wire-tint", "surface"], "dark")).toBeLessThan(4.5);
    expect(contrastOn("fg-faint", ["wire-tint", "surface-2"], "light")).toBeLessThan(4.5);
    expect(contrastOn("fg-faint", ["wire-tint", "surface-2"], "dark")).toBeLessThan(4.5);
    // And it still clears on paper and surface — the token's own home stays valid.
    expect(contrastOn("fg-faint", ["surface"], "light")).toBeGreaterThanOrEqual(4.5);
    expect(contrastOn("fg-faint", ["bg"], "light")).toBeGreaterThanOrEqual(4.5);
  });

  it("the calendar's slot block stacks its times where a start time with a separator would not fit with widened spacing", () => {
    expect(css).toMatch(/--container-slot-stack:\s*3\.75rem;/);
  });

  it("the calendar's slot block draws only the lines of its times that fit whole, and cuts down the page only", () => {
    const rule = /@utility slot-whole-lines \{([^}]*)\}/.exec(css)?.[1] ?? "";
    // The block's height less its two border widths, in whole lines of the type in use.
    expect(rule).toMatch(/max-height:\s*round\(down,\s*calc\(var\(--blk-h\) - 2px\),\s*1lh\);/);
    expect(rule).toMatch(/overflow-y:\s*clip;/);
    expect(rule).toMatch(/display:\s*block;/);
    // Across, the box cuts nothing: no shorthand, no second axis. Another
    // way to cut (containment, a clip path) is the live reading's to catch.
    expect(rule).not.toMatch(/overflow(-x|-inline)?\s*:/);
  });

  it("inline links and coarse-pointer targets keep their non-color and 44px contracts", () => {
    expect(css).toMatch(/@utility inline-link[\s\S]*?text-decoration-line:\s*underline/);
    expect(css).toMatch(/@media \(pointer: coarse\)[\s\S]*?min-width:\s*44px/);
    expect(css).toMatch(/@media \(pointer: coarse\)[\s\S]*?min-height:\s*44px/);
    const retiredInlineLinkFace =
      /(?:text-wire-text[^"'`\n]*no-underline|no-underline[^"'`\n]*text-wire-text)/;
    expect(PRODUCTION_SOURCES.filter((source) => retiredInlineLinkFace.test(source))).toEqual([]);
    expect(
      PRODUCTION_SOURCES.filter((source) => /no-underline hover:underline/.test(source)),
    ).toEqual([]);
  });
});
