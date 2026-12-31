import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * `metaTitle` format invariant. Every locale × namespace value ends with "<surface name> — matchwire" (em dash
 * surrounded by ASCII spaces), never the legacy `|` separator. Scanning catalogs from the filesystem catches
 * files absent from RESOURCES and newly added locales automatically. Catalog completeness owns empty-string
 * detection; this test checks format only.
 */

const LOCALES_DIR = fileURLToPath(new URL("../locales", import.meta.url));

/** Collect every (path, value) whose key is `metaTitle`, at any depth. */
function collectMetaTitles(node: unknown, path: string, out: [string, string][]): void {
  if (typeof node !== "object" || node === null) return;
  for (const [key, value] of Object.entries(node)) {
    const childPath = `${path}.${key}`;
    if (key === "metaTitle" && typeof value === "string") {
      out.push([childPath, value]);
    } else {
      collectMetaTitles(value, childPath, out);
    }
  }
}

describe("metaTitle format", () => {
  const entries: [string, string][] = [];
  for (const locale of readdirSync(LOCALES_DIR)) {
    const localeDir = join(LOCALES_DIR, locale);
    for (const file of readdirSync(localeDir)) {
      if (!file.endsWith(".json")) continue;
      const catalog = JSON.parse(readFileSync(join(localeDir, file), "utf8"));
      collectMetaTitles(catalog, `${locale}/${file}`, entries);
    }
  }

  it("finds at least one metaTitle to verify catalog coverage", () => {
    expect(entries.length).toBeGreaterThan(0);
  });

  it("ends every nonempty metaTitle with an em dash and matchwire", () => {
    const offenders = entries.filter(
      ([, value]) => value !== "" && !value.endsWith(" — matchwire"),
    );
    expect(offenders).toEqual([]);
  });

  it("rejects the legacy pipe separator", () => {
    const offenders = entries.filter(([, value]) => value.includes("|"));
    expect(offenders).toEqual([]);
  });
});
