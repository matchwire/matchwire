import type { PublicJobSitemapEntry } from "@matchwire/db";

/**
 * The jobs sitemap's pure half: the page size the two routes hand to the db's
 * set reads, the page key's spelling, and the two XML writers — string
 * concatenation over the sitemaps.org 0.9 vocabulary, nothing read, nothing
 * decided. The unit test reads every document back through the XML parser.
 */

/**
 * URLs per page: a tenth of the protocol's 50,000 ceiling, so one page's
 * parse stays at 5,000 bodies and the uncompressed 50 MB ceiling is never
 * near — the unit test computes that from the longest entry an origin of the
 * longest host can produce. The db read takes the size; this constant owns
 * the arithmetic.
 */
export const JOBS_SITEMAP_PAGE_SIZE = 5000;

/** The sitemaps.org ceilings a page must stay under: 50,000 URLs and 50 MB uncompressed. */
export const SITEMAP_MAX_URLS = 50_000;
export const SITEMAP_MAX_BYTES = 52_428_800;

export const SITEMAP_NAMESPACE = "http://www.sitemaps.org/schemas/sitemap/0.9";

const XML_DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>';

/** The page key as it appears in the path: a lowercase UUID followed by `.xml`, nothing more. */
const PAGE_KEY = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.xml$/;

/**
 * The keyset key a page path carries, or `null` for anything else — an empty
 * splat, a key without the extension, an uppercase or malformed id, a nested
 * path. The route answers `null` with its one 404 before any read.
 */
export function sitemapPageKey(splat: string | undefined): string | null {
  const match = splat === undefined ? null : PAGE_KEY.exec(splat);
  return match === null ? null : (match[1] as string);
}

/** The page's app-relative path for a key — the index writes it, the page route reads it back. */
function sitemapPagePath(key: string): string {
  return `/sitemap-jobs/${key}.xml`;
}

/** The five XML-significant characters, escaped for element text. */
export function escapeXml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

/**
 * An absolute URL from the public origin and an app-relative path — the same
 * `new URL(path, origin)` join the public page's canonical uses, so a `<loc>`
 * and the canonical it points at cannot differ by a slash.
 */
function absolute(origin: string, path: string): string {
  return new URL(path, origin).href;
}

/**
 * The index: one `<sitemap>` per boundary key, in the order given. An empty
 * key list is a well-formed index with no `<sitemap>` — an empty set stated
 * as empty, never a fabricated entry.
 */
export function renderSitemapIndex(origin: string, keys: readonly string[]): string {
  const sitemaps = keys.map(
    (key) => `<sitemap><loc>${escapeXml(absolute(origin, sitemapPagePath(key)))}</loc></sitemap>`,
  );
  return `${XML_DECLARATION}\n<sitemapindex xmlns="${SITEMAP_NAMESPACE}">${sitemaps.join("")}</sitemapindex>\n`;
}

/**
 * One page: one `<url>` per entry with the public page's absolute `<loc>`
 * and, when the entry states one, its `<lastmod>`; no `changefreq`, no
 * `priority`. An empty entry list is a well-formed `<urlset>` with no
 * `<url>`.
 */
export function renderSitemapUrlset(
  origin: string,
  entries: readonly PublicJobSitemapEntry[],
): string {
  const urls = entries.map((entry) => {
    const loc = `<loc>${escapeXml(absolute(origin, entry.publicPath))}</loc>`;
    const lastmod = entry.lastmod === null ? "" : `<lastmod>${escapeXml(entry.lastmod)}</lastmod>`;
    return `<url>${loc}${lastmod}</url>`;
  });
  return `${XML_DECLARATION}\n<urlset xmlns="${SITEMAP_NAMESPACE}">${urls.join("")}</urlset>\n`;
}

/** The two routes' one response shape: UTF-8 XML, never cached — a close or a withdrawal is the next GET's answer. */
export function sitemapResponse(xml: string): Response {
  return new Response(xml, {
    status: 200,
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

/** The routes are GET-only resources: every other method is a machine-readable 405. */
export function sitemapMethodNotAllowed(): Response {
  return new Response(null, { status: 405, headers: { Allow: "GET" } });
}
