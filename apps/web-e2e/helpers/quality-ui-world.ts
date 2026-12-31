import { isDeepStrictEqual } from "node:util";
import { producerPurposes, type CatalogPurposeId } from "@matchwire/evals/quality-purposes";

/**
 * The worlds the UI producer really runs: C1 at the browser of a `chat` world, and in
 * the mixed trial S1 beside it through MCP. The session and the mixed run take their
 * starting state and browser party from here, so the catalog is checked against them.
 */
export const UI_TRIAL_WORLDS = {
  explore: { variant: "chat", parties: ["C1"] },
  mixed: { variant: "chat", parties: ["S1", "C1"] },
} as const;
export const UI_PARTY = "C1";

/** The trial a UI purpose runs as: the one whose world is its catalog row's, or none. */
export function uiTrialMode(purpose: CatalogPurposeId, rows = producerPurposes("ui")) {
  const row = rows.find((candidate) => candidate.id === purpose);
  const mode = (["explore", "mixed"] as const).find((candidate) =>
    isDeepStrictEqual({ variant: row?.variant, parties: row?.parties }, UI_TRIAL_WORLDS[candidate]),
  );
  if (!mode) throw new Error("ui-purpose-world");
  return mode;
}
