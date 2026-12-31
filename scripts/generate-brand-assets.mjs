// Generate the web-served brand derivatives from the masters in docs/brand/.
// Do not hand-edit the outputs — run `pnpm brand`. See docs/brand/README.md
// Masters are hand-drawn SVGs; og-image-source.svg has all text
// outlined, so rasterization needs no fonts and is machine-independent.
// Uses sharp (root devDependency) for SVG→PNG; the .ico is packed here
// directly (PNG-encoded entries, fine for every current browser).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { computeOgLedger, LEDGER_FILE, serializeOgLedger } from "./brand-og-ledger.mjs";
import { resolveBrandAssetColors } from "./brand-colors.mjs";
import { generateGeometrySources } from "./brand-geometry.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const brandDir = join(root, "docs/brand");
const publicDir = join(root, "apps/web/public");
mkdirSync(publicDir, { recursive: true });

// Default wire pair, overridable via MW_BRAND_WIRE / MW_BRAND_WIRE_DARK for
// self-hosted re-generation — commit only default-color outputs.
const { wire: WIRE, wireDark: WIRE_DARK } = resolveBrandAssetColors();

// The small cut (stroke 6.5) is the master for everything below 24px.
const smallCut = readFileSync(join(brandDir, "matchwire-symbol-small.svg"), "utf8");
const symbolBody = smallCut
  .replace(/^.*?<svg[^>]*>/s, "")
  .replace(/<title>.*?<\/title>/s, "")
  .replace(/<\/svg>\s*$/s, "");

/** The small cut recolored to a fixed color (masters use currentColor). */
const coloredSymbol = (color) =>
  symbolBody
    .replaceAll('stroke="currentColor"', `stroke="${color}"`)
    .replaceAll('fill="currentColor"', `fill="${color}"`);

const written = [];
const write = (relPath, data) => {
  writeFileSync(join(root, relPath), data);
  written.push(`${relPath} (${data.length}B)`);
};

// --- favicon.svg — wire blue, follows the OS color scheme -------------------
const faviconSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><title>matchwire</title><style>.s{stroke:${WIRE}}.f{fill:${WIRE}}@media(prefers-color-scheme:dark){.s{stroke:${WIRE_DARK}}.f{fill:${WIRE_DARK}}}</style>${coloredSymbol(
  "currentColor",
)
  .replaceAll(`stroke="currentColor"`, 'class="s"')
  .replaceAll(`fill="currentColor"`, 'class="f"')}</svg>\n`;
write("apps/web/public/favicon.svg", faviconSvg);

// --- favicon.ico — 16 + 32 PNG entries, transparent background --------------
const flatSymbolSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48">${coloredSymbol(WIRE)}</svg>`;
const pngAt = (size) =>
  sharp(Buffer.from(flatSymbolSvg), { density: 300 }).resize(size, size).png().toBuffer();

/** Pack PNG blobs into a .ico (ICONDIR + ICONDIRENTRY table + images). */
const packIco = (entries) => {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(entries.length, 4);
  const dir = Buffer.alloc(16 * entries.length);
  let offset = 6 + dir.length;
  entries.forEach(({ size, png }, i) => {
    dir.writeUInt8(size === 256 ? 0 : size, i * 16); // width
    dir.writeUInt8(size === 256 ? 0 : size, i * 16 + 1); // height
    dir.writeUInt8(0, i * 16 + 2); // palette
    dir.writeUInt8(0, i * 16 + 3); // reserved
    dir.writeUInt16LE(1, i * 16 + 4); // planes
    dir.writeUInt16LE(32, i * 16 + 6); // bpp
    dir.writeUInt32LE(png.length, i * 16 + 8);
    dir.writeUInt32LE(offset, i * 16 + 12);
    offset += png.length;
  });
  return Buffer.concat([header, dir, ...entries.map((e) => e.png)]);
};

const [png16, png32] = await Promise.all([pngAt(16), pngAt(32)]);
write(
  "apps/web/public/favicon.ico",
  packIco([
    { size: 16, png: png16 },
    { size: 32, png: png32 },
  ]),
);

// --- apple-touch-icon.png — 180×180, opaque wire ground, white symbol -------
const touchSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="180" height="180" viewBox="0 0 180 180"><rect width="180" height="180" fill="${WIRE}"/><g transform="translate(30 30) scale(2.5)">${coloredSymbol("#ffffff")}</g></svg>`;
write(
  "apps/web/public/apple-touch-icon.png",
  await sharp(Buffer.from(touchSvg), { density: 300 }).resize(180, 180).png().toBuffer(),
);

// --- og-image.png — 1200×630 from the self-contained source -----------------
const ogPng = await sharp(join(brandDir, "og-image-source.svg"), { density: 96 })
  .resize(1200, 630)
  .png()
  .toBuffer();
write("apps/web/public/og-image.png", ogPng);

// --- PWA icons — display cut carries the large sizes ------------------------
const displayCut = readFileSync(join(brandDir, "matchwire-symbol.svg"), "utf8");
const displayBody = displayCut
  .replace(/^.*?<svg[^>]*>/s, "")
  .replace(/<title>.*?<\/title>/s, "")
  .replace(/<\/svg>\s*$/s, "");
const coloredDisplay = (color) =>
  displayBody
    .replaceAll('stroke="currentColor"', `stroke="${color}"`)
    .replaceAll('fill="currentColor"', `fill="${color}"`);

const flatDisplaySvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48">${coloredDisplay(WIRE)}</svg>`;
const displayPngAt = (size) =>
  sharp(Buffer.from(flatDisplaySvg), { density: 300 }).resize(size, size).png().toBuffer();
write("apps/web/public/icon-192.png", await displayPngAt(192));
write("apps/web/public/icon-512.png", await displayPngAt(512));

// Opaque wire tile with the white symbol inside the maskable safe zone. The
// same tile is the hand-off for the GitHub org avatar and the MCP registry
// icon. Upload manually because GitHub has no org-avatar API.
const tileSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512"><rect width="512" height="512" fill="${WIRE}"/><g transform="translate(64 64) scale(8)">${coloredDisplay("#ffffff")}</g></svg>`;
const tilePng = await sharp(Buffer.from(tileSvg), { density: 300 })
  .resize(512, 512)
  .png()
  .toBuffer();
write("apps/web/public/icon-512-maskable.png", tilePng);

// --- docs site icons — same favicon set via Next.js app/ conventions ---
write("apps/docs/app/icon.svg", faviconSvg);
write(
  "apps/docs/app/favicon.ico",
  packIco([
    { size: 16, png: png16 },
    { size: 32, png: png32 },
  ]),
);

// --- TSX-facing geometry modules — single source for inline logo geometry ----
// Drift-gated by `pnpm brand:check`; the TSX components import these
// instead of hand-maintaining path/viewBox/circle literals.
for (const [relPath, content] of generateGeometrySources(root)) write(relPath, content);

// --- hand-off exports --------------------------------------------------------
mkdirSync(join(brandDir, "exports"), { recursive: true });
write("docs/brand/exports/github-avatar.png", tilePng);
write("docs/brand/exports/mcp-icon.png", tilePng);

// The same tile at 1024², the size every OAuth provider console demands of an
// app icon (Meta rejects anything smaller). Rendered from the SVG rather than
// upscaled from the 512 tile so the strokes stay crisp. Upload manually — none
// of the consoles expose an API for it.
write(
  "docs/brand/exports/oauth-app-icon.png",
  await sharp(Buffer.from(tileSvg), { density: 600 }).resize(1024, 1024).png().toBuffer(),
);

// GitHub social preview (1280×640): its own English-tagline source for the
// OSS audience.
write(
  "docs/brand/exports/social-preview.png",
  await sharp(join(brandDir, "social-preview-source.svg"), { density: 96 })
    .resize(1280, 640)
    .png()
    .toBuffer(),
);

// Locale OGP hand-offs (1200×630) for matchwire.ai. The private site repo
// carries byte-identical copies; sources remain outlined and self-contained.
// The app serves the same renders per locale: non-en locales get
// apps/web/public/og-image-<locale>.png, while en stays the historical
// og-image.png written above (byte-identical — same source and pipeline).
for (const [locale, source] of [
  ["ja", "og-image-source-ja.svg"],
  ["en", null], // reuse the og-image.png render above instead of rasterizing the source twice
  ["zh-hans", "og-image-source-zh-hans.svg"],
  ["zh-hant", "og-image-source-zh-hant.svg"],
]) {
  const png =
    source === null
      ? ogPng
      : await sharp(join(brandDir, source), { density: 96 }).resize(1200, 630).png().toBuffer();
  write(`docs/brand/exports/og-image-${locale}.png`, png);
  if (locale !== "en") write(`apps/web/public/og-image-${locale}.png`, png);
}

// --- OG sha256 ledger --------------------------------------------------------
// Written LAST, from the bytes now on disk, so it binds each master SVG to the
// PNGs it produced. `pnpm brand:check` reads it; editing a master and skipping
// `pnpm brand` turns `pnpm check` red instead of shipping a stale card.
write(LEDGER_FILE, Buffer.from(serializeOgLedger(computeOgLedger(root))));

console.log(`generate-brand-assets: wrote\n  ${written.join("\n  ")}`);
