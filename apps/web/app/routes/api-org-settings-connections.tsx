import { getDb, getOrgMembership } from "@matchwire/db";
import { importConnectorProviderSchema, UUID_PATTERN } from "@matchwire/schema";
import { data } from "react-router";
import { disconnectCalendarConnection, loadCalendarSettings } from "../calendar-connections.server";
import type { StaffConnectionsSettingsData } from "../components/settings/staff-connections-settings";
import { disconnectConnector, loadConnectorCards } from "../connector-connections.server";
import { getInstance } from "../i18n/i18next.server";
import { requireFullStaff } from "../org.server";
import { requireStaffSession } from "../staff-session.server";
import { guardRead, guardTransport } from "../lib/transport-failure";
import type { Route } from "./+types/api-org-settings-connections";

/**
 * The STAFF settings modal's connections tab wire: the person's
 * calendar slice (the realm-neutral choke, ADR-0169) plus the organization's
 * outbound source connections as token-free views (ADR-0148) — CONFIGURED
 * providers only, so a dark deployment ships no dead rows. The LOADER holds
 * the bare staff session (an evaluator's modal prefetches this wire too and
 * must receive an honest empty payload, never a 403); the connector WRITE
 * verb re-gates on full staff (`requireFullStaff`) — sources are org assets and
 * their management moved here from the admin-gated org page (ADR-0148
 * revision), while evaluators keep no import lane. Calendar disconnect is
 * person-scoped and idempotent, exactly the candidate wire's shape. Tokens
 * and secrets never enter the payload. No default export: this is wire,
 * never a rendered page.
 */

export async function loader({ request }: Route.LoaderArgs) {
  const session = await requireStaffSession(request);
  const context = { organizationId: session.organizationId };
  const membership = await getOrgMembership(getDb(), context, { personId: session.personId });
  // A missing membership row is structurally out of band — fail closed to
  // the evaluator-shaped empty payload (both sections stay dark).
  const isEvaluator = membership === null || membership.role === "evaluator";
  if (isEvaluator) {
    return {
      isEvaluator: true,
      calendar: { configured: false, connections: [] },
      connectors: [],
    } satisfies StaffConnectionsSettingsData;
  }
  const cards = await loadConnectorCards(context);
  return {
    isEvaluator: false,
    calendar: await loadCalendarSettings(session.personId),
    // Token-free and configured-only: the unconfigured providers' rows never
    // render (dark posture).
    connectors: cards.flatMap((card) =>
      card.configured
        ? [
            {
              provider: card.provider,
              connection:
                card.connection === null
                  ? null
                  : {
                      accountLabel: card.connection.accountLabel,
                      invalid: card.connection.invalid,
                    },
            },
          ]
        : [],
    ),
  } satisfies StaffConnectionsSettingsData;
}

export async function action({ request, context }: Route.ActionArgs) {
  const { t } = getInstance(context);
  const form = await request.formData();
  const intent = form.get("_action");

  if (intent === "calendar-disconnect") {
    const session = await requireStaffSession(request);
    const id = form.get("id");
    if (typeof id !== "string" || !UUID_PATTERN.test(id)) {
      return data({ error: t("connections:invalidSubmission") }, { status: 400 });
    }
    // Person-scoped and idempotent: somebody else's or an already-gone id is a
    // silent no-op; the upstream revoke is best-effort and never blocks.
    await disconnectCalendarConnection(session.personId, id);
    return { ok: true as const };
  }

  if (intent === "connector-disconnect") {
    // Sources are org assets: the write is a FULL STAFF act (ADR-0148 — the
    // admin re-gate retired with the org page; evaluators are refused here).
    const session = await requireFullStaff(request, context);
    const provider = importConnectorProviderSchema.safeParse(form.get("provider"));
    if (!provider.success) {
      return data({ error: t("connections:invalidSubmission") }, { status: 400 });
    }
    // Organization-scoped and idempotent: an already-gone connection is a
    // silent no-op, so a stale form never 500s.
    await disconnectConnector({ organizationId: session.organizationId }, provider.data);
    return { ok: true as const };
  }

  return data({ error: t("connections:invalidSubmission") }, { status: 400 });
}

/** A read cut off before the server's answer stays in the tab that reads it (D-295). */
export async function clientLoader({ serverLoader }: Route.ClientLoaderArgs) {
  return guardRead(serverLoader);
}

/** A send cut off before the server's verdict stays in the face (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
