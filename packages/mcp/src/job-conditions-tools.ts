import { buildClassifyJobConditionInput, classifyJobConditionOutcome } from "@matchwire/agent";
import {
  addJobConditions,
  deleteJobConditionRow,
  JobConditionsRefusedError,
  listJobConditionRows,
  setJobConditionRowEnabled,
  spendLlmAttempt,
} from "@matchwire/db";
import { telemetrySettings } from "@matchwire/observability";
import {
  jobConditionClassificationSchema,
  STRING_SHORT_MAX_LENGTH,
  writtenBy,
} from "@matchwire/schema";
import { z } from "zod";
import { employerViewer } from "./employer-viewer";
import { noSuchJobRefusal, staffJobViewer } from "./job-posting-tools";
import { defineTool, NO_SUBJECT, ToolRefusedError } from "./tool";

/**
 * Job-conditions MCP tools (ADR-0167): the hiring team's OWN conditions for ONE job, over the
 * SAME seams as the job details section — the one `@matchwire/db` choke module (`job-conditions.ts`) and the one save-time compile seam (`classifyJobCondition`), so the two writers cannot drift.
 * The employer-side mirror of `private-conditions-tools.ts`, verb for verb.
 *
 * The wire carries EXACTLY what the staff's own screen shows: the original text, the classification,
 * and the switch state. The compiled rule structure is deliberately NOT in any
 * output schema (ADR-0093 non-disclosure of internals — `private-condition-invisibility.test.ts` sweeps
 * every product tool for the internal property names, this file's four included). The rows are the
 * organization's own screening input: they live outside `jobs.posting`, reach no candidate-facing
 * projection, and no candidate is ever told they exist (product canon §6).
 *
 * Visibility is the choke's, not a second query: every verb composes the ONE staff visibility predicate
 * (`jobStaffVisibilitySql`, ADR-0149) with the organization axis and refuses an invisible job —
 * nonexistent, another organization's, assignee-only for a non-assignee — as ONE `job_not_found`, which
 * this file renders with the byte-identical message and envelope `get_job_posting` uses. Unlike the
 * brief tools, no `requireVisibleJobPosting` runs first: the choke throws a typed refusal (its `null`
 * is never ambiguous), so a second visibility read would only double the query. A draft (unpublished)
 * job is readable and writable like its posting fields.
 */

const CLASSIFICATION_SENTENCE =
  "Only auto rules can be enabled and compared mechanically to registered preferences. " +
  "Unsupported, subjective or ambiguous conditions stay as text. No compiled rules are " +
  "returned. Protected attributes and proxies are refused. Describe aptitude, experience " +
  "and working conditions instead. Candidates never see these conditions.";

const conditionRowOutput = z.strictObject({
  conditionId: z
    .uuid()
    .describe("Condition ID for deleting the condition or switching an automatic rule."),
  text: writtenBy("company", z.string().max(STRING_SHORT_MAX_LENGTH)).describe(
    "The condition exactly as the hiring team wrote it.",
  ),
  // The candidate side's vocabulary by identity (the schema pins it), so the wire enum lists
  // "protected" too — a value this side never stores: the choke refuses a protected save and a
  // protected restore alike, so no row of that classification exists to be listed.
  classification: jobConditionClassificationSchema.describe(
    "Classification when the condition was saved. A protected condition is rejected.",
  ),
  enabled: z
    .boolean()
    .describe("Whether an automatic rule runs. False pauses it without deleting it."),
});

/**
 * Map the choke's typed refusals onto the stable tool-error surface. `job_not_found` is rendered with
 * the posting read path's message and display so every job-keyed refusal on the employer surface is
 * byte-identical (no existence oracle); `row_not_found` is a `not_found` on the condition; every other
 * reason passes through as `refused` with the choke's own text, and a lexicon refusal carries its hits
 * (the author is the recipient — the flagged expressions are their own words).
 */
function refuseFrom(error: unknown): never {
  if (error instanceof JobConditionsRefusedError) {
    if (error.reason === "job_not_found") throw noSuchJobRefusal();
    if (error.reason === "row_not_found") {
      throw new ToolRefusedError(
        error.message,
        { code: "not_found" },
        { key: "not_found", values: { resource: "condition" } },
      );
    }
    throw new ToolRefusedError(error.message, {
      code: "refused",
      reason: error.reason,
      // The same `details.violations` list the brief's lint emits (`tool-text.ts` renders it into the
      // human-facing prose), minus the field axis a row list does not have; the classifier's own
      // `protected` answer carries no list, and the catalog then drops the list clause.
      ...(error.hits.length > 0 && {
        details: {
          violations: error.hits.map(({ entryId, category, expression }) => ({
            entryId,
            category,
            expression,
          })),
        },
      }),
    });
  }
  throw error;
}

export const getJobConditionsTool = defineTool({
  kind: "read",
  name: "get_job_conditions",
  scope: "posting",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Get a job's conditions",
  description:
    "Read a job's private conditions in display order with text, classification and rule " +
    "status. They affect matching only. " +
    CLASSIFICATION_SENTENCE,
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    jobId: z.uuid().describe("Job ID from list_job_pipelines pipelines[].jobId."),
  },
  outputSchema: {
    conditions: z.array(conditionRowOutput).describe("Conditions in display order."),
  },
  async handler({ jobId }, ctx) {
    try {
      const rows = await listJobConditionRows(
        ctx.db,
        employerViewer(ctx.viewer),
        staffJobViewer(ctx),
        jobId,
      );
      return {
        conditions: rows.map((row) => ({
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

export const addJobConditionsTool = defineTool({
  kind: "write",
  name: "add_job_conditions",
  scope: "posting",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Add conditions to a job",
  description:
    "Add hiring conditions to a job, one sentence per condition. Split at Japanese full stops or " +
    "newlines. Limit each job to 20 conditions and each sentence to 256 characters. A protected " +
    "criterion prevents the whole save. On classification_failed retry, then rephrase. " +
    CLASSIFICATION_SENTENCE,
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: {
    jobId: z.uuid().describe("Job ID from list_job_pipelines pipelines[].jobId."),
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
  async handler({ jobId, input }, ctx) {
    try {
      const rows = await addJobConditions(
        ctx.db,
        employerViewer(ctx.viewer),
        staffJobViewer(ctx),
        jobId,
        input,
        {
          classify: async (text) => {
            // One attempt per sentence on the daily LLM spend ledger (ADR-0199), the
            // web section's row — the agent's press counts like the staff member's own.
            const outcome = await spendLlmAttempt(
              ctx.db,
              { lane: "condition_compile", now: new Date() },
              () =>
                classifyJobConditionOutcome(buildClassifyJobConditionInput(text), {
                  telemetry: telemetrySettings("classify-job-condition"),
                }),
            );
            if (outcome.kind === "classified") return outcome.value;
            // This package carries no Sentry dependency (only the apps init it), so the reason lands in
            // the structured log the host process collects. The alert on the non-transient band is
            // raised by the web tier, which shares this seam and this provider.
            console.warn("job_condition_classification_unavailable", { reason: outcome.reason });
            return null;
          },
        },
      );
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

export const deleteJobConditionTool = defineTool({
  kind: "write",
  name: "delete_job_condition",
  scope: "posting",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Delete a job condition",
  description:
    "Delete a job condition by ID from get_job_conditions. It disappears immediately. Adding the same sentence again classifies it anew.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: {
    jobId: z.uuid().describe("Job ID from list_job_pipelines pipelines[].jobId."),
    conditionId: z
      .uuid()
      .describe("Condition ID from get_job_conditions conditions[].conditionId."),
  },
  outputSchema: {
    conditionId: z.uuid().describe("ID of the deleted condition."),
  },
  async handler({ jobId, conditionId }, ctx) {
    try {
      // The choke returns the restore snapshot for the web undo toast; this wire deliberately drops it
      // (the rule and tags never leave the server on this surface, and there is no restore verb here).
      await deleteJobConditionRow(
        ctx.db,
        employerViewer(ctx.viewer),
        staffJobViewer(ctx),
        jobId,
        conditionId,
      );
      return { conditionId };
    } catch (error) {
      refuseFrom(error);
    }
  },
});

export const setJobConditionEnabledTool = defineTool({
  kind: "write",
  name: "set_job_condition_enabled",
  scope: "posting",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Switch a job condition's rule",
  description:
    "Pause an automatic rule on a job with false or resume it with true. A paused rule " +
    "stays saved and does not run. Only auto conditions can be switched.",
  annotations: {
    readOnlyHint: false,
    // UPDATEs an existing row (`enabled` flipped in place); `false` is
    // reserved for purely additive writes, so a state flip declares `true`.
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    jobId: z.uuid().describe("Job ID from list_job_pipelines pipelines[].jobId."),
    conditionId: z
      .uuid()
      .describe(
        "Condition ID from get_job_conditions conditions[].conditionId. Only automatic rules can be switched.",
      ),
    enabled: z.boolean().describe("The switch state to set."),
  },
  outputSchema: {
    conditionId: z.uuid().describe("ID of the condition whose rule changed."),
    enabled: z.boolean().describe("The stored switch state after the call."),
  },
  async handler({ jobId, conditionId, enabled }, ctx) {
    try {
      const row = await setJobConditionRowEnabled(
        ctx.db,
        employerViewer(ctx.viewer),
        staffJobViewer(ctx),
        jobId,
        conditionId,
        enabled,
      );
      return { conditionId, enabled: row.enabled };
    } catch (error) {
      refuseFrom(error);
    }
  },
});
