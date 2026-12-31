import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  hashEmailForSuppression,
  isEmailSuppressed,
  recordEmailSuppression,
} from "./email-suppression";
import { emailSuppressions } from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";

/**
 * Real-database coverage of the suppression ledger choke points (ADR-0124):
 * the UNIQUE (email_hash, reason) upsert absorbing Svix-style at-least-once
 * redelivery, and the normalization-shared lookup answering identically for
 * case/whitespace variants of one address.
 */

let t: TestDb;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
});

describe("recordEmailSuppression", () => {
  it("stores only SHA-256 of the normalized address without the raw address", async () => {
    await recordEmailSuppression(t.db, {
      email: " Bounce@Example.COM ",
      reason: "hard_bounce",
      source: "resend",
      eventAt: new Date("2026-07-01T00:00:00Z"),
    });
    const row = first(await t.db.select().from(emailSuppressions));
    expect(row.emailHash).toBe(hashEmailForSuppression("bounce@example.com"));
    expect(row.emailHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.reason).toBe("hard_bounce");
    expect(row.source).toBe("resend");
    expect(row.lastEventAt).toEqual(new Date("2026-07-01T00:00:00Z"));
  });

  it("redelivery for the same address and reason advances lastEventAt without adding a row (AC7)", async () => {
    const eventAt = new Date("2026-07-01T00:00:00Z");
    const redeliveredAt = new Date("2026-07-02T00:00:00Z");
    await recordEmailSuppression(t.db, {
      email: "bounce@example.com",
      reason: "hard_bounce",
      source: "resend",
      eventAt,
    });
    await recordEmailSuppression(t.db, {
      // The provider may re-report with different casing — same identity.
      email: "Bounce@example.com",
      reason: "hard_bounce",
      source: "resend",
      eventAt: redeliveredAt,
    });
    const rows = await t.db.select().from(emailSuppressions);
    expect(rows).toHaveLength(1);
    expect(first(rows).lastEventAt).toEqual(redeliveredAt);
  });

  it("keeps distinct bounce and complaint rows for one address", async () => {
    const eventAt = new Date("2026-07-01T00:00:00Z");
    await recordEmailSuppression(t.db, {
      email: "both@example.com",
      reason: "hard_bounce",
      source: "resend",
      eventAt,
    });
    await recordEmailSuppression(t.db, {
      email: "both@example.com",
      reason: "complaint",
      source: "resend",
      eventAt,
    });
    const rows = await t.db
      .select()
      .from(emailSuppressions)
      .where(eq(emailSuppressions.emailHash, hashEmailForSuppression("both@example.com")));
    expect(rows.map((row) => row.reason).sort()).toEqual(["complaint", "hard_bounce"]);
  });
});

describe("isEmailSuppressed", () => {
  it("ignores case and surrounding whitespace (AC10)", async () => {
    await recordEmailSuppression(t.db, {
      email: "suppressed@example.com",
      reason: "complaint",
      source: "resend",
      eventAt: new Date(),
    });
    expect(await isEmailSuppressed(t.db, "suppressed@example.com")).toBe(true);
    expect(await isEmailSuppressed(t.db, "  Suppressed@Example.COM ")).toBe(true);
    expect(await isEmailSuppressed(t.db, "other@example.com")).toBe(false);
  });
});
