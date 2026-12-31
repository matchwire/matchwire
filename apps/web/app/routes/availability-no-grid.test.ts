import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Availability remains a list of real datetime intervals. No web surface may
 * reconstruct it as a recurring weekday-by-time checkbox grid. This source
 * tripwire checks both availability modules and the broader app.
 */

const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");

function walk(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(path));
    else if (/\.(tsx?|json)$/.test(entry.name) && !/\.test\./.test(entry.name)) {
      files.push(path);
    }
  }
  return files;
}

// Match seven-day array literals in either supported locale.
const WEEKDAY_ARRAY =
  /\[\s*["'](Mon|Sun|Monday|Sunday|月|日)["']\s*,\s*["'](Tue|Mon|Tuesday|Monday|火|月)["']/;
const CHECKBOX = /type=["']checkbox["']/;

describe("availability excludes weekday and time checkbox grids", () => {
  // Read during collection so filesystem latency stays outside each test's timeout.
  const sources = walk(join(appDir))
    .filter((f) => f.endsWith(".ts") || f.endsWith(".tsx"))
    .map((file) => ({ file, content: readFileSync(file, "utf8") }));

  it("keeps discrete intervals without checkboxes on client and server", () => {
    const availabilityFiles = [
      join(appDir, "routes/settings-availability.tsx"),
      join(appDir, "availability.server.ts"),
      join(appDir, "lib/zoned-time.ts"),
      join(appDir, "lib/availability-repeat.ts"),
      // The staff surface uses the same discrete-interval store (the week
      // grid lives in the shared component; its repeat checkbox is expansion
      // material, never a stored pattern).
      join(appDir, "routes/org-calendar.tsx"),
      join(appDir, "routes/org-availability.tsx"),
      join(appDir, "staff-availability.server.ts"),
    ];
    for (const file of availabilityFiles) {
      expect(CHECKBOX.test(readFileSync(file, "utf8")), file).toBe(false);
    }
  });

  it("never constructs a recursive seven-day checkbox grid", () => {
    // Flag only a source that contains both a weekday array and checkboxes, so
    // prose about avoiding a grid cannot trigger the guard.
    for (const { file, content } of sources) {
      const buildsGrid = WEEKDAY_ARRAY.test(content) && CHECKBOX.test(content);
      expect(buildsGrid, `${file} must not build a weekday-by-time grid`).toBe(false);
    }
  });
});
