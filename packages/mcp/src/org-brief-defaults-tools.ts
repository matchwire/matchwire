import { randomUUID } from "node:crypto";
import {
  adoptOrgBriefDefaults,
  countJobBriefsBehindOrgDefaults,
  countJobFitReadings,
  getEffectiveJobBriefRecord,
  getOrgBriefDefaults,
  getOrgBriefDefaultsAtVersion,
  JobBriefProhibitedError,
  JobBriefRefusedError,
  OrgBriefDefaultsProhibitedError,
  OrgBriefDefaultsRefusedError,
  saveJobBriefOrgOverride,
  saveOrgBriefDefaults,
} from "@matchwire/db";
import {
  composeEffectiveJobBrief,
  EMPTY_ORG_BRIEF_DEFAULTS,
  JOB_BRIEF_FIELDS,
  ORG_BRIEF_DEFAULT_ROW_TEXT_MAX,
  ORG_BRIEF_DEFAULT_ROWS_MAX,
  type OrgBriefDefaultsDoc,
  orgBriefDefaultCategorySchema,
  pruneOrgOverrides,
  resolveOrgDefaultInheritance,
  writtenBy,
} from "@matchwire/schema";
import { z } from "zod";
import { employerViewer } from "./employer-viewer";
import { NO_SUCH_JOB_MESSAGE, requireVisibleJobPosting } from "./job-posting-tools";
import { defineTool, NO_SUBJECT, ToolRefusedError } from "./tool";
import { toolErrorPayloadFromDbError } from "./tool-error";

/**
 * Keep brief defaults private to the credential's organization. Check job visibility
 * first and give one not-found response for missing, invalid, foreign or restricted
 * jobs. Staff must adopt changed defaults for each job. Editing an override alone does
 * not trigger reassessment. A save replaces the document. Preserve existing IDs because
 * overrides refer to them, assign new IDs on the server and check the version under
 * lock even when the caller omitted it. Otherwise a concurrent save could silently
 * discard an edit.
 */

const categoryInput = orgBriefDefaultCategorySchema.describe(
  "The principle's category: meet — whom to meet; decline — whom to decline; salary — the shared salary stance; talking — how to speak about the company; avoid — expressions never to use.",
);

const rowTextInput = z
  .string()
  .trim()
  .min(1)
  .max(ORG_BRIEF_DEFAULT_ROW_TEXT_MAX)
  .describe("One principle in the company's own words (one sentence, up to 500 characters).");

const rowOutputSchema = z.object({
  id: z.uuid().describe("Default ID for keeping this entry or overriding it on a job."),
  category: categoryInput,
  // unbounded-string: server-derived OUTPUT read back from the stored document, bounded at the write by ORG_BRIEF_DEFAULT_ROW_TEXT_MAX (rowTextInput) — never a caller input here (ADR-0153).
  text: writtenBy("company", z.string()).describe("The principle as stored."),
});

const rowsOutput = z
  .array(rowOutputSchema)
  .describe("The organization's principles in document order; empty when none are saved.");

const versionOutput = z
  .number()
  .int()
  .nonnegative()
  .describe("The document's version; 0 when the organization has never saved defaults.");

const readingCountsSchema = z
  .object({
    total: z.number().int().nonnegative(),
    positive: z.number().int().nonnegative(),
    even: z.number().int().nonnegative(),
    weak: z.number().int().nonnegative(),
  })
  .nullable()
  .describe(
    "When adopting the current defaults would change this job's effective brief: the job's judged candidate pairs and their CURRENT fit readings — how many judgments adopting sends back for re-judgment, never a predicted movement. null when nothing is pending or adopting changes nothing effective.",
  );

export const getOrgBriefDefaultsTool = defineTool({
  kind: "read",
  name: "get_org_brief_defaults",
  scope: "brief",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Get the organization's brief defaults",
  description:
    "Read the company's private defaults for job briefs. Version zero with no entries means no " +
    "saved defaults. Candidates never see these rules and they do not affect matching. Jobs " +
    "keep the version they adopted. Use get_job_brief_org_defaults for pending changes.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {},
  outputSchema: {
    version: versionOutput,
    rows: rowsOutput,
  },
  async handler(_input, ctx) {
    const current = await getOrgBriefDefaults(ctx.db, employerViewer(ctx.viewer));
    return { version: current?.version ?? 0, rows: current?.doc.rows ?? [] };
  },
});

const rowInputSchema = z.object({
  id: z
    .uuid()
    .optional()
    .describe(
      "For an existing default, keep its ID from get_org_brief_defaults rows[].id. Omit for a new one.",
    ),
  category: categoryInput,
  text: rowTextInput,
});

export const saveOrgBriefDefaultsTool = defineTool({
  kind: "write",
  name: "save_org_brief_defaults",
  scope: "brief",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Save the organization's brief defaults",
  description:
    "Replace the company's private brief defaults. Omitted defaults are deleted. Keep ids to " +
    "preserve overrides and omit ids for new defaults. Unchanged text and order keep the version. " +
    "Reread after defaults_moved. Avoid protected attributes and proxies. Describe aptitude, " +
    "experience or working conditions. Jobs stay pinned until adopt_org_brief_defaults and " +
    "jobsBehind counts affected visible jobs. Candidates never see the defaults.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    rows: z
      .array(rowInputSchema)
      .max(ORG_BRIEF_DEFAULT_ROWS_MAX)
      .superRefine((rows, refinement) => {
        const ids = rows.flatMap((row) => (row.id === undefined ? [] : [row.id]));
        if (new Set(ids).size !== ids.length) {
          refinement.addIssue({ code: "custom", message: "row ids must be unique" });
        }
      })
      .describe("Complete set of defaults in order, up to 50."),
    expectedVersion: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe(
        "The version you read (get_org_brief_defaults); a different current version refuses defaults_moved. Optional — the save still refuses when the document moved between this tool's own read and its write.",
      ),
  },
  outputSchema: {
    version: versionOutput,
    rows: rowsOutput.describe("The saved document read back, with every id assigned."),
    jobsBehind: z
      .number()
      .int()
      .nonnegative()
      .describe(
        "How many jobs you can see now compose with an older version than this one — each adopts on its own.",
      ),
  },
  async handler(input, ctx) {
    const viewer = employerViewer(ctx.viewer);
    const current = await getOrgBriefDefaults(ctx.db, viewer);
    const currentVersion = current?.version ?? 0;
    if (input.expectedVersion !== undefined && input.expectedVersion !== currentVersion) {
      throw new ToolRefusedError(
        "the organization's brief defaults changed since they were read; re-read and retry",
        { code: "refused", reason: "defaults_moved" },
      );
    }
    const knownIds = new Set((current?.doc.rows ?? []).map((row) => row.id));
    const unknownIds = input.rows.flatMap((row) =>
      row.id !== undefined && !knownIds.has(row.id) ? [row.id] : [],
    );
    if (unknownIds.length > 0) {
      throw new ToolRefusedError(
        "a row id names no current row of the organization's brief defaults",
        { code: "refused", reason: "org_row_not_found", details: { rowIds: unknownIds } },
      );
    }
    const doc: OrgBriefDefaultsDoc = {
      rows: input.rows.map((row) => ({
        id: row.id ?? randomUUID(),
        category: row.category,
        text: row.text,
      })),
    };
    let version: number;
    try {
      // The version THIS tool read goes to the choke: a save that lands
      // between the read above and the row lock refuses `defaults_moved`
      // even for a caller that omitted expectedVersion — no lost update.
      ({ version } = await saveOrgBriefDefaults(ctx.db, viewer, {
        doc,
        expectedVersion: currentVersion,
      }));
    } catch (error) {
      if (
        error instanceof OrgBriefDefaultsProhibitedError ||
        error instanceof OrgBriefDefaultsRefusedError
      ) {
        throw new ToolRefusedError(error.message, toolErrorPayloadFromDbError(error));
      }
      throw error;
    }
    const [saved, jobsBehind] = await Promise.all([
      getOrgBriefDefaults(ctx.db, viewer),
      // The forecast counts only briefs the CALLER can see (ADR-0149): an
      // unbound service key sees no assignee-only job, exactly as the
      // staff-side job reads do.
      countJobBriefsBehindOrgDefaults(ctx.db, viewer, { personId: ctx.credential.personId }),
    ]);
    return { version, rows: saved?.doc.rows ?? [], jobsBehind };
  },
});

const jobIdInput = z.uuid().describe("Job ID from list_job_pipelines pipelines[].jobId.");

/** The refusals of a write to a job's brief, shared by the brief tools: the save-time legal gate (ADR-0146) and the store's own. */
export function rethrowJobRefusal(error: unknown): never {
  if (error instanceof JobBriefProhibitedError) {
    throw new ToolRefusedError(error.message, toolErrorPayloadFromDbError(error));
  }
  if (error instanceof JobBriefRefusedError) {
    // job_not_found is normally unreachable (visibility resolved first); if
    // the race path ever opens, keep the surface byte-identical to the read
    // path's stable message.
    throw new ToolRefusedError(
      error.reason === "job_not_found" ? NO_SUCH_JOB_MESSAGE : error.message,
      toolErrorPayloadFromDbError(error),
      error.reason === "job_not_found"
        ? { key: "not_found", values: { resource: "job_posting" } }
        : undefined,
    );
  }
  throw error;
}

export const getJobBriefOrgDefaultsTool = defineTool({
  kind: "read",
  name: "get_job_brief_org_defaults",
  scope: "brief",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Get a job's inheritance of the organization's brief defaults",
  description:
    "Check how a job inherits company defaults, including overrides, pending changes and " +
    "affected assessments. A new brief pins the previewed version on first save. Use " +
    "currentVersion as toVersion with adopt_org_brief_defaults or a default ID with " +
    "save_job_brief_org_override. Candidates never see these details.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: { jobId: jobIdInput },
  outputSchema: {
    jobId: z.uuid().describe("ID of the job this result concerns."),
    pinnedVersion: z
      .number()
      .int()
      .nonnegative()
      .nullable()
      .describe(
        "The defaults version this job's brief composes with; null when no brief exists yet.",
      ),
    currentVersion: versionOutput.describe(
      "The organization's current defaults version (0 when none are saved).",
    ),
    recheckPending: z
      .boolean()
      .describe("true when the organization's defaults moved past this job's pinned version."),
    rows: z
      .array(
        z.object({
          id: z.uuid().describe("Default ID for save_job_brief_org_override."),
          category: categoryInput,
          // unbounded-string: server-derived OUTPUT from the pinned snapshot, bounded at the write by ORG_BRIEF_DEFAULT_ROW_TEXT_MAX — never a caller input here (ADR-0153).
          text: writtenBy("company", z.string()).describe(
            "Company text for this default in the version the job uses.",
          ),
          state: z
            .enum(["inherited", "overridden", "suppressed"])
            .describe(
              "inherited uses the company text, overridden uses the job's overrideText and suppressed ignores this default.",
            ),
          // unbounded-string: server-derived OUTPUT from the job's stored override set, bounded at the write by ORG_BRIEF_DEFAULT_ROW_TEXT_MAX (the override choke's schema) — never a caller input here (ADR-0153).
          overrideText: writtenBy("company", z.string())
            .nullable()
            .describe("The job's replacement text when overridden; null otherwise."),
          recheck: z
            .boolean()
            .describe("True if a pending change revises or removes this default."),
        }),
      )
      .describe("Defaults in order, with their current use on this job."),
    pendingChanges: z
      .array(
        z.object({
          kind: z
            .enum(["added", "removed", "revised"])
            .describe(
              "Change since the version the job uses. added means a new default, removed means deleted and revised means its category or text changed.",
            ),
          rowId: z.uuid().describe("Default ID that this change affects."),
          category: categoryInput,
          // unbounded-string: server-derived OUTPUT from the pinned snapshot, bounded at the write by ORG_BRIEF_DEFAULT_ROW_TEXT_MAX — never a caller input here (ADR-0153).
          currentText: writtenBy("company", z.string())
            .nullable()
            .describe("What this job composes with today (the pinned text); null for added."),
          // unbounded-string: server-derived OUTPUT from the current document, bounded at the write by ORG_BRIEF_DEFAULT_ROW_TEXT_MAX — never a caller input here (ADR-0153).
          nextText: writtenBy("company", z.string())
            .nullable()
            .describe("What adopting takes (the current text); null for removed."),
          unaffectedByOverride: z
            .boolean()
            .describe(
              "True if the job overrides a revision or already ignores a removed default. Adopting the change then has no effect on this job's text.",
            ),
        }),
      )
      .describe("Pinned-to-current differences; empty unless recheckPending."),
    impact: readingCountsSchema,
  },
  async handler({ jobId }, ctx) {
    await requireVisibleJobPosting(ctx, jobId);
    const viewer = employerViewer(ctx.viewer);
    const [record, orgCurrent] = await Promise.all([
      getEffectiveJobBriefRecord(ctx.db, viewer, jobId),
      getOrgBriefDefaults(ctx.db, viewer),
    ]);
    const currentDoc = orgCurrent?.doc ?? EMPTY_ORG_BRIEF_DEFAULTS;
    const currentVersion = orgCurrent?.version ?? 0;
    const overrides = record?.orgOverrides ?? {};
    // A job that never saved a brief previews the CURRENT document — its
    // first write pins exactly that version, so the preview is honest (the
    // screens' own rule).
    const isBriefNeverSaved = record === null;
    const pinnedDoc = isBriefNeverSaved
      ? currentDoc
      : await getOrgBriefDefaultsAtVersion(ctx.db, viewer, record.orgDefaultsVersion);
    const recheckPending = record !== null && record.orgDefaultsVersion < currentVersion;
    const inheritance = resolveOrgDefaultInheritance(
      pinnedDoc,
      recheckPending ? currentDoc : pinnedDoc,
      overrides,
    );
    const pendingRowIds = new Set(inheritance.pendingChanges.map((change) => change.rowId));
    let impact: Awaited<ReturnType<typeof countJobFitReadings>> | null = null;
    if (record !== null && recheckPending) {
      const nextEffective = composeEffectiveJobBrief(
        currentDoc,
        pruneOrgOverrides(currentDoc, overrides),
        record.brief,
      );
      const effectiveChanged = JOB_BRIEF_FIELDS.some(
        (field) => nextEffective[field] !== record.effective[field],
      );
      if (effectiveChanged) impact = await countJobFitReadings(ctx.db, viewer, jobId);
    }
    return {
      jobId,
      pinnedVersion: isBriefNeverSaved ? null : record.orgDefaultsVersion,
      currentVersion,
      recheckPending,
      rows: inheritance.rows.map(({ row, override }) => ({
        id: row.id,
        category: row.category,
        text: row.text,
        state:
          override === null
            ? ("inherited" as const)
            : "suppressed" in override
              ? ("suppressed" as const)
              : ("overridden" as const),
        overrideText: override !== null && "text" in override ? override.text : null,
        recheck: recheckPending && pendingRowIds.has(row.id),
      })),
      pendingChanges: inheritance.pendingChanges.map((change) => ({
        kind: change.kind,
        rowId: change.rowId,
        category: change.category,
        currentText: change.currentText,
        nextText: change.nextText,
        unaffectedByOverride: change.unaffectedByOverride,
      })),
      impact,
    };
  },
});

export const adoptOrgBriefDefaultsTool = defineTool({
  kind: "write",
  name: "adopt_org_brief_defaults",
  scope: "brief",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Adopt the organization's current brief defaults on a job",
  description:
    "Adopt the current company defaults for a job's private brief. Use currentVersion from " +
    "get_job_brief_org_defaults as toVersion. Save a brief first and reread if defaults " +
    "moved. Adoption drops overrides for deleted defaults. A changed brief gets a new version " +
    "and queues new assessments. Otherwise only the pin moves. Closed or filled jobs refuse. " +
    "Override, suppress or correct prohibited criteria before retrying.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    // Idempotent: the same toVersion a second time finds the pin already
    // there, changes nothing effective, and returns effectiveChanged false.
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    jobId: jobIdInput,
    toVersion: z
      .number()
      .int()
      .nonnegative()
      .describe("The organization's current defaults version (currentVersion from the read)."),
  },
  outputSchema: {
    jobId: z.uuid().describe("ID of the job this result concerns."),
    pinnedVersion: z
      .number()
      .int()
      .nonnegative()
      .describe("The version the job's brief now composes with (= toVersion)."),
    briefVersion: z
      .number()
      .int()
      .nonnegative()
      .describe("The job's brief version after adopting (bumped only on a real effective change)."),
    effectiveChanged: z
      .boolean()
      .describe("true when adopting changed the job's effective brief and queued re-judgment."),
  },
  async handler(input, ctx) {
    await requireVisibleJobPosting(ctx, input.jobId);
    try {
      const adopted = await adoptOrgBriefDefaults(ctx.db, employerViewer(ctx.viewer), {
        jobId: input.jobId,
        toVersion: input.toVersion,
      });
      return {
        jobId: input.jobId,
        pinnedVersion: input.toVersion,
        briefVersion: adopted.version,
        effectiveChanged: adopted.effectiveChanged,
      };
    } catch (error) {
      rethrowJobRefusal(error);
    }
  },
});

/**
 * The three intents the tell screen's row control offers, as one
 * discriminated field: the raw input shape cannot refine across fields, so
 * the pairing (text with replace, no text otherwise) is made unrepresentable
 * rather than checked after the fact.
 */
const overrideInput = z
  .discriminatedUnion("mode", [
    z.object({
      mode: z.literal("replace").describe("Use the job's text instead of this default."),
      text: rowTextInput.describe("Text this job uses instead of the default."),
    }),
    z.object({
      mode: z
        .literal("suppress")
        .describe("Ignore this default for the job. It stays available to the company."),
    }),
    z.object({
      mode: z
        .literal("inherit")
        .describe("Back to the organization's text — removes the job's override."),
    }),
  ])
  .describe("replace requires the job's own text. suppress skips the default on this job.");

export const saveJobBriefOrgOverrideTool = defineTool({
  kind: "write",
  name: "save_job_brief_org_override",
  scope: "brief",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Override one inherited brief default on a job",
  description:
    "Replace a company default with this job's text, suppress it for this job, or inherit " +
    "the company text again. Choose a default from the version pinned to the job, even if " +
    "the company has a newer version. A first save creates a brief pinned to the company's " +
    "current version. An ID missing from the version the job uses gives org_row_not_found. " +
    "The tool checks the resulting brief. Later saves advance its version only if the " +
    "effective text changes. No reassessment is queued. The next scan uses the result. " +
    "A filled or closed job gives job_closed. A prohibited criterion in the replacement " +
    "gives prohibited_criteria.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    jobId: jobIdInput,
    rowId: z
      .uuid()
      .describe(
        "Default ID from get_job_brief_org_defaults rows[].id in the job's pinned version, or the company's current version on first save.",
      ),
    override: overrideInput,
  },
  outputSchema: {
    jobId: z.uuid().describe("ID of the job this result concerns."),
    briefVersion: z
      .number()
      .int()
      .nonnegative()
      .describe("The job's brief version after the save (bumped only on a real effective change)."),
  },
  async handler(input, ctx) {
    await requireVisibleJobPosting(ctx, input.jobId);
    const override =
      input.override.mode === "replace"
        ? { text: input.override.text }
        : input.override.mode === "suppress"
          ? { suppressed: true as const }
          : null;
    try {
      const saved = await saveJobBriefOrgOverride(ctx.db, employerViewer(ctx.viewer), {
        jobId: input.jobId,
        rowId: input.rowId,
        override,
      });
      return { jobId: input.jobId, briefVersion: saved.version };
    } catch (error) {
      rethrowJobRefusal(error);
    }
  },
});
