import { getDb, holdsOrganizationSeat } from "@matchwire/db";
import { data, redirect } from "react-router";
import { getInstance } from "../i18n/i18next.server";
import { deleteCandidateAccountForPerson, loadProfile } from "../profile.server";
import { guardRead, guardTransport } from "../lib/transport-failure";
import { requireCandidateSession, signOutCandidateHeaders } from "../session.server";
import type { Route } from "./+types/api-settings-data";

/**
 * The settings modal's data tab: read = the display name the two-step
 * deletion question addresses plus `keepsOrganizationSeat` — whether the
 * person also stands on the organization side, which decides what the tab
 * enumerates (a candidate-account CLOSE that leaves the person and their
 * seat, or the whole person's erasure); write = the candidate door
 * `deleteCandidateAccount` (ADR-0219), which makes the same fork
 * server-side. Success destroys the candidate session and redirects — a
 * fetcher submission follows the redirect, so the modal's confirm lands on
 * `/signin` exactly like the page form did. A typed refusal returns 400
 * with the session intact and zero writes (`last_admin` can only arrive
 * from a seat granted mid-erasure — the close never guards). Export stays
 * the `/profile/export` document download — no tool here. No default
 * export: this is wire, never a rendered page.
 */
export async function loader({ request }: Route.LoaderArgs) {
  const session = await requireCandidateSession(request);
  const record = await loadProfile(session.personId);
  if (record === null) {
    // Person erased mid-session: restore consistency by signing out.
    throw redirect("/signin", { headers: await signOutCandidateHeaders(request) });
  }
  // A nameless profile addresses the deletion question to the
  // session email instead — the deletion target must stay recognizable.
  return {
    name: record.resume.basics.name ?? session.email,
    keepsOrganizationSeat: await holdsOrganizationSeat(getDb(), session.personId),
  };
}

export async function action({ request, context }: Route.ActionArgs) {
  const session = await requireCandidateSession(request);
  const { t } = getInstance(context);
  const form = await request.formData();
  if (form.get("_action") !== "erase") {
    return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
  }
  const result = await deleteCandidateAccountForPerson(session.personId);
  if ("refused" in result) {
    if (result.refused === "person_not_found") {
      // Already gone (erased elsewhere): sign out cleanly.
      throw redirect("/signin", { headers: await signOutCandidateHeaders(request) });
    }
    // The only renderable refusal is `last_admin` — matched explicitly.
    return data({ refused: result.refused }, { status: 400 });
  }
  // Closed or erased alike, the candidate session is gone: sign out and
  // redirect (the old cookie no longer authenticates).
  throw redirect("/signin", { headers: await signOutCandidateHeaders(request) });
}

/** A read cut off before the server's answer stays in the tab that reads it (D-295). */
export async function clientLoader({ serverLoader }: Route.ClientLoaderArgs) {
  return guardRead(serverLoader);
}

/** A send cut off before the server's verdict stays in the tab (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
