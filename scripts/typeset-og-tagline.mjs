// Re-typeset an OG card tagline into outlined `<path>` glyphs.
//
// The OG masters in docs/brand/ carry every tagline as burned-in outlines, so a
// copy change needs the text SHAPED AND OUTLINED AGAIN, not edited.
//
// Deliberately NOT wired into `pnpm check`: it fetches its fonts on first use and
// needs harfbuzz, and the check gate reads no remote state (same stance as
// ADR-0112; its one fetch, the SAST binary, happens once per machine). The gate that DOES
// run every time is `pnpm brand:check`, which compares the committed PNGs and
// their source SVGs against scripts/brand-og-digests.json.
//
// Prerequisites: `brew install harfbuzz` (hb-shape + hb-subset, 11.x measured).
//
//   node scripts/typeset-og-tagline.mjs --text 'あなたのキャリアに、代理人AIを。' --size 44
//   The sample tagline means "An AI agent for your career."
//
// Calibration seam: `--baseline`/`--center`/`--size`/`--weight` reproduce any
// line already burned into a master, which is how a change to this script is
// verified — see `--calibrate` and docs/brand/README.md.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

// Noto Sans CJK variable fonts distributed by Google Fonts under SIL OFL 1.1
// (logo/image use permitted). Every master is pinned by commit AND sha256: the
// URL alone does not bind the bytes, and a digest change is the signal that the
// calibration below must be re-run before any new outline is trusted.
export const FONTS = {
  jp: {
    family: "Noto Sans JP",
    url: "https://raw.githubusercontent.com/google/fonts/295d98a7a0c17c68f1341eaeea354e7960ea70d3/ofl/notosansjp/NotoSansJP%5Bwght%5D.ttf",
    sha256: "c2f3b4d463500a2ddcd3849cded1fceeb9fd6d1c32e6cbecd568453ba50fc68f",
    file: "NotoSansJP[wght].ttf",
  },
  sc: {
    family: "Noto Sans SC",
    url: "https://raw.githubusercontent.com/google/fonts/295d98a7a0c17c68f1341eaeea354e7960ea70d3/ofl/notosanssc/NotoSansSC%5Bwght%5D.ttf",
    sha256: "3b1cf592f34d7f0f2e8c011eedb6147bd1e9ce693ced2276b2cf2d034a4cd4b0",
    file: "NotoSansSC[wght].ttf",
  },
  tc: {
    family: "Noto Sans TC",
    url: "https://raw.githubusercontent.com/google/fonts/295d98a7a0c17c68f1341eaeea354e7960ea70d3/ofl/notosanstc/NotoSansTC%5Bwght%5D.ttf",
    sha256: "fccb6ba05e6e46e464ddd5adaa2e1ac9badcbb88c762a243f600a0b51659a4c9",
    file: "NotoSansTC[wght].ttf",
  },
};
export const DEFAULT_FONT_KEY = "jp";
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

/**
 * Parse one selected SVG source line as XML and return the direct glyph paths.
 * A calibration line is either one `<g>` whose direct children are paths, or
 * one or more direct paths. Everything else is outside this instrument's
 * supported shape and is refused rather than guessed from spelling.
 */
export function calibrationGlyphPaths(svgText, lineNo) {
  const selectedLine = Number(lineNo);
  const line = svgText.split("\n")[selectedLine - 1];
  if (
    !Number.isInteger(selectedLine) ||
    selectedLine < 1 ||
    line === undefined ||
    line.trim() === ""
  )
    throw new Error(`calibrate: line ${lineNo} is absent or empty`);

  const document = new JSDOM(`<svg xmlns="http://www.w3.org/2000/svg">${line}</svg>`, {
    contentType: "image/svg+xml",
  }).window.document;
  const childElements = (container) => {
    const elements = [];
    for (const node of container.childNodes) {
      if (node.nodeType === 3 && node.textContent.trim() === "") continue;
      if (node.nodeType !== 1)
        throw new Error(`calibrate: line ${selectedLine} contains unsupported non-element content`);
      elements.push(node);
    }
    return elements;
  };
  const direct = childElements(document.documentElement);
  const elements =
    direct.length === 1 && direct[0].localName === "g" && direct[0].namespaceURI === SVG_NAMESPACE
      ? childElements(direct[0])
      : direct;
  if (
    elements.length === 0 ||
    elements.some(
      (element) =>
        element.localName !== "path" ||
        element.namespaceURI !== SVG_NAMESPACE ||
        element.childNodes.length !== 0,
    )
  )
    throw new Error(
      `calibrate: line ${selectedLine} must be direct <path> elements or one <g> of direct <path> children`,
    );

  return elements.map((element) => {
    const d = element.getAttribute("d");
    if (!d) throw new Error(`calibrate: line ${selectedLine} has a <path> without d`);
    return d;
  });
}

export function resolveFont(fontKey = DEFAULT_FONT_KEY, fonts = FONTS) {
  const font = fonts[fontKey];
  if (!font)
    throw new Error(`unsupported font ${fontKey}; expected ${Object.keys(fonts).join("|")}`);
  return font;
}

/** Cache lives under the gitignored .cache/ — never commit font binaries. */
const CACHE_DIR = join(REPO_ROOT, ".cache", "brand-fonts");

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

/** Download the pinned master once; verify the digest on every use. */
export function ensureMasterFont(fontKey = DEFAULT_FONT_KEY, cacheDir = CACHE_DIR, fonts = FONTS) {
  const font = resolveFont(fontKey, fonts);
  mkdirSync(cacheDir, { recursive: true });
  const path = join(cacheDir, font.file);
  if (!existsSync(path)) {
    console.error(`fetching ${font.url}`);
    // Download to a sibling and rename, so an interrupted transfer cannot leave
    // a truncated file that the digest check below then misreports as "upstream
    // moved" — a diagnosis that is both wrong and unrecoverable without an rm.
    const partial = `${path}.partial`;
    try {
      execFileSync("curl", ["-fsSL", "-o", partial, font.url]);
      const got = sha256(readFileSync(partial));
      if (got !== font.sha256) throw fontDigestError(partial, font.sha256, got);
      renameSync(partial, path);
    } finally {
      rmSync(partial, { force: true });
    }
  }
  const got = sha256(readFileSync(path));
  if (got !== font.sha256) throw fontDigestError(path, font.sha256, got);
  return path;
}

function fontDigestError(path, expected, actual) {
  return new Error(
    `font digest mismatch for ${path}\n  expected ${expected}\n  actual   ${actual}\n` +
      "Upstream moved. Re-run the calibration in docs/brand/README.md before trusting new output.",
  );
}

export function instanceCachePath(weight, fontKey = DEFAULT_FONT_KEY, cacheDir = CACHE_DIR) {
  const font = resolveFont(fontKey);
  return join(
    cacheDir,
    `${font.family.replaceAll(" ", "")}-${fontKey}-${font.sha256.slice(0, 12)}-wght${weight}.ttf`,
  );
}

/**
 * Static instance at one weight. Variable-font deltas live in `gvar`, which the
 * outline reader below deliberately does not implement — hb-subset applies them
 * and hands back a plain `glyf`, so the reader stays ~120 lines.
 */
function instanceAt(weight, fontKey = DEFAULT_FONT_KEY, cacheDir = CACHE_DIR) {
  const master = ensureMasterFont(fontKey, cacheDir);
  // The font key and master's digest are in the instance's name: neither a
  // sibling family nor a retired revision may survive and silently typeset.
  const out = instanceCachePath(weight, fontKey, cacheDir);
  if (!existsSync(out)) {
    execFileSync("hb-subset", [
      `--font-file=${master}`,
      `--instance=wght=${weight}`,
      "--unicodes=*",
      `--output-file=${out}`,
    ]);
  }
  return out;
}

/**
 * Shape with HarfBuzz. Text goes over `--unicodes` rather than argv: hb-shape
 * decodes argv through the locale's charset and dies with "Invalid byte
 * sequence" under the C locale, which CI and most agent shells use.
 */
function shape(fontFile, text, weight) {
  const json = execFileSync(
    "hb-shape",
    [
      `--font-file=${fontFile}`,
      `--variations=wght=${weight}`,
      "--features=kern,liga,palt=0",
      "--output-format=json",
      "--no-glyph-names",
      `--unicodes=${[...text].map((c) => c.codePointAt(0).toString(16)).join(",")}`,
    ],
    { encoding: "utf8", maxBuffer: 1 << 24 },
  );
  return JSON.parse(json);
}

function glyphOffset(longLoca, buf, loca, i) {
  return longLoca ? buf.readUInt32BE(loca + i * 4) : buf.readUInt16BE(loca + i * 2) * 2;
}

// --- TrueType outline reader (table directory + head/maxp/loca/glyf) --------

export function readFont(path) {
  const buf = readFileSync(path);
  const tables = new Map();
  for (let i = 0; i < buf.readUInt16BE(4); i++) {
    const off = 12 + i * 16;
    tables.set(buf.toString("ascii", off, off + 4), {
      offset: buf.readUInt32BE(off + 8),
      length: buf.readUInt32BE(off + 12),
    });
  }
  const head = tables.get("head").offset;
  const longLoca = buf.readInt16BE(head + 50) !== 0;
  const numGlyphs = buf.readUInt16BE(tables.get("maxp").offset + 4);
  const loca = tables.get("loca").offset;
  const offsets = Array.from({ length: numGlyphs + 1 }, (_, i) =>
    glyphOffset(longLoca, buf, loca, i),
  );
  return { buf, unitsPerEm: buf.readUInt16BE(head + 18), offsets, glyf: tables.get("glyf") };
}

/** Contours of one glyph in font units (y up): [[{x, y, on}, …], …]. */
function glyphContours(font, gid, depth = 0) {
  const { buf, offsets, glyf } = font;
  if (depth > 5) throw new Error("composite glyph nesting too deep");
  if (offsets[gid] === offsets[gid + 1]) return [];
  const start = glyf.offset + offsets[gid];
  const numberOfContours = buf.readInt16BE(start);
  if (numberOfContours < 0) return compositeContours(font, start, depth);

  let p = start + 10;
  const endPts = [];
  for (let i = 0; i < numberOfContours; i++, p += 2) endPts.push(buf.readUInt16BE(p));
  const numPts = endPts.length === 0 ? 0 : endPts[endPts.length - 1] + 1;
  p += 2 + buf.readUInt16BE(p); // instructions

  const flags = new Uint8Array(numPts);
  for (let i = 0; i < numPts; ) {
    const f = buf.readUInt8(p++);
    flags[i++] = f;
    if (f & 8) for (let r = buf.readUInt8(p++); r-- > 0 && i < numPts; ) flags[i++] = f;
  }
  const coords = (shortBit, sameBit) => {
    const out = new Int32Array(numPts);
    let v = 0;
    for (let i = 0; i < numPts; i++) {
      const f = flags[i];
      if (f & shortBit) v += (f & sameBit ? 1 : -1) * buf.readUInt8(p++);
      else if (!(f & sameBit)) {
        v += buf.readInt16BE(p);
        p += 2;
      }
      out[i] = v;
    }
    return out;
  };
  const xs = coords(2, 16);
  const ys = coords(4, 32);

  const contours = [];
  let startPt = 0;
  for (const endPt of endPts) {
    contours.push(
      Array.from({ length: endPt - startPt + 1 }, (_, k) => ({
        x: xs[startPt + k],
        y: ys[startPt + k],
        on: (flags[startPt + k] & 1) !== 0,
      })),
    );
    startPt = endPt + 1;
  }
  return contours;
}

function compositeContours(font, start, depth) {
  const { buf } = font;
  let p = start + 10;
  const out = [];
  for (;;) {
    const flags = buf.readUInt16BE(p);
    const glyphIndex = buf.readUInt16BE(p + 2);
    p += 4;
    let dx;
    let dy;
    if (flags & 1) {
      dx = buf.readInt16BE(p);
      dy = buf.readInt16BE(p + 2);
      p += 4;
    } else {
      dx = buf.readInt8(p);
      dy = buf.readInt8(p + 1);
      p += 2;
    }
    if (!(flags & 2)) throw new Error("composite component uses point matching (unsupported)");
    const f2d14 = (o) => buf.readInt16BE(o) / 16384;
    let [a, b, c, d] = [1, 0, 0, 1];
    if (flags & 8) {
      a = d = f2d14(p);
      p += 2;
    } else if (flags & 0x40) {
      a = f2d14(p);
      d = f2d14(p + 2);
      p += 4;
    } else if (flags & 0x80) {
      a = f2d14(p);
      b = f2d14(p + 2);
      c = f2d14(p + 4);
      d = f2d14(p + 6);
      p += 8;
    }
    for (const contour of glyphContours(font, glyphIndex, depth + 1))
      out.push(
        contour.map((q) => ({ x: a * q.x + c * q.y + dx, y: b * q.x + d * q.y + dy, on: q.on })),
      );
    if (!(flags & 0x20)) break;
  }
  return out;
}

// --- SVG path emission ------------------------------------------------------

/** Two decimals, trailing zeros stripped — the rounding the masters already use. */
const n2 = (v) => {
  const r = Math.round(v * 100) / 100;
  return Object.is(r, -0) ? "0" : String(r);
};

/** One glyph as SVG path data, pen origin (ox, oy) on the baseline, scale s. */
export function glyphPath(font, gid, ox, oy, s) {
  const toSvgX = (u) => ox + u * s;
  const toSvgY = (u) => oy - u * s; // font y-up → SVG y-down
  let d = "";
  let last = "";
  let lx = null;
  let ly = null;
  const lineTo = (x, y) => {
    const isVertical = x === lx;
    if (isVertical && y === ly) return;
    const [cmd, pts] = isVertical
      ? ["V", n2(y)]
      : y === ly
        ? ["H", n2(x)]
        : ["L", `${n2(x)} ${n2(y)}`];
    const segment = (cmd === last ? " " : cmd) + pts;
    d += segment;
    [last, lx, ly] = [cmd, x, y];
  };
  const quadTo = (x1, y1, x, y) => {
    d += `${last === "Q" ? " " : "Q"}${n2(x1)} ${n2(y1)} ${n2(x)} ${n2(y)}`;
    [last, lx, ly] = ["Q", x, y];
  };

  for (const contour of glyphContours(font, gid)) {
    if (contour.length === 0) continue;
    // Start on an on-curve point; an all-off-curve contour gets an implied one.
    // `on: true` on that implied point is load-bearing: the wrap-around step
    // below re-reads pts[0], and an undefined flag would make it read as a
    // CONTROL point and bend the closing segment. Noto Sans JP has no such
    // contour, so only the synthetic-font test covers this branch.
    let pts = contour;
    const firstOn = pts.findIndex((q) => q.on);
    if (firstOn > 0) pts = [...pts.slice(firstOn), ...pts.slice(0, firstOn)];
    else if (firstOn === -1)
      pts = [
        {
          x: (pts[pts.length - 1].x + pts[0].x) / 2,
          y: (pts[pts.length - 1].y + pts[0].y) / 2,
          on: true,
        },
        ...pts,
      ];
    d += `M${n2(toSvgX(pts[0].x))} ${n2(toSvgY(pts[0].y))}`;
    [last, lx, ly] = ["M", toSvgX(pts[0].x), toSvgY(pts[0].y)];
    const N = pts.length;
    for (let i = 1; i <= N; ) {
      const q = pts[i % N];
      if (q.on) {
        lineTo(toSvgX(q.x), toSvgY(q.y));
        i += 1;
        continue;
      }
      const nx = pts[(i + 1) % N];
      const end = nx.on ? nx : { x: (q.x + nx.x) / 2, y: (q.y + nx.y) / 2 };
      quadTo(toSvgX(q.x), toSvgY(q.y), toSvgX(end.x), toSvgY(end.y));
      i += nx.on ? 2 : 1;
    }
    // The wrap-around iteration above already emits the closing segment (as a
    // line when the last point is on-curve, as a quad otherwise), matching the
    // style the masters were originally written in; Z then seals the contour.
    d += "Z";
    last = "Z";
  }
  return d;
}

// --- geometry ---------------------------------------------------------------

function isNotBetweenEndpoints(t) {
  return t <= 0 || t >= 1;
}

/**
 * Exact ink bbox of path data restricted to M/L/H/V/Q/Z — the vocabulary the
 * outlined taglines use. Cubics, arcs and relative commands are TOKENISED so
 * that the "unsupported" throw below actually fires: leaving them out of the
 * character class would drop the letter and silently feed its operands to the
 * previous command, and `--calibrate` would answer with a plausible bbox for a
 * line it never parsed (the ja master's symbol band uses arcs).
 */
export function pathBBox(d) {
  const toks = d.match(/[A-Za-z]|-?\d*\.?\d+/g) ?? [];
  let [i, cx, cy, sx, sy, cmd] = [0, 0, 0, 0, 0, ""];
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  const add = (x, y) => {
    x0 = Math.min(x0, x);
    x1 = Math.max(x1, x);
    y0 = Math.min(y0, y);
    y1 = Math.max(y1, y);
  };
  const num = () => Number.parseFloat(toks[i++]);
  while (i < toks.length) {
    if (/[A-Za-z]/.test(toks[i])) cmd = toks[i++];
    if (cmd === "M") {
      [cx, cy] = [num(), num()];
      [sx, sy] = [cx, cy];
      add(cx, cy);
      cmd = "L";
    } else if (cmd === "L") {
      [cx, cy] = [num(), num()];
      add(cx, cy);
    } else if (cmd === "H") {
      cx = num();
      add(cx, cy);
    } else if (cmd === "V") {
      cy = num();
      add(cx, cy);
    } else if (cmd === "Q") {
      const [bx, by, ex, ey] = [num(), num(), num(), num()];
      add(ex, ey);
      for (const [p0, p1, p2, horizontal] of [
        [cx, bx, ex, true],
        [cy, by, ey, false],
      ]) {
        const den = p0 - 2 * p1 + p2;
        if (Math.abs(den) < 1e-12) continue;
        const t = (p0 - p1) / den;
        if (isNotBetweenEndpoints(t)) continue;
        const v = (1 - t) ** 2 * p0 + 2 * (1 - t) * t * p1 + t ** 2 * p2;
        if (horizontal) add(v, cy);
        else add(cx, v);
      }
      [cx, cy] = [ex, ey];
    } else if (cmd === "Z") {
      [cx, cy] = [sx, sy];
    } else throw new Error(`unsupported path command ${cmd}`);
  }
  return { x0, y0, x1, y1, width: x1 - x0, height: y1 - y0, centerX: (x0 + x1) / 2 };
}

export function unionBBox(ds) {
  const bs = ds.map(pathBBox);
  const x0 = Math.min(...bs.map((b) => b.x0));
  const x1 = Math.max(...bs.map((b) => b.x1));
  const y0 = Math.min(...bs.map((b) => b.y0));
  const y1 = Math.max(...bs.map((b) => b.y1));
  return { x0, y0, x1, y1, width: x1 - x0, height: y1 - y0, centerX: (x0 + x1) / 2 };
}

/** Outline `text` and return one path per glyph, plus the run's geometry. */
function typeset({
  text,
  size,
  baseline,
  originX,
  weight = 700,
  fontKey = DEFAULT_FONT_KEY,
  cacheDir = CACHE_DIR,
}) {
  const fontFile = instanceAt(weight, fontKey, cacheDir);
  const font = readFont(fontFile);
  const s = size / font.unitsPerEm;
  const runs = shape(fontFile, text, weight);
  const paths = [];
  let pen = originX;
  for (const r of runs) {
    paths.push(glyphPath(font, r.g, pen + (r.dx ?? 0) * s, baseline - (r.dy ?? 0) * s, s));
    pen += (r.ax ?? 0) * s;
  }
  return { paths, advance: pen - originX, ink: unionBBox(paths), chars: [...text] };
}

/**
 * Typeset centred on `centerX`. The pen origin is solved on a 0.01 grid so the
 * emitted coordinates keep the masters' two-decimal rounding rather than
 * inheriting a long fraction from the centring arithmetic.
 */
function typesetCentered({ centerX, ...opts }) {
  const probe = typeset({ ...opts, originX: 0 });
  const originX = Math.round((centerX - probe.ink.centerX) * 100) / 100;
  return typeset({ ...opts, originX });
}

// --- CLI --------------------------------------------------------------------

const parseArgs = (argv) => {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const isOption = argv[i].startsWith("--");
    if (!isOption) continue;
    const key = argv[i].slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) out[key] = true;
    else {
      out[key] = next;
      i++;
    }
  }
  return out;
};

function refuseWithoutTagline(text) {
  if (!text || text === true) {
    console.error(
      "usage: node scripts/typeset-og-tagline.mjs --text '<tagline>' [--size 44]\n" +
        "       [--font sc|tc|jp] [--baseline 435] [--center 600] [--weight 700]\n" +
        "       [--amber-last] [--origin <x>]\n" +
        "       [--out <file>]                    write the emitted lines instead of stdout\n" +
        "       [--calibrate <file.svg>#<line>]   compare against glyphs already burned into a master",
    );
    process.exit(2);
  }
}

function main(argv) {
  const args = parseArgs(argv);
  const text = args.text;
  refuseWithoutTagline(text);
  const size = Number(args.size ?? 44);
  const baseline = Number(args.baseline ?? 435);
  const weight = Number(args.weight ?? 700);
  const fontKey = String(args.font ?? DEFAULT_FONT_KEY);
  let font;
  try {
    font = resolveFont(fontKey);
  } catch (error) {
    console.error(error.message);
    process.exit(2);
  }

  const run =
    args.origin === undefined
      ? typesetCentered({
          text,
          size,
          baseline,
          weight,
          fontKey,
          centerX: Number(args.center ?? 600),
        })
      : typeset({ text, size, baseline, weight, fontKey, originX: Number(args.origin) });

  if (args.calibrate) {
    const [file, lineNo] = String(args.calibrate).split("#");
    const burned = calibrationGlyphPaths(readFileSync(join(REPO_ROOT, file), "utf8"), lineNo);
    if (burned.length !== run.paths.length) {
      console.error(`calibrate: ${burned.length} burned glyphs vs ${run.paths.length} typeset`);
      process.exit(1);
    }
    let worst = 0;
    console.log("glyph   Δx0     Δx1     Δy0     Δy1");
    burned.forEach((d, i) => {
      const [b, c] = [pathBBox(d), pathBBox(run.paths[i])];
      const deltas = [c.x0 - b.x0, c.x1 - b.x1, c.y0 - b.y0, c.y1 - b.y1];
      worst = Math.max(worst, ...deltas.map(Math.abs));
      console.log(`  ${run.chars[i]}   ${deltas.map((v) => v.toFixed(2).padStart(6)).join("  ")}`);
    });
    console.log(`worst |Δ| = ${worst.toFixed(2)}px  (calibration gate: ≤ 0.50px)`);
    process.exit(worst <= 0.5 ? 0 : 1);
  }

  const amberLast = args["amber-last"] === true;
  const body = amberLast ? run.paths.slice(0, -1) : run.paths;
  const bodyLine = `<g fill="#ececf4">${body.map((d) => `<path d="${d}"/>`).join("")}</g>`;
  const amberLine = amberLast
    ? `<path fill="#ff9e2b" d="${run.paths[run.paths.length - 1]}"/>`
    : null;

  const { ink } = run;
  console.error(
    [
      `text        ${text}  (${run.chars.length} glyphs)`,
      `font        ${font.family} wght=${weight}  size=${size}  baseline=${baseline}`,
      `advance     ${run.advance.toFixed(2)}`,
      `ink x       ${ink.x0.toFixed(2)}..${ink.x1.toFixed(2)}  width ${ink.width.toFixed(2)}  center ${ink.centerX.toFixed(2)}`,
      `ink y       ${ink.y0.toFixed(2)}..${ink.y1.toFixed(2)}  height ${ink.height.toFixed(2)}`,
    ].join("\n"),
  );
  const out = amberLine ? `${bodyLine}\n${amberLine}\n` : `${bodyLine}\n`;
  if (typeof args.out === "string") writeFileSync(args.out, out);
  else process.stdout.write(out);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
