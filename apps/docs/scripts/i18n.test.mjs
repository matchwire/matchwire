import { switchBookmark } from "../lib/switch-bookmark.ts";
import assert from "node:assert/strict";
import { readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { uiTranslations } from "fumadocs-ui/i18n";
import jaTranslations from "../lib/translations/ja.json" with { type: "json" };
import {
  docsI18n,
  docsLocales,
  docsUrl,
  deriveLocaleAvailability,
  metadataAlternatesFromAvailability,
  requestedDocsLocale,
  searchLocaleMap,
  selectLocaleUrl,
  sitemapFromAvailability,
} from "../lib/i18n.ts";

const CONTENT = join(dirname(fileURLToPath(import.meta.url)), "..", "content", "docs");

function mdxInventory(dir) {
  const result = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) result.push(...mdxInventory(full));
    else if (entry.endsWith(".mdx")) result.push(relative(CONTENT, full).replace(/\\/g, "/"));
  }
  return result;
}

test("the locale canon is ordered, directory-parsed, prefix-safe, and has no fallback", () => {
  assert.deepEqual(docsLocales, ["en", "ja", "zh-Hans", "zh-Hant"]);
  assert.equal(docsI18n.defaultLanguage, "en");
  assert.equal(docsI18n.parser, "dir");
  assert.equal(docsI18n.hideLocale, "default-locale");
  assert.equal(docsI18n.fallbackLanguage, null);
  assert.equal(docsUrl("en", ["mcp"]), "/docs/mcp");
  assert.equal(docsUrl("ja", ["faq"]), "/ja/docs/faq");
});

test("Japanese chrome translates every key in Fumadocs' pinned UI contract", () => {
  assert.deepEqual(Object.keys(jaTranslations).sort(), [...uiTranslations().keys].sort());
});

test("real content inventory has exact native page identity per locale", () => {
  const inventory = mdxInventory(CONTENT).sort();
  const names = [
    "architecture.mdx",
    "connect/chatgpt.mdx",
    "connect/claude.mdx",
    "connect/codex.mdx",
    "connect/index.mdx",
    "connect/org.mdx",
    "connect/patrol.mdx",
    "data-protection.mdx",
    "faq.mdx",
    "getting-started.mdx",
    "index.mdx",
    "matching.mdx",
    "mcp-by-example.mdx",
    "mcp.mdx",
    "person-webhooks.mdx",
    "previous-versions.mdx",
    "self-hosting.mdx",
    "sso.mdx",
    "why-matchwire.mdx",
  ];
  assert.deepEqual(
    inventory,
    docsLocales.flatMap((locale) => names.map((name) => `${locale}/${name}`)).sort(),
  );
});

test("selector availability follows native pages, including Traditional Chinese add/remove mutations", () => {
  const inventory = {
    en: [{ slugs: [] }, { slugs: ["mcp"] }],
    ja: [{ slugs: ["faq"] }],
    "zh-Hans": [{ slugs: ["faq"] }],
    "zh-Hant": [],
  };
  const landings = {
    en: "/docs",
    ja: "/ja/docs/faq",
    "zh-Hans": "/zh-Hans/docs/faq",
    "zh-Hant": undefined,
  };
  const availability = () =>
    deriveLocaleAvailability(
      (locale) => inventory[locale],
      (locale) => landings[locale],
    );
  assert.deepEqual(
    availability().map((entry) => entry.locale),
    ["en", "ja", "zh-Hans"],
  );
  inventory["zh-Hant"] = [{ slugs: ["start"] }];
  landings["zh-Hant"] = "/zh-Hant/docs/start";
  assert.deepEqual(
    availability().map((entry) => entry.locale),
    ["en", "ja", "zh-Hans", "zh-Hant"],
  );
  assert.equal(availability()[3].pages.start, "/zh-Hant/docs/start");
  inventory["zh-Hant"] = [];
  assert.deepEqual(
    availability().map((entry) => entry.locale),
    ["en", "ja", "zh-Hans"],
  );
});

test("alternate metadata is derived from the same availability pages", () => {
  const availability = deriveLocaleAvailability(
    (locale) =>
      locale === "en"
        ? [{ slugs: ["mcp"] }, { slugs: ["faq"] }]
        : locale === "ja"
          ? [{ slugs: ["mcp"] }, { slugs: ["faq"] }]
          : locale === "zh-Hans"
            ? [{ slugs: ["faq"] }]
            : locale === "zh-Hant"
              ? [{ slugs: ["faq"] }]
              : [],
    (locale) =>
      locale === "en"
        ? "/docs/mcp"
        : locale === "ja"
          ? "/ja/docs/faq"
          : locale === "zh-Hans"
            ? "/zh-Hans/docs/faq"
            : locale === "zh-Hant"
              ? "/zh-Hant/docs/faq"
              : undefined,
  );
  assert.deepEqual(metadataAlternatesFromAvailability(availability, "ja", ["mcp"]), {
    canonical: "https://matchwire.dev/ja/docs/mcp",
    languages: { en: "https://matchwire.dev/docs/mcp", ja: "https://matchwire.dev/ja/docs/mcp" },
  });
  assert.deepEqual(metadataAlternatesFromAvailability(availability, "ja", ["faq"]), {
    canonical: "https://matchwire.dev/ja/docs/faq",
    languages: {
      en: "https://matchwire.dev/docs/faq",
      ja: "https://matchwire.dev/ja/docs/faq",
      "zh-Hans": "https://matchwire.dev/zh-Hans/docs/faq",
      "zh-Hant": "https://matchwire.dev/zh-Hant/docs/faq",
    },
  });
});

test("locale switching keeps a native slug and otherwise chooses the target landing", () => {
  const en = {
    landing: "/docs",
    pages: {
      "": "/docs",
      faq: "/docs/faq",
      mcp: "/docs/mcp",
      "connect/codex": "/docs/connect/codex",
    },
  };
  const ja = {
    landing: "/ja/docs/faq",
    pages: { faq: "/ja/docs/faq", "connect/codex": "/ja/docs/connect/codex" },
  };
  assert.equal(selectLocaleUrl("/docs/faq", en, ja), "/ja/docs/faq");
  assert.equal(selectLocaleUrl("/ja/docs/faq", ja, en), "/docs/faq");
  assert.equal(selectLocaleUrl("/docs/connect/codex", en, ja), "/ja/docs/connect/codex");
  assert.equal(selectLocaleUrl("/docs/mcp", en, ja), "/ja/docs/faq");
  const translated = { pages: { mcp: "/ja/docs/mcp" }, landing: ja.landing };
  assert.equal(selectLocaleUrl("/docs/mcp/match", en, translated), "/ja/docs/mcp/match");
  assert.equal(selectLocaleUrl("/docs/mcp/match/extra", en, translated), ja.landing);
  assert.equal(selectLocaleUrl("/docs", en, ja), "/ja/docs/faq");
  const zh = {
    landing: "/zh-Hans/docs/faq",
    pages: { faq: "/zh-Hans/docs/faq", "connect/codex": "/zh-Hans/docs/connect/codex" },
  };
  assert.equal(selectLocaleUrl("/docs", en, zh), zh.landing);
  assert.equal(selectLocaleUrl("/docs/faq", en, zh), "/zh-Hans/docs/faq");
  assert.equal(selectLocaleUrl("/docs/connect/codex", en, zh), "/zh-Hans/docs/connect/codex");
  const zhHant = {
    landing: "/zh-Hant/docs/faq",
    pages: {
      faq: "/zh-Hant/docs/faq",
      "connect/codex": "/zh-Hant/docs/connect/codex",
    },
  };
  assert.equal(selectLocaleUrl("/docs", en, zhHant), zhHant.landing);
  assert.equal(selectLocaleUrl("/docs/faq", en, zhHant), "/zh-Hant/docs/faq");
  assert.equal(selectLocaleUrl("/docs/connect/codex", en, zhHant), "/zh-Hant/docs/connect/codex");
  assert.equal(selectLocaleUrl("/docs", en, ja), ja.landing);
});

test("search requires a known locale and maps every CJK locale to the CJK encoder", () => {
  assert.deepEqual(searchLocaleMap, { ja: "cjk", "zh-Hans": "cjk", "zh-Hant": "cjk" });
  assert.equal(requestedDocsLocale("https://docs.test/api/search?locale=ja&q=接続"), "ja");
  assert.equal(requestedDocsLocale("https://docs.test/api/search?locale=unknown"), undefined);
  assert.equal(requestedDocsLocale("https://docs.test/api/search"), undefined);
});

test("sitemap follows additions, deletions and missing translations", () => {
  const inventory = {
    en: [{ slugs: [] }, { slugs: ["architecture"] }],
    ja: [],
    "zh-Hans": [],
    "zh-Hant": [],
  };
  const availability = () =>
    deriveLocaleAvailability(
      (locale) => inventory[locale],
      (locale) => (locale === "en" ? "/docs" : `/${locale}/docs/faq`),
    );
  const sitemap = () => sitemapFromAvailability(availability());
  assert.deepEqual(sitemap(), [
    {
      url: "https://matchwire.dev/docs",
      alternates: { languages: { en: "https://matchwire.dev/docs" } },
    },
    {
      url: "https://matchwire.dev/docs/architecture",
      alternates: { languages: { en: "https://matchwire.dev/docs/architecture" } },
    },
  ]);
  inventory.en.push({ slugs: ["faq"] });
  inventory.ja.push({ slugs: ["faq"] });
  const faqAlternates = {
    en: "https://matchwire.dev/docs/faq",
    ja: "https://matchwire.dev/ja/docs/faq",
  };
  assert.deepEqual(sitemap().slice(2), [
    { url: faqAlternates.en, alternates: { languages: faqAlternates } },
    { url: faqAlternates.ja, alternates: { languages: faqAlternates } },
  ]);
  assert.throws(
    () => metadataAlternatesFromAvailability(availability(), "ja", []),
    /missing native docs page/,
  );
  inventory.ja.pop();
  assert.deepEqual(sitemap().at(-1), {
    url: faqAlternates.en,
    alternates: { languages: { en: faqAlternates.en } },
  });
  inventory.en.pop();
  assert.deepEqual(
    sitemap().map((entry) => entry.url),
    ["https://matchwire.dev/docs", "https://matchwire.dev/docs/architecture"],
  );
});

test("MCP bookmarks translate document headings and preserve tool names", () => {
  const [en, ja] = deriveLocaleAvailability(
    () => [{ slugs: ["mcp"] }],
    (locale) => docsUrl(locale, []),
  );
  for (const [source, target] of [
    ["document-schemas", "文書スキーマ"],
    ["express_interest", "express_interest"],
  ]) {
    const url = new URL(`https://matchwire.dev/docs/mcp#${source}`);
    assert.equal(decodeURI(switchBookmark(url, en, ja, true)), `/ja/docs/mcp#${target}`);
  }
});

test("bookmarks keep search context without copying invitations or credentials", () => {
  const pages = deriveLocaleAvailability(
    () => [{ slugs: [] }, { slugs: ["connect"] }],
    (locale) => docsUrl(locale, []),
  );
  const url = new URL(
    "https://matchwire.dev/docs/connect?q=setup&source=product&token=private&invitation=private&access_token=private&query=team#where-to-find-the-connection-url",
  );
  const next = "/ja/docs/connect?q=setup&source=product&query=team";
  assert.equal(
    decodeURI(switchBookmark(url, pages[0], pages[1], true)),
    `${next}#接続urlはどこにあるか`,
  );
  for (const hash of ["", "#unknown", "#%EG", "#%F0%9F", "#constructor"]) {
    url.hash = hash;
    for (const visibleId of [true, false])
      assert.equal(
        switchBookmark(url, pages[0], pages[1], visibleId),
        next,
        `${hash} ${visibleId}`,
      );
  }
  url.hash = "接続urlはどこにあるか";
  assert.equal(switchBookmark(url, pages[0], pages[1], false), next);
});
