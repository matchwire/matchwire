import {
  buildClassifyPrivateConditionInput,
  classifyPrivateConditionOutcome,
  isNonTransientLlmFailure,
  type LlmFailureReason,
} from "@matchwire/agent";
import {
  addPrivateConditions,
  deletePrivateConditionRow,
  getDb,
  listPrivateConditionRows,
  type LlmSpendSeam,
  llmSpendSeam,
  type PrivateConditionSnapshot,
  PrivateConditionsRefusedError,
  restorePrivateConditionRow,
  setPrivateConditionRowEnabled,
} from "@matchwire/db";
import { telemetrySettings } from "@matchwire/observability";
import {
  type PrivateConditionClassification,
  privateConditionCompileResultSchema,
  privateConditionTextSchema,
} from "@matchwire/schema";
import * as Sentry from "@sentry/react-router";
import { z } from "zod";

/**
 * Server-side private-conditions access for the candidate realm (ADR-0167/ADR-0093 assumption 8).
 * The person is always the SESSION person, resolved server-side by the route action, never a form value.
 * Everything read here renders on candidate surfaces only; no employer loader imports this module.
 *
 * The add path runs the compile lane synchronously (`classifyPrivateCondition`, `modelFor("fast")`): a row
 * exists only classified, and a failed classification refuses the save (typed 400) — never a stored guess.
 * Every sentence's classification is one attempt on the daily LLM spend ledger (ADR-0199), classified or not.
 */

/** What the settings surface sees — original text, classification, switch state. NEVER the rule. */
export interface PrivateConditionRowView {
  id: string;
  text: string;
  classification: PrivateConditionClassification;
  enabled: boolean;
}

/** The session person's condition rows in display order, projected to the UI's three facts. */
export async function loadPrivateConditionRows(
  personId: string,
): Promise<PrivateConditionRowView[]> {
  const rows = await listPrivateConditionRows(getDb(), personId);
  return rows.map((row) => ({
    id: row.id,
    text: row.text,
    classification: row.classification,
    enabled: row.enabled,
  }));
}

export type PrivateConditionActionResult<T> = T | { refused: string };

const refusalOf = (error: unknown): { refused: string } => {
  if (error instanceof PrivateConditionsRefusedError) return { refused: error.reason };
  throw error;
};

/**
 * Report one failed compile.
 *
 * The refusal the person sees ("try again in a moment") is honest for the transient band and a lie for
 * the rest: a provider rejection fails 100% of saves in every environment until code or configuration
 * changes — which is exactly how the grammar rejection stayed invisible. That band is an
 * engineering alert. Transient provider failures stay out of Sentry and live in the gen-ai trace
 * (ADR-0020), the same split the search-interpretation seam draws.
 */
const reportClassifyFailure = (reason: LlmFailureReason): void => {
  if (isNonTransientLlmFailure(reason)) {
    Sentry.captureMessage("private condition classification permanently unavailable", {
      level: "error",
      tags: { classify_private_condition_reason: reason },
      contexts: { classify_private_condition: { reason } },
    });
  }
  console.warn("private_condition_classification_unavailable", { reason });
};

/** Injectable seam of {@link addConditionsForPerson} — tests inject the ledger. */
export interface AddConditionsDeps {
  /** The spend ledger's seam; defaults to the ledger over `getDb()`. */
  spend?: LlmSpendSeam;
}

/** Add conditions from one raw input — the compile lane end to end. */
export async function addConditionsForPerson(
  personId: string,
  input: string,
  deps: AddConditionsDeps = {},
): Promise<PrivateConditionActionResult<{ ok: true }>> {
  const spend = deps.spend ?? llmSpendSeam(getDb());
  try {
    await addPrivateConditions(getDb(), personId, input, {
      classify: async (text) => {
        const outcome = await spend("condition_compile", () =>
          classifyPrivateConditionOutcome(buildClassifyPrivateConditionInput(text), {
            telemetry: telemetrySettings("classify-private-condition"),
          }),
        );
        if (outcome.kind === "classified") return outcome.value;
        reportClassifyFailure(outcome.reason);
        // The choke's seam contract is nullable; the reason has already been reported here, the one
        // layer that both knows it and can reach Sentry.
        return null;
      },
    });
    return { ok: true };
  } catch (error) {
    return refusalOf(error);
  }
}

/**
 * The delete-undo round-trip snapshot, exactly the profile entry-deletion mechanism: the classified
 * snapshot travels with the undo submit and restores byte-identical with NO re-classification. It is
 * transport plumbing for the person's own row — the UI renders none of it (the rule stays
 * undisclosed on every surface).
 */
const privateConditionSnapshotSchema = z
  .object({
    text: privateConditionTextSchema,
    position: z.number().int().nonnegative(),
    enabled: z.boolean(),
    classification: privateConditionCompileResultSchema.shape.classification,
    rule: privateConditionCompileResultSchema.shape.rule,
  })
  .refine((snapshot) => (snapshot.classification === "auto") === (snapshot.rule !== null), {
    message: "auto carries exactly one rule",
  });

/** Delete one row, returning the restore snapshot for the undo toast. */
export async function deleteConditionForPerson(
  personId: string,
  rowId: string,
): Promise<PrivateConditionActionResult<{ ok: true; snapshot: PrivateConditionSnapshot }>> {
  try {
    const snapshot = await deletePrivateConditionRow(getDb(), personId, rowId);
    return { ok: true, snapshot };
  } catch (error) {
    return refusalOf(error);
  }
}

/** Restore a deleted row from its snapshot — undo, no LLM. */
export async function restoreConditionForPerson(
  personId: string,
  snapshotJson: string,
): Promise<PrivateConditionActionResult<{ ok: true }>> {
  let parsed: z.infer<typeof privateConditionSnapshotSchema>;
  try {
    parsed = privateConditionSnapshotSchema.parse(JSON.parse(snapshotJson));
  } catch {
    return { refused: "invalid_snapshot" };
  }
  try {
    await restorePrivateConditionRow(getDb(), personId, parsed);
    return { ok: true };
  } catch (error) {
    return refusalOf(error);
  }
}

/** Flip one auto row's switch. */
export async function toggleConditionForPerson(
  personId: string,
  rowId: string,
  enabled: boolean,
): Promise<PrivateConditionActionResult<{ ok: true; enabled: boolean }>> {
  try {
    const row = await setPrivateConditionRowEnabled(getDb(), personId, rowId, enabled);
    return { ok: true, enabled: row.enabled };
  } catch (error) {
    return refusalOf(error);
  }
}
