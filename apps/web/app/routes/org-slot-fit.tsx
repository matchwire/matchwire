import type { CandidateAvailabilityFit } from "@matchwire/schema";
import { data } from "react-router";
import { guardRead } from "../lib/transport-failure";
import { requireFullStaff } from "../org.server";
import { loadSlotFit } from "../slot-proposal.server";
import type { Route } from "./+types/org-slot-fit";

/**
 * `GET /org/slot-fit?candidacyId=|threadId=&startsAt=&endsAt=` — the per-slot
 * word beside both forms (D-139). Check confirmed interviews only within
 * shared hours on a record open to proposals. Keep manual entry available
 * even when we cannot check a time.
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
    startsAt.getTime() <= Date.now() ||
    (url.searchParams.has("endsAt") && endsAt === null) ||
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
