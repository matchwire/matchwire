import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const LOCALES_ROOT = join(repoRoot, "apps", "web", "app", "locales");

// Assembled so a verbatim replace-all over any one banned word cannot
// rewrite the ban into vacuity (the retired-*-vocab posture).
const JA_DECISION_NOUN = "決" + "断";
const JA_NEEDS_A_HAND = "手が" + "要る";
const ZH_HANT_DECISION_NOUN = "決" + "斷";
const ZH_HANS_DECISION_NOUN = "决" + "断";
const BARE_AGENT = "代理" + "人";
const AGENT_SURVIVORS = [`AI${BARE_AGENT}`, `${BARE_AGENT}AI`] as const;

const TOKENS = [
  JA_DECISION_NOUN,
  JA_NEEDS_A_HAND,
  ZH_HANT_DECISION_NOUN,
  ZH_HANS_DECISION_NOUN,
  BARE_AGENT,
] as const;

/**
 * Banned tokens `value` carries, in report order. The bare agent word is
 * anchored by erasing the surviving prefixed forms first, so 「代理人AI」/
 * 「AI代理人」 can never fire it. Both orders are erased in every locale:
 * word-order consistency (ja suffixes AI, zh prefixes it) is outside this
 * sweep, whose target is only the bare word.
 */
function retiredTokensIn(value: string): string[] {
  let anchored = value;
  for (const survivor of AGENT_SURVIVORS) anchored = anchored.replaceAll(survivor, "");
  return TOKENS.filter((token) => anchored.includes(token));
}

const CATALOG_LOCALES = ["en", "ja", "zh-Hans", "zh-Hant"] as const;

function catalogFilesOf(locale: string): string[] {
  return readdirSync(join(LOCALES_ROOT, locale))
    .filter((name) => name.endsWith(".json"))
    .sort();
}

/** Every string VALUE of one catalog file, with its dotted key path. */
function valuesOf(file: string): [string, string][] {
  const out: [string, string][] = [];
  const walk = (node: unknown, path: string) => {
    if (typeof node === "string") {
      out.push([path, node]);
      return;
    }
    if (node === null || typeof node !== "object") return;
    for (const [key, child] of Object.entries(node)) {
      walk(child, path === "" ? key : `${path}.${key}`);
    }
  };
  walk(JSON.parse(readFileSync(file, "utf8")), "");
  return out;
}

// A repo-wide walk costs more than an ordinary test, so this sweep declares a
// budget above the shared floor (docs/decisions/0178). File-local because the
// floor's drift guard resolves an identifier only through a same-file `const`.
const SWEEP_TIMEOUT_MS = 60_000;

describe("retired decision vocabulary in UI catalogs", () => {
  it(
    "no catalog value carries the retired vocabulary",
    () => {
      const offenders: string[] = [];
      for (const locale of CATALOG_LOCALES) {
        for (const name of catalogFilesOf(locale)) {
          for (const [key, value] of valuesOf(join(LOCALES_ROOT, locale, name))) {
            for (const token of retiredTokensIn(value)) {
              offenders.push(`${locale}/${name}:${key}: ${token}`);
            }
          }
        }
      }
      expect(offenders).toEqual([]);
    },
    SWEEP_TIMEOUT_MS,
  );

  it(
    "the scan set is the declared one and every locale contributes identically (anti-vacuity: scope)",
    () => {
      // Identity, not a floor: narrowing the locale list must turn this red.
      expect(CATALOG_LOCALES).toEqual(["en", "ja", "zh-Hans", "zh-Hant"]);
      const namespaceSets = CATALOG_LOCALES.map(
        (locale) => [locale, catalogFilesOf(locale)] as const,
      );
      // Check the namespace inventory before treating an empty search as evidence.
      const [, enFiles] = namespaceSets[0] ?? ["en", []];
      expect(enFiles).toHaveLength(38);
      for (const [locale, files] of namespaceSets) {
        expect(files, locale).toEqual(enFiles);
      }
      // The walk read non-trivial content: every locale contributes values,
      // and the survivor check below proves the walk descended into them.
      for (const [locale, files] of namespaceSets) {
        const values = files.flatMap((name) => valuesOf(join(LOCALES_ROOT, locale, name)));
        expect(values.length, locale).toBeGreaterThan(0);
        expect(
          values.some(([, value]) => value.length > 0),
          locale,
        ).toBe(true);
      }
      // Survivor check: the surviving log-tab word 「履歴」 (docs/product-canon.md
      // §7) sits only in NESTED ja values, never at a file's top level, so a
      // walk that stopped descending would find none.
      const historyWord = "履歴";
      expect(
        enFiles.some((name) =>
          valuesOf(join(LOCALES_ROOT, "ja", name)).some(
            ([key, value]) => key.includes(".") && value.includes(historyWord),
          ),
        ),
      ).toBe(true);
    },
    SWEEP_TIMEOUT_MS,
  );
});
