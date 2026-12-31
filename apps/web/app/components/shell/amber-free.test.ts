import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Section 9 grep rule. Shell modules must contain no amber token definitions
 * or references at all, not merely leave them unused. `design:check` rule 4
 * enforces the same invariant in CI.
 */

const shellDir = dirname(fileURLToPath(import.meta.url));
const appDir = join(shellDir, "..", "..");

const SELF = "amber-free.test.ts";

function filesUnder(dir: string): string[] {
  return readdirSync(dir)
    .filter((file) => /\.tsx?$/.test(file) && file !== SELF)
    .map((file) => join(dir, file));
}

const TARGETS = [
  ...filesUnder(shellDir),
  ...filesUnder(join(appDir, "layouts")),
  join(appDir, "components", "ui", "page-header.tsx"),
  join(appDir, "components", "ui", "dropdown-menu.tsx"),
  join(appDir, "components", "ui", "sheet.tsx"),
  join(appDir, "components", "navigation-labels.ts"),
];

// Every token reference contains the Latin word matched here. `design:check`
// rule 1 separately bans raw hex and rgba colors; spelling such values here
// would itself violate rule 4.
const AMBER_PATTERN = /amber/i;

describe("no amber in shell modules (§9)", () => {
  for (const file of TARGETS) {
    it(`${file.slice(appDir.length + 1)} neither defines nor references amber tokens`, () => {
      const source = readFileSync(file, "utf8");
      expect(AMBER_PATTERN.test(source), file).toBe(false);
    });
  }

  it("checks a nonempty source set even after directory moves", () => {
    expect(TARGETS.length).toBeGreaterThanOrEqual(10);
  });
});
