import {
  type ConnectorDeps,
  connectorScopeSatisfied,
  getConnectorCredentials,
  importConnectors,
  isConnectorConfigured,
} from "@matchwire/connectors";
import {
  connectOrgSource,
  deleteOrgSourceConnection,
  getDb,
  listOrgSourceConnections,
  listOrgSourceConnectionsAtErasure,
  type OrgSourceConnectionAtErasure,
} from "@matchwire/db";
import {
  type DisclosureContext,
  type ImportConnectorProvider,
  importConnectorProviderSchema,
} from "@matchwire/schema";
import { randomUUID } from "node:crypto";
import { data, redirect } from "react-router";
import { staffSettingsHref } from "./components/settings-params";
import { errorLogMessage } from "./error-log.server";
import { SCRATCH_ORIGIN } from "./lib/candidate-home";

/**
 * Server tier for the organization's outbound source connections (ADR-0148):
 * the connect 303 (nonce state cookie), the OAuth callback completion, the
 * disconnect with best-effort revoke, and the token-free card views the
 * settings modal's connections-tab wire ships. Tokens and client
 * secrets never enter loader data, URLs, or HTML — the only client-bound
 * read is {@link loadConnectorCards}'s projection.
 */

export const CONNECTOR_STATE_COOKIE = "mw_connector_state";
/** The authorize round-trip budget; a stale cookie simply restarts the flow. */
const CONNECTOR_STATE_MAX_AGE_SECONDS = 600;

/** The banner vocabulary the connections tab renders — a URL param is only a presentation hint. */
type ConnectorCallbackFailure = "denied" | "exchange";

const cookieAttributes = (maxAge: number): string => {
  const attributes = ["Path=/", `Max-Age=${maxAge}`, "SameSite=Lax", "HttpOnly"];
  if (process.env.NODE_ENV === "production") attributes.push("Secure");
  return attributes.join("; ");
};

export function connectorStateCookieHeader(
  provider: ImportConnectorProvider,
  nonce: string,
): string {
  return `${CONNECTOR_STATE_COOKIE}=${provider}:${nonce}; ${cookieAttributes(CONNECTOR_STATE_MAX_AGE_SECONDS)}`;
}

function clearConnectorStateHeader(): string {
  return `${CONNECTOR_STATE_COOKIE}=; ${cookieAttributes(0)}`;
}

/** The parsed state cookie, or null on absence/garbling (never an error surface). */
function readConnectorState(
  cookieHeader: string | null,
): { provider: ImportConnectorProvider; nonce: string } | null {
  if (cookieHeader === null) return null;
  for (const pair of cookieHeader.split(";")) {
    const eq = pair.indexOf("=");
    if (eq === -1 || pair.slice(0, eq).trim() !== CONNECTOR_STATE_COOKIE) continue;
    const value = pair.slice(eq + 1).trim();
    const colon = value.indexOf(":");
    if (colon === -1) return null;
    const provider = importConnectorProviderSchema.safeParse(value.slice(0, colon));
    const nonce = value.slice(colon + 1);
    if (!provider.success || nonce === "") return null;
    return { provider: provider.data, nonce };
  }
  return null;
}

/**
 * The redirect URI providers must have registered:
 * `<MW_PUBLIC_WEB_URL>/org/connections/<provider>/callback`, falling back to
 * the request's own origin for local development.
 */
function connectorRedirectUri(request: Request, provider: ImportConnectorProvider): string {
  const configured = process.env.MW_PUBLIC_WEB_URL;
  const origin =
    configured !== undefined && configured.trim() !== "" ? configured : new URL(request.url).origin;
  return new URL(`/org/connections/${provider}/callback`, origin).href;
}

/** The token-free per-provider card the connections page renders (all providers, configured or not). */
export interface ConnectorCardView {
  provider: ImportConnectorProvider;
  /** env pair present — false renders the honest unconfigured explanation, never a fake button. */
  configured: boolean;
  connection: {
    accountLabel: string;
    invalid: boolean;
  } | null;
}

export async function loadConnectorCards(context: DisclosureContext): Promise<ConnectorCardView[]> {
  const connections = await listOrgSourceConnections(getDb(), context);
  return importConnectorProviderSchema.options.map((provider) => {
    const view = connections.find((connection) => connection.provider === provider);
    return {
      provider,
      configured: isConnectorConfigured(provider),
      connection:
        view === undefined
          ? null
          : {
              accountLabel: view.accountLabel,
              invalid: view.invalid,
            },
    };
  });
}

/** The connections the staff data tab names before a person erases their data. */
export interface ConnectionsAtErasure {
  /** Deleted together with the person. */
  ending: OrgSourceConnectionAtErasure[];
  /** Kept; the person can still disconnect each one in the connections tab. */
  staying: OrgSourceConnectionAtErasure[];
}

/**
 * The connections tab draws configured providers only, so a connection that
 * stays is named only when the person can find it there. One that ends is
 * named in every deployment, because the erasure deletes it in every one.
 */
export async function loadConnectionsAtErasure(personId: string): Promise<ConnectionsAtErasure> {
  const { ending, staying } = await listOrgSourceConnectionsAtErasure(getDb(), personId);
  return {
    ending,
    staying: staying.filter((connection) => isConnectorConfigured(connection.provider)),
  };
}

/**
 * Start the authorize round-trip: mint a nonce, set the one-shot state
 * cookie, and 303 to the provider. The caller (route action) has already
 * enforced the admin gate and the configured-env refusal.
 */
export function startConnectorConnect(
  request: Request,
  provider: ImportConnectorProvider,
): Response {
  const nonce = randomUUID();
  const credentials = getConnectorCredentials(provider);
  const authorizeUrl = importConnectors[provider].authorizeUrl({
    clientId: credentials.clientId,
    redirectUri: connectorRedirectUri(request, provider),
    state: nonce,
  });
  return redirect(authorizeUrl, {
    status: 303,
    headers: { "Set-Cookie": connectorStateCookieHeader(provider, nonce) },
  });
}

/**
 * Complete the callback for an ADMIN-gated request (the route enforces the
 * session — a stolen state cookie alone can never swap a connection).
 * Zero writes before the state check passes, and none for a person who was
 * erased while they were at the provider; every terminal clears the one-shot
 * cookie.
 */
export async function completeConnectorCallback(
  gate: { context: DisclosureContext; personId: string },
  request: Request,
  providerParam: string | undefined,
  deps: ConnectorDeps = {},
): Promise<Response> {
  const provider = importConnectorProviderSchema.safeParse(providerParam);
  if (!provider.success) throw data(null, { status: 404 });
  const url = new URL(request.url);
  const state = url.searchParams.get("state");
  const cookieState = readConnectorState(request.headers.get("cookie"));
  const isForgedOrReplayedCallback =
    state === null ||
    cookieState === null ||
    cookieState.provider !== provider.data ||
    cookieState.nonce !== state;
  if (isForgedOrReplayedCallback) {
    // A forged or replayed callback writes nothing and clears the stale cookie.
    throw data(null, { status: 400, headers: { "Set-Cookie": clearConnectorStateHeader() } });
  }
  if (url.searchParams.get("error") !== null) {
    return failureRedirect("denied");
  }
  const code = url.searchParams.get("code");
  if (code === null) return failureRedirect("exchange");
  try {
    const module = importConnectors[provider.data];
    const credentials = getConnectorCredentials(provider.data);
    const tokens = await module.exchangeCode(
      {
        clientId: credentials.clientId,
        clientSecret: credentials.clientSecret,
        code,
        redirectUri: connectorRedirectUri(request, provider.data),
      },
      deps,
    );
    // A grant the user narrowed on the consent screen (no drive.readonly)
    // never becomes a row: it would only ever 403, and the connector treats 403 as a
    // live grant. The existing connection, if any, stays untouched.
    if (!connectorScopeSatisfied(provider.data, tokens.scope)) return failureRedirect("denied");
    const accountLabel = await module.resolveAccountLabel(tokens, deps);
    const saved = await connectOrgSource(getDb(), gate.context, gate.personId, {
      provider: provider.data,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      accessTokenExpiresAt: tokens.accessTokenExpiresAt,
      scope: tokens.scope,
      accountLabel,
    });
    if (saved === null) return failureRedirect("exchange");
  } catch (error) {
    // Exchange/label/persist failures share one honest banner; the failure's
    // closed sentence goes to the log, never into a URL.
    console.warn(`source-connect: callback failed (${provider.data})`, errorLogMessage(error));
    return failureRedirect("exchange");
  }
  // The management face lives in the settings modal's connections tab: every terminal lands back
  // on the modal's one-shot hint
  // parameters (`?connected=` / `?connector_error=`).
  return redirect(connectorReturnHref("connected", provider.data), {
    headers: { "Set-Cookie": clearConnectorStateHeader() },
  });
}

/** The staff connections tab plus the modal's one-shot hint parameter. */
function connectorReturnHref(param: "connected" | "connector_error", value: string): string {
  const url = new URL(staffSettingsHref("connections"), SCRATCH_ORIGIN);
  url.searchParams.set(param, value);
  return `${url.pathname}${url.search}`;
}

function failureRedirect(reason: ConnectorCallbackFailure): Response {
  return redirect(connectorReturnHref("connector_error", reason), {
    headers: { "Set-Cookie": clearConnectorStateHeader() },
  });
}

/**
 * Delete the connection and best-effort revoke upstream (Google only —
 * Notion has no revoke API). A revoke failure never resurrects the row.
 * Returns whether anything was connected.
 */
export async function disconnectConnector(
  context: DisclosureContext,
  provider: ImportConnectorProvider,
  deps: ConnectorDeps = {},
): Promise<boolean> {
  const deleted = await deleteOrgSourceConnection(getDb(), context, provider);
  if (deleted === null) return false;
  const revoke = importConnectors[provider].revokeToken;
  if (revoke !== undefined) {
    // Revoking the refresh token invalidates the pair; fall back to the access token.
    await revoke({ token: deleted.refreshToken ?? deleted.accessToken }, deps).catch(
      () => undefined,
    );
  }
  return true;
}
