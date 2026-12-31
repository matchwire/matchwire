import {
  OFFICIAL_APP_ORIGIN,
  OFFICIAL_SAME_AS,
  officialEntityScript,
  officialLegalName,
} from "./official-entity";

// Server-only seam for the official entity's JSON-LD (docs/decisions/0244).
// The constants module is imported here and nowhere the client bundle
// reaches, and the legal name it reads from `MW_OFFICIAL_LEGAL_NAME` is a
// server variable: a self-hosted instance ships neither the script in its
// markup nor the name in its assets. The loader hands the Layout the finished
// text on the official origin and null off it. The script is built per call
// (one small constant graph), so the variable is read where the deployment
// provides it — at request time, never at module evaluation.

const warned = new Set<string>();

/** Warn once per key per process; repeated requests stay silent (same pattern as `og.server.ts`). */
function warnOnce(key: string, message: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(message);
}

/** Test-only seam: forget which warnings fired. */
export function resetOfficialEntityWarnings(): void {
  warned.clear();
}

/**
 * The entity script for an instance whose public origin is the official one;
 * null for every other. On the official origin without a legal name the node
 * goes out without `legalName`, and the gap is said once per process.
 */
export function officialEntityScriptForOrigin(origin: string): string | null {
  if (origin !== OFFICIAL_APP_ORIGIN) return null;
  const legalName = officialLegalName();
  if (legalName !== undefined) return officialEntityScript("app", OFFICIAL_SAME_AS, legalName);
  warnOnce(
    "MW_OFFICIAL_LEGAL_NAME:unset",
    "MW_OFFICIAL_LEGAL_NAME is unset on the official origin — the organization node is emitted without legalName",
  );
  return officialEntityScript("app", OFFICIAL_SAME_AS, "");
}
