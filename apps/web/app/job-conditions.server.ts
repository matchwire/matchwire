import { createHmac, timingSafeEqual } from "node:crypto";
import {
  buildClassifyJobConditionInput,
  classifyJobConditionOutcome,
  isNonTransientLlmFailure,
  type LlmFailureReason,
} from "@matchwire/agent";
import {
  addJobConditions,
  deleteJobConditionRow,
  getDb,
  getOccupationNames,
  type JobConditionSnapshot,
  type JobConditionsRefusalReason,
  JobConditionsRefusedError,
  listJobConditionRows,
  type LlmSpendSeam,
  llmSpendSeam,
  restoreJobConditionRow,
  setJobConditionRowEnabled,
} from "@matchwire/db";
import { telemetrySettings } from "@matchwire/observability";
import {
  type CandidateProfile,
  type DisclosureContext,
  type JobConditionClassification,
  jobConditionCompileResultSchema,
  jobConditionTextSchema,
  type OccupationDisplayNames,
  type ProhibitedTextHit,
} from "@matchwire/schema";
import * as Sentry from "@sentry/react-router";
import { z } from "zod";
import { resolveStaffAuthSecret } from "./auth/staff.server";
import {
  type JobConditionRowView as JobConditionComparisonRow,
  jobConditionRowViews,
} from "./lib/job-condition-rows";

/**
 * Server-side job-conditions access for the employer realm — the mirror of `private-conditions.server.ts`,
 * verb for verb, over the job-conditions choke (`@matchwire/db` `job-conditions.ts`) that the
 * employer's agent already writes through over MCP: the screen and the tools share one choke, so
 * their reach is the same. The viewer is always the SESSION staff member and the job id the route param,
 * both gated by the route's `loadJobPosting` read before any verb here runs (ADR-0149) — nothing here is a
 * form value. Everything read here renders on staff surfaces only; no candidate loader imports this module.
 *
 * The add path runs the compile lane synchronously (`classifyJobCondition`, `modelFor("fast")`): a row
 * exists only classified, and a failed classification refuses the save (typed 400) — never a stored guess.
 * Every sentence's classification is one attempt on the daily LLM spend ledger (ADR-0199), classified or not.
 *
 * The one asymmetry with the candidate side is the undo snapshot's signature (`signSnapshot` /
 * `verifySnapshot`): the choke's `restoreJobConditionRow` re-runs the deterministic lexicon over a restore
 * snapshot but not the classifier, so a paraphrase only the classifier would call `protected` could ride a
 * forged snapshot. This module closes that door at the web trust boundary — a snapshot restores only when it
 * carries the HMAC this module minted for THIS organization and THIS job. The candidate side has no such
 * residue (a person's own words about their own attributes are stored as `protected`).
 */

/** What the settings surface sees — original text, classification, switch state. NEVER the rule. */
export interface JobConditionRowView {
  id: string;
  text: string;
  classification: JobConditionClassification;
  enabled: boolean;
}

const staffViewer = (personId: string) => ({ side: "staff" as const, personId });

/** The job's condition rows in display order, projected to the UI's three facts. */
export async function loadJobConditionRows(
  context: DisclosureContext,
  viewerPersonId: string,
  jobId: string,
): Promise<JobConditionRowView[]> {
  const rows = await listJobConditionRows(getDb(), context, staffViewer(viewerPersonId), jobId);
  return rows.map((row) => ({
    id: row.id,
    text: row.text,
    classification: row.classification,
    enabled: row.enabled,
  }));
}

/**
 * The comparison surfaces' read: the same viewer-gated rows, projected against ONE candidate's
 * profile to `{id, text, state}` — original text plus the engine's three-valued reading per live `auto`
 * row (`jobConditionRowViews`). The profile stays server-side; only the words travel. An invisible job
 * (`job_not_found`) is `null` — the surface draws nothing — and every other failure propagates: a
 * refusal this read cannot have (there is no write) would be a defect to see, not to swallow. The
 * occupation arm's display names are read ONCE here for the person's desired occupations
 * (`getOccupationNames`, the four columns — ADR-0237: the judge reads the row by number, never the
 * stored name); a person with no desired occupation costs no read.
 */
export async function loadJobConditionRowViews(
  context: DisclosureContext,
  viewerPersonId: string,
  jobId: string,
  profile: CandidateProfile,
): Promise<JobConditionComparisonRow[] | null> {
  let rows: Awaited<ReturnType<typeof listJobConditionRows>>;
  try {
    rows = await listJobConditionRows(getDb(), context, staffViewer(viewerPersonId), jobId);
  } catch (error) {
    if (error instanceof JobConditionsRefusedError && error.reason === "job_not_found") return null;
    throw error;
  }
  const ids = (profile.desiredOccupations ?? []).map((entry) => entry.id);
  const names =
    ids.length === 0
      ? new Map<string, OccupationDisplayNames>()
      : await getOccupationNames(getDb(), { ids, locale: "all" });
  return jobConditionRowViews(profile, rows, names);
}

/** A refusal carries the choke's reason and, for `prohibited_criteria`, the lexicon hits behind it. */
export type JobConditionRefusal = {
  refused: JobConditionsRefusalReason;
  hits: readonly ProhibitedTextHit[];
};

export type JobConditionActionResult<T> = T | JobConditionRefusal;

const refusalOf = (error: unknown): JobConditionRefusal => {
  if (error instanceof JobConditionsRefusedError) {
    return { refused: error.reason, hits: error.hits };
  }
  throw error;
};

/**
 * Report one failed compile — the candidate side's split: a non-transient band (a provider rejection
 * fails 100% of saves until code or configuration changes) is an engineering alert; transient failures
 * stay out of Sentry and live in the gen-ai trace (ADR-0020).
 */
const reportClassifyFailure = (reason: LlmFailureReason): void => {
  if (isNonTransientLlmFailure(reason)) {
    Sentry.captureMessage("job condition classification permanently unavailable", {
      level: "error",
      tags: { classify_job_condition_reason: reason },
      contexts: { classify_job_condition: { reason } },
    });
  }
  console.warn("job_condition_classification_unavailable", { reason });
};

/** Injectable seam of {@link addConditionsForJob} — tests inject the ledger. */
export interface AddJobConditionsDeps {
  /** The spend ledger's seam; defaults to the ledger over `getDb()`. */
  spend?: LlmSpendSeam;
}

/** Add conditions from one raw input — the compile lane end to end. */
export async function addConditionsForJob(
  context: DisclosureContext,
  viewerPersonId: string,
  jobId: string,
  input: string,
  deps: AddJobConditionsDeps = {},
): Promise<JobConditionActionResult<{ ok: true }>> {
  const spend = deps.spend ?? llmSpendSeam(getDb());
  try {
    await addJobConditions(getDb(), context, staffViewer(viewerPersonId), jobId, input, {
      classify: async (text) => {
        const outcome = await spend("condition_compile", () =>
          classifyJobConditionOutcome(buildClassifyJobConditionInput(text), {
            telemetry: telemetrySettings("classify-job-condition"),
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
 * The delete-undo round-trip snapshot, exactly the candidate side's mechanism: the classified snapshot
 * travels with the undo submit and restores byte-identical with NO re-classification. Transport plumbing
 * for the staff's own row — the UI renders none of it (the rule stays undisclosed on every surface).
 */
const jobConditionSnapshotSchema = z
  .object({
    text: jobConditionTextSchema,
    position: z.number().int().nonnegative(),
    enabled: z.boolean(),
    classification: jobConditionCompileResultSchema.shape.classification,
    rule: jobConditionCompileResultSchema.shape.rule,
  })
  .refine((snapshot) => (snapshot.classification === "auto") === (snapshot.rule !== null), {
    message: "auto carries exactly one rule",
  });

/**
 * One byte sequence per JSON value regardless of key order — the snapshot crosses the wire as an object
 * and comes back as the client's `JSON.stringify` of it, so the signature must not depend on the order a
 * transport happens to emit keys in.
 */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

/** The HMAC over (organization, job, canonical snapshot) under the staff realm's secret — hex digest. */
function signSnapshot(context: DisclosureContext, jobId: string, snapshot: unknown): string {
  return createHmac("sha256", resolveStaffAuthSecret(process.env))
    .update(`${context.organizationId}\n${jobId}\n${canonicalJson(snapshot)}`)
    .digest("hex");
}

/** Exactly one spelling of a digest is accepted — `Buffer.from(…, "hex")` alone forgives case and trailing junk. */
const SIGNATURE_PATTERN = /^[0-9a-f]{64}$/;

/**
 * The snapshot the client can hand back is bounded: a row's text is at most 256 characters and the
 * compiled rule a handful of predicates, so a body past this ceiling is not a snapshot this module
 * minted — refused before it is parsed or canonicalised (a deep nest would otherwise exhaust the stack).
 */
const SNAPSHOT_JSON_MAX_LENGTH = 4096;

/** Constant-time comparison against the digest this module would mint for the same material. */
function verifySnapshot(
  context: DisclosureContext,
  jobId: string,
  snapshot: unknown,
  signature: string,
): boolean {
  if (!SIGNATURE_PATTERN.test(signature)) return false;
  const expected = Buffer.from(signSnapshot(context, jobId, snapshot), "hex");
  const actual = Buffer.from(signature, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Delete one row, returning the restore snapshot and its signature for the undo toast. */
export async function deleteConditionForJob(
  context: DisclosureContext,
  viewerPersonId: string,
  jobId: string,
  rowId: string,
): Promise<
  JobConditionActionResult<{ ok: true; snapshot: JobConditionSnapshot; signature: string }>
> {
  try {
    const snapshot = await deleteJobConditionRow(
      getDb(),
      context,
      staffViewer(viewerPersonId),
      jobId,
      rowId,
    );
    return { ok: true, snapshot, signature: signSnapshot(context, jobId, snapshot) };
  } catch (error) {
    return refusalOf(error);
  }
}

/**
 * Restore a deleted row from its snapshot — undo, no LLM. The signature is checked FIRST, before the
 * shape is parsed and before the choke is touched: a snapshot this module did not sign for this
 * organization and job (a missing, truncated or altered signature, a rewritten text, a snapshot carried to
 * another job) is one `invalid_snapshot`. The choke's own lexicon pass stays behind it as the second gate.
 */
export async function restoreConditionForJob(
  context: DisclosureContext,
  viewerPersonId: string,
  jobId: string,
  snapshotJson: string,
  signature: string,
): Promise<JobConditionActionResult<{ ok: true }>> {
  if (snapshotJson.length > SNAPSHOT_JSON_MAX_LENGTH) {
    return { refused: "invalid_snapshot", hits: [] };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(snapshotJson);
  } catch {
    return { refused: "invalid_snapshot", hits: [] };
  }
  if (!verifySnapshot(context, jobId, raw, signature)) {
    return { refused: "invalid_snapshot", hits: [] };
  }
  const parsed = jobConditionSnapshotSchema.safeParse(raw);
  if (!parsed.success) return { refused: "invalid_snapshot", hits: [] };
  try {
    await restoreJobConditionRow(getDb(), context, staffViewer(viewerPersonId), jobId, parsed.data);
    return { ok: true };
  } catch (error) {
    return refusalOf(error);
  }
}

/** Flip one auto row's switch. */
export async function toggleConditionForJob(
  context: DisclosureContext,
  viewerPersonId: string,
  jobId: string,
  rowId: string,
  enabled: boolean,
): Promise<JobConditionActionResult<{ ok: true; enabled: boolean }>> {
  try {
    const row = await setJobConditionRowEnabled(
      getDb(),
      context,
      staffViewer(viewerPersonId),
      jobId,
      rowId,
      enabled,
    );
    return { ok: true, enabled: row.enabled };
  } catch (error) {
    return refusalOf(error);
  }
}
