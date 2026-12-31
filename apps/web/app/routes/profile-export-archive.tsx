import { redirect } from "react-router";
import { buildExportArchive } from "../export-archive.server";
import { getLocale } from "../i18n/i18next.server";
import { renderProfileExport } from "../profile-export.server";
import { loadProfile } from "../profile.server";
import { requireCandidateSession, signOutCandidateHeaders } from "../session.server";
import type { Route } from "./+types/profile-export-archive";

/**
 * The materials-inclusive self-export: one zip — the unchanged
 * JSON Resume projection (the same `renderProfileExport` string
 * `/profile/export` serves), the stored material originals, and a manifest.
 * Candidate-session-only like `/profile/export` (no other person is
 * addressable); an erased person gets the same clean sign-out redirect.
 */
export async function loader({ request, context }: Route.LoaderArgs) {
  const session = await requireCandidateSession(request);
  const record = await loadProfile(session.personId);
  if (record === null) {
    throw redirect("/signin", { headers: await signOutCandidateHeaders(request) });
  }
  const resumeJson = await renderProfileExport({
    personId: session.personId,
    resume: record.resume,
    email: session.email,
    requestLocale: getLocale(context),
  });
  const body = await buildExportArchive(session.personId, { resumeJson });
  return new Response(body, {
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": 'attachment; filename="matchwire-export.zip"',
    },
  });
}
