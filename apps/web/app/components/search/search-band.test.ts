import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * This grep-based identity check ensures the search-condition band composes
 * the same UI primitives as `conditions-module.tsx`, using identical import
 * specifiers. A reimplementation or divergent import path fails mechanically.
 * It also fixes the complete filter vocabulary: those four primitives plus
 * employment chips plus the search surface's own skills section (a band-only
 * condition the conditions page never shows, ADR-0242), with no sort control
 * or additional facets.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (path: string) => readFileSync(join(HERE, path), "utf8");

const SHARED_PART_SPECIFIERS = [
  "../ui/location-picker",
  "../ui/occupation-combobox",
  "../ui/office-frequency-range",
  "../ui/salary-rows",
];

function importSpecifiers(source: string): string[] {
  return [...source.matchAll(/^import[\s\S]*?from\s+"([^"]+)";$/gm)].map(
    (match) => match[1] as string,
  );
}

describe("search band and conditions module part identity", () => {
  const band = read("./search-band.tsx");
  const conditions = read("../conditions/conditions-module.tsx");

  it("the band imports the four condition parts with the EXACT specifiers the conditions module uses", () => {
    const bandImports = importSpecifiers(band);
    const conditionsImports = importSpecifiers(conditions);
    for (const specifier of SHARED_PART_SPECIFIERS) {
      expect(bandImports, `band must import ${specifier}`).toContain(specifier);
      expect(conditionsImports, `conditions module must import ${specifier}`).toContain(specifier);
    }
  });

  it("the band renders no other filtering UI: no Checkbox facets, no sort control, no Select", () => {
    expect(band).not.toMatch(/from\s+"\.\.\/ui\/checkbox"/);
    expect(band).not.toMatch(/from\s+"\.\.\/ui\/select"/);
    expect(band).not.toMatch(/sort/i);
  });
});
