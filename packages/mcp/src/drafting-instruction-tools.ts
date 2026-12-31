import {
  ASSESSMENT_RUN_LOCALE,
  getEffectiveDraftingInstructions,
  setDraftingInstruction,
} from "@matchwire/db";
import { DRAFTING_INSTRUCTION_MAX_LENGTH, DRAFTING_MOMENTS, writtenBy } from "@matchwire/schema";
import { z } from "zod";
import { FIRST_MOVE_ANCHOR } from "./guidance";
import { requireKnownPerson } from "./profile-tools";
import { CONNECTED_PERSON_ID, defineTool } from "./tool";

/**
 * The person's own drafting instructions (ADR-0235 §4, D-087, D-091): how
 * matchwire writes the draft of the note to a company — the one a match card
 * carries (`get_patrol_digest`'s `draft`) and the one the person asks for on
 * a job they found (`get_interest_note_draft`) — one instruction per MOMENT,
 * answering a match (`match`) or reaching out to a job the person found
 * (`outreach`). The same two fields the drafting settings tab edits,
 * read here through the same `@matchwire/db` choke point.
 *
 * - **Effective values, never rows.** A `drafting_instructions` row is an
 *   EXPLICIT override of the default matchwire holds, so the read folds the
 *   row over the default and says which it is (`isDefault`). The default is
 *   read in the language the drafts are written in — what generation will
 *   actually use, not the caller's UI locale.
 * - **`null` returns to the default**, and so does saving the default's own
 *   text: a person who copies the default follows it, and receives its next
 *   rewrite like everyone else.
 * - **Saving prepares nothing.** A standing card keeps its draft; the new
 *   instruction reaches the next draft matchwire prepares — the next round,
 *   or the person's request for a draft on an emptied note box (D-115).
 * - **Profile scope, persona-bound.** The instruction is the person's own
 *   material about how they are written for, on the same shelf as their
 *   desired and private conditions; it is never disclosed to a company and
 *   leaves no trace on a company's reads, so the write is decided by the
 *   credential alone (scope + binding, ADR-0105).
 */

/** One moment's instruction in force. */
const instructionOutput = z
  .object({
    // unbounded-string: server-derived OUTPUT read through the choke point, bounded at the write by DRAFTING_INSTRUCTION_MAX_LENGTH — never a caller input here (ADR-0153).
    instruction: writtenBy("candidate", z.string()).describe(
      "The instruction in force for this moment.",
    ),
    isDefault: z
      .boolean()
      .describe(
        "True while the person has not rewritten this moment — the text is matchwire's default.",
      ),
  })
  .describe("The instruction in force: the person's own text, or matchwire's default.");

export const getDraftingInstructionsTool = defineTool({
  kind: "read",
  name: "get_drafting_instructions",
  scope: "profile",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "Get the person's drafting instructions",
  description:
    "Read how matchwire drafts application notes for the person. " +
    FIRST_MOVE_ANCHOR +
    " this before set_drafting_instruction. The match instruction covers a match card in " +
    "get_patrol_digest and outreach covers jobs the person finds. Read the draft with " +
    "get_interest_note_draft. The person controls voice, length, order and formality. Drafts " +
    "omit names, contact details and private conditions and invent no facts. A change " +
    "affects the next draft only. Use null to restore the default.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
  },
  outputSchema: {
    personId: z.uuid().describe("Your person ID for this result."),
    match: instructionOutput,
    outreach: instructionOutput,
  },
  async handler({ personId }, ctx) {
    const effective = await getEffectiveDraftingInstructions(
      ctx.db,
      personId,
      ASSESSMENT_RUN_LOCALE,
    );
    return { personId, match: effective.match, outreach: effective.outreach };
  },
});

export const setDraftingInstructionTool = defineTool({
  kind: "write",
  name: "set_drafting_instruction",
  scope: "profile",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "Set one drafting instruction",
  description:
    "Change the person's instructions for future application notes. Read " +
    "get_drafting_instructions first. Use match for match cards and outreach for jobs the " +
    "person finds. Use their own words for style and order. Supply null or the default text " +
    "to restore the default. Drafts cannot disclose names, contacts or private conditions or " +
    "invent facts. An existing card keeps its draft until the person clears the note and " +
    "requests another on screen. Nothing is sent.",
  annotations: {
    readOnlyHint: false,
    // Upsert or delete: the second write onward replaces the moment's text in
    // place, and null removes it; `false` is reserved for purely additive
    // writes, so it declares `true`.
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
    moment: z
      .enum(DRAFTING_MOMENTS)
      .describe("Which moment the instruction is for: match or outreach."),
    instruction: z
      .string()
      .trim()
      .min(1)
      .max(DRAFTING_INSTRUCTION_MAX_LENGTH)
      .nullable()
      .describe(
        "The person's instruction, 1–1000 characters — or null to return the moment to the default.",
      ),
  },
  outputSchema: {
    personId: z.uuid().describe("Your person ID for this result."),
    moment: z.enum(DRAFTING_MOMENTS),
    // unbounded-string: server-derived OUTPUT — the text in force after the write, bounded by the input above or the default — never a caller input here (ADR-0153).
    instruction: writtenBy("candidate", z.string()).describe(
      "The instruction in force after the call.",
    ),
    isDefault: z.boolean().describe("True when the moment now reads matchwire's default."),
  },
  async handler({ personId, moment, instruction }, ctx) {
    await requireKnownPerson(ctx, personId);
    // The single writer of the table (ADR-0101's choke registration): the
    // upsert anchor is (person, moment); null and the default's own text
    // delete the row.
    const effective = await setDraftingInstruction(ctx.db, {
      personId,
      moment,
      instruction,
      locale: ASSESSMENT_RUN_LOCALE,
    });
    return { personId, moment, ...effective };
  },
});
