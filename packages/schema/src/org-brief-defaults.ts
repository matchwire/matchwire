import { z } from "zod";
import type { JobBrief, JobBriefField } from "./job-brief";
import { scanProhibitedText } from "./job-brief-lint";

/**
 * Organization-wide brief defaults: the company's shared judgment
 * principles — whom to meet, whom to decline, the shared salary stance, how
 * to speak, expressions never to use — kept as ONE versioned row document per
 * organization and INHERITED by every job's private brief. Everything in this
 * module is pure and DB-free; the org store lives in
 * `organization_brief_defaults` behind its own `@matchwire/db` choke.
 *
 * Two rules are load-bearing:
 *
 * - **Pinned composition**: a job composes with the org document version it
 *   CONFIRMED (`job_briefs.org_defaults_version`), never the current one — an
 *   org-side save stacks a new version and moves NO job's effective brief.
 *   Silently-applies-everywhere is structurally impossible, not a UI promise.
 * - **Deviation-only overrides**: a job stores only its deviations
 *   (replace / suppress) keyed by the org row id; inheritance is the absence
 *   of an entry (the ADR-0121 stance). Values and diffs stay visible — there
 *   is no on/off switch matrix anywhere in this contract.
 *
 * The effective brief is a COMPOSED VIEW: derived by
 * {@link composeEffectiveJobBrief} wherever it is read (lint, criteria
 * derivation, digest), never persisted and never re-parsed as a brief input —
 * the bounds live on the inputs (row text ≤500 × ≤50 rows, authored fields
 * ≤10,000). Same disclosure boundary as the brief itself: agent-only, never
 * published, never matched, never shown to candidates, never in chunks.
 */

/**
 * The closed category vocabulary, in canonical display order: whom to meet,
 * whom to decline, salary policy, how to present the job and phrases to avoid.
 * Deliberately judgment-principle shaped — company FACTS stay in the company
 * profile.
 */
export const ORG_BRIEF_DEFAULT_CATEGORIES = [
  "meet",
  "decline",
  "salary",
  "talking",
  "avoid",
] as const;
export const orgBriefDefaultCategorySchema = z
  .enum(ORG_BRIEF_DEFAULT_CATEGORIES)
  .describe(
    "One of the five org-default categories (whom to meet/whom to decline/shared salary stance/how to speak/expressions never to use).",
  );
export type OrgBriefDefaultCategory = (typeof ORG_BRIEF_DEFAULT_CATEGORIES)[number];

/** One row = one principle: the one-sentence ceiling (the brief-revision proposedText bound). */
export const ORG_BRIEF_DEFAULT_ROW_TEXT_MAX = 500;

/** Document ceiling — a bounded principle list, never a second brief. */
export const ORG_BRIEF_DEFAULT_ROWS_MAX = 50;

/**
 * The composition prefix for `avoid` rows: the target field (`talkingPoints`)
 * carries positive guidance, so a "never say this" principle lands marked —
 * the `BRIEF_REVISION_QUESTION_PREFIX` shape. Composition runs ja-pinned
 * (`ASSESSMENT_RUN_LOCALE`), so the constant is the ja string.
 */
export const ORG_BRIEF_AVOID_PREFIX = "使わない表現: ";

/** Row/override text: trimmed, non-empty, one-principle sized. */
const orgBriefDefaultTextSchema = z
  .string()
  .transform((value) => value.trim())
  .pipe(z.string().min(1).max(ORG_BRIEF_DEFAULT_ROW_TEXT_MAX));

/**
 * One org-default row. The id is minted org-side (server-generated uuid) and
 * is THE reference key: job-side overrides and inheritance states key on it,
 * so a row keeps its id across text edits and loses it only by deletion.
 */
export const orgBriefDefaultRowSchema = z
  .strictObject({
    id: z.uuid().describe("Org-side minted row identity — the override/state reference key."),
    category: orgBriefDefaultCategorySchema,
    text: orgBriefDefaultTextSchema.describe("One principle in the company's own words."),
  })
  .describe("One org-wide default row (1 row = 1 principle; agent-only judgment material).");
export type OrgBriefDefaultRow = z.infer<typeof orgBriefDefaultRowSchema>;

/**
 * The org-wide defaults document (strict; unknown keys rejected). Rows keep
 * their authored order — composition and diffs both render document order.
 * An empty document means "no defaults" and composes to the authored brief
 * byte-for-byte.
 */
export const orgBriefDefaultsDocSchema = z
  .strictObject({
    rows: z.array(orgBriefDefaultRowSchema).max(ORG_BRIEF_DEFAULT_ROWS_MAX),
  })
  .superRefine((doc, ctx) => {
    const ids = new Set(doc.rows.map((row) => row.id));
    if (ids.size !== doc.rows.length) {
      ctx.addIssue({ code: "custom", message: "row ids must be unique" });
    }
  })
  .describe(
    "Org-wide brief defaults document (strict): 0..50 ordered rows. " +
      "Agent-only judgment material — never a publication, matching, or display input.",
  );
export type OrgBriefDefaultsDoc = z.infer<typeof orgBriefDefaultsDocSchema>;

/** The version-0 document: an organization that never saved defaults. */
export const EMPTY_ORG_BRIEF_DEFAULTS: OrgBriefDefaultsDoc = Object.freeze({
  rows: Object.freeze([]) as unknown as OrgBriefDefaultRow[],
});

/**
 * Which brief field a category composes into — derived, never stored twice
 * (the `briefRevisionTargetField` stance). `talking` and `avoid` share
 * `talkingPoints` — total over `JobBriefField` in both directions: every
 * category targets a field, and every field is a target.
 */
export function orgBriefDefaultTargetField(category: OrgBriefDefaultCategory): JobBriefField {
  switch (category) {
    case "meet":
      return "meetCriteria";
    case "decline":
      return "declineCriteria";
    case "salary":
      return "salaryLatitude";
    case "talking":
    case "avoid":
      return "talkingPoints";
  }
}

/**
 * One job-side deviation for one org row: replace the text for this job, or
 * suppress the row for this job entirely (the organization keeps the row). Inheritance is expressed by ABSENCE, so "back to
 * inherited" is deletion of the entry, never a third literal.
 */
export const jobBriefOrgOverrideSchema = z
  .union([
    z.strictObject({
      text: orgBriefDefaultTextSchema.describe("This job's replacement text for the org row."),
    }),
    z.strictObject({
      suppressed: z
        .literal(true)
        .describe("This job does not apply the org row (the row itself stays org-side)."),
    }),
  ])
  .describe("One deviation: replace or suppress. Inherited rows have no entry at all.");
export type JobBriefOrgOverride = z.infer<typeof jobBriefOrgOverrideSchema>;

/**
 * The job's whole deviation set, keyed by org row id (`job_briefs.org_overrides`).
 * Deviation-only by construction: an org row with no entry here is inherited
 * as-is, so "no deviations" is the empty record — the ADR-0121 settings
 * document stance applied to the brief.
 */
export const jobBriefOrgOverridesSchema = z
  .record(z.uuid(), jobBriefOrgOverrideSchema)
  .describe(
    "Deviation-only override set: org row id → replace/suppress. Empty = full inheritance.",
  );
export type JobBriefOrgOverrides = z.infer<typeof jobBriefOrgOverridesSchema>;

/**
 * Drop overrides whose org row no longer exists in `doc` — the adopt
 * transaction's orphan prune, and the panel's preview of it. Pure and
 * key-preserving: never invents entries, never rewrites surviving ones.
 */
export function pruneOrgOverrides(
  doc: OrgBriefDefaultsDoc,
  overrides: JobBriefOrgOverrides,
): JobBriefOrgOverrides {
  const ids = new Set(doc.rows.map((row) => row.id));
  return Object.fromEntries(Object.entries(overrides).filter(([rowId]) => ids.has(rowId)));
}

/**
 * THE composition fold: pinned org document + this job's deviations + the
 * authored brief → the effective four-field document every reader (save-time
 * lint, criteria derivation, digest) consumes. Per field, in pinned document
 * order: non-suppressed rows targeting the field (replaced text where a
 * replace override exists; `avoid` rows carry {@link ORG_BRIEF_AVOID_PREFIX})
 * — then the authored field text last, all joined with blank lines. A field
 * with no segments is `null`. With an empty pinned document (version 0, or
 * no targeting rows) the result is the authored document byte-for-byte.
 */
export function composeEffectiveJobBrief(
  pinnedDoc: OrgBriefDefaultsDoc,
  overrides: JobBriefOrgOverrides,
  authored: JobBrief,
): JobBrief {
  const segments: Record<JobBriefField, string[]> = {
    meetCriteria: [],
    declineCriteria: [],
    salaryLatitude: [],
    talkingPoints: [],
  };
  for (const row of pinnedDoc.rows) {
    const override = overrides[row.id];
    if (override !== undefined && "suppressed" in override) continue;
    const text = override !== undefined ? override.text : row.text;
    const value = row.category === "avoid" ? `${ORG_BRIEF_AVOID_PREFIX}${text}` : text;
    segments[orgBriefDefaultTargetField(row.category)].push(value);
  }
  const compose = (field: JobBriefField): string | null => {
    const authoredText = authored[field];
    const parts = authoredText === null ? segments[field] : [...segments[field], authoredText];
    if (parts.length === 0) return null;
    return parts.join("\n\n");
  };
  return {
    meetCriteria: compose("meetCriteria"),
    declineCriteria: compose("declineCriteria"),
    salaryLatitude: compose("salaryLatitude"),
    talkingPoints: compose("talkingPoints"),
  };
}

/** One pinned row with its provenance state and (when overridden) the deviation itself. */
export interface OrgDefaultsInheritanceRow {
  readonly row: OrgBriefDefaultRow;
  /** The need for review is a fact of the whole document, not a state of a row. */
  readonly state: "inherited" | "overridden";
  readonly override: JobBriefOrgOverride | null;
}

/**
 * One pinned→current difference. `currentText` is the pinned side (what this
 * job composes today), `nextText` the current org side (what adopting takes) —
 * `added` has no current, `removed` no next. `unaffectedByOverride` marks the
 * changes adopting will NOT let through on this job (a revised row this job
 * overrides, a removed row this job already suppresses) — the
 * annotation explains that a job override keeps the result unchanged.
 */
export interface OrgDefaultsPendingChange {
  readonly kind: "added" | "removed" | "revised";
  readonly rowId: string;
  readonly category: OrgBriefDefaultCategory;
  readonly currentText: string | null;
  readonly nextText: string | null;
  readonly unaffectedByOverride: boolean;
}

export interface OrgDefaultsInheritance {
  /** Every pinned row in document order with its provenance state. */
  readonly rows: readonly OrgDefaultsInheritanceRow[];
  /** Pinned→current differences; empty exactly when the documents are identical. */
  readonly pendingChanges: readonly OrgDefaultsPendingChange[];
}

/**
 * THE inheritance fold every display surface and the adopt preview share:
 * assign each pinned row its state (inherited / overridden), and diff the
 * pinned document against the current one into `pendingChanges` (added /
 * removed / revised — a category move is a revision too, it changes the
 * composition target). When the job's pin IS the current version the caller
 * passes the same document twice and the diff is empty by construction — no
 * recheck mark can exist anywhere.
 */
export function resolveOrgDefaultInheritance(
  pinnedDoc: OrgBriefDefaultsDoc,
  currentDoc: OrgBriefDefaultsDoc,
  overrides: JobBriefOrgOverrides,
): OrgDefaultsInheritance {
  const rows = pinnedDoc.rows.map((row): OrgDefaultsInheritanceRow => {
    const override = overrides[row.id] ?? null;
    return { row, state: override === null ? "inherited" : "overridden", override };
  });
  const pinnedById = new Map(pinnedDoc.rows.map((row) => [row.id, row]));
  const currentIds = new Set(currentDoc.rows.map((row) => row.id));
  const pendingChanges: OrgDefaultsPendingChange[] = [];
  for (const row of currentDoc.rows) {
    const pinned = pinnedById.get(row.id);
    if (pinned === undefined) {
      pendingChanges.push({
        kind: "added",
        rowId: row.id,
        category: row.category,
        currentText: null,
        nextText: row.text,
        unaffectedByOverride: false,
      });
      continue;
    }
    if (pinned.text === row.text && pinned.category === row.category) continue;
    pendingChanges.push({
      kind: "revised",
      rowId: row.id,
      category: row.category,
      currentText: pinned.text,
      nextText: row.text,
      unaffectedByOverride: overrides[row.id] !== undefined,
    });
  }
  for (const row of pinnedDoc.rows) {
    if (currentIds.has(row.id)) continue;
    const override = overrides[row.id];
    pendingChanges.push({
      kind: "removed",
      rowId: row.id,
      category: row.category,
      currentText: row.text,
      nextText: null,
      unaffectedByOverride: override !== undefined && "suppressed" in override,
    });
  }
  return { rows, pendingChanges };
}

/**
 * One prohibited-criteria hit in the org document: the row, its category,
 * and the lexicon identity + matched surface (the {@link scanProhibitedText}
 * quote). The row's category — not the lexicon's — because the org editor's
 * refusal template names the row the author must fix.
 */
export interface OrgBriefDefaultsLintViolation {
  readonly rowId: string;
  readonly category: OrgBriefDefaultCategory;
  readonly entryId: string;
  readonly expression: string;
}

/**
 * Use the job brief's lexicon and normalization so a prohibited criterion cannot enter
 * through a default. Reject it before the organization write. Check the composed text
 * again when saving a job.
 */
export function lintOrgBriefDefaultsDoc(
  doc: OrgBriefDefaultsDoc,
): readonly OrgBriefDefaultsLintViolation[] {
  const violations: OrgBriefDefaultsLintViolation[] = [];
  for (const row of doc.rows) {
    for (const hit of scanProhibitedText(row.text)) {
      violations.push({
        rowId: row.id,
        category: row.category,
        entryId: hit.entryId,
        expression: hit.expression,
      });
    }
  }
  return violations;
}
