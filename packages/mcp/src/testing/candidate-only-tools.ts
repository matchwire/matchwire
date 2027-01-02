import { toolServesRealm } from "../tool";
import { productTools } from "../tools";

/**
 * The default test client connects as an employer and cannot see these
 * tools (ADR-0171). Both sweeps check the names they reached
 * against this list. They share {@link CANDIDATE_ONLY_TOOL_COUNT}
 * because separate minimum counts can drift as tools are added.
 */
export const CANDIDATE_ONLY_TOOL_NAMES: readonly string[] = productTools
  .filter((tool) => !toolServesRealm(tool, "employer"))
  .map((tool) => tool.name);

/**
 * The exact number of candidate-only tools. Asserted for EQUALITY (not as a
 * floor) in `tool-surface.test.ts`, so adding or retiring a candidate-only
 * tool without updating this line fails the gate instead of quietly widening
 * the gap between what the sweeps claim and what they cover.
 */
export const CANDIDATE_ONLY_TOOL_COUNT = 70;
