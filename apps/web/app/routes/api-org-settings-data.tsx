import {
  ErasureRefusedError,
  erasePerson,
  getDb,
  getPersonName,
  hasCandidateAccount,
  LastAdminError,
  leaveOrganization,
  listSoleAdminOrganizations,
  OrgMemberNotFoundError,
} from "@matchwire/db";
import { data, redirect } from "react-router";
import type { StaffDataSettingsData } from "../components/settings/staff-data-settings";
import { loadConnectionsAtErasure } from "../connector-connections.server";
import { createNonDbErasureEdges } from "../erasure-edges.server";
import { getInstance } from "../i18n/i18next.server";
import { requireStaffSession, signOutStaffHeaders } from "../staff-session.server";
import { guardRead, guardTransport } from "../lib/transport-failure";
import type { Route } from "./+types/api-org-settings-data";

/**
 * The STAFF settings modal's data tab: read = the display name the two-step
 * questions address, `orgOnly` (no candidate-realm account: the canonical
 * predicate is the `candidate_auth_users` row's absence) and, for the
 * org-only person whom the tab offers erasure, the connections to external
 * sources that the erasure ends or leaves (token-free, ADR-0148). The read carries
 * no last-admin judgement — the tab always draws both rows and the server
 * answers the press. Two writes, one per verb:
 *
 * - `_action=erase` = staff self-removal through the one `leaveOrganization`
 *   choke — seat only, never erasure: the person, their settings, the
 *   candidate realm, and the organization's business records all survive.
 * - `_action=erase-person` = the person's OWN full erasure through the one
 *   `erasePerson` choke (ADR-0092) — every organization's seat and the
 *   personal data go together. Offered to org-only staff ONLY: a person
 *   who also holds a candidate account is refused 400 server-side (the
 *   candidate realm's own door is the single erasure surface for them — a
 *   forged POST must not bypass what the UI withholds).
 *
 * The server is the authority (ADR-0091): both verbs answer the last-admin
 * invariant with the typed `last_admin` 400, session intact, zero writes —
 * the same `{ refused }` contract as the candidate data wire. The erasure
 * refusal also carries `orgs`, the names of every organization the person
 * solely administers, read AFTER the refusal and outside its transaction:
 * guidance for the Banner, never the judgement (an admin added in between
 * leaves it empty). Success destroys the staff session and redirects to
 * `/org/signin` (a fetcher submission follows the redirect); a seat or
 * person already gone signs out the stale session the same way. No default
 * export: this is wire, never a rendered page.
 */
export async function loader({ request }: Route.LoaderArgs) {
  const session = await requireStaffSession(request);
  const [name, candidateAccount] = await Promise.all([
    getPersonName(getDb(), session.personId),
    hasCandidateAccount(getDb(), session.personId),
  ]);
  if (name === null) {
    // Person erased mid-session: restore consistency by signing out.
    throw redirect("/org/signin", { headers: await signOutStaffHeaders(request) });
  }
  return {
    name,
    orgOnly: !candidateAccount,
    connections: candidateAccount
      ? { ending: [], staying: [] }
      : await loadConnectionsAtErasure(session.personId),
  } satisfies StaffDataSettingsData;
}

export async function action({ request, context }: Route.ActionArgs) {
  const session = await requireStaffSession(request);
  const { t } = getInstance(context);
  const form = await request.formData();
  const verb = form.get("_action");
  if (verb === "erase-person") {
    if (await hasCandidateAccount(getDb(), session.personId)) {
      // The UI never offers this verb to a candidate-account holder; a
      // forged POST is refused the same as any invalid submission — their
      // one erasure surface stays the candidate realm's own door.
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    try {
      await erasePerson(getDb(), session.personId, createNonDbErasureEdges());
    } catch (error) {
      if (error instanceof ErasureRefusedError) {
        if (error.reason === "person_not_found") {
          // Already gone (erased elsewhere): sign out cleanly.
          throw redirect("/org/signin", { headers: await signOutStaffHeaders(request) });
        }
        // The only renderable refusal is `last_admin` — typed 400, zero
        // writes. The names tell the person WHERE the handover comes first.
        const soleAdminOrganizations = await listSoleAdminOrganizations(getDb(), session.personId);
        return data(
          { refused: error.reason, orgs: soleAdminOrganizations.map((org) => org.name) },
          { status: 400 },
        );
      }
      throw error;
    }
    // The person is gone; the dead session's cookie is cleared on the way out.
    throw redirect("/org/signin", { headers: await signOutStaffHeaders(request) });
  }
  if (verb !== "erase") {
    return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
  }
  try {
    await leaveOrganization(
      getDb(),
      { organizationId: session.organizationId },
      { personId: session.personId },
    );
  } catch (error) {
    if (error instanceof LastAdminError) {
      // Typed refusal, session intact, zero writes.
      return data({ refused: "last_admin" }, { status: 400 });
    }
    if (error instanceof OrgMemberNotFoundError) {
      // The seat is already gone (removed elsewhere): sign out cleanly.
      throw redirect("/org/signin", { headers: await signOutStaffHeaders(request) });
    }
    throw error;
  }
  // Success destroys the session and redirects (the old cookie no longer authenticates).
  throw redirect("/org/signin", { headers: await signOutStaffHeaders(request) });
}

/** A read cut off before the server's answer stays in the tab that reads it (D-295). */
export async function clientLoader({ serverLoader }: Route.ClientLoaderArgs) {
  return guardRead(serverLoader);
}

/** A send cut off before the server's verdict stays in the face (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
