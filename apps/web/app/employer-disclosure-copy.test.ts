import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import jaSettings from "./locales/ja/settings.json";

const LOCALES = ["ja", "en", "zh-Hans", "zh-Hant"] as const;

/**
 * The namespaces an employer credential renders (shared catalogs included) —
 * the registers D-003 rules. A standing walk over a NAMED list (never a
 * grep), and the completeness pin below forces EVERY catalog on disk into
 * exactly one of the two lists — a new namespace fails the suite until it is
 * classified, so neither list can silently shrink or lag the directory.
 */
const EMPLOYER_NAMESPACES = [
  "candidates",
  "company",
  "connections",
  "employerReport",
  "engagements",
  "evaluationRequests",
  "interestRoom",
  "messages",
  "notifications",
  "onboarding",
  "org",
  "pipeline",
  "reports",
  "staffAvailability",
  "staffDecisions",
] as const;

/**
 * Catalogs OUTSIDE the sweep, each for a stated reason: candidate-only
 * surfaces (where the person's own ladder vocabulary is legitimate), pure
 * vocabulary/reference catalogs, and `jobs` — whose stage words label the
 * employer's OWN material declarations, not the person's setting.
 */
const NON_EMPLOYER_NAMESPACES = [
  "applications",
  "auth",
  "availability",
  "common",
  "conditions",
  "consent",
  "decisions",
  "home",
  "import",
  "intent",
  "jobs",
  "languages",
  "locations",
  "materialRequests",
  "occupations",
  "profile",
  "rewrite",
  "salary",
  "search",
  "settings",
  "shell",
  "styleguide",
  "workstyle",
] as const;

const LOCALES_DIR = join(import.meta.dirname, "locales");

function catalog(locale: string, namespace: string): unknown {
  return JSON.parse(readFileSync(join(LOCALES_DIR, locale, `${namespace}.json`), "utf8"));
}

/** Every leaf string of a catalog subtree, with its key path. */
function leaves(node: unknown, path: string): [string, string][] {
  if (typeof node === "string") return [[path, node]];
  if (node === null || typeof node !== "object") return [];
  return Object.entries(node).flatMap(([key, value]) => leaves(value, `${path}.${key}`));
}

/** The /privacy ladder's labels in a locale, read from its settings catalog by identity. */
function stageLabels(locale: string): string[] {
  const settings = catalog(locale, "settings") as {
    privacy: { rail: { stage: Record<string, string> } };
  };
  return Object.values(settings.privacy.rail.stage);
}

/** Every employer-register leaf that names a ladder label or a stored enum token. */
function stageHits(locale: string, read: (namespace: string) => unknown): string[] {
  const banned = [...stageLabels(locale), "on_match", "on_scheduling", "on_interview_passed"];
  return EMPLOYER_NAMESPACES.flatMap((namespace) =>
    leaves(read(namespace), namespace).flatMap(([path, value]) =>
      banned
        .filter((token) => value.includes(token))
        .map((token) => `${locale}/${path} names the stage value ${token}`),
    ),
  );
}

describe("employer registers carry no disclosure-stage value (D-003)", () => {
  it("every catalog on disk is classified employer or non-employer, exactly once (completeness pin)", () => {
    const classified = [...EMPLOYER_NAMESPACES, ...NON_EMPLOYER_NAMESPACES].sort();
    expect(new Set(classified).size, "a namespace must appear in exactly one list").toBe(
      classified.length,
    );
    for (const locale of LOCALES) {
      const present = readdirSync(join(LOCALES_DIR, locale))
        .filter((file) => file.endsWith(".json"))
        .map((file) => file.replace(/\.json$/, ""))
        .sort();
      // Identity, both directions: an unclassified new catalog AND a listed
      // catalog gone from disk each fail by name.
      expect(present, locale).toEqual(classified);
    }
  });

  it("bans the ladder's own labels and the enum tokens from every employer register, per locale", () => {
    for (const locale of LOCALES) {
      // The derivation must stay non-vacuous: four ladder labels exist.
      expect(stageLabels(locale), locale).toHaveLength(4);
      expect(stageHits(locale, (namespace) => catalog(locale, namespace))).toEqual([]);
    }
  });

  it("the sweep actually fires on a planted stage value (negative control)", () => {
    const label = jaSettings.privacy.rail.stage.on_match;
    const planted = (namespace: string) =>
      namespace === "candidates" ? { note: `Disclosure: ${label}` } : {};
    expect(stageHits("ja", planted)).toEqual([`ja/candidates.note names the stage value ${label}`]);
  });
});
