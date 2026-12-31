// Compare generated TypeScript with the geometry from the SVG masters in memory. Running
// this check must leave the working tree untouched.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { generateGeometrySources, REPO_ROOT } from "./brand-geometry.mjs";

/** Compare committed generated files under `root` with an in-memory regeneration. */
export function checkBrandGeometry(root = REPO_ROOT) {
  const problems = [];
  for (const [relPath, expected] of generateGeometrySources(root)) {
    let actual;
    try {
      actual = readFileSync(join(root, relPath), "utf8");
    } catch {
      problems.push({ file: relPath, reason: "missing" });
      continue;
    }
    if (actual !== expected) problems.push({ file: relPath, reason: "stale" });
  }
  return problems;
}

function main() {
  // Fixture seam for the end-to-end CLI test (mirrors MW_SPECS_CHECK_ROOT).
  const root = process.env.MW_BRAND_CHECK_ROOT || REPO_ROOT;
  const problems = checkBrandGeometry(root);
  if (problems.length === 0) {
    console.log("brand:check ok — the generated geometry module matches the docs/brand/ masters");
    return;
  }
  const prefix = process.env.GITHUB_ACTIONS === "true" ? "::error::" : "";
  for (const { file, reason } of problems) {
    console.error(`${prefix}${file} is ${reason} — run \`pnpm brand\` and commit the result`);
  }
  process.exit(1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
