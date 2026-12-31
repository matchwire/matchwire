import { randomUUID } from "node:crypto";
import {
  type ConnectorDeps,
  connectorScopeSatisfied,
  connectorTokenStore,
  exchangeGoogleCalendarCode,
  fetchGoogleCalendarFreeBusy,
  freshConnectorAccessToken,
  getConnectorCredentials,
  type GoogleCalendarBusyInterval,
  googleCalendarAuthorizeUrl,
  isConnectorAuthError,
  isConnectorConfigured,
  revokeGoogleCalendarToken,
} from "@matchwire/connectors";
import {
  deletePersonCalendarConnection,
  getDb,
  listPersonCalendarConnectionRows,
  listPersonCalendarConnections,
  markPersonCalendarConnectionInvalid,
  type PersonCalendarConnection,
  updatePersonCalendarConnectionTokens,
  upsertPersonCalendarConnection,
} from "@matchwire/db";
import { data, redirect } from "react-router";
import { errorLogMessage } from "./error-log.server";
import { candidateSettingsHref, staffSettingsHref } from "./components/settings-params";
import { SCRATCH_ORIGIN } from "./lib/candidate-home";

/**
 * Use the same calendar connection flow for both realms. Keep tokens on the server,
 * validate the callback state and revoke the provider grant on disconnect when possible
 * (ADR-0169).
 */

/** Which realm's connect surface runs the flow — the only variance points are the callback path and the state cookie name. */
export type CalendarConnectRealm = "candidate" | "staff";

/**
 * Cookie names are per realm (the org axis's `mw_connector_state` split,
 * same reason): both realms' sessions legitimately coexist in one browser,
 * and two concurrent connect flows must never trip each other's callback.
 */
const REALM_FLOWS: Record<CalendarConnectRealm, { stateCookie: string; callbackPath: string }> = {
  candidate: {
    stateCookie: "mw_calendar_state",
    callbackPath: "/settings/connections/google-calendar/callback",
  },
  staff: {
    stateCookie: "mw_org_calendar_state",
    callbackPath: "/org/settings/connections/google-calendar/callback",
  },
};

export const CALENDAR_STATE_COOKIE = REALM_FLOWS.candidate.stateCookie;
export const STAFF_CALENDAR_STATE_COOKIE = REALM_FLOWS.staff.stateCookie;
/** The authorize round-trip budget; a stale cookie simply restarts the flow. */
const CALENDAR_STATE_MAX_AGE_SECONDS = 600;

const CALENDAR_PROVIDER = "google_calendar";

/** The banner vocabulary the settings calendar group renders — a URL param is only a presentation hint. */
type CalendarCallbackFailure = "denied" | "policy" | "exchange";

/** Google's Workspace-restriction refusals — the one failure a person cannot fix alone. */
const WORKSPACE_POLICY_ERRORS = new Set(["admin_policy_enforced", "org_internal"]);

const cookieAttributes = (maxAge: number): string => {
  const attributes = ["Path=/", `Max-Age=${maxAge}`, "SameSite=Lax", "HttpOnly"];
  if (process.env.NODE_ENV === "production") attributes.push("Secure");
  return attributes.join("; ");
};

export function calendarStateCookieHeader(
  nonce: string,
  realm: CalendarConnectRealm = "candidate",
): string {
  return `${REALM_FLOWS[realm].stateCookie}=${CALENDAR_PROVIDER}:${nonce}; ${cookieAttributes(CALENDAR_STATE_MAX_AGE_SECONDS)}`;
}

function clearCalendarStateHeader(realm: CalendarConnectRealm = "candidate"): string {
  return `${REALM_FLOWS[realm].stateCookie}=; ${cookieAttributes(0)}`;
}

/** The parsed state cookie's nonce, or null on absence/garbling (never an error surface). */
export function readCalendarState(
  cookieHeader: string | null,
  realm: CalendarConnectRealm = "candidate",
): { nonce: string } | null {
  if (cookieHeader === null) return null;
  for (const pair of cookieHeader.split(";")) {
    const eq = pair.indexOf("=");
    if (eq === -1 || pair.slice(0, eq).trim() !== REALM_FLOWS[realm].stateCookie) continue;
    const value = pair.slice(eq + 1).trim();
    const colon = value.indexOf(":");
    if (colon === -1) return null;
    const nonce = value.slice(colon + 1);
    if (value.slice(0, colon) !== CALENDAR_PROVIDER || nonce === "") return null;
    return { nonce };
  }
  return null;
}

/**
 * The redirect URI the Google client must have registered — the realm's own
 * callback path under `<MW_PUBLIC_WEB_URL>` (both paths are registered on
 * the ONE calendar client), falling back to the request's own origin for
 * local development.
 */
function calendarRedirectUri(request: Request, realm: CalendarConnectRealm = "candidate"): string {
  const configured = process.env.MW_PUBLIC_WEB_URL;
  const origin =
    configured !== undefined && configured.trim() !== "" ? configured : new URL(request.url).origin;
  return new URL(REALM_FLOWS[realm].callbackPath, origin).href;
}

/** env pair present — false keeps every calendar surface dark (the `isStorageConfigured` degrade family). */
export function isCalendarConfigured(): boolean {
  return isConnectorConfigured(CALENDAR_PROVIDER);
}

/** The settings tab's calendar slice — token-free by construction. */
export interface CalendarSettingsView {
  configured: boolean;
  connections: Array<{ id: string; email: string; invalid: boolean }>;
}

export async function loadCalendarSettings(personId: string): Promise<CalendarSettingsView> {
  if (!isCalendarConfigured()) return { configured: false, connections: [] };
  const views = await listPersonCalendarConnections(getDb(), personId);
  return {
    configured: true,
    connections: views.map((view) => ({
      id: view.id,
      email: view.accountEmail,
      invalid: view.invalid,
    })),
  };
}

/**
 * The calendar toolbar's status slice: presence only, never rows. `live` is
 * whether any grant still answers — only then is the grid's busy read made —
 * and `expired` whether any connection was marked invalid, which the seat
 * says while settings offers reconnection.
 */
export interface CalendarStatus {
  configured: boolean;
  live: boolean;
  expired: boolean;
}

export async function loadCalendarStatus(personId: string): Promise<CalendarStatus> {
  if (!isCalendarConfigured()) return { configured: false, live: false, expired: false };
  const views = await listPersonCalendarConnections(getDb(), personId);
  return {
    configured: true,
    live: views.some((view) => !view.invalid),
    expired: views.some((view) => view.invalid),
  };
}

/**
 * Start the authorize round-trip: mint a nonce, set the realm's one-shot
 * state cookie, and 303 to Google. The caller (route action) has already
 * enforced its realm's session gate and the configured-env refusal.
 */
export function startCalendarConnect(
  request: Request,
  realm: CalendarConnectRealm = "candidate",
): Response {
  const nonce = randomUUID();
  const authorizeUrl = googleCalendarAuthorizeUrl({
    clientId: getConnectorCredentials(CALENDAR_PROVIDER).clientId,
    redirectUri: calendarRedirectUri(request, realm),
    state: nonce,
  });
  return redirect(authorizeUrl, {
    status: 303,
    headers: { "Set-Cookie": calendarStateCookieHeader(nonce, realm) },
  });
}

/**
 * Complete the callback for a session-gated request (the route enforces its
 * realm's gate — a stolen state cookie alone can never attach a calendar).
 * Zero writes before the state check passes; every terminal clears the
 * realm's one-shot cookie. Success and failure both land back on the
 * settings modal's connections tab (PRG; `/` is the realm-branching home,
 * so the staff session opens the staff modal there).
 */
export async function completeCalendarCallback(
  personId: string,
  request: Request,
  deps: ConnectorDeps = {},
  realm: CalendarConnectRealm = "candidate",
): Promise<Response> {
  const url = new URL(request.url);
  const state = url.searchParams.get("state");
  const cookieState = readCalendarState(request.headers.get("cookie"), realm);
  if (state === null || cookieState === null || cookieState.nonce !== state) {
    // A forged or replayed callback writes nothing and clears the stale cookie.
    throw data(null, { status: 400, headers: { "Set-Cookie": clearCalendarStateHeader(realm) } });
  }
  const providerError = url.searchParams.get("error");
  if (providerError !== null) {
    if (providerError === "access_denied") return failureRedirect("denied", realm);
    if (WORKSPACE_POLICY_ERRORS.has(providerError)) return failureRedirect("policy", realm);
    return failureRedirect("exchange", realm);
  }
  const code = url.searchParams.get("code");
  if (code === null) return failureRedirect("exchange", realm);
  try {
    const credentials = getConnectorCredentials(CALENDAR_PROVIDER);
    const exchange = await exchangeGoogleCalendarCode(
      {
        clientId: credentials.clientId,
        clientSecret: credentials.clientSecret,
        code,
        redirectUri: calendarRedirectUri(request, realm),
      },
      deps,
    );
    // A grant the user narrowed on the consent screen (no calendar.freebusy)
    // never becomes a row — it would only ever 403, which the busy read
    // treats as a live grant.
    if (!connectorScopeSatisfied(CALENDAR_PROVIDER, exchange.scope)) {
      return failureRedirect("denied", realm);
    }
    // A withheld refresh token still saves: the row serves until expiry, and
    // the invalid mark then surfaces the reconnection path (never silent).
    await upsertPersonCalendarConnection(getDb(), {
      personId,
      provider: CALENDAR_PROVIDER,
      externalAccountId: exchange.externalAccountId,
      accountEmail: exchange.email,
      accessToken: exchange.accessToken,
      refreshToken: exchange.refreshToken,
      accessTokenExpiresAt: exchange.accessTokenExpiresAt,
      scope: exchange.scope,
    });
  } catch (error) {
    // Exchange/persist failures share one honest banner; the failure's
    // closed sentence goes to the log, never into a URL.
    console.warn(`calendar-connect: callback failed (${realm})`, errorLogMessage(error));
    return failureRedirect("exchange", realm);
  }
  return redirect(calendarReturnHref(realm, "calendar", "connected"), {
    headers: { "Set-Cookie": clearCalendarStateHeader(realm) },
  });
}

/**
 * Where the callback returns: the connections tab with the outcome banner. The candidate realm lands
 * on `candidateSettingsHref` (`/?settings=connections` — `/` is the candidate home even beside a
 * staff session, ADR-0240), the staff realm on its own settings link under `/org`.
 */
function calendarReturnHref(
  realm: CalendarConnectRealm,
  param: "calendar" | "calendar_error",
  value: string,
): string {
  const connectionsTabHref =
    realm === "staff" ? staffSettingsHref("connections") : candidateSettingsHref("connections");
  const url = new URL(connectionsTabHref, SCRATCH_ORIGIN);
  url.searchParams.set(param, value);
  return `${url.pathname}${url.search}`;
}

function failureRedirect(reason: CalendarCallbackFailure, realm: CalendarConnectRealm): Response {
  return redirect(calendarReturnHref(realm, "calendar_error", reason), {
    headers: { "Set-Cookie": clearCalendarStateHeader(realm) },
  });
}

/**
 * Delete one connection and best-effort revoke upstream. A revoke failure
 * never resurrects the row. Person-scoped and idempotent: someone else's or
 * an already-gone id answers false with zero network.
 */
export async function disconnectCalendarConnection(
  personId: string,
  connectionId: string,
  deps: ConnectorDeps = {},
): Promise<boolean> {
  const deleted = await deletePersonCalendarConnection(getDb(), { personId, connectionId });
  if (deleted === null) return false;
  // Revoking the refresh token invalidates the pair; fall back to the access token.
  await revokeGoogleCalendarToken(
    { token: deleted.refreshToken ?? deleted.accessToken },
    deps,
  ).catch(() => undefined);
  return true;
}

/** One busy range the grid can overlay, RFC3339 both ends. */
export interface BusyInterval {
  start: string;
  end: string;
}

/**
 * The busy read's answer for one window. `intervals` is the union of what the
 * live connections answered; `unread` says a live connection did not answer
 * this window, so the union is not the person's whole calendar; `expired`
 * says the person holds a connection whose grant is dead — one this read
 * found dead included. Nothing in it names a connection, an account or a
 * grant.
 */
export interface CalendarBusyAnswer {
  intervals: BusyInterval[];
  unread: boolean;
  expired: boolean;
}

/**
 * The on-demand free/busy pull (ADR-0169: pull-only, display-only, nothing
 * persisted): query every live connection's primary calendar for the window
 * and level the answers into one union. One broken account never fails the
 * read or blanks the rest: a dead grant is marked invalid and answered as
 * `expired`, any other failure as `unread` — never as a calendar with no
 * events.
 */
export async function loadCalendarBusyUnion(
  personId: string,
  window: { from: Date; to: Date },
  deps: ConnectorDeps = {},
): Promise<CalendarBusyAnswer> {
  if (!isCalendarConfigured()) return { intervals: [], unread: false, expired: false };
  const rows = await listPersonCalendarConnectionRows(getDb(), personId);
  let expired = rows.some((row) => row.invalidAt !== null);
  let unread = false;
  const collected: Array<{ start: number; end: number }> = [];
  for (const row of rows) {
    if (row.invalidAt !== null) continue; // a dead grant is never dialed
    const busy = await busyForConnection(personId, row, window, deps);
    if (busy === "expired") {
      expired = true;
      continue;
    }
    if (busy === "unread") {
      unread = true;
      continue;
    }
    for (const interval of busy) {
      const start = Date.parse(interval.start);
      const end = Date.parse(interval.end);
      if (Number.isNaN(start) || Number.isNaN(end) || end <= start) continue;
      collected.push({ start, end });
    }
  }
  return { intervals: unionIntervals(collected), unread, expired };
}

/**
 * One connection's window, on the same rules as the company-import search:
 * an auth refusal earns exactly one forced refresh + retry, and only a
 * TERMINAL 401 — or a refresh refused as revoked — marks the connection
 * invalid (`expired`). A 403 is per-resource (permissions, quotas): the grant
 * provably lives, so the connection survives and this window is `unread`, as
 * is every other failure. Every failure is logged (status + provider reason,
 * never tokens) and none of them may fail the read — busy is auxiliary
 * display. A row disconnected meanwhile answers nothing.
 */
async function busyForConnection(
  personId: string,
  connection: PersonCalendarConnection,
  window: { from: Date; to: Date },
  deps: ConnectorDeps,
): Promise<GoogleCalendarBusyInterval[] | "unread" | "expired"> {
  const { store, marked } = tokenStoreFor(personId, connection);
  const query = (token: string) =>
    fetchGoogleCalendarFreeBusy(
      {
        accessToken: token,
        timeMin: window.from.toISOString(),
        timeMax: window.to.toISOString(),
      },
      deps,
    );
  let accessToken: string | null;
  try {
    accessToken = await freshConnectorAccessToken(connection, store, deps);
  } catch (error) {
    warnBusyFailure(connection.id, "refresh", error);
    return "unread";
  }
  if (accessToken === null) return marked.landed ? "expired" : []; // marked invalid, or disconnected meanwhile
  try {
    return await query(accessToken);
  } catch (error) {
    if (!isConnectorAuthError(error)) {
      warnBusyFailure(connection.id, "freebusy", error);
      return "unread";
    }
    warnBusyFailure(connection.id, "freebusy", error);
    let terminalStatus = error.status;
    let retried: string | null = null;
    try {
      retried = await freshConnectorAccessToken(connection, store, deps, { force: true });
    } catch (refreshError) {
      // The token ENDPOINT refused (client misconfig/outage) — a failure for
      // this read, but no verdict on the grant: do not mark.
      warnBusyFailure(connection.id, "refresh", refreshError);
      return "unread";
    }
    if (retried !== null) {
      try {
        return await query(retried);
      } catch (secondError) {
        warnBusyFailure(connection.id, "freebusy-retry", secondError);
        if (!isConnectorAuthError(secondError)) return "unread";
        terminalStatus = secondError.status;
      }
    }
    if (terminalStatus === 401) {
      // Refused again with a just-rotated (or unrotatable) token — the grant
      // this read started on is dead; mark it so settings offers reconnection.
      await store.markInvalid(connection);
    }
    return marked.landed ? "expired" : "unread";
  }
}

function warnBusyFailure(connectionId: string, stage: string, error: unknown): void {
  console.warn(
    `calendar-busy: ${stage} failed (connection ${connectionId})`,
    errorLogMessage(error),
  );
}

/** The row's token store, and whether this read's invalid mark landed on it. */
function tokenStoreFor(personId: string, row: PersonCalendarConnection) {
  const connectionId = row.id;
  const marked = { landed: false };
  const store = connectorTokenStore({
    persist: (judged, tokens) =>
      updatePersonCalendarConnectionTokens(getDb(), { personId, connectionId, judged, tokens }),
    mark: async (judged) => {
      const write = await markPersonCalendarConnectionInvalid(getDb(), {
        personId,
        connectionId,
        judged,
      });
      if (write?.landed === true) marked.landed = true;
      return write;
    },
  });
  return { store, marked };
}

/** Level overlapping AND touching ranges into one ascending union. */
function unionIntervals(intervals: Array<{ start: number; end: number }>): BusyInterval[] {
  const sorted = [...intervals].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Array<{ start: number; end: number }> = [];
  for (const interval of sorted) {
    const last = merged[merged.length - 1];
    if (last !== undefined && interval.start <= last.end) {
      last.end = Math.max(last.end, interval.end);
      continue;
    }
    merged.push({ ...interval });
  }
  return merged.map((interval) => ({
    start: new Date(interval.start).toISOString(),
    end: new Date(interval.end).toISOString(),
  }));
}
