import { countPublishedJobsInFrame, getDb } from "@matchwire/db";
import { jobFrameSchema } from "@matchwire/schema";
import { data } from "react-router";
import { guardPostedRead } from "../lib/transport-failure";
import { getCandidateSession } from "../session.server";
import type { Route } from "./+types/api-job-frame-count";

/**
 * Candidate-only POST endpoint for a debounced count of published jobs inside
 * an edited preference frame. A frame is nested structured data, so the route
 * accepts JSON and validates it directly instead of adding a URL codec.
 * Responses are uncached and time-dependent. Counts are aggregates rather
 * than result sets, so they do not record impressions (ADR-0072).
 */
export async function action({ request }: Route.ActionArgs) {
  const session = await getCandidateSession(request);
  if (session === null) {
    throw data({ error: "unauthorized" }, { status: 401 });
  }
  const body: unknown = await request.json().catch(() => null);
  const frame = jobFrameSchema.safeParse(body);
  if (!frame.success) {
    // typed 400 — never a 500 (the candidates-count `invalid_search` posture).
    throw data({ error: "invalid_frame" }, { status: 400 });
  }
  return await countPublishedJobsInFrame(getDb(), frame.data);
}

/**
 * A recount cut off before the server's answer stays out of the boundary and
 * out of the page's "could not send" Banner: it is a read (D-295).
 */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardPostedRead(serverAction);
}

export async function loader() {
  return new Response(null, { status: 405, headers: { Allow: "POST" } });
}
