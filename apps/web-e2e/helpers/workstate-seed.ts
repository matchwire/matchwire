import { saveThreadWorkstate } from "@matchwire/db";
import type { ThreadWorkStatus } from "@matchwire/schema";
import { sceneDb } from "./candidate-seed";

/**
 * Use the production writer so a fixture cannot create an unreachable workstate. The
 * viewer must see the thread in its organization and the assignee must be a member.
 * For a restricted job, seed the job staff assignment instead of bypassing visibility
 * checks (ADR-0149).
 */
export interface SeedThreadWorkstateInput {
  organizationId: string;
  threadId: string;
  /** Needs an `org_memberships` row in `organizationId` — the seam refuses a stranger. */
  assigneePersonId: string;
  /** Omitted leaves the seam's zero-fill (`open`); pass one only when a fixture needs it stored. */
  status?: ThreadWorkStatus;
}

/**
 * Assign (and optionally set the status of) a seeded thread through the writer.
 *
 * The viewer passed to the seam is the ASSIGNEE themselves — the same subject the
 * inbox's self-assign walks through. A viewer is a visibility subject, never a proof
 * of who is asking (ADR-0177), so this is a fixture's honest choice rather than an
 * impersonation.
 */
export async function seedThreadWorkstate(input: SeedThreadWorkstateInput): Promise<void> {
  await saveThreadWorkstate(
    sceneDb(),
    { organizationId: input.organizationId },
    {
      threadId: input.threadId,
      patch: {
        assigneePersonId: input.assigneePersonId,
        ...(input.status !== undefined && { status: input.status }),
      },
    },
    { personId: input.assigneePersonId },
  );
}
