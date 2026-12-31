// Compare committed hashes because rendering can differ across platforms. Comparing the
// two PNG copies alone would miss a source edit that left both stale. Keep the SVG titles
// in sync with the catalog. `pnpm brand` writes the ledger and `pnpm brand:check` reads
// it.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";

export const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
export const LEDGER_FILE = "scripts/brand-og-digests.json";

/**
 * The four OG cards: outlined master, hand-off export, app-served copy.
 * `en` keeps the historical `og-image.png` file name; `localeDir` is
 * the catalog directory, which is cased differently from the file-name slug.
 */
export const OG_CARDS = [
  {
    locale: "en",
    localeDir: "en",
    source: "docs/brand/og-image-source.svg",
    exportPng: "docs/brand/exports/og-image-en.png",
    publicPng: "apps/web/public/og-image.png",
  },
  {
    locale: "ja",
    localeDir: "ja",
    source: "docs/brand/og-image-source-ja.svg",
    exportPng: "docs/brand/exports/og-image-ja.png",
    publicPng: "apps/web/public/og-image-ja.png",
  },
  {
    locale: "zh-hans",
    localeDir: "zh-Hans",
    source: "docs/brand/og-image-source-zh-hans.svg",
    exportPng: "docs/brand/exports/og-image-zh-hans.png",
    publicPng: "apps/web/public/og-image-zh-hans.png",
  },
  {
    locale: "zh-hant",
    localeDir: "zh-Hant",
    source: "docs/brand/og-image-source-zh-hant.svg",
    exportPng: "docs/brand/exports/og-image-zh-hant.png",
    publicPng: "apps/web/public/og-image-zh-hant.png",
  },
];

/**
 * Anti-vacuity floors (the `unit` skill, step 2). A guard whose scan set
 * can quietly empty out passes just as happily over nothing, so the cardinality
 * of the swept set is pinned here rather than left implicit in the walk.
 */
export const EXPECTED_CARD_COUNT = 4;
export const PATHS_PER_CARD = 3;
export const EXPECTED_LEDGER_SIZE = EXPECTED_CARD_COUNT * PATHS_PER_CARD;

/** Every path the ledger covers, in a stable order. */
export function ogLedgerPaths(cards = OG_CARDS) {
  return cards.flatMap(({ source, exportPng, publicPng }) => [source, exportPng, publicPng]);
}

const sha256 = (root, relPath) =>
  createHash("sha256")
    .update(readFileSync(join(root, relPath)))
    .digest("hex");

/** Digest every covered file as it sits on disk right now. */
export function computeOgLedger(root = REPO_ROOT, cards = OG_CARDS) {
  return Object.fromEntries(ogLedgerPaths(cards).map((p) => [p, sha256(root, p)]));
}

/** Serialise exactly as `pnpm brand` writes it (so the file is diff-stable). */
export function serializeOgLedger(ledger) {
  return `${JSON.stringify(ledger, null, 2)}\n`;
}

export function readOgLedger(root = REPO_ROOT) {
  return JSON.parse(readFileSync(join(root, LEDGER_FILE), "utf8"));
}

/**
 * Compare the ledger against disk. Reports stale/missing digests AND a ledger
 * whose key set has drifted from the expected file set — the latter is what
 * stops a future edit from silencing the guard by deleting entries.
 */
export function checkOgLedger(root = REPO_ROOT, cards = OG_CARDS) {
  const problems = [];
  let ledger;
  try {
    ledger = readOgLedger(root);
  } catch (error) {
    return [{ file: LEDGER_FILE, reason: `unreadable (${error.message}) — run \`pnpm brand\`` }];
  }

  const expected = ogLedgerPaths(cards);
  if (expected.length !== EXPECTED_LEDGER_SIZE)
    problems.push({
      file: LEDGER_FILE,
      reason: `covers ${expected.length} paths, expected ${EXPECTED_LEDGER_SIZE}`,
    });
  const keys = Object.keys(ledger);
  for (const missing of expected.filter((p) => !keys.includes(p)))
    problems.push({ file: missing, reason: "absent from the ledger — run `pnpm brand`" });
  for (const extra of keys.filter((k) => !expected.includes(k)))
    problems.push({ file: extra, reason: "not an OG asset — stale ledger entry" });

  for (const relPath of expected) {
    if (!keys.includes(relPath)) continue;
    let actual;
    try {
      actual = sha256(root, relPath);
    } catch {
      problems.push({ file: relPath, reason: "missing on disk" });
      continue;
    }
    if (actual !== ledger[relPath])
      problems.push({
        file: relPath,
        reason: `sha256 ${actual.slice(0, 12)}… ≠ ledger ${String(ledger[relPath]).slice(0, 12)}…`,
      });
  }
  return problems;
}

// --- SVG <title> ⇄ catalog og.title -----------------------------------------

export const svgTitle = (root, relPath) => {
  const text = readFileSync(join(root, relPath), "utf8");
  const svg = new JSDOM(text, { contentType: "image/svg+xml" }).window.document.documentElement;
  if (svg.localName !== "svg" || svg.namespaceURI !== SVG_NAMESPACE)
    throw new Error(`${relPath} root is not <svg> in the SVG namespace`);
  const titles = [...svg.children].filter(
    (element) => element.localName === "title" && element.namespaceURI === SVG_NAMESPACE,
  );
  if (titles.length !== 1)
    throw new Error(`${relPath} has ${titles.length} direct <title> children; expected 1`);
  return titles[0].textContent;
};

export const catalogOgTitle = (root, localeDir) =>
  JSON.parse(readFileSync(join(root, "apps/web/app/locales", localeDir, "common.json"), "utf8")).og
    .title;

/**
 * Pin each master's `<title>` to its locale's `og.title`. This assertion used to
 * live only in the NAME of an `it` in apps/web/app/i18n/og.test.ts, whose body
 * read the catalog and never opened an SVG — the claim was made but never
 * checked, which is why the ja image could fall two generations behind the text.
 */
export function checkOgTitles(root = REPO_ROOT, cards = OG_CARDS) {
  const problems = [];
  // Its own floor: a sweep over an emptied card list would otherwise return []
  // — indistinguishable from "all four agree" — where checkOgLedger's key-set
  // comparison happens to catch that for the digests.
  if (cards.length !== EXPECTED_CARD_COUNT)
    problems.push({
      file: "scripts/brand-og-ledger.mjs",
      reason: `swept ${cards.length} cards, expected ${EXPECTED_CARD_COUNT}`,
    });
  for (const { localeDir, source } of cards) {
    let actual;
    let catalog;
    try {
      // Report each unreadable pair so one missing SVG or invalid title
      // cannot hide errors in later cards. Only ledger errors get a repair command.
      actual = svgTitle(root, source);
      catalog = catalogOgTitle(root, localeDir);
    } catch (error) {
      problems.push({ file: source, reason: `unreadable title pair (${error.message})` });
      continue;
    }
    if (actual !== catalog)
      problems.push({
        file: source,
        reason: `<title> ≠ common:og.title\n    svg     ${actual}\n    catalog ${catalog}`,
      });
  }
  return problems;
}
