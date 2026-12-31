import { renderPrompt } from "./render";

/**
 * The fact-preserving rewrite prompt is the single LLM re-composition seam behind beautification and
 * instructed rewrites. The model rearranges what the person already wrote and never adds facts. An instructed
 * rewrite that would require new facts is not silently skipped: the model returns a `FACT_NEEDED:` sentinel
 * line asking for the missing fact, which the UI turns into a fact-request card. The instructed prompt states
 * that choice first, as two outcomes of which the output is exactly one, because the rewrite rules end with
 * "Output ONLY the rewritten text" and would otherwise win over the question. Outcome 2 shows a bad shortening as
 * before-and-after pairs, because under an instruction to shorten the model otherwise reads a word that says whose,
 * for whom, where or how often as filler, while a command about what to cut made the model cut such a word also
 * when the instruction only reordered the text.
 * Promptfoo imports these same functions, so the eval never drifts from the shipped prompt (ADR-0019).
 */

/**
 * The sentinel opens the first output line when an instructed
 * rewrite cannot be executed without facts missing from the input. The
 * parser in apps/web `rewrite.server.ts` matches this exact prefix.
 */
export const FACT_NEEDED_SENTINEL = "FACT_NEEDED:";

/** Hard constraints shared by both kinds — each one is an acceptance criterion. */
const REWRITE_RULES = `Rules (each one is a hard constraint):
- Do not add, remove, or alter any fact. Proper nouns, numbers, dates, durations, and technology names must all survive exactly as written.
- Do not invent achievements, numbers, or details that are not in the input.
- Write in the same language as the input.
- Keep roughly the same length as the input.
- Match the input's register: if the input is polite style (敬体) stay polite, if it is plain style (常体) stay plain.
- Output ONLY the rewritten text. No preamble, no explanation, no quotes around it.`;

const BEAUTIFY = `You polish a short text a person wrote about themselves, without changing what it says.

Field being edited: {{fieldContext}}

Task: improve clarity, flow, and wording only — a light edit, not a re-imagining.

${REWRITE_RULES}

Input text:
{{text}}`;

const INSTRUCTED = `You rewrite a short text a person wrote about themselves, following their instruction, without changing the facts.

Field being edited: {{fieldContext}}

Instruction from the writer:
{{instruction}}

Task: apply the instruction while keeping every fact intact, re-composing only from the material in the input.

First decide whether the input text alone holds the material the instruction needs. Your output is exactly one of the two outcomes below, never both.

1. The instruction can only be carried out with facts (numbers, achievements, proper nouns, details) that are NOT present in the input text. Do NOT rewrite and do NOT invent them. Instead output exactly one line: it starts with "${FACT_NEEDED_SENTINEL} " followed by one question that asks the writer for the missing fact. The question MUST be written in the same language as the input text: an English input gets an English question, a Japanese input gets a Japanese question — never default to another language. Model the question on these shapes, matching the input's language and adapting the missing item to the instruction — Japanese input: その数字は、代理人AIの持っている本文にはありません。担当した規模や改善率の数字はありますか？ English input: That number is not in the text I have. Do you have a figure for the scale you handled or the improvement you achieved? Nothing else on the output in that case: no rewritten text before or after the question. An instruction that asks for something the input lacks is not satisfied by leaving that thing out, nor by filling it with vague wording; that is outcome 1.

2. Otherwise, rewrite the text. A word that narrows a fact is part of that fact: shortening 「部署の勤怠表を毎週更新」 to 「勤怠表を更新」, or "the clinic's weekly export" to "the export", drops two facts, not two words. Tighten around such words, never by deleting them.

${REWRITE_RULES}

In outcome 1 the ${FACT_NEEDED_SENTINEL} line is the whole output; the rules above govern the rewrite of outcome 2 and do not apply to it.

Input text:
{{text}}`;

export type RewritePromptVars =
  /** beautify carries no instruction — passing one is a type error. */
  | { kind: "beautify"; text: string; fieldContext: string }
  | { kind: "instructed"; text: string; instruction: string; fieldContext: string };

/** Rewrite a profile field without adding facts (beautify / instructed). */
export function rewritePrompt(vars: RewritePromptVars): string {
  if (vars.kind === "beautify") {
    return renderPrompt(BEAUTIFY, { text: vars.text, fieldContext: vars.fieldContext });
  }
  return renderPrompt(INSTRUCTED, {
    text: vars.text,
    instruction: vars.instruction,
    fieldContext: vars.fieldContext,
  });
}
