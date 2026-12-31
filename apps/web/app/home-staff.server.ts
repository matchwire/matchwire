import { homeStatusStripPoint } from "@matchwire/edition";
import type { EmployerDecisionsTop } from "@matchwire/schema";
import { redirect } from "react-router";
import { staffFirstRunLocation } from "./auth/return-to.server";
import { presignPersonAvatarUrls } from "./avatar.server";
import { loadWebFragment } from "./edition-web-fragment.server";
import { type EmployerDayOneHref, employerDayOneHref } from "./employer-day-one.server";
import { loadWeekConsidered } from "./employer-report.server";
import {
  type AdvanceVerdict,
  countStaffRoomPeopleByJob,
  listStaffDecisionsTop,
  loadStaffAdvanceVerdicts,
} from "./employer-decisions.server";
import { type JobBoardEntry, loadJobBoardGroups } from "./job-board.server";
import { loadStaffShellData, staffOnboardingStartPath, type StaffShellData } from "./shell.server";
import type { StaffSession } from "./staff-session.server";

/**
 * The staff home's read — everything behind the account-state gate,
 * in one place a second route can call. It lives in a `.server` module, not in
 * `routes/home.tsx`: a route module sheds its server-only imports for `loader`
 * and the other fixed export names only, so a loader body exported under any
 * other name fails the build the moment another route imports it.
 *
 * The gate (`requireStaffSession`) stays with the CALLING loader — this reads.
 */

/** One chip's display-resolved person: name + presigned avatar URL — never a personId. */
interface BoardPersonView {
  name: string;
  avatarUrl: string | null;
}

/** A board entry as the home wire carries it: both people fields display-resolved, plus the band's count. */
export type BoardJobView = Omit<JobBoardEntry, "owners" | "staleDecisionAddressees"> & {
  owners: BoardPersonView[] | null;
  staleDecisionAddressees: BoardPersonView[];
  /** Candidate count for this job (D-132) — the number of rows the job room's band lists for this viewer, the company's own standing proposals that are not mutual included; null while new matching is paused at zero credit (the line folds with the band, D-136 (2)). */
  peopleCount: number | null;
};

/**
 * What the staff home renders. An evaluator's page carries no management data: `board` and `dayOneHref` are null.
 * A non-evaluator's may also carry the data of the module's line in the status strip, under the point's id
 * (`homeStatusStripPoint`), read back with `webFragmentData`.
 */
export interface StaffHomeData {
  shell: StaffShellData;
  top: EmployerDecisionsTop;
  advanceVerdicts: Record<string, AdvanceVerdict>;
  board: BoardJobView[] | null;
  /** This week's considered candidates over the published jobs; null for an evaluator and before the first match. */
  weekConsidered: number | null;
  dayOneHref: EmployerDayOneHref | null;
}

/**
 * Throws the onboarding redirect for a not-yet-onboarded member, the same
 * Location the staff shell's gate answers with (the home carries no
 * destination, only a settings tab).
 */
export async function loadStaffHome(staff: StaffSession, request: Request): Promise<StaffHomeData> {
  const shell = await loadStaffShellData(staff);
  // The staff home sits outside the staff shell, so it enforces onboarding
  // itself: a not-yet-onboarded member resumes their linear flow instead of
  // reading the board.
  if (!shell.onboarded) {
    throw redirect(staffFirstRunLocation(staffOnboardingStartPath(shell.isAdmin), request));
  }
  // The zone previews the queue per kind (the candidate home's
  // shape): the top three of each standing kind with the kind's total;
  // the seeAll total is the shell's ledger count — the same predicates,
  // no second aggregation. The matched section's shown cards record
  // their exposure here.
  const top = await listStaffDecisionsTop(staff, {
    perKind: 3,
    exposure: true,
    matchingPaused: shell.matchingPaused,
  });
  // The advance cards' verdict material — server-folded, verdict
  // words only. An evaluator's page carries no advance entries, so this
  // reads nothing for them.
  const advanceVerdicts = await loadStaffAdvanceVerdicts(staff, top.advance.entries);
  if (shell.isEvaluator) {
    // Do not load or expose management data for evaluators.
    return {
      shell,
      top,
      advanceVerdicts,
      board: null,
      weekConsidered: null,
      dayOneHref: null,
    };
  }
  const board = await loadJobBoardGroups({ organizationId: staff.organizationId }, staff.personId);
  const publishedJobIds = board.flatMap((job) => (job.published ? [job.jobId] : []));
  const weekConsidered = await loadWeekConsidered(
    { organizationId: staff.organizationId },
    staff.personId,
    publishedJobIds,
  );
  // Candidate count for this job (D-132): the band's row count per published job
  // — the matched candidates' set plus the company's own standing proposals,
  // so the board and the room's band say one number. At zero credit the band
  // folds (D-136 (2)), so the line is not read at all.
  const peopleCounts = shell.matchingPaused
    ? null
    : await countStaffRoomPeopleByJob(staff, publishedJobIds);
  // Person chips ride display-resolved views: ONE batch
  // presign for every owner and stale addressee, and the wire carries
  // `{ name, avatarUrl }` only — no personId leaves the loader.
  const chipAvatarUrls = await presignPersonAvatarUrls(
    board.flatMap((job) => [
      ...(job.owners ?? []).map((owner) => owner.personId),
      ...job.staleDecisionAddressees.map((addressee) => addressee.personId),
    ]),
  );
  const toChipPerson = (person: { personId: string; name: string }): BoardPersonView => ({
    name: person.name,
    avatarUrl: chipAvatarUrls.get(person.personId) ?? null,
  });
  const boardView: BoardJobView[] = board.map((job) => ({
    ...job,
    owners: job.owners === null ? null : job.owners.map(toChipPerson),
    staleDecisionAddressees: job.staleDecisionAddressees.map(toChipPerson),
    peopleCount: peopleCounts === null ? null : (peopleCounts.get(job.jobId) ?? 0),
  }));
  const dayOneHref = board.some((job) => job.published)
    ? null
    : await employerDayOneHref({ organizationId: staff.organizationId });
  return {
    shell,
    top,
    advanceVerdicts,
    board: boardView,
    weekConsidered,
    dayOneHref,
    // What a module's line at the end of the status strip renders from —
    // nothing in a build without one. Asked here only: an evaluator's strip
    // is the role cell alone, so their branch above asks nothing.
    ...(await loadWebFragment(homeStatusStripPoint, {
      organizationId: staff.organizationId,
      personId: staff.personId,
    })),
  };
}
