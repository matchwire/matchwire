import {
  DRAFTING_MOMENTS,
  type DraftingMoment,
  defaultDraftingInstruction,
  draftingInstructionTextSchema,
  draftingMomentSchema,
} from "@matchwire/schema";
import { and, eq } from "drizzle-orm";
import { draftingInstructions } from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * The drafting-instruction seam — the ONE reader and the ONE writer of
 * `drafting_instructions` (registered in `CHOKE_WRITE_PROTECTION`, ADR-0101).
 * A row is an EXPLICIT override of one moment's default
 * (`DEFAULT_DRAFTING_INSTRUCTIONS`, the `notification_preferences` posture):
 * absence means the default, so a default rewrite reaches everyone who never
 * rewrote it and never overrides a person's own text. The screen's Save action
 * and MCP's `set_drafting_instruction` both come through {@link setDraftingInstruction};
 * the settings read, MCP's read, the round's preparation job and the draft action
 * all come through {@link getEffectiveDraftingInstructions}. Saving an
 * instruction prepares nothing — generation happens only when a round is put
 * out and on the draft action (ADR-0235 §4, D-052, D-115).
 */

/** One moment's instruction in force, and whether it is the code's default or the person's own. */
export interface EffectiveDraftingInstruction {
  instruction: string;
  isDefault: boolean;
}

export type EffectiveDraftingInstructions = Record<DraftingMoment, EffectiveDraftingInstruction>;

/**
 * Fold the person's override rows over the locale's defaults: a row wins its
 * moment with `isDefault: false`; every other moment reads the default in
 * `locale` (a locale outside the vocabulary reads the fallback locale's) with
 * `isDefault: true`. A stored row whose moment fell out of the vocabulary is
 * skipped fail-closed. Accepts an open transaction so a caller's read can
 * ride its own.
 */
export async function getEffectiveDraftingInstructions(
  db: AnyDb | Transaction,
  personId: string,
  locale: string,
): Promise<EffectiveDraftingInstructions> {
  return await withTransaction(db, async (tx) => {
    const rows = await tx
      .select({
        moment: draftingInstructions.moment,
        instruction: draftingInstructions.instruction,
      })
      .from(draftingInstructions)
      .where(eq(draftingInstructions.personId, personId));
    const effective = {} as EffectiveDraftingInstructions;
    for (const moment of DRAFTING_MOMENTS) {
      effective[moment] = {
        instruction: defaultDraftingInstruction(moment, locale),
        isDefault: true,
      };
    }
    for (const row of rows) {
      const moment = draftingMomentSchema.safeParse(row.moment);
      if (!moment.success) continue;
      effective[moment.data] = { instruction: row.instruction, isDefault: false };
    }
    return effective;
  });
}

export interface SetDraftingInstructionInput {
  personId: string;
  moment: DraftingMoment;
  /** The person's text, or `null` to return to the default (the row is deleted). */
  instruction: string | null;
  /** The locale whose default a text is compared against — a text equal to it deletes the row too. */
  locale: string;
}

/**
 * Write ONE moment's instruction (the `drafting_instructions_person_moment_unique`
 * anchor): a text upserts the row in place — never a duplicate — after
 * trimming and checking 1–{@link DRAFTING_INSTRUCTION_MAX_LENGTH} characters
 * (empty and over-length throw before anything touches the database).
 * `null`, and a text equal to the locale's default character for character,
 * DELETE the row: a person who copies the default is a person who follows
 * it, and must receive the default's next rewrite like everyone else.
 * Answers the moment's instruction in force after the write.
 */
export async function setDraftingInstruction(
  db: AnyDb,
  input: SetDraftingInstructionInput,
): Promise<EffectiveDraftingInstruction> {
  const moment = draftingMomentSchema.parse(input.moment);
  const fallback = defaultDraftingInstruction(moment, input.locale);
  const text =
    input.instruction === null ? null : draftingInstructionTextSchema.parse(input.instruction);
  return await withTransaction(db, async (tx) => {
    if (text === null || text === fallback) {
      await tx
        .delete(draftingInstructions)
        .where(
          and(
            eq(draftingInstructions.personId, input.personId),
            eq(draftingInstructions.moment, moment),
          ),
        );
      return { instruction: fallback, isDefault: true };
    }
    await tx
      .insert(draftingInstructions)
      .values({ personId: input.personId, moment, instruction: text })
      .onConflictDoUpdate({
        target: [draftingInstructions.personId, draftingInstructions.moment],
        set: { instruction: text },
      });
    return { instruction: text, isDefault: false };
  });
}
