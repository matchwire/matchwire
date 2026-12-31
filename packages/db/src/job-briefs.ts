import {
  composeEffectiveJobBrief,
  type DisclosureContext,
  displayRequisitionState,
  isClosedRequisitionState,
  JOB_BRIEF_FIELDS,
  JOB_FIT_REJUDGE_MAX_ATTEMPTS,
  JOB_FIT_REJUDGE_TASK,
  jobFitRejudgeJobKey,
  type JobBrief,
  type JobBriefInput,
  type JobBriefLintViolation,
  type JobBriefOrgOverride,
  type JobBriefOrgOverrides,
  jobBriefInputSchema,
  jobBriefOrgOverrideSchema,
  jobBriefOrgOverridesSchema,
  jobBriefSchema,
  lintJobBrief,
  pruneOrgOverrides,
  type RequisitionState,
} from "@matchwire/schema";
import { and, eq, sql } from "drizzle-orm";
import { sameUuid, UUID_PATTERN } from "./ids";
import { getOrgBriefDefaults, getOrgBriefDefaultsAtVersion } from "./org-brief-defaults";
import { enqueueJobInTx } from "./queue";
import { candidacies, jobBriefs, jobBriefVersions, jobs, requisitions } from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * Job-brief choke points are the one read/write path for the per-job private brief (whom to meet, whom to
 * decline, real salary latitude, what to emphasize when scouting, and how to
 * speak when reaching out), one row per job in `job_briefs`. The
 * editing surface, import tray, MCP tools, and employer-agent core all call
 * these; nothing else touches the table (CHOKE_WRITE_PROTECTION, ADR-0101).
 *
 * Conventions enforced here:
 * - Every write `jobBriefInputSchema.parse`s the document it is about to store (ADR-0065; reject = no write, the
 *   ZodError propagates) and runs the prohibited-criteria lint (ADR-0146) right after the parse: a document
 *   matching the conservative lexicon throws {@link JobBriefProhibitedError} with the typed violations and
 *   writes nothing — no brief row, no version row. A whole document handed in is judged BEFORE the
 *   transaction, with no DB contact and no visibility read; a document made by editing the stored one exists
 *   only after the locked read, so it is judged inside the transaction, which then rolls back. Because this is
 *   the ONE write path, every entry route (tell form, import apply, duplication, MCP, seeds) passes the same
 *   gate by construction.
 * - Every access runs inside ONE `withTransaction` transaction with an explicit organization predicate.
 * - Every refusal is typed and writes NOTHING. An invisible job (nonexistent, cross-organization, garbage id) is ONE
 *   indistinguishable `job_not_found` — no existence oracle (the `availability-slots.ts` stance). `job_closed`
 *   only ever fires on a job already visible to the caller's organization, so it leaks nothing.
 * - The closed-seat guard is a read inside the save transaction, NOT a DB constraint: `filled`/`closed` are
 *   reopenable mutable states. A job with NO requisition row (Stage1's implicit seat is not materialized until
 *   the first application), `open`, and `on_hold` all stay writable.
 * - No reindex pairing: the brief is not a chunks projection target — it must never influence candidate search.
 * - Org-defaults inheritance: the row stores the AUTHORED document plus the two composition inputs —
 *   the confirmed org-defaults version pin and the deviation-only override set. Every save verb composes the
 *   EFFECTIVE document ({@link composeEffectiveJobBrief} with the PINNED org snapshot) and (a) lints THAT
 *   composed document (an override can never smuggle a criterion past ADR-0146), (b) bumps `version` only on a
 *   real effective change. The pin moves ONLY through {@link adoptOrgBriefDefaults} — an org-side save reaches
 *   no job until its own adopt.
 */

export type JobBriefRefusalReason =
  | "job_not_found"
  | "job_closed"
  | "org_row_not_found"
  | "defaults_moved"
  | "brief_moved";

/** Typed refusal — zero writes. `job_not_found` is ONE indistinguishable answer for every invisible job (no existence oracle). */
export class JobBriefRefusedError extends Error {
  override name = "JobBriefRefusedError";
  constructor(
    readonly reason: JobBriefRefusalReason,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Prohibited-criteria refusal (ADR-0146): the parsed document matched the
 * conservative lexicon, so the save writes nothing — no brief row, no
 * version row. A whole document handed in stops BEFORE the transaction, with no
 * visibility read (the refusal is about the caller's own text and fires
 * identically for every job id, so it is no existence oracle); an edit of
 * the stored document stops inside it, on a job the caller already sees.
 * Carries the typed violations (the
 * `JobPostingNotPublishableError` payload stance) for surfaces to render the
 * stable refusal template; `JobBriefRefusedError`'s reason union stays
 * untouched.
 */
export class JobBriefProhibitedError extends Error {
  override name = "JobBriefProhibitedError";
  constructor(readonly violations: readonly JobBriefLintViolation[]) {
    super(
      `the brief contains prohibited criteria: ${violations
        .map((violation) => `${violation.field} “${violation.expression}”`)
        .join(", ")}`,
    );
  }
}

/**
 * Visibility gate that doubles as the save serializer: the jobs row is read
 * `FOR UPDATE` (the `saveJobPosting` `lockJob` stance), so concurrent brief
 * saves for one job queue up and the read-compare-increment below never
 * races. `UNIQUE(job_id, version)` on `job_brief_versions` is the DB backstop.
 */
async function requireVisibleJob(
  tx: Transaction,
  context: DisclosureContext,
  jobId: string,
): Promise<void> {
  if (UUID_PATTERN.test(jobId)) {
    const [job] = await tx
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(eq(jobs.id, jobId), eq(jobs.organizationId, context.organizationId)))
      .limit(1)
      .for("update");
    if (job !== undefined) {
      return;
    }
  }
  throw new JobBriefRefusedError("job_not_found", "no such job in this organization");
}

/**
 * Refuse the save when the job reads as closed. A missing requisition row (Stage1 implicit seat), `open`, and
 * `on_hold` are all writable — a stalled job is exactly when criteria get written down for the restart. The
 * determination is `displayRequisitionState` over the same facts every surface reads (raw seat + published +
 * converted EXISTS) — the `job-posting.ts` twin, carried over verbatim except for the error class; the loader
 * face is UX while this refusal is the source of truth.
 */
async function requireWritableSeat(
  tx: Transaction,
  context: DisclosureContext,
  jobId: string,
): Promise<void> {
  const display = await displayedSeatState(tx, context, jobId);
  if (display === null) return; // invisible job — `requireVisibleJob` already decided.
  if (isClosedRequisitionState(display)) {
    throw new JobBriefRefusedError(
      "job_closed",
      "this job reads as filled or closed from its raw seat and display derivation",
    );
  }
}

/**
 * The seat state every surface displays, as a plain read: raw requisition
 * state + published + converted EXISTS through `displayRequisitionState`.
 * `null` for an invisible job (nonexistent, cross-organization, garbage id —
 * no existence oracle). The brief-revision scan reads this to skip closed
 * seats without acquiring the save path's locks.
 */
export async function displayedSeatState(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  jobId: string,
): Promise<RequisitionState | null> {
  if (!UUID_PATTERN.test(jobId)) return null;
  const [row] = await db
    .select({
      state: requisitions.state,
      publishedAt: jobs.publishedAt,
      hasConvertedHire: sql<boolean>`EXISTS (
        SELECT 1 FROM ${candidacies}
        WHERE ${candidacies.requisitionId} = ${requisitions.id}
          AND ${candidacies.organizationId} = ${context.organizationId}
          AND ${candidacies.state} = 'converted'
      )`,
    })
    .from(jobs)
    .leftJoin(
      requisitions,
      and(eq(requisitions.jobId, jobs.id), eq(requisitions.organizationId, context.organizationId)),
    )
    .where(and(eq(jobs.id, jobId), eq(jobs.organizationId, context.organizationId)))
    .limit(1);
  if (row === undefined) return null;
  return displayRequisitionState({
    requisitionState: row.state ?? "open",
    published: row.publishedAt !== null,
    hasConvertedHire: row.hasConvertedHire,
  });
}

/**
 * Read the job's private brief. `null` when no brief has been saved yet —
 * indistinguishable from an invisible job (nonexistent, cross-organization,
 * garbage id): a read needs no existence oracle (the
 * `listAvailabilitySlots` stance). The stored row is re-`parse`d on the way
 * out, so callers always hold a valid {@link JobBrief}.
 */
export async function getJobBrief(
  db: AnyDb,
  context: DisclosureContext,
  jobId: string,
): Promise<JobBrief | null> {
  if (!UUID_PATTERN.test(jobId)) {
    return null;
  }
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .select()
      .from(jobBriefs)
      .where(and(eq(jobBriefs.jobId, jobId), eq(jobBriefs.organizationId, context.organizationId)))
      .limit(1);
    if (row === undefined) {
      return null;
    }
    return jobBriefSchema.parse({
      meetCriteria: row.meetCriteria,
      declineCriteria: row.declineCriteria,
      salaryLatitude: row.salaryLatitude,
      talkingPoints: row.talkingPoints,
    });
  });
}

/**
 * Read the brief together with its version counter — the anchor the
 * criteria derivation pins its digest to. Same zero-oracle
 * stance as {@link getJobBrief}; `null` also when no brief exists yet.
 */
export async function getJobBriefRecord(
  db: AnyDb,
  context: DisclosureContext,
  jobId: string,
): Promise<{ brief: JobBrief; version: number } | null> {
  if (!UUID_PATTERN.test(jobId)) {
    return null;
  }
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .select()
      .from(jobBriefs)
      .where(and(eq(jobBriefs.jobId, jobId), eq(jobBriefs.organizationId, context.organizationId)))
      .limit(1);
    if (row === undefined) {
      return null;
    }
    return {
      brief: jobBriefSchema.parse({
        meetCriteria: row.meetCriteria,
        declineCriteria: row.declineCriteria,
        salaryLatitude: row.salaryLatitude,
        talkingPoints: row.talkingPoints,
      }),
      version: row.version,
    };
  });
}

/** The parsed brief row: the authored document plus the two composition inputs. */
interface BriefRowState {
  authored: JobBrief;
  version: number;
  orgDefaultsVersion: number;
  orgOverrides: JobBriefOrgOverrides;
}

/** Load and boundary-parse the job's brief row inside the caller's transaction. `null` = no brief yet. */
async function loadBriefRow(
  tx: Transaction,
  context: DisclosureContext,
  jobId: string,
): Promise<BriefRowState | null> {
  const [row] = await tx
    .select()
    .from(jobBriefs)
    .where(and(eq(jobBriefs.jobId, jobId), eq(jobBriefs.organizationId, context.organizationId)))
    .limit(1);
  if (row === undefined) return null;
  return {
    authored: jobBriefSchema.parse({
      meetCriteria: row.meetCriteria,
      declineCriteria: row.declineCriteria,
      salaryLatitude: row.salaryLatitude,
      talkingPoints: row.talkingPoints,
    }),
    version: row.version,
    orgDefaultsVersion: row.orgDefaultsVersion,
    orgOverrides: jobBriefOrgOverridesSchema.parse(row.orgOverrides),
  };
}

/** Field-wise byte equality of two composed documents — "did the judge's input move". */
function effectiveEquals(a: JobBrief, b: JobBrief): boolean {
  return JOB_BRIEF_FIELDS.every((field) => a[field] === b[field]);
}

const EMPTY_AUTHORED: JobBrief = {
  meetCriteria: null,
  declineCriteria: null,
  salaryLatitude: null,
  talkingPoints: null,
};

/** The contract parse, then the ADR-0146 gate on the authored document — both throw, neither writes. */
function parsedAndLinted(input: JobBriefInput): JobBrief {
  const brief = jobBriefInputSchema.parse(input);
  const violations = lintJobBrief(brief);
  if (violations.length > 0) {
    throw new JobBriefProhibitedError(violations);
  }
  return brief;
}

/** ONE indistinguishable "the state you looked at moved" answer for every stale adopt (version raced, brief gone). */
const DEFAULTS_MOVED_MESSAGE =
  "the org defaults moved past what this surface showed — reload to see the current version";

/** The one "the brief you read moved" answer a save carrying a stale `expectedVersion` gets. */
const BRIEF_MOVED_MESSAGE =
  "the brief changed after it was read — re-read it and apply the change again";

/**
 * What a save hands the choke: the whole document, or an edit of the stored
 * one, plus optionally the version the caller read (0 = no brief yet).
 */
export type JobBriefSaveInput = { jobId: string; expectedVersion?: number } & (
  | { brief: JobBriefInput; edit?: never }
  | { edit: (current: JobBrief) => JobBriefInput | Promise<JobBriefInput>; brief?: never }
);

/**
 * Use `expectedVersion` when replacing the whole brief so a stale form cannot overwrite
 * concurrent changes. Use zero for a missing row. Apply partial edits under the job lock
 * so other fields survive. Validate the composed document inside the transaction. Bump
 * the version only when the effective content changes because that version controls
 * reassessment. Keep this path usable inside the approval transaction.
 */
export async function saveJobBrief(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  input: JobBriefSaveInput,
): Promise<{ version: number }> {
  const { edit } = input;
  const whole = edit === undefined ? parsedAndLinted(input.brief) : null;
  return await withTransaction(db, async (tx) => {
    await requireVisibleJob(tx, context, input.jobId);
    await requireWritableSeat(tx, context, input.jobId);
    const current = await loadBriefRow(tx, context, input.jobId);
    if (input.expectedVersion !== undefined && input.expectedVersion !== (current?.version ?? 0)) {
      throw new JobBriefRefusedError("brief_moved", BRIEF_MOVED_MESSAGE);
    }
    const brief =
      whole ??
      parsedAndLinted(
        // A copy: an edit that writes on what it was handed must reach neither the read it is
        // compared with nor the shared empty document.
        await (edit as NonNullable<typeof edit>)({ ...(current?.authored ?? EMPTY_AUTHORED) }),
      );
    const pin =
      current?.orgDefaultsVersion ?? (await getOrgBriefDefaults(tx, context))?.version ?? 0;
    const overrides = current?.orgOverrides ?? {};
    const pinnedDoc = await getOrgBriefDefaultsAtVersion(tx, context, pin);
    const nextEffective = composeEffectiveJobBrief(pinnedDoc, overrides, brief);
    const effectiveViolations = lintJobBrief(nextEffective);
    if (effectiveViolations.length > 0) {
      throw new JobBriefProhibitedError(effectiveViolations);
    }
    if (current !== null) {
      const previousEffective = composeEffectiveJobBrief(pinnedDoc, overrides, current.authored);
      if (effectiveEquals(previousEffective, nextEffective)) {
        return { version: current.version };
      }
    }
    const version = current === null ? 1 : current.version + 1;
    await tx
      .insert(jobBriefs)
      .values({
        organizationId: context.organizationId,
        jobId: input.jobId,
        ...brief,
        version,
        orgDefaultsVersion: pin,
        orgOverrides: overrides,
      })
      .onConflictDoUpdate({
        target: jobBriefs.jobId,
        set: { ...brief, version, updatedAt: sql`now()` },
      });
    await tx.insert(jobBriefVersions).values({
      organizationId: context.organizationId,
      jobId: input.jobId,
      version,
    });
    return { version };
  });
}

/**
 * Write ONE deviation for one pinned org-default row — replace (`{ text }`),
 * suppress (`{ suppressed: true }`), or back to inherited (`null` deletes the
 * entry; inheritance is absence, never a literal). The rowId must exist in
 * this job's PINNED document — a foreign/garbage id refuses typed
 * (`org_row_not_found`) with zero writes. A job that never saved a brief
 * inherits the CURRENT defaults the moment its first deviation lands: the
 * write doubles as the first (all-null-authored) brief save, minting the pin
 * exactly as {@link saveJobBrief} would.
 *
 * The composed effective document is linted (ADR-0146 — an override text
 * cannot smuggle a criterion), and `version` moves, with a new version row, only when the
 * effective document really changed; a state-only edit (e.g. replacing a row
 * with its own text) persists the deviation without minting a version.
 * Deliberately NO rejudge enqueue: an override edit is a "write" like the
 * authored form — the daily scan picks it up; only ADOPTION and revision
 * approval close the judgment loop immediately.
 */
export async function saveJobBriefOrgOverride(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  input: { jobId: string; rowId: string; override: JobBriefOrgOverride | null },
): Promise<{ version: number }> {
  const override = input.override === null ? null : jobBriefOrgOverrideSchema.parse(input.override);
  return await withTransaction(db, async (tx) => {
    await requireVisibleJob(tx, context, input.jobId);
    await requireWritableSeat(tx, context, input.jobId);
    const current = await loadBriefRow(tx, context, input.jobId);
    const pin =
      current?.orgDefaultsVersion ?? (await getOrgBriefDefaults(tx, context))?.version ?? 0;
    const authored = current?.authored ?? EMPTY_AUTHORED;
    const overrides = current?.orgOverrides ?? {};
    const pinnedDoc = await getOrgBriefDefaultsAtVersion(tx, context, pin);
    const pinnedRow = UUID_PATTERN.test(input.rowId)
      ? pinnedDoc.rows.find((row) => sameUuid(row.id, input.rowId))
      : undefined;
    if (pinnedRow === undefined) {
      throw new JobBriefRefusedError(
        "org_row_not_found",
        "no such row in this job's pinned org defaults",
      );
    }
    const nextOverrides: JobBriefOrgOverrides = { ...overrides };
    // Keyed by the row's own id, never the caller's spelling of it: the composition reads by the row's.
    if (override === null) delete nextOverrides[pinnedRow.id];
    else nextOverrides[pinnedRow.id] = override;
    const previousEffective = composeEffectiveJobBrief(pinnedDoc, overrides, authored);
    const nextEffective = composeEffectiveJobBrief(pinnedDoc, nextOverrides, authored);
    const violations = lintJobBrief(nextEffective);
    if (violations.length > 0) {
      throw new JobBriefProhibitedError(violations);
    }
    const changed = !effectiveEquals(previousEffective, nextEffective);
    const isFirstBriefSave = current === null;
    const version = isFirstBriefSave ? 1 : changed ? current.version + 1 : current.version;
    await tx
      .insert(jobBriefs)
      .values({
        organizationId: context.organizationId,
        jobId: input.jobId,
        ...authored,
        version,
        orgDefaultsVersion: pin,
        orgOverrides: nextOverrides,
      })
      .onConflictDoUpdate({
        target: jobBriefs.jobId,
        set: { orgOverrides: nextOverrides, version, updatedAt: sql`now()` },
      });
    if (isFirstBriefSave || changed) {
      await tx.insert(jobBriefVersions).values({
        organizationId: context.organizationId,
        jobId: input.jobId,
        version,
      });
    }
    return { version };
  });
}

/**
 * Adopt the CURRENT org defaults for this job — the human recheck decision, ONE transaction
 * end to end: brief-row + version-freshness
 * check (`defaults_moved` when the org side raced ahead — one 409 reload
 * answer) → prune overrides orphaned by the new document → compose → lint
 * the composed document (a violation aborts EVERYTHING — the pin does not
 * move and the recheck mark stays) → on a real effective change bump
 * `version` + append a version row + atomically enqueue `agent:job_fit_rejudge` (adoption re-judges immediately) →
 * move the pin to `toVersion`. When the effective document is unchanged
 * (every changed row overridden, etc.) ONLY the pin moves — no version
 * row, no enqueue. Two callers, the workspace's adoption panel
 * (`job-brief.tsx`) and the employer MCP's `adopt_org_brief_defaults` — both pass only the
 * target version; everything else happens here.
 */
export async function adoptOrgBriefDefaults(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  input: { jobId: string; toVersion: number },
): Promise<{ version: number; effectiveChanged: boolean }> {
  return await withTransaction(db, async (tx) => {
    await requireVisibleJob(tx, context, input.jobId);
    await requireWritableSeat(tx, context, input.jobId);
    const currentBriefRow = await loadBriefRow(tx, context, input.jobId);
    if (currentBriefRow === null) {
      // The pin lives on the brief row; without one there is nothing to
      // adopt. Unreachable from an honest surface (the panel renders only
      // for existing briefs) — same indistinguishable reload answer.
      throw new JobBriefRefusedError("defaults_moved", DEFAULTS_MOVED_MESSAGE);
    }
    const orgCurrent = await getOrgBriefDefaults(tx, context);
    const currentVersion = orgCurrent?.version ?? 0;
    if (currentVersion !== input.toVersion) {
      throw new JobBriefRefusedError("defaults_moved", DEFAULTS_MOVED_MESSAGE);
    }
    const nextDoc = orgCurrent?.doc ?? (await getOrgBriefDefaultsAtVersion(tx, context, 0));
    const prunedOverrides = pruneOrgOverrides(nextDoc, currentBriefRow.orgOverrides);
    const pinnedDoc = await getOrgBriefDefaultsAtVersion(
      tx,
      context,
      currentBriefRow.orgDefaultsVersion,
    );
    const previousEffective = composeEffectiveJobBrief(
      pinnedDoc,
      currentBriefRow.orgOverrides,
      currentBriefRow.authored,
    );
    const nextEffective = composeEffectiveJobBrief(
      nextDoc,
      prunedOverrides,
      currentBriefRow.authored,
    );
    const violations = lintJobBrief(nextEffective);
    if (violations.length > 0) {
      throw new JobBriefProhibitedError(violations);
    }
    const where = and(
      eq(jobBriefs.jobId, input.jobId),
      eq(jobBriefs.organizationId, context.organizationId),
    );
    if (effectiveEquals(previousEffective, nextEffective)) {
      await tx
        .update(jobBriefs)
        .set({
          orgDefaultsVersion: input.toVersion,
          orgOverrides: prunedOverrides,
          updatedAt: sql`now()`,
        })
        .where(where);
      return { version: currentBriefRow.version, effectiveChanged: false };
    }
    const version = currentBriefRow.version + 1;
    await tx
      .update(jobBriefs)
      .set({
        orgDefaultsVersion: input.toVersion,
        orgOverrides: prunedOverrides,
        version,
        updatedAt: sql`now()`,
      })
      .where(where);
    await tx.insert(jobBriefVersions).values({
      organizationId: context.organizationId,
      jobId: input.jobId,
      version,
    });
    await enqueueJobInTx(
      tx,
      JOB_FIT_REJUDGE_TASK,
      { organizationId: context.organizationId, jobId: input.jobId },
      { maxAttempts: JOB_FIT_REJUDGE_MAX_ATTEMPTS, jobKey: jobFitRejudgeJobKey(input.jobId) },
    );
    return { version, effectiveChanged: true };
  });
}

/** What {@link getEffectiveJobBriefRecord} returns: both documents plus every composition coordinate. */
export interface EffectiveJobBriefRecord {
  /** The AUTHORED four-field document (what `getJobBrief` returns). */
  brief: JobBrief;
  /** The COMPOSED effective document — what criteria derivation and the digest read. */
  effective: JobBrief;
  /** The brief's version counter (effective-change counter). */
  version: number;
  /** The confirmed org-defaults pin this record composed with. */
  orgDefaultsVersion: number;
  /** This job's deviation-only override set. */
  orgOverrides: JobBriefOrgOverrides;
  /** The organization's CURRENT defaults version (recheck mark ⇔ pin < this). */
  currentOrgDefaultsVersion: number;
}

/**
 * Row existence alone does not make a brief usable. The scan and interest delivery must
 * agree that at least one criteria field is present after applying defaults.
 */
export function isJudgeableBrief(
  record: EffectiveJobBriefRecord | null,
): record is EffectiveJobBriefRecord {
  if (record === null) return false;
  return record.effective.meetCriteria !== null || record.effective.declineCriteria !== null;
}

/**
 * Read the brief with its composed EFFECTIVE document — the judgment
 * pipeline's reader: `job_fit_scan` derives criteria and digests
 * from `effective`, never from the authored document alone. Same zero-oracle
 * stance as {@link getJobBrief}; `null` also when no brief row exists yet
 * (a job without a brief stays outside the judged universe even when org
 * defaults exist — Non-goal 10). `getJobBriefRecord` deliberately keeps
 * returning the AUTHORED document: MCP reads and the revision-proposal lane
 * stay grounded in what the human wrote.
 */
export async function getEffectiveJobBriefRecord(
  db: AnyDb,
  context: DisclosureContext,
  jobId: string,
): Promise<EffectiveJobBriefRecord | null> {
  if (!UUID_PATTERN.test(jobId)) {
    return null;
  }
  return await withTransaction(db, async (tx) => {
    const row = await loadBriefRow(tx, context, jobId);
    if (row === null) return null;
    const pinnedDoc = await getOrgBriefDefaultsAtVersion(tx, context, row.orgDefaultsVersion);
    const orgCurrent = await getOrgBriefDefaults(tx, context);
    return {
      brief: row.authored,
      effective: composeEffectiveJobBrief(pinnedDoc, row.orgOverrides, row.authored),
      version: row.version,
      orgDefaultsVersion: row.orgDefaultsVersion,
      orgOverrides: row.orgOverrides,
      currentOrgDefaultsVersion: orgCurrent?.version ?? 0,
    };
  });
}
