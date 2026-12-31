import type { CandidateAvailabilityFit } from "@matchwire/schema";
import { data } from "react-router";
import { guardRead } from "../lib/transport-failure";
import { requireFullStaff } from "../org.server";
import { loadSlotFit } from "../slot-proposal.server";
import type { Route } from "./+types/org-slot-fit";

/**
 * `GET /org/slot-fit?candidacyId=|threadId=&startsAt=&endsAt=` — the per-slot
 * word beside the company's two propose forms (D-139): whether the
 * typed interval sits inside the candidate's registered availability,
 * `unknown` while nothing is registered. One word, nothing else: no row, no
 * interval, no list. The candidate is resolved from the record the form
 * belongs to (a candidacy or a chat the session staff member may read), so
 * the query names no person; a record the viewer cannot read, a malformed
 * instant or a reversed interval is the same `unknown` — the note simply
 * stays away, and the form still submits (the proposal is the company's).
 * Asked interval by interval this is an oracle over the candidate's list;
 * the db read's header records that residue. No default export: this is
 * wire, never a rendered page.
 */

interface FitAnswer {
  fit: CandidateAvailabilityFit;
}

const UNKNOWN: FitAnswer = { fit: "unknown" };

function parseInstant(value: string | null): Date | null {
  if (value === null || value === "") return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export async function loader({ request, context }: Route.LoaderArgs): Promise<FitAnswer> {
  const session = await requireFullStaff(request, context);
  const url = new URL(request.url);
  const candidacyId = url.searchParams.get("candidacyId");
  const threadId = url.searchParams.get("threadId");
  const startsAt = parseInstant(url.searchParams.get("startsAt"));
  const endsAt = parseInstant(url.searchParams.get("endsAt"));
  // Exactly one record, a real start, and an end after it when given.
  if (
    (candidacyId === null) === (threadId === null) ||
    startsAt === null ||
    (endsAt !== null && endsAt.getTime() <= startsAt.getTime())
  ) {
    return UNKNOWN;
  }
  const fit = await loadSlotFit({ organizationId: session.organizationId }, session.personId, {
    ...(candidacyId === null ? {} : { candidacyId }),
    ...(threadId === null ? {} : { threadId }),
    startsAt,
    endsAt,
  });
  return fit === null ? UNKNOWN : { fit };
}

/** A read cut off before the server's answer stays in the note's place under the fields (D-295). */
export async function clientLoader({ serverLoader }: Route.ClientLoaderArgs) {
  return guardRead(serverLoader);
}

export async function action() {
  throw data(null, { status: 405, headers: { Allow: "GET" } });
}
