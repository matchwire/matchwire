import {
  type EffectiveDraftingInstructions,
  getDb,
  getEffectiveDraftingInstructions,
  type SetDraftingInstructionInput,
  setDraftingInstruction,
} from "@matchwire/db";

/**
 * Server tier for the drafting instructions tab in settings: thin wrappers over the `@matchwire/db`
 * drafting-instruction choke point (ADR-0077 — loaders/actions call the choke points, never raw
 * tables). The instruction is the person's own setting: read in the request's locale (the default
 * shown when no row exists), written with the same locale so a text equal to that default returns
 * the person to the default rather than pinning a copy.
 */

export async function loadDraftingInstructions(
  personId: string,
  locale: string,
): Promise<EffectiveDraftingInstructions> {
  return await getEffectiveDraftingInstructions(getDb(), personId, locale);
}

export async function saveDraftingInstruction(input: SetDraftingInstructionInput): Promise<void> {
  await setDraftingInstruction(getDb(), input);
}
