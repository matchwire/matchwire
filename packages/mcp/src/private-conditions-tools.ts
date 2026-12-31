import {
  buildClassifyPrivateConditionInput,
  classifyPrivateConditionOutcome,
} from "@matchwire/agent";
import {
  addPrivateConditions,
  deletePrivateConditionRow,
  listPrivateConditionRows,
  PrivateConditionsRefusedError,
  setPrivateConditionRowEnabled,
  spendLlmAttempt,
} from "@matchwire/db";
import { telemetrySettings } from "@matchwire/observability";
import {
  PRIVATE_CONDITION_CLASSIFICATIONS,
  STRING_SHORT_MAX_LENGTH,
  writtenBy,
} from "@matchwire/schema";
import { z } from "zod";
import { requireKnownPerson } from "./profile-tools";
import { CONNECTED_PERSON_ID, defineTool, ToolRefusedError } from "./tool";

/**
 * Use the same classification and storage as the candidate's settings (ADR-0167). Bind every
 * operation to that person. Return only the original text, classification and switch
 * state to avoid disclosing compiled rules, tags or counts (ADR-0093).
 */

/** Stable refusal for a person the caller cannot see — the profile-tools text. */
const NO_SUCH_PERSON_MESSAGE = "no such person in this organization";

const CLASSIFICATION_SENTENCE =
  "Each condition is classified when saved: " +
  `"auto" (a rule used for matching, with an enabled switch), ` +
  'or one of "protected" / "unsupported" / "subjective" / "ambiguous" (kept as written but not automated). ' +
  "The rule itself is private.";

const conditionRowOutput = z.strictObject({
  conditionId: z
    .uuid()
    .describe("Condition ID for deletion or, for automatic rules, switching on or off."),
  text: writtenBy("candidate", z.string().max(STRING_SHORT_MAX_LENGTH)).describe(
    "The condition exactly as the person wrote it.",
  ),
  classification: z
    .enum(PRIVATE_CONDITION_CLASSIFICATIONS)
    .describe("The save-time classification (closed vocabulary)."),
  enabled: z
    .boolean()
    .describe("Whether an automatic rule runs. False pauses it without deleting it."),
});

/** Map the choke's typed refusals onto the stable tool-error surface. */
function refuseFrom(error: unknown): never {
  if (error instanceof PrivateConditionsRefusedError) {
    if (error.reason === "person_not_found") {
      throw new ToolRefusedError(
        NO_SUCH_PERSON_MESSAGE,
        { code: "not_found" },
        { key: "not_found", values: { resource: "person" } },
      );
    }
    if (error.reason === "row_not_found") {
      throw new ToolRefusedError(
        error.message,
        { code: "not_found" },
        { key: "not_found", values: { resource: "condition" } },
      );
    }
    throw new ToolRefusedError(error.message, { code: "refused", reason: error.reason });
  }
  throw error;
}

export const getPrivateConditionsTool = defineTool({
  kind: "read",
  name: "get_private_conditions",
  scope: "profile",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "Get private conditions",
  description:
    "Private conditions in display order, with the same three details " +
    "their own settings page shows: text, classification, and the rule switch. " +
    CLASSIFICATION_SENTENCE +
    " These conditions affect only matching: they widen the person's matches, drop a pair " +
    "both ways, and decline nothing for them; " +
    "no company ever sees them, their existence, or anything derived from them.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
  },
  outputSchema: {
    conditions: z.array(conditionRowOutput).describe("Conditions in display order."),
  },
  async handler({ personId }, ctx) {
    const rows = await listPrivateConditionRows(ctx.db, personId);
    return {
      conditions: rows.map((row) => ({
        conditionId: row.id,
        text: row.text,
        classification: row.classification,
        enabled: row.enabled,
      })),
    };
  },
});

export const addPrivateConditionsTool = defineTool({
  kind: "write",
  name: "add_private_conditions",
  scope: "profile",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "Add private conditions",
  description:
    "Add private conditions from text, split on Japanese full stops and line breaks. Keep up " +
    "to 20 conditions of 256 characters each. If any sentence cannot be classified, nothing is " +
    "saved and retrying is safe. " +
    CLASSIFICATION_SENTENCE,
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
    // Deliberately NOT the per-row text schema: the INPUT may carry several sentences (the per-sentence
    // 256 ceiling is the choke's), so only the whole-input transport ceiling lives here.
    input: z
      .string()
      .trim()
      .min(1)
      .max(2_000)
      .describe(
        "Condition text. A Japanese full stop or a newline separates conditions. Limit each to 256 characters and all together to 2,000 characters.",
      ),
  },
  outputSchema: {
    added: z.array(conditionRowOutput).describe("New conditions in display order."),
  },
  async handler({ personId, input }, ctx) {
    await requireKnownPerson(ctx, personId);
    try {
      const rows = await addPrivateConditions(ctx.db, personId, input, {
        classify: async (text) => {
          // One attempt per sentence on the daily LLM spend ledger (ADR-0199), the
          // web section's row — the agent's press counts like the person's own.
          const outcome = await spendLlmAttempt(
            ctx.db,
            { lane: "condition_compile", now: new Date() },
            () =>
              classifyPrivateConditionOutcome(buildClassifyPrivateConditionInput(text), {
                telemetry: telemetrySettings("classify-private-condition"),
              }),
          );
          if (outcome.kind === "classified") return outcome.value;
          // This package carries no Sentry dependency (only the apps init it), so the reason lands in
          // the structured log the host process collects. The alert on the non-transient band is raised
          // by the web tier, which shares this seam and this provider.
          console.warn("private_condition_classification_unavailable", { reason: outcome.reason });
          return null;
        },
      });
      return {
        added: rows.map((row) => ({
          conditionId: row.id,
          text: row.text,
          classification: row.classification,
          enabled: row.enabled,
        })),
      };
    } catch (error) {
      refuseFrom(error);
    }
  },
});

export const deletePrivateConditionTool = defineTool({
  kind: "write",
  name: "delete_private_condition",
  scope: "profile",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "Delete a private condition",
  description:
    "Delete a private condition by ID from get_private_conditions. It disappears immediately. Saving the same text later classifies it again.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
    conditionId: z
      .uuid()
      .describe("Condition ID from get_private_conditions conditions[].conditionId."),
  },
  outputSchema: {
    conditionId: z.uuid().describe("ID of the deleted condition."),
  },
  async handler({ personId, conditionId }, ctx) {
    await requireKnownPerson(ctx, personId);
    try {
      // The choke returns the restore snapshot for the web undo toast; this wire deliberately drops it
      // (the rule and tags never leave the server on this surface).
      await deletePrivateConditionRow(ctx.db, personId, conditionId);
      return { conditionId };
    } catch (error) {
      refuseFrom(error);
    }
  },
});

export const setPrivateConditionEnabledTool = defineTool({
  kind: "write",
  name: "set_private_condition_enabled",
  scope: "profile",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "Switch a private condition's rule",
  description:
    "Pause an automatic rule with false or resume it with true. A paused rule is kept but does not run. Only auto conditions can be changed.",
  annotations: {
    readOnlyHint: false,
    // UPDATEs an existing row (`enabled` flipped in place); `false` is
    // reserved for purely additive writes, so a state flip declares `true`.
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
    conditionId: z
      .uuid()
      .describe(
        "Condition ID from get_private_conditions conditions[].conditionId. Only automatic rules can be switched.",
      ),
    enabled: z.boolean().describe("The switch state to set."),
  },
  outputSchema: {
    conditionId: z.uuid().describe("ID of the condition whose rule changed."),
    enabled: z.boolean().describe("The stored switch state after the call."),
  },
  async handler({ personId, conditionId, enabled }, ctx) {
    await requireKnownPerson(ctx, personId);
    try {
      const row = await setPrivateConditionRowEnabled(ctx.db, personId, conditionId, enabled);
      return { conditionId, enabled: row.enabled };
    } catch (error) {
      refuseFrom(error);
    }
  },
});
