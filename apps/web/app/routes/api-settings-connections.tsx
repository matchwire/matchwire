import { data } from "react-router";
import { disconnectCalendarConnection, loadCalendarSettings } from "../calendar-connections.server";
import type { ConnectionsSettingsData } from "../components/settings/connections-settings";
import { getInstance } from "../i18n/i18next.server";
import { guardRead, guardTransport } from "../lib/transport-failure";
import { requireCandidateSession } from "../session.server";
import type { Route } from "./+types/api-settings-connections";

/**
 * Return only calendar connection data to this tab. Agent credentials have a separate
 * endpoint.
 */

export async function loader({ request }: Route.LoaderArgs) {
  const session = await requireCandidateSession(request);
  return {
    // The calendar group's token-free slice (ADR-0169); unconfigured keeps the
    // group unrendered rather than half-lit.
    calendar: await loadCalendarSettings(session.personId),
  } satisfies ConnectionsSettingsData;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function action({ request, context }: Route.ActionArgs) {
  const session = await requireCandidateSession(request);
  const { t } = getInstance(context);
  const form = await request.formData();
  if (form.get("_action") === "calendar-disconnect") {
    const id = form.get("id");
    if (typeof id !== "string" || !UUID_PATTERN.test(id)) {
      return data({ error: t("connections:invalidSubmission") }, { status: 400 });
    }
    // Person-scoped and idempotent: somebody else's or an already-gone id is a
    // silent no-op; the upstream revoke is best-effort and never blocks.
    await disconnectCalendarConnection(session.personId, id);
    return { ok: true as const };
  }
  return data({ error: t("connections:invalidSubmission") }, { status: 400 });
}

/** A read cut off before the server's answer stays in the tab that reads it (D-295). */
export async function clientLoader({ serverLoader }: Route.ClientLoaderArgs) {
  return guardRead(serverLoader);
}

/** A send cut off before the server's verdict stays in the tab (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
