import { describe, expect, it } from "vitest";
import {
  exchangeGoogleCalendarCode,
  fetchGoogleCalendarFreeBusy,
  GOOGLE_CALENDAR_SCOPE,
  googleCalendarAuthorizeUrl,
  refreshGoogleCalendarAccessToken,
  revokeGoogleCalendarToken,
} from "./google-calendar";
import { ConnectorApiError, ConnectorAuthRevokedError } from "./http";
import { fakeConnectorFetch } from "./testing";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const FREEBUSY_URL = "https://www.googleapis.com/calendar/v3/freeBusy";

const EXCHANGE_INPUT = {
  clientId: "test-client",
  clientSecret: "test-secret",
  code: "code-1",
  redirectUri: "https://app.example.com/settings/connections/google-calendar/callback",
};

function fakeIdToken(payload: unknown): string {
  const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${segment({ alg: "RS256" })}.${segment(payload)}.signature`;
}

describe("googleCalendarAuthorizeUrl", () => {
  it("pins the exact scope set — the ONLY calendar scope is freebusy — plus offline access and the state", () => {
    const url = new URL(
      googleCalendarAuthorizeUrl({
        clientId: "test-client",
        redirectUri: "https://app.example.com/settings/connections/google-calendar/callback",
        state: "google_calendar:nonce-1",
      }),
    );
    expect(url.origin).toBe("https://accounts.google.com");
    expect(url.searchParams.get("scope")).toBe(GOOGLE_CALENDAR_SCOPE);
    const scopes = (url.searchParams.get("scope") ?? "").split(" ");
    expect(scopes.filter((scope) => scope.includes("calendar"))).toEqual([
      "https://www.googleapis.com/auth/calendar.freebusy",
    ]);
    expect(scopes).toContain("openid");
    expect(scopes).toContain("email");
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("state")).toBe("google_calendar:nonce-1");
  });

  it("prompts for account selection AND consent — another account stays connectable, reconnects keep yielding refresh tokens", () => {
    const url = new URL(
      googleCalendarAuthorizeUrl({
        clientId: "c",
        redirectUri: "https://a.example.com/cb",
        state: "s",
      }),
    );
    expect(url.searchParams.get("prompt")).toBe("select_account consent");
  });
});

describe("exchangeGoogleCalendarCode", () => {
  it("normalizes tokens and reads sub/email off the id_token payload", async () => {
    const { impl, calls } = fakeConnectorFetch({
      [TOKEN_URL]: {
        status: 200,
        body: {
          access_token: "ya29.calendar",
          refresh_token: "1//refresh",
          expires_in: 3600,
          scope: GOOGLE_CALENDAR_SCOPE,
          id_token: fakeIdToken({ sub: "google-sub-1", email: "person@example.com" }),
        },
      },
    });
    const before = Date.now();
    const exchange = await exchangeGoogleCalendarCode(EXCHANGE_INPUT, { fetchImpl: impl });
    expect(exchange.accessToken).toBe("ya29.calendar");
    expect(exchange.refreshToken).toBe("1//refresh");
    expect(exchange.externalAccountId).toBe("google-sub-1");
    expect(exchange.email).toBe("person@example.com");
    expect(exchange.accountLabel).toBe("person@example.com");
    expect(exchange.accessTokenExpiresAt?.getTime()).toBeGreaterThanOrEqual(before + 3_599_000);
    const body = new URLSearchParams(calls[0]?.body ?? "");
    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("code")).toBe("code-1");
    expect(body.get("redirect_uri")).toBe(EXCHANGE_INPUT.redirectUri);
  });

  it("refuses an exchange without a usable id_token — identity is not optional", async () => {
    const missing = fakeConnectorFetch({
      [TOKEN_URL]: { status: 200, body: { access_token: "ya29.x" } },
    });
    await expect(
      exchangeGoogleCalendarCode(EXCHANGE_INPUT, { fetchImpl: missing.impl }),
    ).rejects.toThrow(ConnectorApiError);

    const subless = fakeConnectorFetch({
      [TOKEN_URL]: {
        status: 200,
        body: { access_token: "ya29.x", id_token: fakeIdToken({ email: "p@example.com" }) },
      },
    });
    await expect(
      exchangeGoogleCalendarCode(EXCHANGE_INPUT, { fetchImpl: subless.impl }),
    ).rejects.toThrow(ConnectorApiError);

    const garbled = fakeConnectorFetch({
      [TOKEN_URL]: { status: 200, body: { access_token: "ya29.x", id_token: "not-a-jwt" } },
    });
    await expect(
      exchangeGoogleCalendarCode(EXCHANGE_INPUT, { fetchImpl: garbled.impl }),
    ).rejects.toThrow(ConnectorApiError);
  });
});

describe("refreshGoogleCalendarAccessToken", () => {
  const input = { clientId: "test-client", clientSecret: "test-secret", refreshToken: "1//r" };

  it("returns the rotated access token", async () => {
    const { impl } = fakeConnectorFetch({
      [TOKEN_URL]: { status: 200, body: { access_token: "ya29.fresh", expires_in: 3600 } },
    });
    const result = await refreshGoogleCalendarAccessToken(input, { fetchImpl: impl });
    expect(result.accessToken).toBe("ya29.fresh");
    expect(result.accessTokenExpiresAt).not.toBeNull();
  });

  it("surfaces invalid_grant as a revoked authorization", async () => {
    const revoked = fakeConnectorFetch({
      [TOKEN_URL]: { status: 400, body: { error: "invalid_grant" } },
    });
    await expect(
      refreshGoogleCalendarAccessToken(input, { fetchImpl: revoked.impl }),
    ).rejects.toThrow(ConnectorAuthRevokedError);
  });
});

describe("fetchGoogleCalendarFreeBusy", () => {
  const input = {
    accessToken: "ya29.t",
    timeMin: "2026-08-17T00:00:00.000Z",
    timeMax: "2026-08-24T00:00:00.000Z",
  };

  it("queries only the primary calendar for the window and returns its busy ranges", async () => {
    const { impl, calls } = fakeConnectorFetch({
      [FREEBUSY_URL]: {
        status: 200,
        body: {
          calendars: {
            primary: {
              busy: [
                { start: "2026-08-17T09:00:00Z", end: "2026-08-17T10:00:00Z" },
                { start: "2026-08-18T13:00:00Z", end: "2026-08-18T14:30:00Z" },
              ],
            },
          },
        },
      },
    });
    const busy = await fetchGoogleCalendarFreeBusy(input, { fetchImpl: impl });
    expect(busy).toEqual([
      { start: "2026-08-17T09:00:00Z", end: "2026-08-17T10:00:00Z" },
      { start: "2026-08-18T13:00:00Z", end: "2026-08-18T14:30:00Z" },
    ]);
    const request = JSON.parse(calls[0]?.body ?? "{}") as Record<string, unknown>;
    expect(request.items).toEqual([{ id: "primary" }]);
    expect(request.timeMin).toBe(input.timeMin);
    expect(request.timeMax).toBe(input.timeMax);
    expect(calls[0]?.headers.authorization).toBe("Bearer ya29.t");
  });

  it("treats an empty/absent busy list as no busy time", async () => {
    const { impl } = fakeConnectorFetch({
      [FREEBUSY_URL]: { status: 200, body: { calendars: { primary: {} } } },
    });
    expect(await fetchGoogleCalendarFreeBusy(input, { fetchImpl: impl })).toEqual([]);
  });

  it("surfaces per-calendar errors and non-200 answers as API errors", async () => {
    const errored = fakeConnectorFetch({
      [FREEBUSY_URL]: {
        status: 200,
        body: { calendars: { primary: { errors: [{ reason: "notFound" }] } } },
      },
    });
    await expect(fetchGoogleCalendarFreeBusy(input, { fetchImpl: errored.impl })).rejects.toThrow(
      ConnectorApiError,
    );
    const refused = fakeConnectorFetch({ [FREEBUSY_URL]: { status: 403, body: {} } });
    await expect(
      fetchGoogleCalendarFreeBusy(input, { fetchImpl: refused.impl }),
    ).rejects.toMatchObject({ name: "ConnectorApiError", status: 403 });
  });
});

describe("revokeGoogleCalendarToken", () => {
  it("posts the token to the revoke endpoint", async () => {
    const { impl, calls } = fakeConnectorFetch({
      "https://oauth2.googleapis.com/revoke": { status: 200, body: "" },
    });
    await revokeGoogleCalendarToken({ token: "1//r" }, { fetchImpl: impl });
    expect(calls[0]?.body).toBe("token=1%2F%2Fr");
  });
});
