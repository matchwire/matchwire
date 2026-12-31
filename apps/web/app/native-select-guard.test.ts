import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Form-control geometry is unified through the shared Select: a hand-rolled
 * <select> reintroduces the height step and drops the focus ring, so the
 * element may only be written inside the shared component.
 */

const appDir = dirname(fileURLToPath(import.meta.url));

const ALLOWED = "components/ui/select.tsx";

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...sourceFiles(path));
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      out.push(path);
    }
  }
  return out;
}

// Read during collection so filesystem latency stays outside each test's timeout.
const PRODUCT_SOURCE_TEXT = sourceFiles(appDir)
  .map((path): [string, string] => [relative(appDir, path), path])
  .filter(([name]) => !/\.test\.tsx?$/.test(name))
  .map(([name, path]): [string, string] => [name, readFileSync(path, "utf-8")]);

describe("native select guard", () => {
  it("no raw <select> outside components/ui/select.tsx", () => {
    const offenders: string[] = [];
    for (const [name, text] of PRODUCT_SOURCE_TEXT) {
      if (name === ALLOWED) {
        continue;
      }
      if (text.includes("<select")) {
        offenders.push(name);
      }
    }
    expect(offenders).toEqual([]);
  });
});
