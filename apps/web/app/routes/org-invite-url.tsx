import { data } from "react-router";
import { orgActionErrorLabel } from "../components/org-action-labels";
import { getInstance } from "../i18n/i18next.server";
import { readInvitationUrl, requireOrgAdmin } from "../org.server";
import type { Route } from "./+types/org-invite-url";

/**
 * The invites tab's "copy invitation URL" (ADR-0245): an admin-gated POST
 * that answers the pending row's SAME invitation URL for as long as the
 * invitation is valid — the URL never rides in loader data and is never
 * drawn on the page; the client asks for it at the moment of copying and
 * writes the one response to the clipboard (as a bodyless form-encoded POST,
 * since the root content-type gate admits only form media types). No loader,
 * so a GET is refused by the router; no default export: this is wire, never
 * a rendered page.
 * Refusals are the request-bound catalog sentences the members page's
 * banner shows: the row is no longer pending (accepted, revoked, expired,
 * another organization's, unknown), or its seal cannot be read (written
 * before the seal existed, or under a rotated root) — re-send it.
 */
export async function action({ request, params, context }: Route.ActionArgs) {
  const { t } = getInstance(context);
  const gate = await requireOrgAdmin(request);
  if (!gate.ok) {
    return data({ error: t("org:errors.adminOnly") }, { status: 403 });
  }
  const result = await readInvitationUrl(gate.context, {
    invitationId: params.invitationId,
    origin: new URL(request.url).origin,
  });
  if ("error" in result) {
    return data({ error: orgActionErrorLabel(t, result.error) }, { status: 400 });
  }
  return { inviteUrl: result.inviteUrl };
}
