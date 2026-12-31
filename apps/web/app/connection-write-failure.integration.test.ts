import { format } from "node:util";
import type { ConnectorFetchFn } from "@matchwire/connectors";
import {
  closeDb,
  getDb,
  organizations,
  persons,
  upsertOrgSourceConnection,
  upsertPersonCalendarConnection,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  type TestDb,
  truncateAll,
  whileAccessTokenRefused,
} from "@matchwire/db/testing";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { DrizzleQueryError } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  calendarStateCookieHeader,
  completeCalendarCallback,
  loadCalendarBusyUnion,
} from "./calendar-connections.server";
import { searchConnectorSources } from "./company-import.server";
import {
  completeConnectorCallback,
  connectorStateCookieHeader,
} from "./connector-connections.server";

/**
 * What the web server lets out when a statement that writes a connection row
 * fails (real database, fake provider — nothing is dialed): the provider
 * hands back a fake token, a temporary CHECK refuses the row that would hold
 * it, and neither the log nor the answer carries the token.
 */

const FAKE_TOKEN_NOT_A_CREDENTIAL = "FAKE-TEST-TOKEN.not-a-real-credential";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const FREEBUSY_URL = "https://www.googleapis.com/calendar/v3/freeBusy";

let t: TestDb;
let previousDbUrl: string | undefined;
let organizationId: string;
let personId: string;
let written: string[];

beforeAll(async () => {
  t = await createTestDb();
  previousDbUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});
afterAll(async () => {
  await closeDb();
  if (previousDbUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDbUrl;
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization" }).returning(),
  ).id;
  personId = first(
    await t.db
      .insert(persons)
      .values({
        name: "Hana Candidate",
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Hana Candidate" } },
      })
      .returning(),
  ).id;
  for (const provider of ["GOOGLE_CALENDAR", "GOOGLE_DRIVE"]) {
    vi.stubEnv(`MW_CONNECTOR_${provider}_CLIENT_ID`, "test-client");
    vi.stubEnv(`MW_CONNECTOR_${provider}_CLIENT_SECRET`, "test-secret");
  }
  // Everything the process writes: the five console methods, rendered as the
  // console renders its arguments, and the chunks handed to both streams.
  written = [];
  for (const method of ["debug", "log", "info", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation((...parts: unknown[]) => {
      written.push(format(...parts));
    });
  }
  const chunk = (data: string | Uint8Array) => {
    written.push(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
    return true;
  };
  vi.spyOn(process.stdout, "write").mockImplementation(chunk);
  vi.spyOn(process.stderr, "write").mockImplementation(chunk);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const leaked = (texts: string[]) =>
  texts.filter((text) => text.includes(FAKE_TOKEN_NOT_A_CREDENTIAL));

function answer(status: number, body: unknown) {
  return {
    status,
    headers: { get: () => null },
    text: async () => JSON.stringify(body),
    arrayBuffer: async () => new ArrayBuffer(0),
  };
}

/**
 * A provider that mints the fake token at the token endpoint and answers
 * everything else through `api` — which sees the bearer it was called with.
 */
function providerMinting(
  minted: Record<string, unknown>,
  api: (url: string, bearer: string) => ReturnType<typeof answer> = () => answer(200, {}),
): ConnectorFetchFn {
  return async (url, init) =>
    url === TOKEN_URL
      ? answer(200, { access_token: FAKE_TOKEN_NOT_A_CREDENTIAL, expires_in: 3600, ...minted })
      : api(url, init.headers.authorization ?? "");
}

/** Refuses the stored token once it is presented, as a provider that revoked it would. */
const refusingStored = (_url: string, bearer: string) =>
  bearer.includes("stored-access") ? answer(401, { error: { code: 401 } }) : answer(200, {});

const ENTRANCES = [
  { entrance: "an expired token", expiresIn: -1_000 },
  { entrance: "a 401 on the stored token", expiresIn: 3_600_000 },
];

const stored = (expiresIn: number) => ({
  accessToken: "stored-access",
  refreshToken: "stored-refresh",
  accessTokenExpiresAt: new Date(Date.now() + expiresIn),
});

const window = () => ({ from: new Date(), to: new Date(Date.now() + 86_400_000) });

describe("the calendar busy read", () => {
  const connect = (expiresIn: number) =>
    upsertPersonCalendarConnection(getDb(), {
      personId,
      provider: "google_calendar",
      externalAccountId: "google-sub-1",
      accountEmail: "hanako@example.com",
      ...stored(expiresIn),
    });

  it.each(ENTRANCES)(
    "logs the failed save of a refreshed token without the token ($entrance)",
    async ({ expiresIn }) => {
      const connection = await connect(expiresIn);
      const union = await whileAccessTokenRefused(
        t.db,
        "person_calendar_connections",
        FAKE_TOKEN_NOT_A_CREDENTIAL,
        () =>
          loadCalendarBusyUnion(personId, window(), {
            fetchImpl: providerMinting({}, refusingStored),
          }),
      );
      // The week went unread — never answered as a calendar with no events.
      expect(union).toEqual({ intervals: [], unread: true, expired: false });
      expect(leaked(written)).toEqual([]);
      const line = written.find((text) => text.includes("calendar-busy: refresh failed"));
      expect(line).toContain(`(connection ${connection.id})`);
      expect(line).toContain("write to person_calendar_connections failed, code 23514");
      expect(line).toContain("$1");
    },
  );

  it("logs a query error from anywhere as its statement, never its arguments", async () => {
    const connection = await connect(-1_000);
    const statement = 'select "id" from "somewhere" where "token" = $1';
    const union = await loadCalendarBusyUnion(personId, window(), {
      fetchImpl: async () => {
        throw new DrizzleQueryError(statement, [FAKE_TOKEN_NOT_A_CREDENTIAL], new Error("refused"));
      },
    });
    expect(union).toEqual({ intervals: [], unread: true, expired: false });
    expect(leaked(written)).toEqual([]);
    expect(written).toContain(
      `calendar-busy: refresh failed (connection ${connection.id}) Failed query: ${statement}`,
    );
  });

  it("still logs a provider refusal with its status", async () => {
    await connect(3_600_000);
    await loadCalendarBusyUnion(personId, window(), {
      fetchImpl: async (url) => answer(url === FREEBUSY_URL ? 500 : 200, {}),
    });
    expect(written.some((text) => /calendar-busy: freebusy failed .* 500/.test(text))).toBe(true);
  });
});

/** Everything a redirect answer carries. */
async function answered(response: Response): Promise<string[]> {
  return [...[...response.headers].flat(), await response.text()];
}

describe("the connect callbacks", () => {
  it("the calendar callback answers a failed save as exchange, with no token anywhere", async () => {
    const idToken = ["{}", JSON.stringify({ sub: "google-sub-1", email: "hanako@example.com" }), ""]
      .map((part) => Buffer.from(part).toString("base64url"))
      .join(".");
    const request = new Request(
      "http://localhost/settings/connections/google-calendar/callback?state=nonce-1&code=code-1",
      { headers: { cookie: calendarStateCookieHeader("nonce-1").split(";")[0] ?? "" } },
    );
    const response = await whileAccessTokenRefused(
      t.db,
      "person_calendar_connections",
      FAKE_TOKEN_NOT_A_CREDENTIAL,
      () =>
        completeCalendarCallback(personId, request, {
          fetchImpl: providerMinting({
            refresh_token: `${FAKE_TOKEN_NOT_A_CREDENTIAL}.refresh`,
            scope: "openid email https://www.googleapis.com/auth/calendar.freebusy",
            id_token: idToken,
          }),
        }),
    );
    expect(response.headers.get("location")).toContain("calendar_error=exchange");
    expect(leaked([...(await answered(response)), ...written])).toEqual([]);
    const line = written.find((text) => text.includes("calendar-connect: callback failed"));
    expect(line).toContain("write to person_calendar_connections failed, code 23514");
  });

  it("the source callback answers a failed save as exchange, with no token anywhere", async () => {
    const request = new Request(
      "http://localhost/org/connections/google_drive/callback?state=nonce-1&code=code-1",
      {
        headers: {
          cookie: connectorStateCookieHeader("google_drive", "nonce-1").split(";")[0] ?? "",
        },
      },
    );
    const response = await whileAccessTokenRefused(
      t.db,
      "organization_source_connections",
      FAKE_TOKEN_NOT_A_CREDENTIAL,
      () =>
        completeConnectorCallback(
          { context: { organizationId }, personId },
          request,
          "google_drive",
          {
            fetchImpl: providerMinting(
              {
                refresh_token: `${FAKE_TOKEN_NOT_A_CREDENTIAL}.refresh`,
                scope: "https://www.googleapis.com/auth/drive.readonly",
              },
              () => answer(200, { user: { emailAddress: "recruiting@example.com" } }),
            ),
          },
        ),
    );
    expect(response.headers.get("location")).toContain("connector_error=exchange");
    expect(leaked([...(await answered(response)), ...written])).toEqual([]);
    const line = written.find((text) => text.includes("source-connect: callback failed"));
    expect(line).toContain("write to organization_source_connections failed, code 23514");
  });
});

describe("the source search", () => {
  it.each([
    { ...ENTRANCES[0], stage: "refresh" },
    { ...ENTRANCES[1], stage: "forced-refresh" },
  ])(
    "answers a failed save of a refreshed token as search_failed and logs it, with no token anywhere ($entrance)",
    async ({ expiresIn = 0, stage }) => {
      await upsertOrgSourceConnection(
        getDb(),
        { organizationId },
        { provider: "google_drive", accountLabel: "recruiting@example.com", ...stored(expiresIn) },
      );
      const result = await whileAccessTokenRefused(
        t.db,
        "organization_source_connections",
        FAKE_TOKEN_NOT_A_CREDENTIAL,
        () =>
          searchConnectorSources(
            { organizationId },
            personId,
            { provider: "google_drive", query: "Jobs" },
            {
              fetchImpl: providerMinting({}, refusingStored),
              rateLimiter: { limit: async () => ({ success: true }) },
            },
          ),
      );
      // The save is ours, not the provider's: a failed search, never "reconnect".
      expect(result).toEqual({ ok: false, error: "search_failed" });
      expect(leaked([JSON.stringify(result), ...written])).toEqual([]);
      const line = written.find((text) =>
        text.includes(`connector-search: ${stage} failed (google_drive)`),
      );
      expect(line).toContain("write to organization_source_connections failed, code 23514");
    },
  );
});
