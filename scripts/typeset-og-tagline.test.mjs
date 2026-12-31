import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

// Every temp directory this file makes, removed once its tests are done.
const TEMP_DIRS = [];
function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}
after(() => {
  for (const dir of TEMP_DIRS) rmSync(dir, { recursive: true, force: true });
});

const {
  FONTS,
  calibrationGlyphPaths,
  ensureMasterFont,
  glyphPath,
  instanceCachePath,
  pathBBox,
  readFont,
  resolveFont,
  unionBBox,
} = await import("./typeset-og-tagline.mjs");

// --- a minimal TTF built in memory ------------------------------------------

/** Big-endian writer for the handful of records a glyf-only font needs. */
const u8 = (v) => Buffer.from([v & 0xff]);
const u16 = (v) => {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(v & 0xffff);
  return b;
};
const i16 = (v) => {
  const b = Buffer.alloc(2);
  b.writeInt16BE(v);
  return b;
};
const u32 = (v) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(v >>> 0);
  return b;
};

function pushPointDeltas(pts, parts) {
  let prevX = 0;
  for (const p of pts) {
    parts.push(i16(p.x - prevX));
    prevX = p.x;
  }
  let prevY = 0;
  for (const p of pts) {
    parts.push(i16(p.y - prevY));
    prevY = p.y;
  }
}

/** One simple glyph: contours of {x, y, on} in font units. */
function simpleGlyph(contours) {
  const pts = contours.flat();
  const xs = pts.map((p) => p.x);
  const ys = pts.map((p) => p.y);
  const parts = [
    i16(contours.length),
    i16(Math.min(...xs)),
    i16(Math.min(...ys)),
    i16(Math.max(...xs)),
    i16(Math.max(...ys)),
  ];
  let end = -1;
  for (const c of contours) {
    end += c.length;
    parts.push(u16(end));
  }
  parts.push(u16(0)); // no instructions
  // Flags: bit0 = on-curve. No repeat/short encodings — the deltas below are
  // written as plain int16, which exercises the "neither short nor same" path.
  for (const p of pts) parts.push(u8(p.on ? 1 : 0));
  pushPointDeltas(pts, parts);
  const glyph = Buffer.concat(parts);
  // glyf entries are 4-byte aligned.
  const alignmentPadding = (4 - (glyph.length % 4)) % 4;
  return Buffer.concat([glyph, Buffer.alloc(alignmentPadding)]);
}

/** A composite referencing `gid` with an integer offset. */
function compositeGlyph(gid, dx, dy) {
  const glyph = Buffer.concat([
    i16(-1),
    i16(-1000),
    i16(-1000),
    i16(2000),
    i16(2000),
    u16(0x0003), // ARG_1_AND_2_ARE_WORDS | ARGS_ARE_XY_VALUES
    u16(gid),
    i16(dx),
    i16(dy),
  ]);
  const alignmentPadding = (4 - (glyph.length % 4)) % 4;
  return Buffer.concat([glyph, Buffer.alloc(alignmentPadding)]);
}

/** Assemble an sfnt carrying only head/maxp/loca/glyf. */
function buildFont(glyphs) {
  const glyf = Buffer.concat(glyphs);
  const offsets = [];
  let at = 0;
  for (const g of glyphs) {
    offsets.push(at);
    at += g.length;
  }
  offsets.push(at);

  const head = Buffer.alloc(54);
  head.writeUInt16BE(1000, 18); // unitsPerEm
  head.writeInt16BE(1, 50); // indexToLocFormat: long
  const maxp = Buffer.alloc(6);
  maxp.writeUInt16BE(glyphs.length, 4);
  const loca = Buffer.concat(offsets.map(u32));

  const tables = [
    ["head", head],
    ["maxp", maxp],
    ["loca", loca],
    ["glyf", glyf],
  ];
  const dir = [u32(0x00010000), u16(tables.length), u16(0), u16(0), u16(0)];
  let offset = 12 + tables.length * 16;
  const records = [];
  for (const [tag, data] of tables) {
    records.push(Buffer.concat([Buffer.from(tag, "ascii"), u32(0), u32(offset), u32(data.length)]));
    offset += data.length;
  }
  return Buffer.concat([...dir, ...records, ...tables.map(([, d]) => d)]);
}

const SQUARE = [
  { x: 0, y: 0, on: true },
  { x: 1000, y: 0, on: true },
  { x: 1000, y: 1000, on: true },
  { x: 0, y: 1000, on: true },
];
// A ring with NO on-curve point at all — legal TrueType, and the case whose
// implied start point has to be marked on-curve.
const ALL_OFF = [
  { x: 500, y: 0, on: false },
  { x: 1000, y: 500, on: false },
  { x: 500, y: 1000, on: false },
  { x: 0, y: 500, on: false },
];

/** Write the synthetic font to a temp file and hand back a parsed font. */
const load = async (glyphs) => {
  const path = join(makeTempDir("og-tagline-font-"), "synthetic.ttf");
  writeFileSync(path, buildFont(glyphs));
  return readFont(path);
};

// --- the reader --------------------------------------------------------------

test("a square becomes a closed path at the requested origin and scale", async () => {
  const font = await load([simpleGlyph([SQUARE])]);
  // size 50 over a 1000 upem → 0.05 px per unit; y flips about the baseline.
  const d = glyphPath(font, 0, 100, 400, 50 / font.unitsPerEm);
  assert.equal(d, "M100 400H150V350H100V400Z");
  const box = pathBBox(d);
  assert.deepEqual(
    [box.x0, box.y0, box.x1, box.y1],
    [100, 350, 150, 400],
    "50×50 box sitting on the baseline",
  );
});

test("an all-off-curve contour closes on its implied start point", async () => {
  const font = await load([simpleGlyph([ALL_OFF])]);
  const d = glyphPath(font, 0, 0, 1000, 1);
  // The implied start is the midpoint of the last and first control points,
  // (250, 250) in font units → (250, 750) on screen. Four control points in,
  // four quads out, and the last one lands back exactly on that start.
  assert.equal(d, "M250 750Q500 1000 750 750 1000 500 750 250 500 0 250 250 0 500 250 750Z");
  assert.equal((d.match(/Q/g) ?? []).length, 1, "one Q run, four implicit quads");
  assert.equal((d.match(/[LHV]/g) ?? []).length, 0, "no stray line segments");
  // If the implied start is left without its on-curve flag it reads as a
  // CONTROL point on the wrap-around, and the last two quads come out as
  // "…500 0 500 250 0 750" — same bbox, wrong outline. Only an exact path
  // comparison catches that, which is why calibration-by-bbox never could.
});

test("composite glyphs are resolved and offset", async () => {
  const font = await load([simpleGlyph([SQUARE]), compositeGlyph(0, 200, 300)]);
  const base = pathBBox(glyphPath(font, 0, 0, 1000, 1));
  const composite = pathBBox(glyphPath(font, 1, 0, 1000, 1));
  assert.equal(composite.x0 - base.x0, 200);
  assert.equal(composite.y0 - base.y0, -300, "y offset flips with the axis");
});

test("an empty glyph yields no path data", async () => {
  const font = await load([Buffer.alloc(0), simpleGlyph([SQUARE])]);
  assert.equal(glyphPath(font, 0, 0, 0, 1), "");
});

// --- geometry ----------------------------------------------------------------

test("pathBBox finds a quadratic's extremum between its endpoints", () => {
  // Apex at t=0.5 is y = 50, well inside the endpoints' y = 100.
  const box = pathBBox("M0 100Q50 0 100 100Z");
  assert.deepEqual([box.x0, box.y0, box.x1, box.y1], [0, 50, 100, 100]);
  assert.equal(box.centerX, 50);
});

test("pathBBox refuses path data it cannot parse instead of guessing", () => {
  // Silently dropping the letter would feed these operands to the previous
  // command and return a plausible-looking box for a line never parsed.
  for (const d of ["M0 0A5 5 0 0 1 10 10", "M0 0C1 1 2 2 3 3", "M0 0l10 10"])
    assert.throws(() => pathBBox(d), /unsupported path command/, d);
});

test("unionBBox spans every path it is given", () => {
  const box = unionBBox(["M0 0H10V10H0V0Z", "M20 -5H30V5H20V-5Z"]);
  assert.deepEqual([box.x0, box.y0, box.x1, box.y1], [0, -5, 30, 10]);
  assert.equal(box.centerX, 15);
});

// --- calibration SVG parsing ------------------------------------------------

test("calibration reads valid XML spellings through the SVG parser", () => {
  assert.deepEqual(
    calibrationGlyphPaths("<svg>\n<g fill='#fff'><path d='M0 0H1V1Z'/></g>\n</svg>\n", 2),
    ["M0 0H1V1Z"],
  );
  assert.deepEqual(
    calibrationGlyphPaths("<svg>\n<path d='M0 0Z'/><path d=\"M1 1Z\"/>\n</svg>\n", 2),
    ["M0 0Z", "M1 1Z"],
  );
});

test("calibration lets the XML parser refuse malformed fragments", () => {
  assert.throws(
    () => calibrationGlyphPaths("<svg>\n<g><path d='M0 0Z'></g>\n</svg>\n", 2),
    /unexpected close tag/i,
  );
});

test("calibration refuses absent, empty and unsupported SVG line shapes", () => {
  assert.throws(() => calibrationGlyphPaths("<svg>\n\n</svg>\n", 2), /absent or empty/);
  assert.throws(
    () => calibrationGlyphPaths("<svg>\n<circle r='2'/>\n</svg>\n", 2),
    /must be direct/,
  );
  assert.throws(
    () => calibrationGlyphPaths("<svg>\n<g><g><path d='M0 0Z'/></g></g>\n</svg>\n", 2),
    /must be direct/,
  );
  assert.throws(() => calibrationGlyphPaths("<svg>\n<path/>\n</svg>\n", 2), /without d/);
});

test("calibration refuses text content and foreign XML namespaces", () => {
  assert.throws(
    () => calibrationGlyphPaths("<svg>\n<g>visible text<path d='M0 0Z'/></g>\n</svg>\n", 2),
    /unsupported non-element content/,
  );
  assert.throws(
    () => calibrationGlyphPaths("<svg>\n<path xmlns='urn:not-svg' d='M0 0Z'/>\n</svg>\n", 2),
    /must be direct/,
  );
});

// --- font registry ----------------------------------------------------------

test("font registry selects each pinned CJK family and keeps jp as the default", () => {
  assert.equal(resolveFont(), FONTS.jp);
  assert.equal(resolveFont("sc"), FONTS.sc);
  assert.equal(resolveFont("tc"), FONTS.tc);

  for (const [key, font] of Object.entries(FONTS)) {
    assert.match(font.url, new RegExp(`/notosans${key}/NotoSans`, "i"));
    assert.match(font.url, /google\/fonts\/[0-9a-f]{40}\//);
    assert.match(font.sha256, /^[0-9a-f]{64}$/);
    assert.match(font.file, new RegExp(`NotoSans${key.toUpperCase()}\\[wght\\]\\.ttf`));
  }
});

test("font registry refuses an unknown key instead of silently falling back", () => {
  assert.throws(() => resolveFont("unknown"), /unsupported font unknown; expected jp\|sc\|tc/);
});

test("master cache selection follows the requested registry branch with synthetic fonts", () => {
  const cacheDir = makeTempDir("og-tagline-font-registry-");
  const sc = buildFont([simpleGlyph([SQUARE])]);
  const tc = buildFont([simpleGlyph([ALL_OFF])]);
  const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const fonts = {
    sc: { family: "Synthetic SC", file: "sc.ttf", sha256: digest(sc), url: "unused" },
    tc: { family: "Synthetic TC", file: "tc.ttf", sha256: digest(tc), url: "unused" },
  };
  writeFileSync(join(cacheDir, fonts.sc.file), sc);
  writeFileSync(join(cacheDir, fonts.tc.file), tc);

  assert.equal(ensureMasterFont("sc", cacheDir, fonts), join(cacheDir, "sc.ttf"));
  assert.equal(ensureMasterFont("tc", cacheDir, fonts), join(cacheDir, "tc.ttf"));
  assert.equal(readFont(ensureMasterFont("tc", cacheDir, fonts)).offsets.length, 2);
});

test("instance cache names bind both the registry key and master digest", () => {
  for (const [key, font] of Object.entries(FONTS)) {
    assert.equal(
      basename(instanceCachePath(700, key, "/synthetic-cache")),
      `${font.family.replaceAll(" ", "")}-${key}-${font.sha256.slice(0, 12)}-wght700.ttf`,
    );
  }
});

// --- CLI arguments ----------------------------------------------------------

const CLI = fileURLToPath(new URL("./typeset-og-tagline.mjs", import.meta.url));
const runCli = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });

test("the CLI skips a bare word and reads a flag with no value as present, refusing both without a tagline", () => {
  for (const args of [["stray"], ["stray", "--text"]]) {
    const result = runCli(...args);
    assert.equal(result.status, 2, args.join(" "));
    assert.ok(result.stderr.startsWith("usage: node scripts/typeset-og-tagline.mjs --text"));
  }
});

test("the CLI reads flags after a bare word, reaching the font check before any font work", () => {
  const result = runCli("stray", "--font", "zz", "--text", "hi");
  assert.equal(result.status, 2);
  assert.equal(result.stderr, "unsupported font zz; expected jp|sc|tc\n");
});
