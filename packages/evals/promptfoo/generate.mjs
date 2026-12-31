// Promptfoo's generation provider (ADR-0019): it calls the model the way the
// product's own call site does. A lane whose name is registered in
// STRUCTURED_OUTPUT_SEAMS answers through `generateObject` with the very schema
// the product sends; every other lane answers through `generateText`. Neither
// call sets a temperature or an output ceiling, because no product call site
// does. Build the workspace first: `pnpm build`.
import {
  llmFailureReason,
  modelFor,
  modelIdFor,
  providerFailureWord,
  STRUCTURED_OUTPUT_SEAMS,
} from "@matchwire/agent";
import { generateObject, generateText, NoObjectGeneratedError } from "ai";

const schemas = new Map(STRUCTURED_OUTPUT_SEAMS.map((seam) => [seam.name, seam.schema]));

/** The schema the product hands to `generateObject` for this lane, or undefined for a text lane. */
export function schemaForLane(task) {
  return schemas.get(task);
}

/** Promptfoo hands a message list over as JSON text; the import call sites send it as system + prompt. */
function callInput(prompt) {
  let messages;
  try {
    messages = JSON.parse(prompt);
  } catch {
    return { prompt };
  }
  if (!Array.isArray(messages)) return { prompt };
  const [system, user] = messages;
  if (messages.length !== 2 || system?.role !== "system" || user?.role !== "user") {
    return { prompt };
  }
  return { system: system.content, prompt: user.content };
}

function tokenUsage(usage) {
  return {
    prompt: usage?.inputTokens ?? 0,
    completion: usage?.outputTokens ?? 0,
    total: usage?.totalTokens ?? 0,
    numRequests: 1,
  };
}

export default class ProductCallProvider {
  id() {
    return `matchwire:${modelIdFor("fast")}`;
  }

  async callApi(prompt, context) {
    const model = modelFor("fast");
    const schema = schemaForLane(context.vars.task);
    try {
      if (schema === undefined) {
        const { text, usage } = await generateText({ model, ...callInput(prompt) });
        return { output: text, tokenUsage: tokenUsage(usage) };
      }
      const { object, usage } = await generateObject({ model, schema, prompt });
      return { output: JSON.stringify(object), tokenUsage: tokenUsage(usage) };
    } catch (error) {
      // One word of a closed vocabulary, never the provider's wording (ADR-0019).
      const word = providerFailureWord(error) ?? llmFailureReason(error);
      return {
        error: `generation failed (${word})`,
        // An answer the schema refused was still paid for.
        ...(NoObjectGeneratedError.isInstance(error) && { tokenUsage: tokenUsage(error.usage) }),
      };
    }
  }
}
