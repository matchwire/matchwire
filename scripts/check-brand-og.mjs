// Second half of `pnpm brand:check` — the OG cards.
//
// check-brand-geometry.mjs guards the generated TS geometry modules; this
// guards the four OG cards: their committed bytes against the sha256 ledger,
// and each master's `<title>` against its locale's `common:og.title`. Same
// drift-gate shape (ADR-0053). Only a ledger problem prints the remedy
// `pnpm brand`.
import process from "node:process";
import { fileURLToPath } from "node:url";
import { REPO_ROOT, checkOgLedger, checkOgTitles } from "./brand-og-ledger.mjs";

function main() {
  // Fixture seam for the end-to-end CLI test (mirrors MW_BRAND_CHECK_ROOT).
  const root = process.env.MW_BRAND_OG_CHECK_ROOT || REPO_ROOT;
  const ledgerProblems = checkOgLedger(root);
  const titleProblems = checkOgTitles(root);
  if (ledgerProblems.length === 0 && titleProblems.length === 0) {
    console.log(
      "brand:check ok — the sha256 ledger of the four OG cards and each <title> ⇄ og.title match",
    );
    return;
  }
  const prefix = process.env.GITHUB_ACTIONS === "true" ? "::error::" : "";
  for (const { file, reason } of ledgerProblems)
    console.error(`${prefix}${file}: ${reason} — run \`pnpm brand\` and commit the result`);
  for (const { file, reason } of titleProblems) console.error(`${prefix}${file}: ${reason}`);
  process.exit(1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
