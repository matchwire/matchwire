import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GOOGLE_CALENDAR_SCOPE } from "./google-calendar";
import { GOOGLE_DRIVE_SCOPE } from "./google-drive";
import { fakeConnectorFetch } from "./testing";
import type { ConnectorGrant, ConnectorTokenRow, ConnectorTokenStore } from "./token-freshness";
import {
  connectorScopeSatisfied,
  connectorTokenStore,
  freshConnectorAccessToken,
  REQUIRED_CONNECTOR_SCOPES,
} from "./token-freshness";

const TOKEN_URL = "https://oauth2.googleapis.com/token";

beforeEach(() => {
  vi.stubEnv("MW_CONNECTOR_GOOGLE_DRIVE_CLIENT_ID", "test-client");
  vi.stubEnv("MW_CONNECTOR_GOOGLE_DRIVE_CLIENT_SECRET", "test-secret");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

function row(overrides: Partial<ConnectorTokenRow> = {}): ConnectorTokenRow {
  return {
    provider: "google_drive",
    accessToken: "ya29.stored",
    refreshToken: "1//refresh",
    accessTokenExpiresAt: new Date(Date.now() + 3_600_000),
    scope: GOOGLE_DRIVE_SCOPE,
    ...overrides,
  };
}

/** `answer` plays the row: "same" grant (writes land), a replacing grant's token, or null (gone). */
function recordingStore(answer: "same" | string | null = "same") {
  const persisted: Array<{ accessToken: string }> = [];
  const grants: ConnectorGrant[] = [];
  let invalidated = 0;
  const store: ConnectorTokenStore = {
    persistTokens: async (grant, tokens) => {
      grants.push(grant);
      persisted.push(tokens);
      return answer === "same" ? tokens.accessToken : answer;
    },
    markInvalid: async (grant) => {
      grants.push(grant);
      invalidated += 1;
      return answer === "same" ? null : answer;
    },
  };
  return { store, persisted, grants, invalidated: () => invalidated };
}

const EXPIRED = { accessTokenExpiresAt: new Date(Date.now() - 1_000) };
const MINTS = {
  [TOKEN_URL]: { status: 200, body: { access_token: "fake-minted", expires_in: 3600 } },
};
const REVOKED = { [TOKEN_URL]: { status: 400, body: { error: "invalid_grant" } } };
const depsFor = (script: Parameters<typeof fakeConnectorFetch>[0]) => ({
  fetchImpl: fakeConnectorFetch(script).impl,
});

const FREEBUSY_SCOPE = "https://www.googleapis.com/auth/calendar.freebusy";

describe("connectorScopeSatisfied", () => {
  it("google_drive needs drive.readonly; a superset, extra whitespace, or no evidence passes", () => {
    expect(connectorScopeSatisfied("google_drive", GOOGLE_DRIVE_SCOPE)).toBe(true);
    expect(connectorScopeSatisfied("google_drive", `openid  email   ${GOOGLE_DRIVE_SCOPE} `)).toBe(
      true,
    );
    expect(connectorScopeSatisfied("google_drive", "openid email")).toBe(false);
    expect(connectorScopeSatisfied("google_drive", "")).toBe(false);
    expect(connectorScopeSatisfied("google_drive", null)).toBe(true);
  });

  it("google_calendar needs calendar.freebusy; notion needs nothing", () => {
    expect(connectorScopeSatisfied("google_calendar", GOOGLE_CALENDAR_SCOPE)).toBe(true);
    expect(connectorScopeSatisfied("google_calendar", "openid email")).toBe(false);
    expect(connectorScopeSatisfied("notion", null)).toBe(true);
    expect(connectorScopeSatisfied("notion", "")).toBe(true);
  });

  it("the required sets never drift from the requested scope constants", () => {
    // The key set is the `satisfies Record<ConnectorProvider, …>` annotation's to keep.
    expect([...REQUIRED_CONNECTOR_SCOPES.google_calendar]).toEqual([FREEBUSY_SCOPE]);
    const requestedCalendar = GOOGLE_CALENDAR_SCOPE.split(" ");
    for (const scope of REQUIRED_CONNECTOR_SCOPES.google_calendar) {
      expect(requestedCalendar).toContain(scope);
    }
    expect(REQUIRED_CONNECTOR_SCOPES.notion).toHaveLength(0);
  });
});

describe("freshConnectorAccessToken", () => {
  it("serves the stored token while it is alive, or forever without an expiry (Notion)", async () => {
    const { store, persisted } = recordingStore();
    const { impl, calls } = fakeConnectorFetch({});
    expect(await freshConnectorAccessToken(row(), store, { fetchImpl: impl })).toBe("ya29.stored");
    expect(await freshConnectorAccessToken(row({ scope: null }), store, { fetchImpl: impl })).toBe(
      "ya29.stored",
    );
    expect(
      await freshConnectorAccessToken(
        row({ provider: "notion", accessTokenExpiresAt: null, refreshToken: null, scope: null }),
        store,
        { fetchImpl: impl },
      ),
    ).toBe("ya29.stored");
    expect(calls).toHaveLength(0);
    expect(persisted).toHaveLength(0);
  });

  it("marks a scope-shrunk row invalid without dialing the provider, alive or forced", async () => {
    const { store, persisted, invalidated } = recordingStore();
    const { impl, calls } = fakeConnectorFetch({
      [TOKEN_URL]: { status: 200, body: { access_token: "ya29.never", expires_in: 3600 } },
    });
    const shrunk = row({ scope: "openid email" });
    expect(await freshConnectorAccessToken(shrunk, store, { fetchImpl: impl })).toBeNull();
    expect(
      await freshConnectorAccessToken(shrunk, store, { fetchImpl: impl }, { force: true }),
    ).toBeNull();
    expect(
      await freshConnectorAccessToken(
        row({ provider: "google_calendar", scope: "openid email", accessTokenExpiresAt: null }),
        store,
        { fetchImpl: impl },
      ),
    ).toBeNull();
    expect(invalidated()).toBe(3);
    expect(calls).toHaveLength(0);
    expect(persisted).toHaveLength(0);
  });

  it("refreshes an expiring token and persists the rotation", async () => {
    const { store, persisted } = recordingStore();
    const { impl } = fakeConnectorFetch({
      [TOKEN_URL]: { status: 200, body: { access_token: "ya29.rotated", expires_in: 3600 } },
    });
    const token = await freshConnectorAccessToken(
      row({ accessTokenExpiresAt: new Date(Date.now() + 1_000) }),
      store,
      { fetchImpl: impl },
    );
    expect(token).toBe("ya29.rotated");
    expect(persisted).toHaveLength(1);
  });

  it("marks the connection invalid and returns null on a dead grant", async () => {
    const { store, invalidated } = recordingStore();
    const { impl } = fakeConnectorFetch({
      [TOKEN_URL]: { status: 400, body: { error: "invalid_grant" } },
    });
    expect(
      await freshConnectorAccessToken(
        row({ accessTokenExpiresAt: new Date(Date.now() - 1_000) }),
        store,
        { fetchImpl: impl },
      ),
    ).toBeNull();
    expect(invalidated()).toBe(1);
  });

  it("bubbles transient refresh failures without touching the store", async () => {
    const { store, persisted, invalidated } = recordingStore();
    const { impl } = fakeConnectorFetch({ [TOKEN_URL]: { status: 503, body: {} } });
    await expect(
      freshConnectorAccessToken(
        row({ accessTokenExpiresAt: new Date(Date.now() - 1_000) }),
        store,
        { fetchImpl: impl },
      ),
    ).rejects.toMatchObject({ name: "ConnectorApiError", status: 503 });
    expect(persisted).toHaveLength(0);
    expect(invalidated()).toBe(0);
  });
});

describe("the forced-refresh arm (401 retry)", () => {
  it("refreshes even an unexpired token when forced", async () => {
    const { store, persisted } = recordingStore();
    const { impl } = fakeConnectorFetch({
      [TOKEN_URL]: { status: 200, body: { access_token: "ya29.forced", expires_in: 3600 } },
    });
    const token = await freshConnectorAccessToken(
      row(),
      store,
      { fetchImpl: impl },
      { force: true },
    );
    expect(token).toBe("ya29.forced");
    expect(persisted).toHaveLength(1);
  });

  it("returns null when forced without a refresh path (the caller marks invalid)", async () => {
    const { store } = recordingStore();
    const { impl, calls } = fakeConnectorFetch({});
    expect(
      await freshConnectorAccessToken(
        row({ provider: "notion", refreshToken: null, accessTokenExpiresAt: null }),
        store,
        { fetchImpl: impl },
        { force: true },
      ),
    ).toBeNull();
    expect(calls).toHaveLength(0);
  });
});

describe("writes name the grant the row held (a reconnect replaces the row in place)", () => {
  const held = { accessToken: "ya29.stored", refreshToken: "1//refresh" };

  it("hands the store the grant the refresh was asked with, on a save and on both marks", async () => {
    const saved = recordingStore();
    await freshConnectorAccessToken(row(EXPIRED), saved.store, depsFor(MINTS));
    const revoked = recordingStore();
    await freshConnectorAccessToken(row(EXPIRED), revoked.store, depsFor(REVOKED));
    const shrunk = recordingStore();
    await freshConnectorAccessToken(row({ scope: "openid email" }), shrunk.store);
    expect([saved.grants, revoked.grants, shrunk.grants]).toEqual([[held], [held], [held]]);
  });

  it("drops the token the old grant minted and goes on with the one the row holds now", async () => {
    const { store } = recordingStore("fake-new-connection");
    const deps = depsFor(MINTS);
    expect(await freshConnectorAccessToken(row(EXPIRED), store, deps)).toBe("fake-new-connection");
    expect(await freshConnectorAccessToken(row(), store, deps, { force: true })).toBe(
      "fake-new-connection",
    );
  });

  it("goes on with the row's token when the mark found another grant — refused refresh or shrunk scope", async () => {
    const { store } = recordingStore("fake-new-connection");
    const deps = depsFor(REVOKED);
    expect(await freshConnectorAccessToken(row(EXPIRED), store, deps)).toBe("fake-new-connection");
    expect(await freshConnectorAccessToken(row({ scope: "openid email" }), store, deps)).toBe(
      "fake-new-connection",
    );
  });

  it("answers null when the row is gone — the minted token is not served for that call", async () => {
    const { store } = recordingStore(null);
    expect(await freshConnectorAccessToken(row(EXPIRED), store, depsFor(MINTS))).toBeNull();
  });
});

describe("connectorTokenStore", () => {
  const grant = { accessToken: "fake-old-access", refreshToken: "fake-old-refresh" };
  const tokens = { accessToken: "fake-minted", accessTokenExpiresAt: null };
  const current = { id: "row-1", accessToken: "fake-new-access", refreshToken: "fake-new-refresh" };
  const storeAnswering = (write: { landed: boolean; row: typeof current } | null) => {
    const asked: unknown[] = [];
    const answer = async (...args: unknown[]) => {
      asked.push(args);
      return write;
    };
    return { asked, store: connectorTokenStore({ persist: answer, mark: answer }) };
  };

  it("a landed save answers the stored token, a landed mark null, a gone row null", async () => {
    const landed = storeAnswering({
      landed: true,
      row: { ...current, accessToken: "fake-minted" },
    });
    expect(await landed.store.persistTokens(grant, tokens)).toBe("fake-minted");
    expect(await landed.store.markInvalid(grant)).toBeNull();
    expect(landed.asked).toEqual([[grant, tokens], [grant]]);
    const gone = storeAnswering(null);
    expect(await gone.store.persistTokens(grant, tokens)).toBeNull();
    expect(await gone.store.markInvalid(grant)).toBeNull();
  });

  it("a write that found another grant answers the row's token and logs the row id, never a token", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const { store } = storeAnswering({ landed: false, row: current });
    expect(await store.persistTokens(grant, tokens)).toBe("fake-new-access");
    expect(await store.markInvalid(grant)).toBe("fake-new-access");
    const logged = info.mock.calls.flat().map(String);
    info.mockRestore();
    expect(logged).toHaveLength(2);
    for (const line of logged) {
      expect(line).toContain("row-1");
      for (const secret of [
        ...Object.values(grant),
        tokens.accessToken,
        current.accessToken,
        current.refreshToken,
      ]) {
        expect(line).not.toContain(secret);
      }
    }
  });
});
