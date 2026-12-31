import {
  getDb,
  getDisclosureBoundary,
  getDisclosurePoliciesForPerson,
  jobCounterpartOrganizationId,
  listMaterialRequestsForPair,
  listMaterialShareStatesForPair,
  type PairMaterialRequestEntry,
  type PairMaterialShareState,
} from "@matchwire/db";
import type { DisclosurePolicy, DisclosureSubject, MaterialMilestone } from "@matchwire/schema";
import {
  type ContactAnswerMaterial,
  loadContactAnswerMaterial,
  policiesWithDefaults,
} from "./decisions.server";
import { canAnswerWithFile } from "./import-tray.server";
import { requireCandidateSession } from "./session.server";

/**
 * The candidate room's material view: the person's own shelf
 * states toward THIS company, the pair's request history, and the delegation
 * boundary — one bundle shared by the scout room and the engagement room.
 * `null` when there is nothing to show (no materials AND no requests): the
 * section hides whole, the RoomMaterialsSection zero-hide posture.
 *
 * The company this room is about is the ROOM'S JOB's owner, resolved here and
 * nowhere else. It is not a filter: `granteeOrganizationId` rides
 * the disclosure form back as the explicit-grant TARGET, and the material
 * gate's grantee check is existence-only — a wrong value would open the
 * person's materials to the wrong employer with nothing downstream to catch
 * it. A vanished job therefore yields `null` (render nothing) rather than a
 * substitute.
 */
export interface MaterialRoomView {
  /** The explicit-grant target — the room's job's owning organization. */
  granteeOrganizationId: string;
  jobId: string;
  states: PairMaterialShareState[];
  requests: PairMaterialRequestEntry[];
  boundary: MaterialMilestone | null;
  /** The person's folded per-subject policies — the open subject asks' "why" lines. */
  policies: Record<DisclosureSubject, DisclosurePolicy>;
  contact: ContactAnswerMaterial;
  /** Whether a new file can answer a request here — `MaterialAnswerMaterial.canAnswerWithFile`, same reading when absent. */
  canAnswerWithFile?: boolean;
}

export async function loadMaterialRoomView(
  request: Request,
  input: { jobId: string },
): Promise<MaterialRoomView | null> {
  const session = await requireCandidateSession(request);
  const db = getDb();
  const granteeOrganizationId = await jobCounterpartOrganizationId(db, input.jobId);
  if (granteeOrganizationId === null) return null;
  const context = { organizationId: granteeOrganizationId };
  const [states, requests, boundary, policies, contact] = await Promise.all([
    listMaterialShareStatesForPair(db, context, session.personId),
    listMaterialRequestsForPair(db, context, {
      jobId: input.jobId,
      personId: session.personId,
    }),
    getDisclosureBoundary(db, context, session.personId),
    getDisclosurePoliciesForPerson(db, session.personId),
    loadContactAnswerMaterial(session),
  ]);
  if (states.length === 0 && requests.length === 0) return null;
  return {
    granteeOrganizationId,
    jobId: input.jobId,
    states,
    requests,
    boundary,
    policies: policiesWithDefaults(policies),
    contact,
    canAnswerWithFile: canAnswerWithFile(),
  };
}
