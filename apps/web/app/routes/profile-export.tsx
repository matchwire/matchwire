import { redirect } from "react-router";
import { getLocale } from "../i18n/i18next.server";
import { renderProfileExport } from "../profile-export.server";
import { loadProfile } from "../profile.server";
import { requireCandidateSession, signOutCandidateHeaders } from "../session.server";
import type { Route } from "./+types/profile-export";

/**
 * JSON Resume self-export (GDPR Art. 20) is a resource route: the session's
 * own canonical profile is projected through `toJsonResume` by
 * `renderProfileExport`, with each occupation reference's display name filled
 * in the person's saved locale; the current auth-session email is supplied
 * separately at this self-only boundary. The round-trip is defined on the
 * stored document (ADR-0065): the export, imported and passed through the
 * save choke's strip, is the stored profile. Served as a download. Provided
 * data only — no scores, no capture, no consent history (structural: the
 * projector's input is the profile). No other person is addressable.
 */
export async function loader({ request, context }: Route.LoaderArgs) {
  const session = await requireCandidateSession(request);
  const record = await loadProfile(session.personId);
  if (record === null) {
    // Person erased (e.g. in another tab): sign out cleanly, never 500.
    throw redirect("/signin", { headers: await signOutCandidateHeaders(request) });
  }
  const body = await renderProfileExport({
    personId: session.personId,
    resume: record.resume,
    email: session.email,
    requestLocale: getLocale(context),
  });
  return new Response(body, {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": 'attachment; filename="matchwire-resume.json"',
    },
  });
}
