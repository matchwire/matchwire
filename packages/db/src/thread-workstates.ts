import { UUID_PATTERN } from "./ids";
import {
  type DisclosureContext,
  type ThreadWorkStatus,
  threadWorkStatusSchema,
} from "@matchwire/schema";
import { and, eq } from "drizzle-orm";
import { threadJobVisibleSql } from "./job-visibility";
import { orgMemberships, type ThreadWorkstate, threads, threadWorkstates } from "./schema";
import { type AnyDb, withTransaction } from "./transaction";

/**
 * Require staff access to the current topic before changing triage state. A staff
 * member may still see older messages after losing access to that topic. Internal
 * triage must never change what the candidate sees (ADR-0149). Treat it as mutable
 * operational state. Never capture those edits or send notifications (ADR-0064). The
 * viewer determines visibility, not identity or participation (ADR-0177).
 */

/** Why a workstate write was refused — nonexistent/cross-organization/garbage stay indistinguishable per reason. */
export type ThreadWorkstateRefusalReason = "thread_not_found" | "assignee_not_found";

/** Typed workstate refusal indicating that no write occurred. */
export class ThreadWorkstateRefusedError extends Error {
  override name = "ThreadWorkstateRefusedError";
  constructor(readonly reason: ThreadWorkstateRefusalReason) {
    super(
      reason === "thread_not_found"
        ? "no such thread in this organization"
        : "no such assignee in this organization",
    );
  }
}

export interface SaveThreadWorkstateInput {
  threadId: string;
  /** Partial patch: an omitted field is preserved; explicit `assigneePersonId: null` clears the assignment. */
  patch: {
    status?: ThreadWorkStatus;
    assigneePersonId?: string | null;
  };
}

/**
 * Set a thread's team status and/or assignee. Upserts lazily on `(organization_id, thread_id)` — the first
 * change creates the row (absent row ⇔ zero-fill `open`/unassigned, so nothing is written until something
 * diverges) — with PATCH semantics: an omitted field is preserved, latest-wins, any→any (a plain enum, not an
 * ADR-0066 machine). Returns the resulting workstate row.
 *
 * Refusals (typed, zero writes, no existence oracle):
 * - a `threadId` that is nonexistent, cross-organization, garbage, or whose job (its topic's, or the one an agreed-terms chat last had as a topic) is `assignee_only` and
 *   invisible to `viewer` (ADR-0149) → ONE identical {@link ThreadWorkstateRefusedError} `thread_not_found`.
 *   The fourth ground joins the other three rather than earning a distinguishable reason of its own: a
 *   separate one would answer "that thread exists, you just cannot touch it" — the existence oracle the
 *   decision exists to prevent. `personId: null` (an unbound service credential) is a non-assignee by
 *   definition, so it writes on ordinary jobs' threads and refuses on assignee-only ones;
 * - a non-null `assigneePersonId` that is not a MEMBER of the context's organization (nonexistent /
 *   cross-organization / garbage indistinguishable) → ONE identical `assignee_not_found`. Membership is
 *   `org_memberships`, not a column on `persons` — the person table carries no tenancy, so a bare existence
 *   check accepts another organization's real person and files a permanently unroutable assignment. Any
 *   same-organization member is accepted, the assignee's OWN job visibility is not this seam's axis, and role
 *   checks belong to the caller rather than to this identity seam.
 */
export async function saveThreadWorkstate(
  db: AnyDb,
  context: DisclosureContext,
  input: SaveThreadWorkstateInput,
  viewer: { personId: string | null },
): Promise<ThreadWorkstate> {
  // Validate inside the seam because the status column is plain text with
  // no CHECK — parse here so no caller can land garbage in it.
  const status =
    input.patch.status === undefined ? undefined : threadWorkStatusSchema.parse(input.patch.status);
  return await withTransaction(db, async (tx) => {
    if (!UUID_PATTERN.test(input.threadId)) {
      throw new ThreadWorkstateRefusedError("thread_not_found");
    }
    const [thread] = await tx
      .select({ id: threads.id })
      .from(threads)
      .where(
        and(
          eq(threads.id, input.threadId),
          eq(threads.organizationId, context.organizationId),
          // Use the inbox predicate so a hidden job cannot be edited through its thread.
          threadJobVisibleSql(viewer, context.organizationId),
        ),
      )
      .limit(1);
    if (thread === undefined) {
      throw new ThreadWorkstateRefusedError("thread_not_found");
    }

    const assigneePersonId = input.patch.assigneePersonId;
    if (assigneePersonId !== undefined && assigneePersonId !== null) {
      if (!UUID_PATTERN.test(assigneePersonId)) {
        throw new ThreadWorkstateRefusedError("assignee_not_found");
      }
      // Tenancy lives in `org_memberships` (removal is DELETE, ADR-0091) —
      // the same membership join `saveJobPeople` uses to reject a stranger.
      const [assignee] = await tx
        .select({ personId: orgMemberships.personId })
        .from(orgMemberships)
        .where(
          and(
            eq(orgMemberships.organizationId, context.organizationId),
            eq(orgMemberships.personId, assigneePersonId),
          ),
        )
        .limit(1);
      if (assignee === undefined) {
        throw new ThreadWorkstateRefusedError("assignee_not_found");
      }
    }

    // Lazy upsert with patch semantics: INSERT carries the patched fields
    // over the column defaults; on conflict, only the patched fields move —
    // an omitted field keeps its stored value (latest-wins per write).
    const [row] = await tx
      .insert(threadWorkstates)
      .values({
        organizationId: context.organizationId,
        threadId: input.threadId,
        ...(status !== undefined && { status }),
        ...(assigneePersonId !== undefined && { assigneePersonId }),
      })
      .onConflictDoUpdate({
        target: [threadWorkstates.organizationId, threadWorkstates.threadId],
        set: {
          ...(status !== undefined && { status }),
          ...(assigneePersonId !== undefined && { assigneePersonId }),
          updatedAt: new Date(),
        },
      })
      .returning();
    if (row === undefined) {
      throw new Error("thread workstate upsert returned no row");
    }
    return row;
  });
}
