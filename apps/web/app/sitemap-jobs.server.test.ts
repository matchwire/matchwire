import { publicJobPath } from "@matchwire/schema";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { describe, expect, it } from "vitest";
import {
  escapeXml,
  JOBS_SITEMAP_PAGE_SIZE,
  renderSitemapIndex,
  renderSitemapUrlset,
  SITEMAP_MAX_BYTES,
  SITEMAP_MAX_URLS,
  SITEMAP_NAMESPACE,
  sitemapMethodNotAllowed,
  sitemapPageKey,
  sitemapResponse,
} from "./sitemap-jobs.server";

/**
 * The XML writers read back through the XML parser (AC6): every document is
 * valid, the keys and entries survive the round trip by identity, the five
 * XML-significant characters are escaped, and an empty set is an empty
 * document. The page size and the longest entry bound the page under the
 * protocol's ceilings by arithmetic (AC7).
 */

const ORIGIN = "https://app.example.test";
const KEYS = [
  "0f2c1a3e-9b7d-4c21-8a6f-5d4e3c2b1a09",
  "7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
  "ffffffff-ffff-4fff-8fff-ffffffffffff",
];
const ISO_MS = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

const parser = new XMLParser({
  ignoreAttributes: false,
  // One entry and many parse alike: always a list.
  isArray: (name) => name === "sitemap" || name === "url",
});

function parseIndex(xml: string): { xmlns: string; locs: string[] } {
  expect(XMLValidator.validate(xml)).toBe(true);
  const root = parser.parse(xml).sitemapindex as { "@_xmlns": string; sitemap?: { loc: string }[] };
  return { xmlns: root["@_xmlns"], locs: (root.sitemap ?? []).map((entry) => entry.loc) };
}

function parseUrlset(xml: string): { xmlns: string; urls: Record<string, unknown>[] } {
  expect(XMLValidator.validate(xml)).toBe(true);
  const root = parser.parse(xml).urlset as { "@_xmlns": string; url?: Record<string, unknown>[] };
  return { xmlns: root["@_xmlns"], urls: root.url ?? [] };
}

const entry = (jobId: string, lastmod: string | null) => ({
  jobId,
  publicPath: publicJobPath(jobId),
  lastmod,
});

describe("renderSitemapIndex (AC6)", () => {
  it("is a valid index whose <loc>s are the page paths of the keys, in order, under the sitemaps.org namespace", () => {
    const xml = renderSitemapIndex(ORIGIN, KEYS);
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n')).toBe(true);
    const index = parseIndex(xml);
    expect(index.xmlns).toBe(SITEMAP_NAMESPACE);
    expect(index.locs).toEqual(KEYS.map((key) => `${ORIGIN}/sitemap-jobs/${key}.xml`));
  });

  it("an empty key list is a valid index with no <sitemap>", () => {
    const xml = renderSitemapIndex(ORIGIN, []);
    expect(parseIndex(xml)).toEqual({ xmlns: SITEMAP_NAMESPACE, locs: [] });
    expect(xml).not.toContain("<sitemap>");
  });

  it("joins the origin the way the public page's canonical does: a trailing slash or a path on the origin does not double a slash", () => {
    expect(parseIndex(renderSitemapIndex(`${ORIGIN}/`, [KEYS[0] as string])).locs).toEqual([
      `${ORIGIN}/sitemap-jobs/${KEYS[0]}.xml`,
    ]);
  });
});

describe("renderSitemapUrlset (AC6)", () => {
  it("is a valid urlset whose <url>s carry the public page's absolute <loc> and the millisecond ISO <lastmod>, nothing else", () => {
    const entries = [
      entry(KEYS[0] as string, "2026-09-01T00:00:00.000Z"),
      entry(KEYS[1] as string, "2026-09-14T12:34:56.789Z"),
    ];
    const urlset = parseUrlset(renderSitemapUrlset(ORIGIN, entries));
    expect(urlset.xmlns).toBe(SITEMAP_NAMESPACE);
    expect(urlset.urls).toEqual(
      entries.map((e) => ({ loc: `${ORIGIN}${e.publicPath}`, lastmod: e.lastmod })),
    );
    for (const url of urlset.urls) {
      expect(Object.keys(url).sort()).toEqual(["lastmod", "loc"]);
      expect(url.lastmod).toMatch(ISO_MS);
    }
  });

  it("a null lastmod is an entry with no <lastmod> — nothing fabricated", () => {
    const xml = renderSitemapUrlset(ORIGIN, [entry(KEYS[2] as string, null)]);
    expect(parseUrlset(xml).urls).toEqual([
      { loc: `${ORIGIN}${publicJobPath(KEYS[2] as string)}` },
    ]);
    expect(xml).not.toContain("lastmod");
    expect(xml).not.toContain("changefreq");
    expect(xml).not.toContain("priority");
  });

  it("an empty entry list is a valid urlset with no <url>", () => {
    const xml = renderSitemapUrlset(ORIGIN, []);
    expect(parseUrlset(xml)).toEqual({ xmlns: SITEMAP_NAMESPACE, urls: [] });
    expect(xml).not.toContain("<url>");
  });
});

describe("XML escaping (AC6)", () => {
  it("escapes the five significant characters", () => {
    expect(escapeXml(`&<>"'`)).toBe("&amp;&lt;&gt;&quot;&apos;");
    expect(escapeXml("plain-text.xml")).toBe("plain-text.xml");
  });

  it("an origin carrying & and ' (userinfo survives the URL join) is escaped on the wire and read back verbatim", () => {
    const origin = "https://o'brien:a&b@example.test";
    const indexXml = renderSitemapIndex(origin, [KEYS[0] as string]);
    expect(indexXml).toContain("o&apos;brien:a&amp;b@example.test");
    expect(indexXml).not.toContain("o'brien");
    expect(parseIndex(indexXml).locs).toEqual([`${origin}/sitemap-jobs/${KEYS[0]}.xml`]);
    const urlsetXml = renderSitemapUrlset(origin, [entry(KEYS[0] as string, '<"2026">')]);
    expect(urlsetXml).toContain("<lastmod>&lt;&quot;2026&quot;&gt;</lastmod>");
    expect(parseUrlset(urlsetXml).urls).toEqual([
      { loc: `${origin}${publicJobPath(KEYS[0] as string)}`, lastmod: '<"2026">' },
    ]);
  });
});

describe("page size and the protocol's ceilings (AC7)", () => {
  it("JOBS_SITEMAP_PAGE_SIZE is under 50,000 URLs, and a full page of the longest entries is under 50 MB uncompressed", () => {
    expect(JOBS_SITEMAP_PAGE_SIZE).toBeLessThanOrEqual(SITEMAP_MAX_URLS);
    // The longest host a DNS name allows: 253 characters of 63-character labels.
    const host = ["a".repeat(63), "b".repeat(63), "c".repeat(63), "d".repeat(61)].join(".");
    expect(host).toHaveLength(253);
    const origin = `https://${host}`;
    const longest = entry("ffffffff-ffff-4fff-8fff-ffffffffffff", "2026-12-31T23:59:59.999Z");
    const empty = Buffer.byteLength(renderSitemapUrlset(origin, []), "utf8");
    const one = Buffer.byteLength(renderSitemapUrlset(origin, [longest]), "utf8");
    const perEntry = one - empty;
    expect(perEntry).toBeGreaterThan(300);
    expect(empty + perEntry * JOBS_SITEMAP_PAGE_SIZE).toBeLessThan(SITEMAP_MAX_BYTES);
  });
});

describe("sitemapPageKey", () => {
  it("reads a lowercase UUID followed by .xml and nothing else", () => {
    expect(sitemapPageKey(`${KEYS[0]}.xml`)).toBe(KEYS[0]);
    for (const splat of [
      undefined,
      "",
      KEYS[0] as string,
      `${KEYS[0]}.XML`,
      `${(KEYS[0] as string).toUpperCase()}.xml`,
      "not-a-uuid.xml",
      `${KEYS[0]}.xml/`,
      `pages/${KEYS[0]}.xml`,
      `${KEYS[0]}.xml.gz`,
      "' OR 1=1 --.xml",
    ]) {
      expect(sitemapPageKey(splat), String(splat)).toBeNull();
    }
  });
});

describe("the response shapes", () => {
  it("sitemapResponse is 200 UTF-8 XML under no-store, the body byte-identical to the document", async () => {
    const xml = renderSitemapIndex(ORIGIN, KEYS);
    const response = sitemapResponse(xml);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/xml; charset=utf-8");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new TextEncoder().encode(xml));
  });

  it("sitemapMethodNotAllowed is a bodiless 405 with Allow: GET", async () => {
    const response = sitemapMethodNotAllowed();
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("GET");
    expect(await response.text()).toBe("");
  });
});
