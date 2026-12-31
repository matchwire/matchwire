// Single-source extraction of the brand symbol/lockup geometry from the
// masters in docs/brand/ into generated TS modules. Explicit
// structural expectations with hard errors — never heuristic rewrites: the
// symbol master must be exactly one stroke path + two pad circles, the lockup
// master that same symbol + nine wordmark fill paths; anything else fails
// generation, and a lockup whose symbol geometry diverges from the symbol
// master is a generation-time error. Shared by `pnpm brand` (writes the
// modules) and `pnpm brand:check` (in-memory drift gate, no sharp, no writes).
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

export const SYMBOL_MASTER = "docs/brand/matchwire-symbol.svg";
export const LOCKUP_MASTER = "docs/brand/matchwire-lockup.svg";

/** Same content in both — docs must not import from web (no shared UI pkg). */
export const GENERATED_FILES = [
  "apps/web/app/components/brand-geometry.generated.ts",
  "apps/docs/components/brand-geometry.generated.ts",
];

const WORDMARK_PATH_COUNT = 9;
const PAD_COUNT = 2;
const NUMBER = /^-?\d+(?:\.\d+)?$/;

function fail(file, message) {
  throw new Error(`brand-geometry: ${file}: ${message}`);
}

/**
 * Parse a hand-drawn single-root SVG master into its element list. The masters
 * are plain double-quoted-attribute markup; any opening tag the strict matcher
 * cannot consume (or any unexpected element name) is a hard error, so a
 * structural drift in the master never silently degrades the extraction.
 */
function parseElements(svg, file) {
  const strict = /<([a-zA-Z][\w:-]*)((?:\s+[\w:-]+="[^"]*")*)\s*\/?>/g;
  const elements = [];
  for (const match of svg.matchAll(strict)) {
    const attrs = {};
    for (const [, name, value] of match[2].matchAll(/([\w:-]+)="([^"]*)"/g)) {
      attrs[name] = value;
    }
    elements.push({ tag: match[1], attrs });
  }
  const opens = svg.match(/<[a-zA-Z]/g) ?? [];
  if (opens.length !== elements.length) {
    fail(file, `malformed markup — ${opens.length} opening tags, ${elements.length} parseable`);
  }
  for (const { tag } of elements) {
    if (!["svg", "title", "path", "circle"].includes(tag)) {
      fail(file, `unexpected element <${tag}>`);
    }
  }
  const [root] = elements;
  if (root?.tag !== "svg") fail(file, "expected a single <svg> root");
  return {
    root,
    paths: elements.filter((e) => e.tag === "path"),
    circles: elements.filter((e) => e.tag === "circle"),
  };
}

function requiredAttr(element, name, file) {
  const value = element.attrs[name];
  if (value === undefined || value === "") {
    fail(file, `<${element.tag}> is missing required attribute ${name}`);
  }
  return value;
}

function numericAttr(element, name, file) {
  const value = requiredAttr(element, name, file);
  if (!NUMBER.test(value)) fail(file, `<${element.tag}> ${name}="${value}" is not numeric`);
  return value;
}

/** The symbol track: one round-capped currentColor stroke path. */
function parseStrokePath(path, file) {
  if (path.attrs.fill !== "none") fail(file, 'symbol stroke path must have fill="none"');
  if (path.attrs.stroke !== "currentColor") {
    fail(file, 'symbol stroke path must have stroke="currentColor"');
  }
  if (path.attrs["stroke-linecap"] !== "round" || path.attrs["stroke-linejoin"] !== "round") {
    fail(file, "symbol stroke path must have round linecap/linejoin");
  }
  return {
    pathD: requiredAttr(path, "d", file),
    strokeWidth: numericAttr(path, "stroke-width", file),
  };
}

/** An endpoint pad: a currentColor-filled circle. */
function parsePad(circle, file) {
  if (circle.attrs.fill !== "currentColor") fail(file, 'pad circle must have fill="currentColor"');
  return {
    cx: numericAttr(circle, "cx", file),
    cy: numericAttr(circle, "cy", file),
    r: numericAttr(circle, "r", file),
  };
}

export function parseSymbolSvg(svg, file = SYMBOL_MASTER) {
  const { root, paths, circles } = parseElements(svg, file);
  if (paths.length !== 1) fail(file, `expected exactly 1 path, found ${paths.length}`);
  if (circles.length !== PAD_COUNT) {
    fail(file, `expected exactly ${PAD_COUNT} pad circles, found ${circles.length}`);
  }
  return {
    viewBox: requiredAttr(root, "viewBox", file),
    ...parseStrokePath(paths[0], file),
    pads: circles.map((circle) => parsePad(circle, file)),
  };
}

export function parseLockupSvg(svg, file = LOCKUP_MASTER) {
  const { root, paths, circles } = parseElements(svg, file);
  const strokePaths = paths.filter((p) => p.attrs.stroke !== undefined);
  const fillPaths = paths.filter((p) => p.attrs.stroke === undefined);
  if (strokePaths.length !== 1) {
    fail(file, `expected exactly 1 symbol stroke path, found ${strokePaths.length}`);
  }
  if (fillPaths.length !== WORDMARK_PATH_COUNT) {
    fail(file, `expected exactly ${WORDMARK_PATH_COUNT} wordmark paths, found ${fillPaths.length}`);
  }
  if (circles.length !== PAD_COUNT) {
    fail(file, `expected exactly ${PAD_COUNT} pad circles, found ${circles.length}`);
  }
  for (const path of fillPaths) {
    if (path.attrs.fill !== "currentColor") {
      fail(file, 'wordmark paths must have fill="currentColor"');
    }
    requiredAttr(path, "d", file);
  }
  return {
    viewBox: requiredAttr(root, "viewBox", file),
    symbol: {
      ...parseStrokePath(strokePaths[0], file),
      pads: circles.map((circle) => parsePad(circle, file)),
    },
    wordmarkPaths: fillPaths.map((path) => path.attrs.d),
  };
}

/** The lockup embeds the symbol; a divergence between masters fails generation. */
export function assertLockupMatchesSymbol(symbol, lockup) {
  const divergences = [];
  if (lockup.symbol.pathD !== symbol.pathD) divergences.push("path d");
  if (lockup.symbol.strokeWidth !== symbol.strokeWidth) divergences.push("stroke-width");
  const padKey = (pads) => pads.map((p) => `${p.cx},${p.cy},${p.r}`).join(" ");
  if (padKey(lockup.symbol.pads) !== padKey(symbol.pads)) divergences.push("pads");
  if (divergences.length > 0) {
    fail(
      LOCKUP_MASTER,
      `symbol geometry diverges from ${SYMBOL_MASTER}: ${divergences.join(", ")}`,
    );
  }
}

/** Render the TS module body (pre-format). Masters are currentColor, so no hex. */
function renderGeometryModule({ symbol, lockup }) {
  const pads = symbol.pads.map((p) => `  { cx: ${p.cx}, cy: ${p.cy}, r: ${p.r} },`).join("\n");
  const wordmark = lockup.wordmarkPaths.map((d) => `  ${JSON.stringify(d)},`).join("\n");
  return `// generated — do not edit, run \`pnpm brand\` (drift-gated by \`pnpm brand:check\`).
// Single source: ${SYMBOL_MASTER} + ${LOCKUP_MASTER}.

export const SYMBOL_VIEW_BOX = ${JSON.stringify(symbol.viewBox)};
export const SYMBOL_PATH_D = ${JSON.stringify(symbol.pathD)};
export const SYMBOL_STROKE_WIDTH = ${symbol.strokeWidth};
export const SYMBOL_PADS = [
${pads}
] as const;
export const LOCKUP_VIEW_BOX = ${JSON.stringify(lockup.viewBox)};
export const WORDMARK_PATHS = [
${wordmark}
] as const;
`;
}

/**
 * Guarantee `pnpm format` is a no-op on the output by piping it through the
 * repo's own Biome (config + version pinned at REPO_ROOT, regardless of the
 * fixture root the masters were read from). The .bin entry is invoked
 * directly — a `pnpm exec` indirection can interleave its own stdout noise
 * into the formatted content, which a byte-exact drift gate cannot tolerate.
 */
function formatWithBiome(content) {
  const biome = join(REPO_ROOT, "node_modules/.bin/biome");
  const result = spawnSync(biome, ["format", "--stdin-file-path=brand-geometry.generated.ts"], {
    cwd: REPO_ROOT,
    input: content,
    encoding: "utf8",
    timeout: 150_000,
  });
  if (result.error || result.status !== 0) {
    throw new Error(
      `brand-geometry: biome format failed (is node_modules installed?): ${
        result.error?.message ?? result.stderr
      }`,
    );
  }
  return result.stdout;
}

/** Extract + cross-check the masters under `root`, return relPath → TS content. */
export function generateGeometrySources(root = REPO_ROOT) {
  const symbol = parseSymbolSvg(readFileSync(join(root, SYMBOL_MASTER), "utf8"));
  const lockup = parseLockupSvg(readFileSync(join(root, LOCKUP_MASTER), "utf8"));
  assertLockupMatchesSymbol(symbol, lockup);
  const content = formatWithBiome(renderGeometryModule({ symbol, lockup }));
  return new Map(GENERATED_FILES.map((relPath) => [relPath, content]));
}
