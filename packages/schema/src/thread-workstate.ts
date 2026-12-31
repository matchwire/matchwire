import { z } from "zod";

/**
 * Thread workstate vocabulary. The employer team's shared triage state on a conversation — unanswered / in
 * progress / done in web-tier labels.
 *
 * A PLAIN ENUM, deliberately NOT a state machine: workstates are reversible operational preference with no
 * invariant worth locking — any→any, latest-wins (state-machine vocabulary stays reserved for
 * candidacy/requisition, ADR-0066). Values extend additively (columns are the lock, Zod is the gate). Absent
 * row = `"open"` (zero-fill in reads — the read model's zero-fill posture).
 */

/** The three Stage1 work statuses, in triage order. */
export const THREAD_WORK_STATUSES = ["open", "in_progress", "closed"] as const;

export const threadWorkStatusSchema = z
  .enum(THREAD_WORK_STATUSES)
  .describe(
    "Internal chat status, open by default, in_progress or closed. Staff can move between any statuses. Candidates cannot see it.",
  );
export type ThreadWorkStatus = z.infer<typeof threadWorkStatusSchema>;
