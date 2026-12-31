import { classifyPrivateConditionPrompt } from "@matchwire/prompts";
import {
  type JobBriefProhibitedCategory,
  JOB_BRIEF_PROHIBITED_CATEGORIES,
  type PrivateConditionCompileResult,
  privateConditionCompileResultSchema,
  STRING_SHORT_MAX_LENGTH,
} from "@matchwire/schema";
import { generateObject, zodSchema } from "ai";
import { type LlmFailureReason, llmFailureReason } from "./llm-failure";
import { modelFor } from "./model";

/**
 * The caller must reject the save if classification fails. A private condition can act on
 * a candidate's behalf, so every stored automatic condition needs a validated rule
 * (ADR-0167).
 */

/** Synchronous save-path call — the person is waiting; rows cap the per-save call count. */
export const CLASSIFY_PRIVATE_CONDITION_TIMEOUT_MS = 8_000;

/**
 * The ADR-0146 category canon rendered for the prompt — an exhaustive `Record` so adding a category to
 * `JOB_BRIEF_PROHIBITED_CATEGORIES` is a compile error here until the phrase exists.
 */
const PROTECTED_CATEGORY_PHRASES: Record<JobBriefProhibitedCategory, string> = {
  age: "age",
  gender: "gender",
  nationality_ethnicity: "nationality or ethnicity",
  religion: "religion",
  disability: "disability",
  illness: "illness or medical history",
  family_marital: "family or marital status",
  pregnancy: "pregnancy or childbirth",
  union: "union membership",
  political: "political views",
  origin: "birthplace or origin",
};

/** The rendered category list the prompt receives — exported so tests pin canon coverage. */
export const PROTECTED_CATEGORIES_SENTENCE = JOB_BRIEF_PROHIBITED_CATEGORIES.map(
  (category) => PROTECTED_CATEGORY_PHRASES[category],
).join(", ");

/** The typed projection the seam reads — nothing else. */
export interface ClassifyPrivateConditionInput {
  /** The condition sentence, truncated to the row-text ceiling. */
  text: string;
}

export type ClassifyPrivateConditionFn = (
  input: ClassifyPrivateConditionInput,
) => Promise<PrivateConditionCompileResult>;

/** Injectable seams for `vi.mock`-free testing. */
export interface ClassifyPrivateConditionDeps {
  /** LLM seam (defaults to `modelFor("fast")` + `generateObject`). */
  classify?: ClassifyPrivateConditionFn;
  /** `experimental_telemetry` passthrough for the default classify (ADR-0020). */
  telemetry?: {
    isEnabled: boolean;
    functionId?: string;
    metadata?: Record<string, string | number | boolean>;
  };
  /** Default-classify timeout; defaults to {@link CLASSIFY_PRIVATE_CONDITION_TIMEOUT_MS}. */
  timeoutMs?: number;
}

/** Assemble the bounded seam input. */
export function buildClassifyPrivateConditionInput(text: string): ClassifyPrivateConditionInput {
  return {
    text: text.length > STRING_SHORT_MAX_LENGTH ? text.slice(0, STRING_SHORT_MAX_LENGTH) : text,
  };
}

/**
 * The compile-result schema as the PROVIDER sees it. Anthropic compiles a strict decoding grammar from the
 * request's JSON Schema and rejects an oversized one outright (400 `The compiled grammar is too large`) —
 * which failed EVERY save, since `conditionRulePredicateSchema` (a five-arm union) is reused four times
 * across the rule union and the default conversion inlines all four copies. `useReferences` emits each
 * reused subschema once under `definitions` and `$ref`s it — the same accepted language (16.2KB → 6.6KB),
 * and a grammar that compiles.
 *
 * Validation is unchanged — the accepted values are identical, and `classifyPrivateCondition` still parses
 * the result through `privateConditionCompileResultSchema` as the closed-vocabulary gate.
 *
 * Exported so the size guard pins the object actually shipped, not a rebuilt copy of it: every test in this
 * lane injects the classify seam, so nothing else would notice the request growing back over the budget.
 */
export const COMPILE_RESULT_SCHEMA = zodSchema(privateConditionCompileResultSchema, {
  useReferences: true,
});

/**
 * Request-schema ceiling, in serialized bytes. Anthropic publishes no numeric limit, so this is an
 * empirical line: the inlined conversion (~16.2KB) is rejected and the referenced one (~6.6KB) compiles.
 * It sits just above today's size to fail on the next structural growth rather than after the next deploy.
 */
export const COMPILE_RESULT_SCHEMA_MAX_BYTES = 9_000;

const defaultClassify =
  (deps: ClassifyPrivateConditionDeps): ClassifyPrivateConditionFn =>
  async (input) => {
    const { object } = await generateObject({
      model: modelFor("fast"),
      schema: COMPILE_RESULT_SCHEMA,
      abortSignal: AbortSignal.timeout(deps.timeoutMs ?? CLASSIFY_PRIVATE_CONDITION_TIMEOUT_MS),
      prompt: classifyPrivateConditionPrompt({
        conditionText: input.text,
        protectedCategories: PROTECTED_CATEGORIES_SENTENCE,
      }),
      ...(deps.telemetry !== undefined && { experimental_telemetry: deps.telemetry }),
    });
    return object;
  };

/** A compiled condition, or the typed reason no row may exist for it. */
export type ClassifyPrivateConditionOutcome =
  | { kind: "classified"; value: PrivateConditionCompileResult }
  | { kind: "unavailable"; reason: LlmFailureReason };

/**
 * Compile one condition into the closed vocabulary, or answer WHY it could not be.
 *
 * The reason exists because refusing every save with the same silence is indistinguishable from an outage.
 * The grammar rejection above failed 100% of saves in every environment and looked exactly like one
 * unlucky timeout, behind "please try again in a moment" copy — nothing logged, nothing alerted. Reporting
 * tiers read this outcome and alert only on the non-transient band (`isNonTransientLlmFailure`).
 *
 * The Zod parse is the closed-vocabulary gate for the default seam and injected seams alike; anything it
 * rejects is `invalid_model_output`, never a coerced row.
 */
export async function classifyPrivateConditionOutcome(
  input: ClassifyPrivateConditionInput,
  deps: ClassifyPrivateConditionDeps = {},
): Promise<ClassifyPrivateConditionOutcome> {
  let compiled: unknown;
  try {
    const classify = deps.classify ?? defaultClassify(deps);
    compiled = await classify(input);
  } catch (error) {
    return { kind: "unavailable", reason: llmFailureReason(error) };
  }
  const parsed = privateConditionCompileResultSchema.safeParse(compiled);
  return parsed.success
    ? { kind: "classified", value: parsed.data }
    : { kind: "unavailable", reason: "invalid_model_output" };
}

/**
 * Compile one condition, or `null` on any failure — the DB choke's seam contract
 * (`ClassifyConditionSeam`). A failed compile refuses the save upstream: no row, no residue, no guessed
 * classification. Callers that can report a failure use {@link classifyPrivateConditionOutcome} instead
 * and keep the reason.
 */
export async function classifyPrivateCondition(
  input: ClassifyPrivateConditionInput,
  deps: ClassifyPrivateConditionDeps = {},
): Promise<PrivateConditionCompileResult | null> {
  const outcome = await classifyPrivateConditionOutcome(input, deps);
  return outcome.kind === "classified" ? outcome.value : null;
}
