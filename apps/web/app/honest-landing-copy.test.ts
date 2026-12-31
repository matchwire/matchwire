import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SUPPORTED_LOCALES, type SupportedLocale } from "./i18n/config";
import { OG_FALLBACK } from "./i18n/og";

/**
 * Entrance hedging and fixed-copy tripwire. The front door — the anonymous landing lead and the share card —
 * must not hedge that the product is on the way (study 12 §6.1-3: the door ships with the product, so an
 * "in development" note buys nothing honesty does not), and its two pinned strings change only by an
 * entrance-canon decision.
 *
 * What the front door SAYS about terms is no longer this file's question. The canon's subject rule
 * (docs/product-canon.md §7) judges such a claim by its subject, not by the presence of a word, and the
 * guard for that is `pnpm subject-rule:check` (docs/decisions/0226) over every catalog namespace, the same
 * three code carriers this file reads, the MCP first voice and the product documents.
 *
 * The requirement is one-directional: the hedge is ABSENT. It deliberately does not demand a successor word in
 * its place — docs/decisions/0172 §6-4 records that the zh-Hans successor term for the stage after mutual
 * interest is also that language's word for a login session, so a presence check would misfire wherever
 * the same word means something else.
 *
 * Locales come from a `readdirSync` walk cross-checked against the app's own registry, never a hardcoded
 * list, so coverage is exactly the banned-token list rather than the file list.
 */

const here = dirname(fileURLToPath(import.meta.url));
const LOCALES_DIR = join(here, "locales");

/** The two namespaces the front door speaks through. Product-interior copy is tracked separately. */
const FRONT_DOOR_NAMESPACES = ["common.json", "home.json"] as const;

/** Modules that carry a front-door string as a literal, or wire one into the document head. */
const CODE_CARRIERS = ["i18n/og.ts", "root.tsx", "routes/home.tsx"] as const;

/** Pre-launch hedging — abolished on the marketing site, never re-admitted at the app door. */
const HEDGE_BAND = [
  "building",
  "under construction",
  "coming soon",
  "開発中",
  "開發中",
  "开发中",
  "準備中",
  "提供開始前",
  "正在构建",
  "正在打造",
] as const;

const BANNED_VOCABULARY: readonly string[] = HEDGE_BAND;

/**
 * Collapse whitespace runs to one space before matching. prettier's `proseWrap` is unset, so `format:check`
 * will never surface a hand-wrapped source line that split a banned phrase across a line break.
 */
const normalize = (text: string): string => text.replace(/\s+/g, " ").toLowerCase();

/** Every banned token present in `text` — whitespace- and case-insensitively. */
const offenders = (text: string): string[] => {
  const haystack = normalize(text);
  return BANNED_VOCABULARY.filter((token) => haystack.includes(normalize(token)));
};

/** Locale directories as they exist on disk — the scan root, so a new locale cannot slip past. */
const localeDirs = (): string[] =>
  readdirSync(LOCALES_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

/** Every string leaf of a catalog, with its dotted key path. Reads are unguarded: a rename must throw. */
const catalogStrings = (locale: string, namespace: string): [string, string][] => {
  const parsed: unknown = JSON.parse(readFileSync(join(LOCALES_DIR, locale, namespace), "utf8"));
  const found: [string, string][] = [];
  const walk = (node: unknown, path: string): void => {
    if (typeof node === "string") {
      found.push([path, node]);
      return;
    }
    if (node === null || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node)) {
      walk(value, path === "" ? key : `${path}.${key}`);
    }
  };
  walk(parsed, "");
  return found;
};

const catalogValue = (locale: string, namespace: string, path: string): string => {
  const hit = catalogStrings(locale, namespace).find(([key]) => key === path);
  if (hit === undefined) throw new Error(`${locale}/${namespace} has no ${path}`);
  return hit[1];
};

/** The shipped front-door copy, pinned. Changing it is an entrance-canon decision, never a casual edit. */
const ENTRANCE_COPY: Record<string, { lead: string; ogDescription: string }> = {
  en: {
    lead: "Your career, represented.",
    ogDescription:
      "Self-hostable, AI-native talent marketplace. Candidates and hiring teams each work through their own AI agent, from matching to a confirmed interview.",
  },
  ja: {
    lead: "あなたのキャリアに、代理人AIを。",
    ogDescription:
      "セルフホスト可能なAIネイティブ人材マーケットプレイス。候補者と採用チームがそれぞれの代理人AIを通じて、マッチングから面談確定まで進む。",
  },
  "zh-Hans": {
    lead: "你的职业，由AI代理人代表。",
    ogDescription:
      "支持自托管的AI原生人才市场。候选人与招聘团队各自通过自己的AI代理人，从匹配推进到面试确认。",
  },
  "zh-Hant": {
    lead: "你的職涯，由AI代理人為你發聲。",
    ogDescription:
      "可自行託管的AI原生人才媒合平台。候選人與招募團隊各自透過自己的AI代理人，從配對推進到面試確認。",
  },
} satisfies Record<SupportedLocale, { lead: string; ogDescription: string }>;

function expectEachMemberRead() {
  for (const carrier of CODE_CARRIERS) {
    expect(readFileSync(join(here, carrier), "utf8").length).toBeGreaterThan(400);
  }
  for (const locale of localeDirs()) {
    for (const namespace of FRONT_DOOR_NAMESPACES) {
      expect(catalogStrings(locale, namespace).length).toBeGreaterThan(10);
    }
  }
}

describe("banned-vocabulary matcher", () => {
  /**
   * Every scan below is `expect(hits).toEqual([])`, which passes just as happily over nothing at all — the
   * exact shape that let the guard this file replaces assert nothing. Emptying any list must fail HERE.
   */
  it("pins the scan set, so no list can silently empty out", () => {
    expect(FRONT_DOOR_NAMESPACES).toEqual(["common.json", "home.json"]);
    expect(CODE_CARRIERS).toEqual(["i18n/og.ts", "root.tsx", "routes/home.tsx"]);
    // …and each member is really read, so a scan cannot pass on empty text either.
    expectEachMemberRead();
  });

  it("fires on the hedge band in every shipped language", () => {
    expect(
      offenders("Self-hostable marketplace — building direct deals between agents."),
    ).toContain("building");
    expect(offenders("直接やりとりする仕組みを開発中。")).toContain("開発中");
    expect(offenders("正在构建公司AI代理与候选人AI代理的机制。")).toContain("正在构建");
    expect(offenders("正在打造公司AI代理與候選人AI代理的機制。")).toContain("正在打造");
  });

  it("is case-insensitive", () => {
    expect(offenders("Coming Soon")).toContain("coming soon");
    expect(offenders("UNDER CONSTRUCTION")).toContain("under construction");
  });

  it("fires on a phrase split across a line break (prettier's proseWrap is unset)", () => {
    // The case that makes the normalizer load-bearing: a multi-word token broken by the wrap.
    const wrapped = "this surface is under\nconstruction";
    expect(wrapped).not.toContain("under construction");
    expect(offenders(wrapped)).toContain("under construction");
  });
});

describe("honest landing copy", () => {
  it("enumerates locale directories from disk, agreeing with the supported-locale registry", () => {
    const dirs = localeDirs();
    expect(dirs).toEqual([...SUPPORTED_LOCALES].sort());
    expect(dirs.length).toBeGreaterThanOrEqual(4);
  });

  it("pins landing.lead and og.description in every locale on disk", () => {
    for (const locale of localeDirs()) {
      const expected = ENTRANCE_COPY[locale];
      if (expected === undefined) throw new Error(`${locale} has no pinned entrance copy`);
      expect(catalogValue(locale, "home.json", "landing.lead")).toBe(expected.lead);
      expect(catalogValue(locale, "common.json", "og.description")).toBe(expected.ogDescription);
    }
  });

  it("ja landing.aboutSite is rendered only through the configured marketing-site URL", () => {
    expect(catalogValue("ja", "home.json", "landing.aboutSite")).toContain("{host}");
    const homeSource = readFileSync(join(here, "routes/home.tsx"), "utf8");
    expect(homeSource).toContain("MW_MARKETING_SITE_URL");
    expect(homeSource).toContain("href={loaderData.marketingSiteUrl}");
    expect(homeSource).toContain('t("landing.aboutSite",');
  });

  it("no front-door catalog value in any locale carries the hedge band", () => {
    const hits: string[] = [];
    for (const locale of localeDirs()) {
      for (const namespace of FRONT_DOOR_NAMESPACES) {
        for (const [path, value] of catalogStrings(locale, namespace)) {
          for (const token of offenders(value)) {
            hits.push(`${locale}/${namespace} ${path}: ${token}`);
          }
        }
      }
    }
    expect(hits).toEqual([]);
  });

  it("no code carrier of a front-door string carries the hedge band", () => {
    const hits: string[] = [];
    for (const carrier of CODE_CARRIERS) {
      const source = readFileSync(join(here, carrier), "utf8");
      for (const token of offenders(source)) hits.push(`${carrier}: ${token}`);
    }
    expect(hits).toEqual([]);
  });

  it("the ErrorBoundary fallback card carries no hedge", () => {
    expect(offenders(Object.values(OG_FALLBACK).flat().join(" "))).toEqual([]);
  });

  it("emits the locale-resolved description from root.tsx, never as a route literal", () => {
    const rootSource = readFileSync(join(here, "root.tsx"), "utf8");
    expect(rootSource).toContain('<meta name="description" content={og.ogDescription} />');
    expect(readFileSync(join(here, "routes/home.tsx"), "utf8")).not.toContain(
      'name: "description"',
    );
  });
});
