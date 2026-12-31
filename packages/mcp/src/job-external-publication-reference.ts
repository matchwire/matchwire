import type { JobExternalPublicationReference } from "@matchwire/db";
import { employerViewer } from "./employer-viewer";
import { noSuchJobRefusal } from "./job-posting-tools";
import { type ToolContext, ToolRefusedError } from "./tool";

/**
 * The ONE function that turns an authenticated MCP caller into the
 * `JobExternalPublicationReference` the external-publication write choke
 * re-verifies inside its own transaction (ADR-0082; the reference is a
 * server-only type, never a request schema). The web builds the `ui` arm
 * from the staff session; this builds the `api` and `oauth` arms from the
 * credential identity the resolver carried (ADR-0080): the api key names
 * `api_credentials.id`, the staff OAuth token names its row, user and client.
 *
 * Two refusals, deliberately shaped:
 *
 * - An UNBOUND service key (`personId === null`) has nobody to attribute the
 *   permission to, so the choke would refuse it — but saying so would tell a
 *   key operator which jobs exist and which acts are gated. It receives the
 *   same stable `not_found` a job the caller cannot see receives, byte for
 *   byte, so the existence oracle stays closed.
 * - A context WITHOUT a credential identity is a server-composition bug
 *   (every production resolver states one; only a hand-built test context
 *   can omit it) and surfaces as `internal`, the `employerViewer` posture
 *   for a caller that resolved without an organization.
 */
export function jobExternalPublicationReference(ctx: ToolContext): JobExternalPublicationReference {
  const { organizationId } = employerViewer(ctx.viewer);
  const { personId, identity } = ctx.credential;
  if (personId === null) throw noSuchJobRefusal();
  if (identity === undefined || identity === null) {
    throw new ToolRefusedError(
      "this write attributes itself to the caller's credential, and the caller resolved without one",
      { code: "internal" },
    );
  }
  return identity.kind === "api"
    ? { kind: "api", organizationId, personId, credentialId: identity.credentialId }
    : {
        kind: "oauth",
        organizationId,
        personId,
        credentialId: identity.credentialId,
        userId: identity.userId,
        clientId: identity.clientId,
      };
}
