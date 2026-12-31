import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  hexToRgb,
  PIXELMATCH_MAX_DELTA,
  pixelmatchColorDelta,
  VRT_PIXEL_THRESHOLD,
  vrtMaxColorDelta,
} from "./vrt-comparator.ts";

// The threshold must distinguish a one-step color change from normal rendering variation.

const APP_CSS = readFileSync(new URL("../../web/app/app.css", import.meta.url), "utf8");

/** `--color-<name>: light-dark(#light, #dark);` as app.css spells its tokens. */
const themeToken = (name: string): { light: string; dark: string } => {
  const match = new RegExp(
    `--color-${name}:\\s*light-dark\\((#[0-9a-f]{6}),\\s*(#[0-9a-f]{6})\\)`,
    "i",
  ).exec(APP_CSS);
  assert.ok(match, `app.css has no light-dark token --color-${name}`);
  return { light: match[1] as string, dark: match[2] as string };
};

const MAX_DELTA = vrtMaxColorDelta();

test("the max delta is pixelmatch's 35215 × threshold² at the configured threshold", () => {
  assert.equal(VRT_PIXEL_THRESHOLD, 0.05);
  assert.ok(Math.abs(MAX_DELTA - 88.0375) < 1e-9);
  // Playwright's own default, for scale.
  assert.ok(Math.abs(vrtMaxColorDelta(0.2) - 1408.6) < 1e-9);
});

test("the colour distance is pixelmatch's YIQ arithmetic", () => {
  assert.equal(pixelmatchColorDelta([0, 0, 0], [0, 0, 0]), 0);
  assert.equal(pixelmatchColorDelta(hexToRgb("#6b6b83"), hexToRgb("#6b6b83")), 0);
  // Symmetric in magnitude.
  const a = hexToRgb("#6b6b83");
  const b = hexToRgb("#4f4f68");
  assert.equal(pixelmatchColorDelta(a, b), pixelmatchColorDelta(b, a));
  // Black against white moves only Y (255 × the three rgb2y weights, which
  // sum to 1 within 1e-8): 0.5053 × 255².
  assert.ok(Math.abs(pixelmatchColorDelta([0, 0, 0], [255, 255, 255]) - 0.5053 * 255 * 255) < 0.01);
  // Nothing exceeds pixelmatch's scale, which is what makes threshold ≤ 1 total.
  for (const pair of [
    [
      [255, 0, 0],
      [0, 255, 255],
    ],
    [
      [0, 255, 0],
      [255, 0, 255],
    ],
    [
      [0, 0, 255],
      [255, 255, 0],
    ],
  ] as const) {
    assert.ok(pixelmatchColorDelta(pair[0], pair[1]) <= PIXELMATCH_MAX_DELTA);
  }
  assert.throws(() => hexToRgb("#fff"), /6-digit hex/);
});

test("AC2: one token step fg-faint → fg-muted exceeds the max delta in both schemes", () => {
  const faint = themeToken("fg-faint");
  const muted = themeToken("fg-muted");
  for (const scheme of ["light", "dark"] as const) {
    const delta = pixelmatchColorDelta(hexToRgb(faint[scheme]), hexToRgb(muted[scheme]));
    assert.ok(
      delta > MAX_DELTA,
      `${scheme}: ${faint[scheme]} → ${muted[scheme]} has delta ${delta.toFixed(1)}, not above ${MAX_DELTA}`,
    );
  }
});

test("AC3: the known render jitter, every channel +5/255, stays inside the max delta", () => {
  const faint = themeToken("fg-faint");
  const muted = themeToken("fg-muted");
  const bg = themeToken("bg");
  for (const hex of [faint.light, faint.dark, muted.light, muted.dark, bg.light, bg.dark]) {
    const [r, g, b] = hexToRgb(hex);
    for (const shift of [-5, 5]) {
      const clamp = (c: number) => Math.min(255, Math.max(0, c + shift));
      const delta = pixelmatchColorDelta([r, g, b], [clamp(r), clamp(g), clamp(b)]);
      assert.ok(
        delta < MAX_DELTA,
        `${hex} shifted ${shift}/255 has delta ${delta.toFixed(1)}, not inside ${MAX_DELTA}`,
      );
    }
  }
});

test("AC1: playwright.vrt.config.ts hands the helper's threshold to toHaveScreenshot", () => {
  // Read by value in a child: importing the config patches this process's
  // http Agent (`releaseIdleSocketsBeforeTheServerCloses`).
  const probe = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      `import config from ${JSON.stringify(new URL("../playwright.vrt.config.ts", import.meta.url).href)};
      process.stdout.write(JSON.stringify(config.expect.toHaveScreenshot));`,
    ],
    { encoding: "utf8" },
  );
  assert.equal(probe.status, 0, probe.stderr);
  const screenshot = JSON.parse(probe.stdout) as Record<string, unknown>;
  assert.equal(screenshot.maxDiffPixels, 0);
  assert.equal(screenshot.threshold, VRT_PIXEL_THRESHOLD);
  // `_comparator: "ssim-cie94"` would discard `threshold` altogether: the
  // window above is pixelmatch's arithmetic and only holds under pixelmatch.
  assert.deepEqual(
    Object.keys(screenshot).filter((key) => /comparator/i.test(key)),
    [],
  );
});
