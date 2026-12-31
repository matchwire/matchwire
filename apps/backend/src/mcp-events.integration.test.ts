import type { Server } from "node:http";
import {
  candidateAuthOauthAccessTokens,
  candidateAuthOauthClients,
  candidateAuthUsers,
  closeDb,
  hashOAuthToken,
  inAppChannel,
  organizations,
  orgMemberships,
  persons,
  publishNotification,
  revokeOAuthConnectionForPerson,
  staffAuthOauthAccessTokens,
  staffAuthOauthClients,
  staffAuthUsers,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { laneLoadFactor } from "@matchwire/db/testing/lane-env";
import { CANDIDATE_PROFILE_VERSION, NOTIFICATION_EVENT_VERSION } from "@matchwire/schema";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  EventsClientExtension,
  type PollEventsResult,
} from "@modelcontextprotocol/client/ext/events";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app";
import { listenForTests } from "./testing/listen-for-tests";

let t: TestDb;
let server: Server, base: string, organizationId: string;
beforeAll(async () => {
  t = await createTestDb();
  vi.stubEnv("DATABASE_URL", t.url);
  ({ server, base } = await listenForTests(createApp()));
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "Events" }).returning(),
  ).id;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await closeDb();
  vi.unstubAllEnvs();
  await t.drop();
});

const name = "notification";
const extension = "io.modelcontextprotocol/events";
const version = "2026-07-28";
const info = { name: "events-test", version: "1" };

async function connect(staff: boolean, scope = "notification:read", expires = 300_000) {
  const person = first(
    await t.db
      .insert(persons)
      .values({
        name: "Reader",
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Reader" } },
      })
      .returning(),
  );
  const personId = person.id;
  const clientId = crypto.randomUUID(),
    token = crypto.randomUUID();
  const account = { personId, name: "Reader", email: `${personId}@example.com` };
  const client = { clientId, name: "Events", redirectUris: ["https://client.example/callback"] };
  const grant = {
    token: hashOAuthToken(token),
    clientId,
    scopes: [scope],
    expiresAt: new Date(Date.now() + expires),
  };
  if (staff) {
    await t.db.insert(orgMemberships).values({ organizationId, personId, role: "member" });
    const user = first(
      await t.db
        .insert(staffAuthUsers)
        .values({ ...account, organizationId })
        .returning(),
    );
    await t.db.insert(staffAuthOauthClients).values(client);
    await t.db.insert(staffAuthOauthAccessTokens).values({ ...grant, userId: user.id });
  } else {
    const user = first(await t.db.insert(candidateAuthUsers).values(account).returning());
    await t.db.insert(candidateAuthOauthClients).values(client);
    await t.db.insert(candidateAuthOauthAccessTokens).values({ ...grant, userId: user.id });
  }
  return { person, clientId, token, url: base + (staff ? "/mcp/org" : "/mcp") };
}
type Connection = Awaited<ReturnType<typeof connect>>;

async function request({ token, url }: Connection, method: string, params: object) {
  const headers = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": version,
    "mcp-method": method,
    ...(method === "events/poll" ? { "mcp-name": name } : {}),
  };
  const _meta = {
    "io.modelcontextprotocol/protocolVersion": version,
    "io.modelcontextprotocol/clientInfo": info,
    "io.modelcontextprotocol/clientCapabilities": { extensions: { [extension]: {} } },
  };
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta } }),
  });
  const text = await res.text();
  const answer = res.headers.get("content-type")?.startsWith("text/event-stream")
    ? text
        .split("\n")
        .find((line) => line.startsWith("data: "))
        ?.slice(6)
    : text;
  const body = JSON.parse(answer ?? "null") as {
    result?: PollEventsResult;
    error?: { code?: number };
  };
  return { status: res.status, challenge: res.headers.get("www-authenticate"), ...body };
}
async function poll(connection: Connection, cursor: string | null, maxEvents?: number) {
  const answer = await request(connection, "events/poll", { name, cursor, maxEvents });
  if (!answer.result) throw new Error(JSON.stringify(answer.error));
  return answer.result;
}

describe.each([false, true])("staff = %s", (staff) => {
  it("starts an SDK subscription and drains each multi-channel notice once across requests", async () => {
    const connection = await connect(staff);
    const events = new EventsClientExtension();
    const client = new Client(info, { extensions: [events], versionNegotiation: { mode: "auto" } });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(connection.url), {
        requestInit: { headers: { authorization: `Bearer ${connection.token}` } },
      }),
    );
    let cursor: string | null;
    try {
      expect(events.supported).toBe(true);
      expect((await events.list()).events).toMatchObject([
        {
          name,
          delivery: ["poll"],
          inputSchema: { additionalProperties: false },
          payloadSchema: { additionalProperties: false },
        },
      ]);
      const subscription = await events.subscribe({ name, delivery: "poll" });
      cursor = subscription.cursor;
      await subscription.cancel();
    } finally {
      await client.close();
    }
    expect(cursor).toBeTypeOf("string");
    const count = staff ? 3 : 100;
    const sent = new Map<string, number>();
    for (let i = 0; i < count; i++) {
      const result = await publishNotification(
        t.db,
        {
          schemaVersion: NOTIFICATION_EVENT_VERSION,
          addressedTo: "candidate",
          recipientToken: connection.person.subjectToken,
          organizationId,
          subject: { kind: "organization", ref: organizationId },
          kind: "profile_view",
          occurredAt: new Date(),
        },
        [inAppChannel, { name: "email", deliver: async () => {} }],
      );
      if (result.status !== "published") throw new Error(result.status);
      sent.set(first(result.deliveries.filter((row) => row.channel === "in_app")).id, Date.now());
    }
    const batch = await poll(connection, cursor, 2);
    expect(batch.hasMore).toBe(true);
    expect(batch.events).toHaveLength(2);
    expect((await poll(connection, cursor, 2)).events).toEqual(batch.events);
    const rest = await poll(connection, batch.cursor ?? null);
    const received = Date.now();
    const all = [...batch.events, ...rest.events];
    expect(all.map((e) => e.eventId)).toEqual([...sent.keys()]);
    expect(rest).toMatchObject({ hasMore: false, truncated: false, nextPollMs: 60000 });
    // Two minutes on an idle machine, multiplied by the load as the time limits of the lane are (ADR-0056).
    const target = 120_000 * laneLoadFactor();
    expect(
      all.filter((e) => received - (sent.get(e.eventId) ?? 0) <= target).length,
    ).toBeGreaterThanOrEqual(Math.ceil(count * 0.95));
    expect(await poll(connection, rest.cursor ?? null)).toMatchObject({
      events: [],
      cursor: expect.any(String),
    });
  });

  it("checks the grant, realm, expiry and current authority again on both methods", async () => {
    const live = await connect(staff);
    const { cursor } = await poll(live, null);
    const short = await connect(staff, staff ? "posting:read" : "search:read");
    const expired = await connect(staff, undefined, -1000);
    const wrong = await connect(!staff);
    const calls = [
      ["events/list", {}],
      ["events/poll", { name, cursor }],
    ] as const;
    for (const [method, params] of calls) {
      expect(await request(short, method, params)).toMatchObject({
        status: 403,
        challenge: expect.stringContaining("notification:read"),
      });
      expect((await request(expired, method, params)).status).toBe(401);
      expect((await request({ ...wrong, url: live.url }, method, params)).status).toBe(401);
    }
    if (staff) {
      await t.db.update(orgMemberships).set({ role: "evaluator" });
      for (const [method, params] of calls)
        expect((await request(live, method, params)).error?.code).toBe(-32024);
      await t.db.delete(orgMemberships);
    } else await revokeOAuthConnectionForPerson(t.db, live.person.id, live.clientId);
    for (const [method, params] of calls) {
      const result = await request(live, method, params);
      if (staff) expect(result.error?.code).toBe(-32024);
      else expect(result.status).toBe(401);
    }
  });
});
