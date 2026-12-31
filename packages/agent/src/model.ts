import { anthropic } from "@ai-sdk/anthropic";
import {
  recordProviderFailure,
  reportProviderRefusal,
} from "@matchwire/observability/provider-failure";
import {
  defaultSettingsMiddleware,
  type LanguageModel,
  type LanguageModelMiddleware,
  wrapLanguageModel,
} from "ai";
import { isNonTransientLlmFailure, llmFailureReason, providerFailureWord } from "./llm-failure";

/**
 * Logical model roles. Call sites ask for a *role*, never a concrete model id,
 * so the role→model mapping (and, in Phase 2, the gateway) changes in exactly
 * one place. See docs/decisions/0018-model-routing.md.
 *
 * - `fast`      — cheap, low-latency work: classification, extraction and generation.
 * - `reasoning` — deep reasoning work and evaluation.
 */
export type ModelRole = "fast" | "reasoning";

/** Built-in Claude model id per role, mapped to two capability tiers. */
const DEFAULT_MODEL_IDS: Record<ModelRole, string> = {
  fast: "claude-haiku-4-5-20251001",
  reasoning: "claude-opus-5",
};

/**
 * Default reasoning effort per role. `fast` stays unset — Haiku 4.5 rejects
 * the effort parameter, and the role exists for cheap shallow calls anyway.
 */
const DEFAULT_EFFORT: Partial<Record<ModelRole, "low" | "medium" | "high" | "xhigh" | "max">> = {
  reasoning: "high",
};

/**
 * Resolve the concrete model id for a role: the per-role override
 * `MW_MODEL_<ROLE>` when it is set, else the built-in default for the role.
 */
export function modelIdFor(role: ModelRole): string {
  return process.env[`MW_MODEL_${role.toUpperCase()}`] || DEFAULT_MODEL_IDS[role];
}

/** The one line a process's log carries for an attempt the provider failed. */
export const MODEL_CALL_FAILED_LOG = "model_call_failed";

/**
 * Names what the provider answered to an attempt that failed, and throws the same failure on.
 *
 * It sits where every model call passes, so the word needs no caller: one attempt that the provider
 * refused, or that never reached it, writes the word on that attempt's span and one
 * {@link MODEL_CALL_FAILED_LOG} line holding the word and the role — two closed vocabularies, nothing the
 * provider wrote. A failure with no word (a timeout, an error that is not the provider's answer) writes
 * nothing. An attempt the provider refused and no retry can help (`provider_rejected`) is also reported to
 * the process's error tracker by the same word and the role (ADR-0168) — here, so every model call is
 * covered without its caller doing anything. Whatever happens while writing, the caller receives the
 * failure the provider call threw.
 */
function providerFailureNaming(role: ModelRole): LanguageModelMiddleware {
  return {
    specificationVersion: "v3",
    wrapGenerate: async ({ doGenerate }) => {
      try {
        return await doGenerate();
      } catch (error) {
        try {
          const cause = providerFailureWord(error);
          if (cause !== undefined) {
            recordProviderFailure(cause);
            try {
              // First, so the report's event carries this line among its breadcrumbs.
              console.warn(MODEL_CALL_FAILED_LOG, { cause, role });
            } finally {
              if (isNonTransientLlmFailure(llmFailureReason(error)))
                reportProviderRefusal(cause, role);
            }
          }
        } catch {
          // The provider's failure is the one the caller is owed.
        }
        throw error;
      }
    },
  };
}

/**
 * The single seam where a logical role becomes an AI SDK model (ADR-0018).
 * Phase 1 binds every role to the Anthropic provider directly; a Phase 2 LiteLLM
 * gateway swaps only this function — point a provider at the proxy base URL and
 * every call site follows. The provider reads `ANTHROPIC_API_KEY` when called.
 *
 * Every role's model names a failed attempt's provider answer
 * ({@link providerFailureNaming}); the naming stays here when the provider
 * behind it changes.
 */
export function modelFor(role: ModelRole): LanguageModel {
  const effort = DEFAULT_EFFORT[role];
  return wrapLanguageModel({
    model: anthropic(modelIdFor(role)),
    middleware: [
      providerFailureNaming(role),
      ...(effort
        ? [defaultSettingsMiddleware({ settings: { providerOptions: { anthropic: { effort } } } })]
        : []),
    ],
  });
}
