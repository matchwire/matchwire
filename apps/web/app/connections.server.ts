import { mcpOAuthResource } from "./auth/mcp-oauth.server";
import { ogImageOrigin } from "./i18n/og.server";
import { webUrl, operatorHelp } from "./operator-help.server";
import {
  deletePersonWebhookEndpoint,
  getDb,
  listOAuthConnectionsForPerson,
  listPersonWebhookEndpointsWithRegistrant,
  type PersonOAuthConnection,
  PersonWebhookEndpointRefusedError,
  revokeOAuthConnectionForPerson,
} from "@matchwire/db";
import type { DeliveryEndpointView } from "./components/settings/delivery-endpoints-list";
import { grantedAddedScopeLabels } from "./auth/added-scope-labels.server";
import { describeGrant, type Seat } from "./auth/oauth-permissions";
import { evaluatorConsentScopes } from "./auth/staff-consent-groups";
import type { SupportedLocale } from "./i18n/config";

/**
 * Server-side connection data access (ADR-0077): the candidate's own OAuth
 * connections. React Router loaders/actions call the `@matchwire/db` choke
 * points directly, keyed on the PERSON alone — a candidate belongs to no
 * organization (ADR-0070). `personId` always comes from the session, never
 * the form. The API keys a module issues are that module's to list and revoke
 * (the fragment at `settings-ai.keys` and its route).
 */

export async function loadOAuthConnections(personId: string) {
  return await listOAuthConnectionsForPerson(getDb(), personId);
}

export function connectionView(
  row: PersonOAuthConnection,
  realm: "candidate" | "employer",
  seat: Seat | null,
  locale: SupportedLocale,
  translate: (key: string) => string,
) {
  const labels = grantedAddedScopeLabels(realm, locale, row.scopes);
  const describe = (as: Seat, grant: string[]) =>
    describeGrant(as, grant, labels, translate, "settings").permissions;
  const permissions = describe(realm === "candidate" ? "candidate" : "full", row.scopes);
  const usable =
    row.disabled || !seat
      ? []
      : seat === "evaluator"
        ? describe(seat, evaluatorConsentScopes(row.scopes))
        : null;
  return {
    clientId: row.clientId,
    clientName: row.clientName,
    connectedAt: row.connectedAt.toISOString(),
    permissions,
    usable,
  };
}

/**
 * Revoke one OAuth connection (consent + every token for the client), with
 * the delivery endpoints the client registered for the person; the answer
 * counts those endpoints. Person-scoped and idempotent inside the choke
 * point — someone else's client or an unknown one is a silent no-op.
 */
export async function revokeOAuthConnection(
  personId: string,
  clientId: string,
): Promise<{ endpointsDeleted: number }> {
  return await revokeOAuthConnectionForPerson(getDb(), personId, clientId);
}

/**
 * The person's delivery endpoints as their Settings list shows them: the
 * address, when it was registered, whether it receives now, and the app that
 * registered it. The signing secret never leaves the database layer.
 */
export async function loadDeliveryEndpoints(personId: string): Promise<DeliveryEndpointView[]> {
  const rows = await listPersonWebhookEndpointsWithRegistrant(getDb(), personId);
  return rows.map((row) => ({
    id: row.id,
    url: row.url,
    registeredAt: row.createdAt.toISOString(),
    // The breaker's stop outranks the switch: reactivating clears both.
    state: row.autoDisabledAt !== null ? "stopped" : row.active ? "receiving" : "paused",
    registrant:
      row.registeredClientId === null
        ? { kind: "unrecorded" }
        : { kind: "app", clientId: row.registeredClientId, name: row.registeredClientName },
  }));
}

/**
 * Delete one of the person's delivery endpoints: the same choke point the
 * tool `delete_person_webhook_endpoint` calls, so the screen and the person's
 * AI hold one power. An endpoint that is gone, or that belongs to someone
 * else, is a silent no-op: the answer tells nothing about other people's
 * endpoints.
 */
export async function deleteDeliveryEndpoint(personId: string, endpointId: string): Promise<void> {
  try {
    await deletePersonWebhookEndpoint(getDb(), personId, endpointId);
  } catch (error) {
    if (
      error instanceof PersonWebhookEndpointRefusedError &&
      error.reason === "endpoint_not_found"
    ) {
      return;
    }
    throw error;
  }
}

export interface McpConnectUrlEnv {
  MW_PUBLIC_BACKEND_URL?: string;
}

/** Canonical resource for OAuth. The UI checks the configured origin separately. */
export function mcpConnectUrl(env: McpConnectUrlEnv = process.env): string | null {
  const origin = env.MW_PUBLIC_BACKEND_URL;
  if (origin === undefined || origin.trim() === "") return null;
  try {
    return new URL("/mcp", origin).href;
  } catch {
    // A malformed env is a config error, not a place to emit a broken URL.
    return null;
  }
}

/**
 * The EMPLOYER MCP connect URL — `<MW_PUBLIC_BACKEND_URL>/mcp/org` — or null
 * when the env is unset ({@link mcpConnectUrl}'s posture on the staff lane). Same env,
 * different path: the two realms' resources live on one
 * backend origin, and each realm's RFC 8707 check validates against ITS URL,
 * so a candidate-resource token request can never pass the employer token
 * endpoint.
 */
export function orgMcpConnectUrl(env: McpConnectUrlEnv = process.env): string | null {
  const origin = env.MW_PUBLIC_BACKEND_URL;
  if (origin === undefined || origin.trim() === "") return null;
  try {
    return new URL("/mcp/org", origin).href;
  } catch {
    return null;
  }
}

function displayedEndpoint(role: "candidate" | "employer") {
  const url = webUrl(process.env.MW_PUBLIC_BACKEND_URL);
  if (url?.pathname !== "/" || /[?#]/.test(url.href)) return null;
  const path = role === "candidate" ? "/mcp" : "/mcp/org";
  try {
    // Only test a configured origin. OAuth's local fallback is never a public address.
    return mcpOAuthResource(new URL(path, url).href, path);
  } catch {
    return null;
  }
}

export function connectionGuide(
  request: Request,
  locale: SupportedLocale,
  role: "candidate" | "employer",
) {
  return {
    mcpUrl: displayedEndpoint(role),
    docsUrls: operatorHelp(ogImageOrigin(request), locale).guides(role),
  };
}
