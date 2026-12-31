import { z } from "zod";
import {
  ConnectorApiError,
  ConnectorAuthRevokedError,
  type ConnectorDeps,
  connectorRequest,
  readConnectorJson,
  readConnectorText,
} from "./http";
import { expiryFrom } from "./token-expiry";
import type { ConnectorTokenSet } from "./types";

const GOOGLE_AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const FREEBUSY_URL = "https://www.googleapis.com/calendar/v3/freeBusy";

/**
 * The ONLY calendar-data scope this product ever requests (ADR-0169):
 * free/busy — never events, never write. `openid email` ride along solely to
 * identify WHICH account connected (`sub` + display email off the id_token);
 * they read no calendar data, so calendar access remains limited to free/busy times.
 */
export const GOOGLE_CALENDAR_SCOPE =
  "openid email https://www.googleapis.com/auth/calendar.freebusy";

const tokenResponseSchema = z.object({
  access_token: z.string(),
  refresh_token: z.string().optional(),
  expires_in: z.number().optional(),
  scope: z.string().optional(),
  id_token: z.string().optional(),
});

const idTokenPayloadSchema = z.object({
  sub: z.string().min(1),
  email: z.string().min(1),
});

/** One busy range, provider-verbatim RFC3339 instants. */
export interface GoogleCalendarBusyInterval {
  start: string;
  end: string;
}

const freeBusyResponseSchema = z.object({
  calendars: z.object({
    primary: z
      .object({
        busy: z
          .array(z.object({ start: z.string(), end: z.string() }))
          .optional()
          .default([]),
        errors: z.array(z.object({ reason: z.string().optional() })).optional(),
      })
      .optional(),
  }),
});

/** The token exchange's yield: tokens plus the connecting account's identity. */
export interface GoogleCalendarTokenExchange extends ConnectorTokenSet {
  /** Google's stable `sub` — the multi-account UNIQUE axis. */
  externalAccountId: string;
  /** Display-only account email at connect time. */
  email: string;
}

/**
 * The consent URL. `prompt=select_account consent`: select_account so a
 * person logged into one Google account can connect ANOTHER (personal login +
 * work calendar); consent so a RE-connect still yields a refresh token
 * (Google omits it otherwise and the connection would die within the hour).
 */
export function googleCalendarAuthorizeUrl(input: {
  clientId: string;
  redirectUri: string;
  state: string;
}): string {
  const url = new URL(GOOGLE_AUTHORIZE_URL);
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", GOOGLE_CALENDAR_SCOPE);
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "select_account consent");
  url.searchParams.set("state", input.state);
  return url.href;
}

/**
 * Code exchange plus account identification: `sub`/`email` are read off the
 * id_token PAYLOAD without signature verification — the token came straight
 * from Google's token endpoint over TLS (OIDC Core §3.1.3.7's direct-
 * communication case), so decoding beats a second userinfo round-trip.
 * A response without a usable id_token is a {@link ConnectorApiError}.
 */
export async function exchangeGoogleCalendarCode(
  input: { clientId: string; clientSecret: string; code: string; redirectUri: string },
  deps: ConnectorDeps = {},
): Promise<GoogleCalendarTokenExchange> {
  const payload = await postTokenForm(
    {
      grant_type: "authorization_code",
      code: input.code,
      client_id: input.clientId,
      client_secret: input.clientSecret,
      redirect_uri: input.redirectUri,
    },
    deps,
  );
  const identity = decodeIdTokenIdentity(payload.id_token);
  return {
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token ?? null,
    accessTokenExpiresAt: expiryFrom(payload.expires_in),
    scope: payload.scope ?? null,
    accountLabel: identity.email,
    externalAccountId: identity.sub,
    email: identity.email,
  };
}

/**
 * Refresh-token grant. `invalid_grant` (revoked upstream) surfaces as
 * {@link ConnectorAuthRevokedError} so callers mark the connection invalid
 * instead of retrying.
 */
export async function refreshGoogleCalendarAccessToken(
  input: { clientId: string; clientSecret: string; refreshToken: string },
  deps: ConnectorDeps = {},
): Promise<{ accessToken: string; accessTokenExpiresAt: Date | null }> {
  const payload = await postTokenForm(
    {
      grant_type: "refresh_token",
      refresh_token: input.refreshToken,
      client_id: input.clientId,
      client_secret: input.clientSecret,
    },
    deps,
  );
  return {
    accessToken: payload.access_token,
    accessTokenExpiresAt: expiryFrom(payload.expires_in),
  };
}

/** Best-effort revoke on disconnect; a failure never blocks the row delete. */
export async function revokeGoogleCalendarToken(
  input: { token: string },
  deps: ConnectorDeps = {},
): Promise<void> {
  await connectorRequest(
    GOOGLE_REVOKE_URL,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: input.token }).toString(),
    },
    deps,
  );
}

/**
 * One free/busy query against the connected account's PRIMARY calendar —
 * each connection covers exactly its own primary (ADR-0169; calendar
 * selection is deliberately out of scope). Busy ranges come back verbatim
 * and are never persisted. A per-calendar error entry (`calendars.primary.
 * errors`) is a {@link ConnectorApiError} like any failed read.
 */
export async function fetchGoogleCalendarFreeBusy(
  input: { accessToken: string; timeMin: string; timeMax: string },
  deps: ConnectorDeps = {},
): Promise<GoogleCalendarBusyInterval[]> {
  const response = await connectorRequest(
    FREEBUSY_URL,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${input.accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        timeMin: input.timeMin,
        timeMax: input.timeMax,
        items: [{ id: "primary" }],
      }),
    },
    deps,
  );
  if (response.status !== 200) {
    // Carry the provider's reason (never a token) — the busy path logs this
    // message, and a silent status alone cannot be diagnosed.
    const body = await readConnectorText(response).catch(() => "");
    throw new ConnectorApiError(response.status, `freebusy query failed: ${body.slice(0, 300)}`);
  }
  const primary = freeBusyResponseSchema.parse(await readConnectorJson(response)).calendars.primary;
  if (primary === undefined) {
    throw new ConnectorApiError(response.status, "freebusy answered without the primary calendar");
  }
  if (primary.errors !== undefined && primary.errors.length > 0) {
    throw new ConnectorApiError(
      response.status,
      `freebusy refused the primary calendar: ${primary.errors[0]?.reason ?? "unknown"}`,
    );
  }
  return primary.busy;
}

async function postTokenForm(
  form: Record<string, string>,
  deps: ConnectorDeps,
): Promise<z.infer<typeof tokenResponseSchema>> {
  const response = await connectorRequest(
    GOOGLE_TOKEN_URL,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form).toString(),
    },
    deps,
  );
  if (response.status !== 200) {
    const body = await readConnectorText(response).catch(() => "");
    if (body.includes("invalid_grant")) throw new ConnectorAuthRevokedError();
    throw new ConnectorApiError(response.status, "token grant failed");
  }
  return tokenResponseSchema.parse(await readConnectorJson(response));
}

function decodeIdTokenIdentity(idToken: string | undefined): { sub: string; email: string } {
  if (idToken !== undefined) {
    const segment = idToken.split(".")[1];
    if (segment !== undefined) {
      try {
        const decoded: unknown = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
        const parsed = idTokenPayloadSchema.safeParse(decoded);
        if (parsed.success) return parsed.data;
      } catch {
        // fall through to the one typed refusal below
      }
    }
  }
  throw new ConnectorApiError(200, "token grant answered without a usable id_token");
}
