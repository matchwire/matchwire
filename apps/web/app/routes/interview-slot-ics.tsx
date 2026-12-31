import {
  buildInterviewSlotIcs,
  getDb,
  getInterviewSlotCalendarFacts,
  INTERVIEW_SLOT_ICS_FILENAME,
  type InterviewSlotCalendarFacts,
} from "@matchwire/db";
import { formatJobContactText } from "@matchwire/schema";
import { data } from "react-router";
import { getInstance } from "../i18n/i18next.server";
import { requireFullStaff } from "../org.server";
import { requireCandidateSession } from "../session.server";
import { loadInterviewSlotCalendarFactsAsStaff } from "../staff-record-visibility.server";
import { getStaffSession } from "../staff-session.server";
import type { Route } from "./+types/interview-slot-ics";

/**
 * Confirmed interview slot ICS download — a realm-shared
 * resource route serving the same METHOD:PUBLISH object the confirmation
 * mail attaches (same deterministic UID). The realm branch is by
 * session: a staff session wins (evaluator refused by
 * `requireFullStaff`, which reuses the probe's session — no second auth
 * round-trip), otherwise the candidate session must own the slot —
 * ownership is re-resolved server-side from the slot's candidacy
 * (person-scoped: a candidate session's `organizationId` floats to the org
 * of the latest conversation, so it must never gate a slot read), never
 * trusted from the URL. A staff session reads the slot as that staff member
 * (ADR-0149). Only a currently-`confirmed` slot answers 200; non-confirmed,
 * other-person, other-organization, on a job the staff member cannot see,
 * on an agreed-terms seat that does not exist for them, nonexistent, and
 * garbage ids are ONE indistinguishable 404 (no existence oracle). A staff
 * member on such a seat's staff who reads no period of its chat gets the file
 * without the room's link. Cancellation is
 * distributed by mail only.
 */
export async function loader({ request, params, context }: Route.LoaderArgs) {
  const staffSession = await getStaffSession(request);
  let facts: InterviewSlotCalendarFacts | null;
  let realm: "staff" | "candidate";
  // A staff member on an agreed-terms seat's staff who reads no period of its chat
  // is served the interview without a room to link (ADR-0229).
  let roomWithheld = false;
  if (staffSession !== null) {
    const session = await requireFullStaff(request, context, {
      session: staffSession,
    });
    // Read as this staff member: a slot on a job they cannot see is a slot
    // nothing holds (ADR-0149).
    const read = await loadInterviewSlotCalendarFactsAsStaff(
      { organizationId: session.organizationId },
      session.personId,
      params.slotId,
    );
    facts = read?.facts ?? null;
    roomWithheld = read?.roomWithheld === true;
    realm = "staff";
  } else {
    const session = await requireCandidateSession(request);
    // Person scope: ownership is the candidacy's person — the session's
    // floating `organizationId` (latest-conversation org) must not turn a
    // legitimate slot in another organization into a 404.
    facts = await getInterviewSlotCalendarFacts(
      getDb(),
      { personId: session.personId },
      params.slotId,
    );
    realm = "candidate";
  }
  // An agreement seat's room is its chat: a seat with neither a job nor a chat
  // has no room to link and no calendar file to serve (structurally unreached).
  if (
    facts === null ||
    facts.slot.status !== "confirmed" ||
    (facts.jobId === null && facts.threadId === null && !roomWithheld)
  ) {
    throw data(null, { status: 404 });
  }

  // B2: only mutually-confirmed facts, localized for the VIEWER — the
  // candidate sees the job+organization pair (or the agreed terms and the
  // organization on an agreement seat, ADR-0229), staff see the candidate's
  // display name. Both summaries identify the interview. The viewer's own room is
  // the link target: the job's rooms on a job seat, the agreement's chat on
  // an agreement seat.
  const { t } = getInstance(context);
  const summary =
    realm === "candidate"
      ? facts.jobTitle !== null
        ? t("common:ics.summaryInterviewJob", {
            jobTitle: facts.jobTitle,
            organizationName: facts.organizationName,
          })
        : t("common:ics.summaryInterviewAgreedTerms", {
            organizationName: facts.organizationName,
          })
      : t("common:ics.summaryInterviewCandidate", { name: facts.candidateName });
  const roomPath =
    facts.jobId !== null
      ? realm === "candidate"
        ? `/engagements/${facts.jobId}`
        : `/jobs/${facts.jobId}/pipeline/${facts.candidacyId}`
      : facts.threadId === null
        ? null
        : realm === "candidate"
          ? `/conversations/${facts.threadId}`
          : `/messages/${facts.threadId}`;
  const url = roomPath === null ? null : `${new URL(request.url).origin}${roomPath}`;
  // The employer's day-of contact (ADR-0217) rides the CANDIDATE's file only:
  // staff never carry their own contact into their own calendar.
  const dayOfContact = realm === "candidate" ? facts.dayOfContact : null;
  const description = [
    t("common:ics.description"),
    ...(dayOfContact === null
      ? []
      : [t("common:ics.dayOfContact", { contact: formatJobContactText(dayOfContact) })]),
    ...(url === null ? [] : [url]),
  ].join("\n");
  const body = buildInterviewSlotIcs({
    slotId: facts.slot.id,
    startsAt: facts.slot.startsAt,
    endsAt: facts.slot.endsAt,
    summary,
    description,
    url,
    method: "publish",
    // `confirmedAt` is structurally set on a confirmed slot; updatedAt only
    // backs a defensively-inconsistent row.
    dtstamp: facts.slot.confirmedAt ?? facts.slot.updatedAt,
  });
  return new Response(body, {
    headers: {
      "Content-Type": "text/calendar; charset=utf-8; method=PUBLISH",
      "Content-Disposition": `attachment; filename="${INTERVIEW_SLOT_ICS_FILENAME}"`,
    },
  });
}

/** GET-only resource: every mutation verb is a 405 (nothing here has side effects). */
export async function action() {
  throw data(null, { status: 405 });
}
