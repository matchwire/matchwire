import { randomUUID } from "node:crypto";
import {
  candidateAuthOauthAccessTokens,
  candidateAuthOauthClients,
  candidateAuthOauthConsents,
  candidateAuthUsers,
  candidateStandingDelegations,
  closeDb,
  createPersonWebhookEndpoint,
  getDb,
  hasReplyAssistConsent,
  organizations,
  personWebhookEndpoints,
  persons,
  replyAssistConsents,
  resolveOAuthAccessToken,
  hashOAuthToken,
} from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { type CandidateProfile, REPLY_ASSIST_NOTICE_VERSION } from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action, loader } from "./api-settings-ai";

const fragments = vi.hoisted(() => ({ loads: {} as Record<string, unknown> }));
vi.mock("../edition-web-fragment-functions.server", () => ({
  get editionWebFragmentLoads() {
    return fragments.loads;
  },
  editionWebFragmentTexts: {},
}));

let t: TestDb;
let previousDbUrl: string | undefined;
let previousBackendUrl: string | undefined;

beforeAll(async () => {
  t = await createTestDb();
  previousDbUrl = process.env.DATABASE_URL;
  previousBackendUrl = process.env.MW_PUBLIC_BACKEND_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});
afterAll(async () => {
  await closeDb();
  if (previousDbUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDbUrl;
  if (previousBackendUrl === undefined) delete process.env.MW_PUBLIC_BACKEND_URL;
  else process.env.MW_PUBLIC_BACKEND_URL = previousBackendUrl;
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  delete process.env.MW_PUBLIC_BACKEND_URL;
  // Candidate sign-up requires a seeded organization.
  await t.db.insert(organizations).values({ name: "organization A" });
});

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

/** Sign up one candidate; returns their session cookie, personId, organizationId. */
async function candidateSession(): Promise<{
  cookie: string;
  personId: string;
  organizationId: string;
}> {
  const email = `cand-${randomUUID()}@example.com`;
  const result = await signUpCandidate(new Request("http://localhost/signin"), {
    email,
    password: "correct horse battery",
  });
  if (!result.ok) throw new Error("candidate sign-up failed");
  const [person] = await t.db
    .select({ id: persons.id })
    .from(persons)
    .where(eq(persons.email, email));
  if (person === undefined) throw new Error("person missing after sign-up");
  // Persons are service-global; the disclosure organization is the sole seeded org.
  const [org] = await t.db.select({ id: organizations.id }).from(organizations).limit(1);
  if (org === undefined) throw new Error("organization missing");
  return { cookie: cookieOf(result.headers), personId: person.id, organizationId: org.id };
}

type LoaderData = Awaited<ReturnType<typeof loader>>;

async function runLoader(cookie?: string): Promise<LoaderData> {
  const request = new Request("http://localhost/api/settings-ai", {
    headers: cookie === undefined ? {} : { cookie },
  });
  const context = new RouterContextProvider();
  let result: LoaderData | undefined;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await loader({ request, context, params: {} } as unknown as Parameters<
      typeof loader
    >[0]);
    return new Response(null);
  });
  if (result === undefined) throw new Error("loader returned nothing");
  return result;
}

async function runAction(
  cookie: string | undefined,
  fields: Record<string, string>,
): Promise<unknown> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request("http://localhost/api/settings-ai", {
    method: "POST",
    body: form,
    headers: cookie === undefined ? {} : { cookie },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await action({ request, context, params: {} } as unknown as Parameters<
      typeof action
    >[0]);
    return new Response(null);
  });
  return result;
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;

/** Seed one authorized OAuth connection for the person, the consent-flow way. */
async function seedOAuthConnection(
  personId: string,
  clientName: string | null,
): Promise<{ clientId: string; accessToken: string; oauthAccessTokenId: string }> {
  const [user] = await t.db
    .select({ id: candidateAuthUsers.id })
    .from(candidateAuthUsers)
    .where(eq(candidateAuthUsers.personId, personId));
  if (user === undefined) throw new Error("auth user missing");
  const clientId = `client-${randomUUID()}`;
  await t.db.insert(candidateAuthOauthClients).values({
    name: clientName,
    clientId,
    redirectUris: ["https://client.example/callback"],
  });
  const accessToken = `at-${randomUUID()}`;
  const oauthAccessTokenId = randomUUID();
  await t.db.insert(candidateAuthOauthAccessTokens).values({
    id: oauthAccessTokenId,
    token: hashOAuthToken(accessToken),
    expiresAt: new Date(Date.now() + 60_000),
    clientId,
    userId: user.id,
    scopes: ["profile:read", "search:read", "former_module:read", "former_module:write"],
  });
  await t.db.insert(candidateAuthOauthConsents).values({
    clientId,
    userId: user.id,
    scopes: ["profile:read", "search:read"],
  });
  return { clientId, accessToken, oauthAccessTokenId };
}

describe("/api/settings-ai loader", () => {
  it("redirects an unauthenticated visitor to /signin", async () => {
    const thrown = await runLoader().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(302);
    // The resource wire is not a restorable document destination, so the
    // gate keeps the plain entrance (no returnTo).
    expect((thrown as Response).headers.get("location")).toBe("/signin");
  });

  it("the OAuth rows ride the payload with no scopes and no secrets; the key rows are the EE module's fragment, so the payload carries none", async () => {
    const { cookie, personId } = await candidateSession();
    const { clientId } = await seedOAuthConnection(personId, "Example MCP Client");
    const other = await candidateSession();
    await seedOAuthConnection(other.personId, "Other");
    const data = await runLoader(cookie);
    expect(data).not.toHaveProperty("connections");
    expect(data.oauthConnections).toEqual([
      {
        clientId,
        clientName: "Example MCP Client",
        connectedAt: expect.any(String),
        permissions: [
          "Search job postings and read your full profile alongside matching jobs",
          "View your profile, preferences and private conditions",
          "Other permissions ×2",
        ],
        usable: null,
      },
    ]);
    await t.db
      .update(candidateAuthOauthClients)
      .set({ disabled: true })
      .where(eq(candidateAuthOauthClients.clientId, clientId));
    expect((await runLoader(cookie)).oauthConnections).toEqual([
      { ...data.oauthConnections[0], usable: [] },
    ]);
    const json = JSON.stringify(data);
    expect(json).not.toContain("mw_sk_");
    expect(json.toLowerCase()).not.toContain("secret");
    expect(json.toLowerCase()).not.toContain("scope");
  });

  it("the loader derives the MCP URL from MW_PUBLIC_BACKEND_URL and returns null when unset", async () => {
    const { cookie } = await candidateSession();
    expect((await runLoader(cookie)).mcpUrl).toBeNull();

    process.env.MW_PUBLIC_BACKEND_URL = "https://api.example.com";
    expect((await runLoader(cookie)).mcpUrl).toBe("https://api.example.com/mcp");

    // A malformed env never emits a broken URL — honest null instead.
    process.env.MW_PUBLIC_BACKEND_URL = "not a url";
    expect((await runLoader(cookie)).mcpUrl).toBeNull();
  });
});

describe("/api/settings-ai action", () => {
  it("an unauthenticated action bounces to /signin before any write", async () => {
    const thrown = await runAction(undefined, { _action: "revoke", id: randomUUID() }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(302);
    expect((thrown as Response).headers.get("location")).toBe("/signin");
  });

  it("revoke-oauth deletes the consent, stamps every token row revoked, and the token stops resolving (→ /mcp 401)", async () => {
    const { cookie, personId } = await candidateSession();
    const { clientId, accessToken, oauthAccessTokenId } = await seedOAuthConnection(
      personId,
      "Example MCP Client",
    );
    expect(await resolveOAuthAccessToken(getDb(), accessToken)).not.toBeNull();

    // The app registered one delivery endpoint; another has no recorded app.
    await createPersonWebhookEndpoint(getDb(), personId, {
      url: "https://hooks.example.com/registered-by-the-app",
      oauthAccessTokenId,
      registeredClientId: clientId,
    });
    const unrecorded = await createPersonWebhookEndpoint(getDb(), personId, {
      url: "https://hooks.example.com/no-recorded-app",
    });

    const result = await runAction(cookie, { _action: "revoke-oauth", clientId });
    expect(result).toEqual({ ok: true, endpointsDeleted: 1 });
    expect(
      (await t.db.select({ id: personWebhookEndpoints.id }).from(personWebhookEndpoints)).map(
        (row) => row.id,
      ),
    ).toEqual([unrecorded.endpoint.id]);

    expect((await runLoader(cookie)).oauthConnections).toHaveLength(0);
    const rows = await t.db.select().from(candidateAuthOauthAccessTokens);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.revoked).toBeInstanceOf(Date);
    expect(await t.db.select().from(candidateAuthOauthConsents)).toHaveLength(0);
    expect(await resolveOAuthAccessToken(getDb(), accessToken)).toBeNull();
  });

  it("someone else's OAuth connection is untouched — person-scoped, silent no-op", async () => {
    const { personId } = await candidateSession();
    const victim = await seedOAuthConnection(personId, "Victim connection");
    const attacker = await candidateSession();
    const result = await runAction(attacker.cookie, {
      _action: "revoke-oauth",
      clientId: victim.clientId,
    });
    expect(result).toEqual({ ok: true, endpointsDeleted: 0 }); // idempotent no-op, no oracle
    expect(await resolveOAuthAccessToken(getDb(), victim.accessToken)).not.toBeNull();
  });

  it("malformed input is a 400 before any write; the retired key revoke is an unknown intent", async () => {
    const { cookie } = await candidateSession();
    expect(statusOf(await runAction(cookie, { _action: "revoke", id: randomUUID() }))).toBe(400);
    expect(statusOf(await runAction(cookie, { _action: "revoke-oauth" }))).toBe(400);
    expect(statusOf(await runAction(cookie, { _action: "revoke-oauth", clientId: "" }))).toBe(400);
    expect(
      statusOf(await runAction(cookie, { _action: "revoke-oauth", clientId: "x".repeat(256) })),
    ).toBe(400);
    expect(statusOf(await runAction(cookie, { _action: "nope", id: randomUUID() }))).toBe(400);
  });
});

describe("/api/settings-ai delivery endpoints", () => {
  it("the loader lists every endpoint of the person with its registrant case and state, and never a secret", async () => {
    const { cookie, personId } = await candidateSession();
    expect((await runLoader(cookie)).deliveryEndpoints).toEqual([]);

    const { clientId, oauthAccessTokenId } = await seedOAuthConnection(
      personId,
      "Example MCP Client",
    );
    const named = await createPersonWebhookEndpoint(getDb(), personId, {
      oauthAccessTokenId,
      url: "https://hooks.example.com/named",
      registeredClientId: clientId,
    });
    const former = await seedOAuthConnection(personId, "Former app");
    const gone = await createPersonWebhookEndpoint(getDb(), personId, {
      url: "https://hooks.example.com/gone",
      registeredClientId: former.clientId,
      oauthAccessTokenId: former.oauthAccessTokenId,
    });
    await t.db
      .delete(candidateAuthOauthClients)
      .where(eq(candidateAuthOauthClients.clientId, former.clientId));
    const unrecorded = await createPersonWebhookEndpoint(getDb(), personId, {
      url: "https://hooks.example.com/unrecorded",
    });
    await t.db
      .update(personWebhookEndpoints)
      .set({ active: false })
      .where(eq(personWebhookEndpoints.id, gone.endpoint.id));
    await t.db
      .update(personWebhookEndpoints)
      .set({ active: false, autoDisabledAt: new Date() })
      .where(eq(personWebhookEndpoints.id, unrecorded.endpoint.id));
    // Another person's endpoint never reaches this loader.
    const other = await candidateSession();
    await createPersonWebhookEndpoint(getDb(), other.personId, {
      url: "https://hooks.example.com/other-person",
    });

    const data = await runLoader(cookie);
    const byUrl = [...data.deliveryEndpoints].sort((a, b) => a.url.localeCompare(b.url));
    expect(byUrl).toEqual([
      {
        id: gone.endpoint.id,
        url: "https://hooks.example.com/gone",
        registeredAt: gone.endpoint.createdAt.toISOString(),
        state: "paused",
        registrant: { kind: "app", clientId: former.clientId, name: null },
      },
      {
        id: named.endpoint.id,
        url: "https://hooks.example.com/named",
        registeredAt: named.endpoint.createdAt.toISOString(),
        state: "receiving",
        registrant: { kind: "app", clientId, name: "Example MCP Client" },
      },
      {
        id: unrecorded.endpoint.id,
        url: "https://hooks.example.com/unrecorded",
        registeredAt: unrecorded.endpoint.createdAt.toISOString(),
        state: "stopped",
        registrant: { kind: "unrecorded" },
      },
    ]);
    const wire = JSON.stringify(data);
    for (const created of [named, gone, unrecorded]) expect(wire).not.toContain(created.secret);
    expect(wire).not.toContain("mw_whsec_");
  });

  it("delete-endpoint deletes the person's own endpoint, answers 400 to a malformed id, and answers ok and writes nothing for another person's id", async () => {
    const { cookie, personId } = await candidateSession();
    const mine = await createPersonWebhookEndpoint(getDb(), personId, {
      url: "https://hooks.example.com/mine",
    });
    const kept = await createPersonWebhookEndpoint(getDb(), personId, {
      url: "https://hooks.example.com/kept",
    });
    const other = await candidateSession();
    const theirs = await createPersonWebhookEndpoint(getDb(), other.personId, {
      url: "https://hooks.example.com/theirs",
    });
    const ids = async () =>
      (await t.db.select({ id: personWebhookEndpoints.id }).from(personWebhookEndpoints))
        .map((row) => row.id)
        .sort();
    const all = [mine.endpoint.id, kept.endpoint.id, theirs.endpoint.id].sort();

    // Malformed input: 400 before any write.
    expect(statusOf(await runAction(cookie, { _action: "delete-endpoint" }))).toBe(400);
    expect(
      statusOf(await runAction(cookie, { _action: "delete-endpoint", endpointId: "not-a-uuid" })),
    ).toBe(400);
    expect(await ids()).toEqual(all);

    // Another person's endpoint, and one that does not exist: the same answer
    // as a success, and nothing is written.
    expect(
      await runAction(cookie, { _action: "delete-endpoint", endpointId: theirs.endpoint.id }),
    ).toEqual({ ok: true });
    expect(
      await runAction(cookie, { _action: "delete-endpoint", endpointId: randomUUID() }),
    ).toEqual({ ok: true });
    expect(await ids()).toEqual(all);

    // The person's own endpoint leaves; the rest stay.
    expect(
      await runAction(cookie, { _action: "delete-endpoint", endpointId: mine.endpoint.id }),
    ).toEqual({ ok: true });
    expect(await ids()).toEqual([kept.endpoint.id, theirs.endpoint.id].sort());
    expect((await runLoader(cookie)).deliveryEndpoints.map((endpoint) => endpoint.id)).toEqual([
      kept.endpoint.id,
    ]);
  });

  it("an unauthenticated delete-endpoint bounces to /signin before any write", async () => {
    const { personId } = await candidateSession();
    const mine = await createPersonWebhookEndpoint(getDb(), personId, {
      url: "https://hooks.example.com/mine",
    });
    const thrown = await runAction(undefined, {
      _action: "delete-endpoint",
      endpointId: mine.endpoint.id,
    }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(302);
    expect(await t.db.select().from(personWebhookEndpoints)).toHaveLength(1);
  });
});

describe("/api/settings-ai delegation ledger (one item)", () => {
  it("the loader carries the one item off by default and dormancy derived from the saved intent", async () => {
    const { cookie, personId } = await candidateSession();
    const data = await runLoader(cookie);
    // Sign-up stores open_to_move, so the grant is awake.
    // The key set is pinned by identity: no history rides on the ledger.
    expect(data.ledger).toEqual({ dormant: false, enabled: false });

    // Resting intent → the same item, dormant sentence on (AC7's wire half).
    const [row] = await t.db
      .select({ resume: persons.resume })
      .from(persons)
      .where(eq(persons.id, personId));
    const resume = row?.resume as CandidateProfile;
    await t.db
      .update(persons)
      .set({ resume: { ...resume, mobility: "not_looking" } })
      .where(eq(persons.id, personId));
    const resting = await runLoader(cookie);
    expect(resting.ledger.dormant).toBe(true);
    expect(resting.ledger.enabled).toBe(false);
  });

  it("save-delegation turns the one item on and off through the choke, on the SESSION person only", async () => {
    const { cookie } = await candidateSession();
    const victim = await candidateSession();

    expect(
      await runAction(cookie, {
        _action: "save-delegation",
        enabled: "1",
        // A smuggled identity is ignored — the person is the session's.
        personId: victim.personId,
      }),
    ).toEqual({ ok: true, saved: "delegation" });
    expect((await runLoader(cookie)).ledger.enabled).toBe(true);
    expect((await runLoader(victim.cookie)).ledger.enabled).toBe(false);

    expect(await runAction(cookie, { _action: "save-delegation", enabled: "0" })).toEqual({
      ok: true,
      saved: "delegation",
    });
    expect((await runLoader(cookie)).ledger.enabled).toBe(false);
  });

  it("anything but the two on/off literals — the retired per-verb grammar included — is a 400 that writes nothing", async () => {
    const { cookie } = await candidateSession();
    const refused: Record<string, string>[] = [
      {},
      { enabled: "on" },
      { enabled: "true" },
      { enabled: "2" },
      { verb: "slots", mode: "delegate", subjectKind: "internal_agent" },
      { verb: "apply", mode: "delegate", subjectKind: "oauth_client", clientId: "client-x" },
    ];
    for (const fields of refused) {
      expect(statusOf(await runAction(cookie, { _action: "save-delegation", ...fields }))).toBe(
        400,
      );
    }
    expect(await t.db.select().from(candidateStandingDelegations)).toHaveLength(0);
  });
});

describe("/api/settings-ai reply assistance consent (ADR-0281)", () => {
  it("reads off for a person who never consented, records the consent on the SESSION person only, and stops it again", async () => {
    const { cookie, personId } = await candidateSession();
    const victim = await candidateSession();
    expect((await runLoader(cookie)).replyAssist).toEqual({ enabled: false });

    expect(
      await runAction(cookie, {
        _action: "save-reply-assist",
        enabled: "1",
        consent: REPLY_ASSIST_NOTICE_VERSION,
        // A smuggled identity is ignored — the person is the session's.
        personId: victim.personId,
      }),
    ).toEqual({ ok: true, saved: "reply-assist" });
    expect((await runLoader(cookie)).replyAssist).toEqual({ enabled: true });
    expect((await runLoader(victim.cookie)).replyAssist).toEqual({ enabled: false });
    expect(await hasReplyAssistConsent(t.db, personId)).toBe(true);
    expect(await hasReplyAssistConsent(t.db, victim.personId)).toBe(false);

    expect(await runAction(cookie, { _action: "save-reply-assist", enabled: "0" })).toEqual({
      ok: true,
      saved: "reply-assist",
    });
    expect((await runLoader(cookie)).replyAssist).toEqual({ enabled: false });
    // The stopped row stays; a new consent appends.
    expect(await t.db.select().from(replyAssistConsents)).toHaveLength(1);
    await runAction(cookie, {
      _action: "save-reply-assist",
      enabled: "1",
      consent: REPLY_ASSIST_NOTICE_VERSION,
    });
    expect(await t.db.select().from(replyAssistConsents)).toHaveLength(2);
  });

  it("refuses to turn on without the notice in force (409) and anything but the two literals (400), writing nothing", async () => {
    const { cookie } = await candidateSession();
    for (const fields of [{ enabled: "1" }, { enabled: "1", consent: "0" }] as Record<
      string,
      string
    >[]) {
      expect(statusOf(await runAction(cookie, { _action: "save-reply-assist", ...fields }))).toBe(
        409,
      );
    }
    for (const fields of [{}, { enabled: "on" }, { enabled: "true" }] as Record<string, string>[]) {
      expect(statusOf(await runAction(cookie, { _action: "save-reply-assist", ...fields }))).toBe(
        400,
      );
    }
    expect(await t.db.select().from(replyAssistConsents)).toHaveLength(0);
  });
});

describe("/api/settings-ai loader — the keys point", () => {
  afterEach(() => {
    fragments.loads = {};
  });

  it("community (no fragment): the payload has no key for the point", async () => {
    const { cookie } = await candidateSession();
    const data = (await runLoader(cookie)) as Record<string, unknown>;
    expect(Object.hasOwn(data, "settings-ai.keys")).toBe(false);
  });

  it("a fake load's answer lands under the point's id, asked with the session person alone; null leaves no key", async () => {
    const { cookie, personId } = await candidateSession();
    const asked: unknown[] = [];
    fragments.loads = {
      "settings-ai.keys": (args: unknown) => {
        asked.push(args);
        return { rows: 1 };
      },
    };
    const data = (await runLoader(cookie)) as Record<string, unknown>;
    expect(data["settings-ai.keys"]).toEqual({ rows: 1 });
    expect(asked).toEqual([{ personId }]);
    fragments.loads = { "settings-ai.keys": () => null };
    const empty = (await runLoader(cookie)) as Record<string, unknown>;
    expect(Object.hasOwn(empty, "settings-ai.keys")).toBe(false);
  });
});
