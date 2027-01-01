import {
  createCandidateProfile,
  notificationPreferences,
  organizations,
  pushSubscriptions,
  type PushSubscriptionListEntry,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  CANDIDATE_NOTIFICATION_PREFERENCE_KINDS,
  CANDIDATE_PROFILE_VERSION,
  type CandidateNotificationPreferenceKind,
  NOTIFICATION_PREFERENCE_DEFAULTS,
  NOTIFICATION_PREFERENCE_KINDS,
  type NotificationExternalChannel,
  type NotificationPreferenceKind,
  type ViewerContext,
} from "@matchwire/schema";
import type { Client } from "@modelcontextprotocol/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  getNotificationPreferencesTool,
  setNotificationPreferenceTool,
} from "./notification-preference-tools";
import { connectTools, type ToolCallResult } from "./testing/confidential-job-world";
import type { ToolContext } from "./tool";
import { toolErrorEnvelopeSchema, toolErrorEnvelopeOf } from "./tool-error";

/**
 * With a real database, the settings read folds the person's override rows
 * over the default matrix through the `@matchwire/db` choke point, projects
 * the fold onto the candidate settings vocabulary, and reports each external
 * channel's own delivery predicate — writing nothing on the way.
 */

const NOTIFICATION_TOOLS = [getNotificationPreferencesTool, setNotificationPreferenceTool];

let t: TestDb;
let viewer: ViewerContext;
let organizationId: string;
let personId: string;

beforeAll(async () => {
  t = await createTestDb();
});

afterAll(async () => {
  await t.drop();
});

beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "notification organization" }).returning(),
  ).id;
  viewer = { organizationId, viewerToken: crypto.randomUUID() };
  ({ personId } = await createCandidateProfile(t.db, {
    resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Hana Smith" } },
  }));
});

/** Default caller: a person-bound credential with both notification scopes. */
function boundContext(): ToolContext {
  return {
    db: t.db,
    viewer,
    credential: {
      scopes: ["notification:read", "notification:write"],
      personId,
      realm: "candidate",
    },
  };
}

async function connectedClient(ctx: ToolContext = boundContext()) {
  return await connectTools(NOTIFICATION_TOOLS, ctx);
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  return (await client.callTool({ name, arguments: args })) as ToolCallResult;
}

async function read() {
  const { client, close } = await connectedClient();
  try {
    const result = await call(client, "get_notification_preferences", { personId });
    expect(result.isError).toBeFalsy();
    return z.object(getNotificationPreferencesTool.outputSchema).parse(result.structuredContent);
  } finally {
    await close();
  }
}

/** Seed one explicit override row directly (the read must FOLD it, not be handed it). */
async function seedOverride(
  kind: NotificationPreferenceKind,
  channel: NotificationExternalChannel,
  enabled: boolean,
) {
  await t.db.insert(notificationPreferences).values({ personId, kind, channel, enabled });
}

async function seedSubscription(options: { disabled: boolean }) {
  await t.db.insert(pushSubscriptions).values({
    personId,
    endpoint: `https://push.example.test/${crypto.randomUUID()}`,
    // Placeholder key material: the columns are NOT NULL and the read must
    // never surface either of them, so any non-empty marker does the job.
    p256dh: "seeded-p256dh-placeholder",
    auth: "seeded-auth-placeholder",
    userAgent: "Mozilla/5.0 (seeded settings test)",
    ...(options.disabled && { disabledAt: new Date() }),
  });
}

const ENV_KEYS = [
  "MW_SMTP_URL",
  "MW_SMTP_FROM",
  "MW_VAPID_PUBLIC_KEY",
  "MW_VAPID_PRIVATE_KEY",
  "MW_VAPID_SUBJECT",
  "MW_SMS_PROVIDER",
] as const;
const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const previous = savedEnv.get(key);
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
});

function setChannelEnv(options: { email: boolean; push: boolean; sms?: boolean }) {
  if (options.email) {
    process.env.MW_SMTP_URL = "smtp://localhost:1025";
    process.env.MW_SMTP_FROM = "settings@example.test";
  } else {
    delete process.env.MW_SMTP_URL;
    delete process.env.MW_SMTP_FROM;
  }
  if (options.push) {
    process.env.MW_VAPID_PUBLIC_KEY = "seeded-public";
    process.env.MW_VAPID_PRIVATE_KEY = "seeded-private";
    process.env.MW_VAPID_SUBJECT = "mailto:settings@example.test";
  } else {
    delete process.env.MW_VAPID_PUBLIC_KEY;
    delete process.env.MW_VAPID_PRIVATE_KEY;
    delete process.env.MW_VAPID_SUBJECT;
  }
  if (options.sms === true) process.env.MW_SMS_PROVIDER = "log";
  else delete process.env.MW_SMS_PROVIDER;
}

describe("the effective matrix", () => {
  it("folds a seeded override over its default", async () => {
    const offKind: CandidateNotificationPreferenceKind = "mutual_interest";
    // Every email default in the matrix is `true` today, so a `true` seed would be
    // indistinguishable from no seed at all — the falsifying direction is `false`.
    expect(NOTIFICATION_PREFERENCE_DEFAULTS[offKind].email).toBe(true);
    await seedOverride(offKind, "email", false);

    const { preferences } = await read();
    expect(preferences[offKind].email).toBe(false);
  });

  it("carries ONLY the candidate projection — the hiring-side-only kinds are absent, not false", async () => {
    // The difference set is asserted non-empty FIRST: "contains none of []" is
    // true of every object alive, so without this line the sweep below would
    // pass even if the projection had quietly widened to the full vocabulary.
    const outsideProjection = NOTIFICATION_PREFERENCE_KINDS.filter(
      (kind) => !(CANDIDATE_NOTIFICATION_PREFERENCE_KINDS as readonly string[]).includes(kind),
    );
    expect(outsideProjection.length).toBeGreaterThan(0);

    const { preferences } = await read();
    expect(Object.keys(preferences).sort()).toEqual(
      [...CANDIDATE_NOTIFICATION_PREFERENCE_KINDS].sort(),
    );
    for (const kind of outsideProjection) {
      expect(Object.keys(preferences), kind).not.toContain(kind);
    }
  });
});

describe("channel reality", () => {
  it("reports push.subscribed true with a live registration and false once it is disabled", async () => {
    // Both states, because `false` alone is what an empty table answers — it
    // would be green with the query deleted.
    await seedSubscription({ disabled: false });
    expect((await read()).channels.push.subscribed).toBe(true);

    await t.db.delete(pushSubscriptions);
    await seedSubscription({ disabled: true });
    expect(await t.db.select().from(pushSubscriptions)).toHaveLength(1);
    expect((await read()).channels.push.subscribed).toBe(false);
  });

  it("mirrors each channel's own configuration predicate, both ways", async () => {
    setChannelEnv({ email: true, push: true, sms: true });
    expect((await read()).channels).toEqual({
      email: { configured: true },
      push: { configured: true, subscribed: false },
      sms: { configured: true },
    });

    setChannelEnv({ email: false, push: false });
    expect((await read()).channels).toEqual({
      email: { configured: false },
      push: { configured: false, subscribed: false },
      sms: { configured: false },
    });
  });
});

function expectNonTrivialScanTarget(serialized: string) {
  expect(serialized.length).toBeGreaterThan(100);
  for (const kind of CANDIDATE_NOTIFICATION_PREFERENCE_KINDS) {
    expect(serialized).toContain(kind);
  }
}

describe("data minimization and read purity", () => {
  it("puts no device identifier on the wire, and the ban list is CALIBRATED against a real subscription row", async () => {
    await seedSubscription({ disabled: false });
    const output = await read();
    const serialized = JSON.stringify(output);

    // The scan target is non-trivial: an empty or hollow payload would satisfy
    // every "does not contain" below.
    expectNonTrivialScanTarget(serialized);
    // The reply's SHAPE is closed before any token sweep runs. Without this the
    // sweeps below only see fields the output schema already admits, so a
    // WIDENED top-level object could carry a device identifier past all of
    // them — measured: a leak added beside `preferences` left every assertion
    // in this test green.
    expect(Object.keys(output).sort()).toEqual(["channels", "personId", "preferences"]);

    // The calibration. A banned-token list is worth exactly nothing until it
    // is shown to HIT — a list spelled in the wrong case, or against fields
    // that no longer exist, forbids nothing while reading like a guard. These
    // are the field names of the real row type, taken from a real row.
    const row = first(await t.db.select().from(pushSubscriptions));
    const realEntry: PushSubscriptionListEntry = {
      id: row.id,
      endpoint: row.endpoint,
      userAgent: row.userAgent,
      createdAt: row.createdAt,
      lastUsedAt: row.lastUsedAt,
      disabledAt: row.disabledAt,
    };
    const banned = ["endpoint", "p256dh", "auth", "userAgent"] as const;
    const calibration = JSON.stringify({ ...realEntry, p256dh: row.p256dh, auth: row.auth });
    for (const token of banned) {
      expect(calibration, `needle ${token} must hit a real subscription row`).toContain(token);
    }
    // …and having proved every needle is sharp, none of them may appear here.
    for (const token of banned) {
      expect(serialized, `${token} must never reach the wire`).not.toContain(token);
    }
    // The value side too, not only the key name: an endpoint URL renamed to a
    // harmless-looking field would slip past a key-name sweep. The
    // subscription id and the VAPID public key have no field name to ban —
    // value identity is the only handle they offer, and both are named by the
    // same data-minimization requirement as the four tokens above.
    expect(row.userAgent).not.toBeNull();
    process.env.MW_VAPID_PUBLIC_KEY = "vapid-public-key-that-must-not-travel";
    const withVapid = JSON.stringify(await read());
    for (const value of [
      row.endpoint,
      row.p256dh,
      row.auth,
      row.userAgent as string,
      row.id,
      process.env.MW_VAPID_PUBLIC_KEY,
    ]) {
      expect(value, "each value must be non-empty for its sweep to mean anything").toBeTruthy();
      expect(serialized).not.toContain(value);
      expect(withVapid).not.toContain(value);
    }
  });

  it("writes no row: both tables are unchanged across the call, from a NON-ZERO baseline", async () => {
    await seedOverride("mutual_interest", "email", false);
    await seedSubscription({ disabled: false });
    const before = {
      preferences: (await t.db.select().from(notificationPreferences)).length,
      subscriptions: (await t.db.select().from(pushSubscriptions)).length,
    };
    // A zero baseline would make "unchanged" true of a read that also happened
    // to delete everything.
    expect(before).toEqual({ preferences: 1, subscriptions: 1 });

    await read();

    expect({
      preferences: (await t.db.select().from(notificationPreferences)).length,
      subscriptions: (await t.db.select().from(pushSubscriptions)).length,
    }).toEqual(before);
  });
});

describe("the settings write", () => {
  it.each([
    ["mutual_interest", "email"],
    ["material_request_received", "push"],
  ] as const)("writes %s to disk and reads the override for %s", async (kind, channel) => {
    const args = {
      personId,
      kind,
      channel,
      enabled: false,
    } as const;

    const { client, close } = await connectedClient();
    try {
      const written = await call(client, "set_notification_preference", args);
      expect(written.isError).toBeFalsy();
      expect(written.structuredContent).toEqual({ ...args });
    } finally {
      await close();
    }
    // Read the row from the DATABASE, not the reply: a handler that returned
    // its own input would satisfy the assertion above on its own.
    const rows = await t.db.select().from(notificationPreferences);
    expect(rows).toHaveLength(1);
    expect(first(rows).personId).toBe(personId);
    expect(first(rows).kind).toBe(kind);
    expect(first(rows).channel).toBe(channel);
    expect(first(rows).enabled).toBe(false);
    // And the read layer now folds it.
    expect((await read()).preferences[kind]).toEqual({
      email: true,
      push: true,
      sms: false,
      [channel]: false,
    });
  });

  it("refuses a kind outside the candidate projection, and a channel outside the closed vocabulary, with zero writes", async () => {
    // Non-empty difference asserted FIRST: "refuses every kind in []" is true
    // of a tool that refuses nothing.
    const outsideProjection = NOTIFICATION_PREFERENCE_KINDS.filter(
      (kind) => !(CANDIDATE_NOTIFICATION_PREFERENCE_KINDS as readonly string[]).includes(kind),
    );
    expect(outsideProjection.length).toBeGreaterThan(0);

    const { client, close } = await connectedClient();
    try {
      for (const kind of outsideProjection) {
        const refused = await call(client, "set_notification_preference", {
          personId,
          kind,
          channel: "email",
          enabled: false,
        });
        expect(refused.isError, `${kind} must refuse`).toBe(true);
      }
      // `in_app` and `webhook` are real delivery channels that are deliberately
      // NOT preference columns — the sharpest negative the vocabulary has.
      for (const channel of ["in_app", "webhook", "carrier_pigeon"]) {
        const refused = await call(client, "set_notification_preference", {
          personId,
          kind: "mutual_interest",
          channel,
          enabled: false,
        });
        expect(refused.isError, `${channel} must refuse`).toBe(true);
      }
      // The positive control: the same call shape with in-vocabulary values
      // DOES write, so the refusals above are about the vocabulary and not
      // about the call being broken.
      const accepted = await call(client, "set_notification_preference", {
        personId,
        kind: "mutual_interest",
        channel: "email",
        enabled: false,
      });
      expect(accepted.isError).toBeFalsy();
    } finally {
      await close();
    }
    expect(await t.db.select().from(notificationPreferences)).toHaveLength(1);
  });

  it("serves the sms channel only for the kinds it serves — every other kind's sms cell refuses with zero writes", async () => {
    const { client, close } = await connectedClient();
    try {
      // The live cell writes like any other.
      const written = await call(client, "set_notification_preference", {
        personId,
        kind: "interview_reminder",
        channel: "sms",
        enabled: false,
      });
      expect(written.isError).toBeFalsy();
      expect(await t.db.select().from(notificationPreferences)).toHaveLength(1);
      // An inert cell refuses by identity — the input enum widens with the
      // vocabulary, so the door is the guard, not the schema.
      const refused = await call(client, "set_notification_preference", {
        personId,
        kind: "mutual_interest",
        channel: "sms",
        enabled: true,
      });
      expect(refused.isError).toBe(true);
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(refused)).error).toEqual({
        code: "refused",
        reason: "sms_kind_not_served",
      });
    } finally {
      await close();
    }
    expect(await t.db.select().from(notificationPreferences)).toHaveLength(1);
  });
});
