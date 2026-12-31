import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SVG_OPEN = '<svg xmlns="http://www.w3.org/2000/svg">';
const {
  EXPECTED_CARD_COUNT,
  EXPECTED_LEDGER_SIZE,
  LEDGER_FILE,
  OG_CARDS,
  PATHS_PER_CARD,
  catalogOgTitle,
  checkOgLedger,
  checkOgTitles,
  computeOgLedger,
  ogLedgerPaths,
  readOgLedger,
  serializeOgLedger,
  svgTitle,
} = await import("./brand-og-ledger.mjs");
const { calibrationGlyphPaths, pathBBox, unionBBox } = await import("./typeset-og-tagline.mjs");

// --- the covered set is pinned, not merely walked ----------------------------

test("the ledger covers exactly the four cards' three files each", () => {
  assert.equal(OG_CARDS.length, EXPECTED_CARD_COUNT);
  assert.equal(EXPECTED_LEDGER_SIZE, EXPECTED_CARD_COUNT * PATHS_PER_CARD);
  const paths = ogLedgerPaths();
  assert.equal(paths.length, EXPECTED_LEDGER_SIZE);
  assert.equal(new Set(paths).size, EXPECTED_LEDGER_SIZE, "no path is covered twice");
  assert.deepEqual(
    OG_CARDS.map((c) => c.locale),
    ["en", "ja", "zh-hans", "zh-hant"],
  );
  // Every card contributes one master and two renders — no card is half-covered.
  for (const card of OG_CARDS) {
    assert.match(card.source, /^docs\/brand\/og-image-source.*\.svg$/);
    assert.match(card.exportPng, /^docs\/brand\/exports\/og-image-.*\.png$/);
    assert.match(card.publicPng, /^apps\/web\/public\/og-image.*\.png$/);
  }
});

// --- the negative case: a master edited without `pnpm brand` -----------------

const fixtures = [];
after(() => {
  for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

/** A miniature repo carrying only what the two checks read. */
function fixtureRoot() {
  const root = mkdtempSync(join(tmpdir(), "brand-og-"));
  fixtures.push(root);
  for (const card of OG_CARDS) {
    for (const relPath of [card.source, card.exportPng, card.publicPng]) {
      mkdirSync(join(root, dirname(relPath)), { recursive: true });
      const title = svgTitle(REPO_ROOT, card.source);
      writeFileSync(
        join(root, relPath),
        relPath.endsWith(".svg")
          ? `${SVG_OPEN}<title>${title}</title></svg>\n`
          : `png:${relPath}\n`,
      );
    }
    const catalogDir = join(root, "apps/web/app/locales", card.localeDir);
    mkdirSync(catalogDir, { recursive: true });
    writeFileSync(
      join(catalogDir, "common.json"),
      `${JSON.stringify({ og: { title: catalogOgTitle(REPO_ROOT, card.localeDir) } })}\n`,
    );
  }
  mkdirSync(join(root, "scripts"), { recursive: true });
  writeFileSync(join(root, LEDGER_FILE), serializeOgLedger(computeOgLedger(root)));
  return root;
}

const runCli = (root) =>
  spawnSync(process.execPath, [join(REPO_ROOT, "scripts/check-brand-og.mjs")], {
    encoding: "utf8",
    env: { ...process.env, MW_BRAND_OG_CHECK_ROOT: root, GITHUB_ACTIONS: "false" },
  });

test("a freshly generated fixture is green through the CLI", () => {
  const cli = runCli(fixtureRoot());
  assert.equal(cli.status, 0, cli.stderr);
});

test("the gate turns red on a master SVG edited without `pnpm brand`", () => {
  const root = fixtureRoot();
  const master = OG_CARDS[1].source; // ja
  writeFileSync(join(root, master), `${readFileSync(join(root, master), "utf8")}<!-- edit -->`);

  const problems = checkOgLedger(root);
  assert.equal(problems.length, 1);
  assert.equal(problems[0].file, master);
  assert.match(problems[0].reason, /sha256 .* ≠ ledger/);

  const cli = runCli(root);
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /og-image-source-ja\.svg/);
  assert.match(cli.stderr, /pnpm brand/);
});

test("the gate turns red on a stale PNG too", () => {
  const root = fixtureRoot();
  const png = OG_CARDS[1].publicPng;
  writeFileSync(join(root, png), "different bytes\n");
  assert.deepEqual(
    checkOgLedger(root).map((p) => p.file),
    [png],
  );
});

test("deleting a ledger entry cannot silence the gate", () => {
  const root = fixtureRoot();
  const ledger = readOgLedger(root);
  const dropped = OG_CARDS[0].source;
  delete ledger[dropped];
  writeFileSync(join(root, LEDGER_FILE), serializeOgLedger(ledger));
  const problems = checkOgLedger(root);
  assert.equal(problems.length, 1);
  assert.equal(problems[0].file, dropped);
  assert.match(problems[0].reason, /absent from the ledger/);
});

test("an entry for something that is not an OG asset is rejected", () => {
  const root = fixtureRoot();
  writeFileSync(
    join(root, LEDGER_FILE),
    serializeOgLedger({ ...readOgLedger(root), "docs/brand/matchwire-symbol.svg": "0".repeat(64) }),
  );
  const problems = checkOgLedger(root);
  assert.deepEqual(
    problems.map((p) => p.reason),
    ["not an OG asset — stale ledger entry"],
  );
});

test("a missing ledger file names the remedy instead of throwing", () => {
  const root = fixtureRoot();
  rmSync(join(root, LEDGER_FILE));
  const problems = checkOgLedger(root);
  assert.equal(problems.length, 1);
  assert.match(problems[0].reason, /pnpm brand/);
});

// --- <title> ⇄ catalog -------------------------------------------------------

test("a ja master that falls behind the catalog fails the gate", () => {
  const root = fixtureRoot();
  const ja = OG_CARDS.find((c) => c.locale === "ja");
  writeFileSync(
    join(root, ja.source),
    `${SVG_OPEN}<title>matchwire — AIが交渉し、自分で決める。</title></svg>\n`,
  );
  const problems = checkOgTitles(root);
  assert.deepEqual(
    problems.map((p) => p.file),
    [ja.source],
  );
  assert.match(problems[0].reason, /<title> ≠ common:og\.title/);
});

test("a zh master that falls behind the catalog fails the gate without an exception", () => {
  const root = fixtureRoot();
  const zh = OG_CARDS.find((c) => c.locale === "zh-hans");
  writeFileSync(join(root, zh.source), `${SVG_OPEN}<title>matchwire — 別の文言。</title></svg>\n`);
  const problems = checkOgTitles(root);
  assert.deepEqual(
    problems.map((p) => p.file),
    [zh.source],
  );
  assert.match(problems[0].reason, /<title> ≠ common:og\.title/);
});

test("malformed XML is refused by the SVG parser", () => {
  const root = fixtureRoot();
  const zh = OG_CARDS.find((c) => c.locale === "zh-hant");
  writeFileSync(join(root, zh.source), `${SVG_OPEN}<title>broken</svg>\n`);
  assert.throws(() => svgTitle(root, zh.source), /unexpected close tag/i);
});

test("the title instrument refuses an SVG shape it cannot map", () => {
  const root = fixtureRoot();
  const en = OG_CARDS.find((c) => c.locale === "en");
  writeFileSync(join(root, en.source), `${SVG_OPEN}<g><title>nested</title></g></svg>\n`);
  assert.throws(() => svgTitle(root, en.source), /has 0 direct <title> children; expected 1/);
});

test("the title instrument refuses a non-SVG document root", () => {
  const root = fixtureRoot();
  const en = OG_CARDS.find((c) => c.locale === "en");
  writeFileSync(join(root, en.source), "<html><title>not an SVG</title></html>\n");
  assert.throws(() => svgTitle(root, en.source), /root is not <svg>/);
});

test("the title instrument refuses a foreign XML namespace", () => {
  const root = fixtureRoot();
  const en = OG_CARDS.find((c) => c.locale === "en");
  writeFileSync(join(root, en.source), "<svg xmlns='urn:not-svg'><title>foreign</title></svg>\n");
  assert.throws(() => svgTitle(root, en.source), /root is not <svg> in the SVG namespace/);
});

test("the title instrument refuses a title that resets the SVG namespace", () => {
  const root = fixtureRoot();
  const en = OG_CARDS.find((c) => c.locale === "en");
  writeFileSync(join(root, en.source), `${SVG_OPEN}<title xmlns=''>foreign</title></svg>\n`);
  assert.throws(() => svgTitle(root, en.source), /has 0 direct <title> children; expected 1/);
});

// --- the re-typeset ja tagline sits in the shipped envelope ------------------

test("the ja tagline keeps the baseline, the 600 centre and the shipped envelope", () => {
  const TAGLINE = [..."あなたのキャリアに、代理人AIを"];
  const svgText = readFileSync(join(REPO_ROOT, "docs/brand/og-image-source-ja.svg"), "utf8");
  const lines = svgText.split("\n");
  const body = calibrationGlyphPaths(svgText, 5);
  const amber = calibrationGlyphPaths(svgText, 6);

  assert.equal(body.length, TAGLINE.length);
  assert.equal(amber.length, 1, "the closing 。 stays its own path");
  assert.match(lines[5], /fill="#ff9e2b"/);
  // The amber discipline: exactly one amber mark on the whole card.
  assert.equal(lines.filter((l) => l.includes("#ff9e2b")).length, 1);

  const ink = unionBBox([...body, ...amber]);
  // zh-Hant is the widest shipped tagline box: x 259..941 (width 682), and its
  // 600 centre is the one machine-readable placement convention the zh pair
  // actually holds to.
  assert.ok(ink.width <= 682, `ink width ${ink.width} > 682`);
  assert.ok(ink.x0 >= 259 && ink.x1 <= 941, `ink ${ink.x0}..${ink.x1} escapes 259..941`);
  assert.ok(Math.abs(ink.centerX - 600) <= 1, `centre ${ink.centerX} ≠ 600±1`);

  // The Latin A and I are flat-bottomed and carry no descender, so their ink
  // bottom IS the baseline — 435 keeps the wordmark→tagline→anchor rhythm.
  for (const ch of ["A", "I"]) {
    const bottom = pathBBox(body[TAGLINE.indexOf(ch)]).y1;
    assert.ok(Math.abs(bottom - 435) <= 0.5, `${ch} baseline ${bottom} ≠ 435±0.5`);
  }
  // And it must not crowd the wire-coloured anchor line below it (y≈490.7).
  assert.ok(ink.y1 < 470, `tagline ink reaches ${ink.y1}`);
});

test("the zh taglines are native paths inside the shared envelope", () => {
  for (const [locale, tagline] of [
    ["zh-hans", "你的职业，由AI代理人代表。"],
    ["zh-hant", "你的職涯，由AI代理人為你發聲。"],
  ]) {
    const relPath = `docs/brand/og-image-source-${locale}.svg`;
    const document = new JSDOM(readFileSync(join(REPO_ROOT, relPath), "utf8"), {
      contentType: "image/svg+xml",
    }).window.document;
    const children = [...document.documentElement.children];
    assert.deepEqual(
      children.map((element) => element.localName),
      ["title", "rect", "g", "g", "g", "path", "g"],
      `${locale}: supported direct-child structure`,
    );
    assert.equal(
      document.querySelectorAll("image").length,
      0,
      `${locale}: no legacy image wrappers`,
    );

    const body = [...children[4].children];
    const amber = children[5];
    assert.equal(
      body.length,
      [...tagline.slice(0, -1)].length,
      `${locale}: one body path per glyph`,
    );
    assert.ok(body.every((element) => element.localName === "path"));
    assert.equal(amber.localName, "path");
    assert.equal(amber.getAttribute("fill"), "#ff9e2b");
    assert.equal(
      document.querySelectorAll('[fill="#ff9e2b"]').length,
      1,
      `${locale}: one amber mark`,
    );

    const ink = unionBBox([...body, amber].map((element) => element.getAttribute("d")));
    assert.ok(ink.width <= 682, `${locale}: ink width ${ink.width} > 682`);
    assert.ok(ink.x0 >= 259 && ink.x1 <= 941, `${locale}: ${ink.x0}..${ink.x1} escapes`);
    assert.ok(Math.abs(ink.centerX - 600) <= 1, `${locale}: centre ${ink.centerX} ≠ 600±1`);
    assert.ok(ink.y1 < 470, `${locale}: tagline ink reaches ${ink.y1}`);

    for (const latin of ["A", "I"]) {
      const index = [...tagline.slice(0, -1)].indexOf(latin);
      const baseline = pathBBox(body[index].getAttribute("d")).y1;
      assert.ok(Math.abs(baseline - 435) <= 0.5, `${locale} ${latin}: ${baseline} ≠ 435±0.5`);
    }
  }
});
