import {
  OccupationTextInvalidError,
  OccupationUnknownError,
  resolveOrCreateOccupationRefs,
} from "@matchwire/db";
import type { OccupationRef, OccupationRefInput } from "@matchwire/schema";
import type { ToolContext } from "./tool";
import { ToolRefusedError } from "./tool";
import { toolErrorPayloadFromDbError } from "./tool-error";

/** Shared guidance for tools that accept occupations (ADR-0237). */
export const OCCUPATION_ROW_SENTENCE =
  "Use hits[].id from search_occupations. Unknown IDs stop the entire save with occupation_unknown and are listed in details.ids.";

/**
 * The one translation of the save chokes' row refusal, shared by the five
 * writing tools' catch arms: the db error becomes the typed `refused` /
 * `occupation_unknown` envelope with the numbers. Invalid names can also
 * fail inside a save when it resolves names in its own transaction.
 */
export function refuseUnknownOccupations(error: unknown): never {
  if (error instanceof OccupationUnknownError) {
    throw new ToolRefusedError(error.message, toolErrorPayloadFromDbError(error));
  }
  if (error instanceof OccupationTextInvalidError) {
    throw new ToolRefusedError(error.message, {
      code: "refused",
      reason: "occupation_text_invalid",
    });
  }
  throw error;
}

/**
 * `update_candidate_profile`, `save_conditions` and both posting writes
 * accept `{ id, name? }` or `{ name }`. A name alone can match an existing
 * occupation, even one already tidied. Only a new row starts untidied.
 * The caller can use its number immediately, but other people cannot
 * see it in suggestions until the nightly tidy.
 *
 * Saves keep only the number so reads can supply the localized name.
 * Reject a word that folds to nothing before saving.
 */
export async function resolveOrCreateOccupationInputs(
  ctx: ToolContext,
  refs: readonly OccupationRefInput[],
): Promise<OccupationRef[]> {
  try {
    return await resolveOrCreateOccupationRefs(ctx.db, { refs });
  } catch (error) {
    refuseUnknownOccupations(error);
  }
}

/**
 * The posting's occupation list as its save choke takes it: non-empty (the
 * posting's input schema refuses `[]`, and a fold never empties a list), so
 * the one refusal here is an assertion about this module, not input
 * validation.
 */
export function nonEmpty(
  occupations: readonly OccupationRef[],
): [OccupationRef, ...OccupationRef[]] {
  const [head, ...rest] = occupations;
  if (head === undefined) throw new Error("occupation resolution emptied a non-empty list");
  return [head, ...rest];
}
