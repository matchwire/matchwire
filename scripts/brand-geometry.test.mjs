import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  assertLockupMatchesSymbol,
  GENERATED_FILES,
  generateGeometrySources,
  LOCKUP_MASTER,
  parseLockupSvg,
  parseSymbolSvg,
  REPO_ROOT,
  SYMBOL_MASTER,
} from "./brand-geometry.mjs";
import { checkBrandGeometry } from "./check-brand-geometry.mjs";

const CHECK_SCRIPT = fileURLToPath(new URL("./check-brand-geometry.mjs", import.meta.url));
const symbolMaster = readFileSync(join(REPO_ROOT, SYMBOL_MASTER), "utf8");
const lockupMaster = readFileSync(join(REPO_ROOT, LOCKUP_MASTER), "utf8");

// --- extraction of the real masters -----------------------------------------

test("parseSymbolSvg: extracts the viewBox, path d, stroke width and two pads from the real master", () => {
  const symbol = parseSymbolSvg(symbolMaster);
  assert.equal(symbol.viewBox, "0 0 48 48");
  assert.match(symbol.pathD, /^M7 31 /);
  assert.equal(symbol.strokeWidth, "5");
  assert.deepEqual(symbol.pads, [
    { cx: "7", cy: "31", r: "3.2" },
    { cx: "41", cy: "17", r: "3.2" },
  ]);
});

test("parseLockupSvg: extracts the viewBox and the nine wordmark paths from the real master", () => {
  const lockup = parseLockupSvg(lockupMaster);
  assert.equal(lockup.viewBox, "3.8 6.89 246.59 27.79");
  assert.equal(lockup.wordmarkPaths.length, 9);
  for (const d of lockup.wordmarkPaths) assert.match(d, /^M\d/);
});

// --- explicit-structure hard errors -----------------------------------------

test("parseSymbolSvg: a master with one circle is a hard error", () => {
  const oneCircle = symbolMaster.replace(/<circle cx="41"[^/]*\/>/, "");
  assert.throws(() => parseSymbolSvg(oneCircle), /expected exactly 2 pad circles, found 1/);
});

test("parseSymbolSvg: an unexpected element, two paths or a non-numeric attribute is a hard error", () => {
  assert.throws(
    () => parseSymbolSvg(symbolMaster.replace("</svg>", '<rect width="1" height="1"/></svg>')),
    /unexpected element <rect>/,
  );
  const path = symbolMaster.match(/<path .*?\/>/)?.[0];
  assert.ok(path);
  assert.throws(
    () => parseSymbolSvg(symbolMaster.replace(path, `${path}${path}`)),
    /expected exactly 1 path, found 2/,
  );
  assert.throws(
    () => parseSymbolSvg(symbolMaster.replace('r="3.2"', 'r="3.2px"')),
    /r="3\.2px" is not numeric/,
  );
});

test("parseLockupSvg: a wordmark with other than nine paths is a hard error", () => {
  const eight = lockupMaster.replace(/<path fill="currentColor" d="M58[^"]*"\/>/, "");
  assert.throws(() => parseLockupSvg(eight), /expected exactly 9 wordmark paths, found 8/);
});

test("assertLockupMatchesSymbol: a lockup whose symbol geometry diverges is a hard error", () => {
  const moved = parseLockupSvg(lockupMaster.replace('d="M7 31 ', 'd="M7 32 '));
  assert.throws(
    () => assertLockupMatchesSymbol(parseSymbolSvg(symbolMaster), moved),
    /symbol geometry diverges from docs\/brand\/matchwire-symbol\.svg: path d/,
  );
});

// --- generated module content ------------------------------------------------

test("generated module: matches the master's attribute values, both files are identical, no hex colors, with a header", () => {
  const sources = generateGeometrySources(REPO_ROOT);
  assert.deepEqual([...sources.keys()], GENERATED_FILES);
  const [webContent, docsContent] = [...sources.values()];
  assert.equal(webContent, docsContent);
  const symbol = parseSymbolSvg(symbolMaster);
  const lockup = parseLockupSvg(lockupMaster);
  assert.ok(webContent.startsWith("// generated — do not edit, run `pnpm brand`"));
  assert.ok(webContent.includes(JSON.stringify(symbol.viewBox)));
  assert.ok(webContent.includes(JSON.stringify(symbol.pathD)));
  assert.ok(webContent.includes(`SYMBOL_STROKE_WIDTH = ${symbol.strokeWidth};`));
  assert.ok(webContent.includes(JSON.stringify(lockup.viewBox)));
  for (const pad of symbol.pads) {
    assert.ok(webContent.includes(`{ cx: ${pad.cx}, cy: ${pad.cy}, r: ${pad.r} }`));
  }
  for (const d of lockup.wordmarkPaths) assert.ok(webContent.includes(JSON.stringify(d)));
  assert.doesNotMatch(webContent, /#[0-9a-fA-F]{3,8}\b/, "no raw hex colors (design:check)");
});

// --- drift gate on a fixture root -------------------------------------------

/** A fixture repo root holding copies of the real masters + generated files. */
function fixtureRoot() {
  const root = mkdtempSync(join(tmpdir(), "brand-geometry-"));
  mkdirSync(join(root, "docs/brand"), { recursive: true });
  writeFileSync(join(root, SYMBOL_MASTER), symbolMaster);
  writeFileSync(join(root, LOCKUP_MASTER), lockupMaster);
  for (const [relPath, content] of generateGeometrySources(root)) {
    mkdirSync(dirname(join(root, relPath)), { recursive: true });
    writeFileSync(join(root, relPath), content);
  }
  return root;
}

test("checkBrandGeometry: a match is [], a one-character edit is stale, a deletion is missing, a regeneration is []", () => {
  const root = fixtureRoot();
  try {
    assert.deepEqual(checkBrandGeometry(root), []);
    const [webFile] = GENERATED_FILES;
    const clean = readFileSync(join(root, webFile), "utf8");
    writeFileSync(join(root, webFile), clean.replace("M7 31", "M7 32"));
    assert.deepEqual(checkBrandGeometry(root), [{ file: webFile, reason: "stale" }]);
    rmSync(join(root, webFile));
    assert.deepEqual(checkBrandGeometry(root), [{ file: webFile, reason: "missing" }]);
    writeFileSync(join(root, webFile), generateGeometrySources(root).get(webFile));
    assert.deepEqual(checkBrandGeometry(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("checkBrandGeometry: a master revised without a regeneration is also stale", () => {
  const root = fixtureRoot();
  try {
    const revised = symbolMaster
      .replaceAll("M7 31 L7 21", "M7 30 L7 21")
      .replaceAll('cx="7" cy="31"', 'cx="7" cy="30"');
    writeFileSync(join(root, SYMBOL_MASTER), revised);
    writeFileSync(
      join(root, LOCKUP_MASTER),
      lockupMaster
        .replaceAll("M7 31 L7 21", "M7 30 L7 21")
        .replaceAll('cx="7" cy="31"', 'cx="7" cy="30"'),
    );
    assert.deepEqual(
      checkBrandGeometry(root),
      GENERATED_FILES.map((file) => ({ file, reason: "stale" })),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CLI: drift exits non-zero and points at `pnpm brand`; a match exits 0", () => {
  const root = fixtureRoot();
  try {
    const run = () =>
      spawnSync(process.execPath, [CHECK_SCRIPT], {
        encoding: "utf8",
        env: { ...process.env, MW_BRAND_CHECK_ROOT: root, GITHUB_ACTIONS: "true" },
      });
    const green = run();
    assert.equal(green.status, 0, green.stderr);
    const [webFile] = GENERATED_FILES;
    writeFileSync(join(root, webFile), "// hand-edited\n");
    const red = run();
    assert.equal(red.status, 1);
    assert.match(red.stderr, /::error::.*is stale — run `pnpm brand`/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
