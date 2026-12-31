import { NOTIFICATION_PREFERENCE_DEFAULTS, CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  getEffectiveNotificationPreferences,
  setNotificationPreference,
} from "./notification-preferences";
import { notificationPreferences, persons } from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";

/**
 * The preference fold (defaults ← overrides) and
 * the upsert anchor. absence-of-row = default is the load-bearing contract
 * — a default change must take effect without a migration, and an explicit
 * override must survive it.
 */

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

let t: TestDb;
let personId: string;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  personId = first(
    await t.db.insert(persons).values({ name: "Test Person", resume }).returning(),
  ).id;
});

describe("getEffectiveNotificationPreferences", () => {
  it("returns the defaults verbatim when no override rows exist", async () => {
    const effective = await getEffectiveNotificationPreferences(t.db, personId);
    expect(effective).toEqual(NOTIFICATION_PREFERENCE_DEFAULTS);
    // Deep copy, never the shared constant: mutating the result must not
    // poison later folds.
    effective.mutual_interest.email = false;
    const again = await getEffectiveNotificationPreferences(t.db, personId);
    expect(again.mutual_interest.email).toBe(true);
  });

  it("lets an override row win its cell while every other cell keeps the default", async () => {
    await setNotificationPreference(t.db, {
      personId,
      kind: "interview_reminder",
      channel: "email",
      enabled: false,
    });
    const effective = await getEffectiveNotificationPreferences(t.db, personId);
    expect(effective.interview_reminder.email).toBe(false);
    expect(effective.interview_reminder.push).toBe(true);
    expect(effective.mutual_interest.email).toBe(true);
    expect(effective.message_received.email).toBe(true);
  });

  it("skips a stored row whose kind fell out of the vocabulary fail-closed", async () => {
    // Model a retired-kind row directly (the choke point would refuse it).
    await t.db.insert(notificationPreferences).values({
      personId,
      // biome-ignore lint/suspicious/noExplicitAny: deliberately out-of-vocabulary stored value
      kind: "retired_kind" as any,
      channel: "email",
      enabled: false,
    });
    const effective = await getEffectiveNotificationPreferences(t.db, personId);
    expect(effective).toEqual(NOTIFICATION_PREFERENCE_DEFAULTS);
  });

  it("an email override changes only that person's interview reminder preference", async () => {
    const otherPersonId = first(
      await t.db.insert(persons).values({ name: "Other Person", resume }).returning(),
    ).id;
    await setNotificationPreference(t.db, {
      personId: otherPersonId,
      kind: "interview_reminder",
      channel: "email",
      enabled: false,
    });
    const effective = await getEffectiveNotificationPreferences(t.db, personId);
    expect(effective.interview_reminder.email).toBe(true);
    // The override is stored: the other person's own read returns it.
    const foreign = await getEffectiveNotificationPreferences(t.db, otherPersonId);
    expect(foreign.interview_reminder.email).toBe(false);
  });
});

describe("setNotificationPreference", () => {
  it("upserts one row per cell — a second write updates in place, never duplicates", async () => {
    await setNotificationPreference(t.db, {
      personId,
      kind: "mutual_interest",
      channel: "push",
      enabled: false,
    });
    await setNotificationPreference(t.db, {
      personId,
      kind: "mutual_interest",
      channel: "push",
      enabled: true,
    });
    const rows = await t.db.select().from(notificationPreferences);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.enabled).toBe(true);
    const effective = await getEffectiveNotificationPreferences(t.db, personId);
    expect(effective.mutual_interest.push).toBe(true);
  });

  it("writes an explicit row even when the value equals the current default", async () => {
    await setNotificationPreference(t.db, {
      personId,
      kind: "candidacy_stage_changed",
      channel: "email",
      enabled: true, // equals the default — still an explicit choice
    });
    const rows = await t.db.select().from(notificationPreferences);
    expect(rows).toHaveLength(1);
  });

  it("refuses an out-of-vocabulary kind or channel before any write", async () => {
    await expect(
      setNotificationPreference(t.db, {
        personId,
        // biome-ignore lint/suspicious/noExplicitAny: boundary refusal under test
        kind: "job_published" as any,
        channel: "email",
        enabled: false,
      }),
    ).rejects.toThrow();
    await expect(
      setNotificationPreference(t.db, {
        personId,
        kind: "mutual_interest",
        // biome-ignore lint/suspicious/noExplicitAny: boundary refusal under test
        channel: "in_app" as any,
        enabled: false,
      }),
    ).rejects.toThrow();
    expect(await t.db.select().from(notificationPreferences)).toHaveLength(0);
  });
  it("refuses an inert sms cell by identity at the ONE writer — every entrance is covered", async () => {
    // The live cell writes; a kind outside the SMS canon throws with zero
    // writes. The door lives HERE because the choke is the single writer
    // (ADR-0101): web actions and MCP add typed refusals in front, but a new
    // entrance cannot bypass this one.
    await setNotificationPreference(t.db, {
      personId,
      kind: "interview_reminder",
      channel: "sms",
      enabled: false,
    });
    expect(await t.db.select().from(notificationPreferences)).toHaveLength(1);
    await expect(
      setNotificationPreference(t.db, {
        personId,
        kind: "mutual_interest",
        channel: "sms",
        enabled: true,
      }),
    ).rejects.toThrow(/inert cells are not writable/);
    expect(await t.db.select().from(notificationPreferences)).toHaveLength(1);
  });
});
