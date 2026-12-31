import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  candidateAuthUsers,
  organizations,
  orgSignupRequests,
  orgStaffInvitations,
  persons,
  staffAuthUsers,
} from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";

/**
 * ADR-0153 keystone length backstops: the format-shaped identity columns
 * (email / locale / time zone / ISO 4217 currency) carry `char_length`
 * CHECKs. These tests drive real INSERTs through the migrated template DB,
 * so the evidence is the shipped constraint, not the drizzle definition.
 */

const MIGRATION = join(
  dirname(fileURLToPath(import.meta.url)),
  "../drizzle/0000_initial_schema.sql",
);

let t: TestDb;
let organizationId: string;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization A" }).returning(),
  ).id;
});

const EMAIL_AT_LIMIT = `${"a".repeat(254 - "@example.com".length)}@example.com`;
const EMAIL_OVER_LIMIT = `${"a".repeat(255 - "@example.com".length)}@example.com`;

function resumeOf(name: string): unknown {
  return { schemaVersion: "1.0.0", basics: { name } };
}

async function seedPerson(name: string): Promise<string> {
  return first(
    await t.db
      .insert(persons)
      .values({ name, resume: resumeOf(name) as never })
      .returning(),
  ).id;
}

async function violationOf(insert: Promise<unknown>): Promise<unknown> {
  return await insert.then(
    () => undefined,
    (error: unknown) => error,
  );
}

function expectCheck(violation: unknown, constraint: string): void {
  expect(violation).toBeInstanceOf(Error);
  expect(String((violation as Error).cause ?? violation)).toContain(constraint);
}

describe("string length CHECK backstops (ADR-0153)", () => {
  it("ships every identity length constraint in the initial migration", () => {
    const ddl = readFileSync(MIGRATION, "utf8");
    for (const key of [
      "candidate_auth_users_email",
      "org_signup_requests_email",
      "org_signup_requests_locale",
      "org_staff_invitations_email",
      "persons_email",
      "persons_locale",
      "persons_time_zone",
      "staff_auth_users_email",
    ])
      expect(ddl).toContain(`CONSTRAINT ${key}_length_check CHECK ((char_length(`);
    expect(ddl).not.toContain(`CREATE TABLE public.${"sc" + "out"}_nomin${"ations"} `);
  });

  it("persons: over-ceiling email/locale/time_zone violate; at-ceiling and NULL insert", async () => {
    expectCheck(
      await violationOf(
        t.db
          .insert(persons)
          .values({ name: "A", email: EMAIL_OVER_LIMIT, resume: resumeOf("A") as never }),
      ),
      "persons_email_length_check",
    );
    expectCheck(
      await violationOf(
        t.db
          .insert(persons)
          .values({ name: "B", locale: `ja-${"x".repeat(33)}`, resume: resumeOf("B") as never }),
      ),
      "persons_locale_length_check",
    );
    expectCheck(
      await violationOf(
        t.db
          .insert(persons)
          .values({ name: "C", timeZone: "Asia/".padEnd(65, "x"), resume: resumeOf("C") as never }),
      ),
      "persons_time_zone_length_check",
    );
    await expect(
      t.db.insert(persons).values({
        name: "D",
        email: EMAIL_AT_LIMIT,
        timeZone: "Asia/Tokyo",
        resume: resumeOf("D") as never,
      }),
    ).resolves.toBeDefined();
    // email NULL stays legal — CHECK passes on NULL by SQL semantics.
    await expect(
      t.db.insert(persons).values({ name: "E", resume: resumeOf("E") as never }),
    ).resolves.toBeDefined();
  });

  it("auth realms: over-ceiling emails violate on both *_auth_users tables", async () => {
    const personId = await seedPerson("auth person");
    expectCheck(
      await violationOf(
        t.db.insert(candidateAuthUsers).values({ name: "cand", email: EMAIL_OVER_LIMIT, personId }),
      ),
      "candidate_auth_users_email_length_check",
    );
    expectCheck(
      await violationOf(
        t.db
          .insert(staffAuthUsers)
          .values({ name: "staff", email: EMAIL_OVER_LIMIT, personId, organizationId }),
      ),
      "staff_auth_users_email_length_check",
    );
    await expect(
      t.db.insert(candidateAuthUsers).values({ name: "ok", email: EMAIL_AT_LIMIT, personId }),
    ).resolves.toBeDefined();
  });

  it("org invitations and signup requests: over-ceiling email/locale violate", async () => {
    const inviterId = await seedPerson("inviter");
    expectCheck(
      await violationOf(
        t.db.insert(orgStaffInvitations).values({
          organizationId,
          email: EMAIL_OVER_LIMIT,
          role: "member",
          tokenHash: randomUUID(),
          invitedByPersonId: inviterId,
          expiresAt: new Date(Date.now() + 60_000),
        }),
      ),
      "org_staff_invitations_email_length_check",
    );
    expectCheck(
      await violationOf(
        t.db.insert(orgSignupRequests).values({
          companyName: "ACME",
          founderName: "founder",
          email: EMAIL_OVER_LIMIT,
          locale: "en",
          tokenHash: randomUUID(),
          expiresAt: new Date(Date.now() + 60_000),
        }),
      ),
      "org_signup_requests_email_length_check",
    );
    expectCheck(
      await violationOf(
        t.db.insert(orgSignupRequests).values({
          companyName: "ACME",
          founderName: "founder",
          email: "founder@example.com",
          locale: `ja-${"x".repeat(33)}`,
          tokenHash: randomUUID(),
          expiresAt: new Date(Date.now() + 60_000),
        }),
      ),
      "org_signup_requests_locale_length_check",
    );
  });
});
