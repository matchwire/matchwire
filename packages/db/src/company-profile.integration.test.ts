import { COMPANY_PROFILE_VERSION, type CompanyProfile } from "@matchwire/schema";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  CompanyProfileRefusedError,
  getCompanyProfile,
  getCompanyProfileRecord,
  saveCompanyProfile,
} from "./company-profile";
import { organizationProfiles, organizations } from "./schema";
import {
  createTestDb,
  first,
  recordingDb,
  type TestDatabase,
  type TestDb,
  truncateAll,
} from "./testing/harness";
import { waitForLockWaiters } from "./testing/lock-waiters";

/**
 * Real-database coverage of the `organization_profiles` choke pair:
 * save→get roundtrip,
 * upsert keeps one row per organization, cross-organization invisibility, missing =
 * `null`, parse failure = zero writes, and the optimistic lock — a stale
 * `expectedVersion` refuses `profile_moved` with zero writes, the read
 * version saves, and an omitted one stays latest-wins. Real database per
 * ADR-0056.
 */

const profileDoc: CompanyProfile = {
  schemaVersion: COMPANY_PROFILE_VERSION,
  intro: "## About us\n\nOur small team simplifies order processing.",
  facts: [
    { label: "Founded", value: "2019" },
    { label: "Headcount", value: "48 people" },
  ],
  links: [{ label: "Company website", url: "https://example.co.jp/" }],
};

let t: TestDb;
let organizationId: string;
let otherOrganizationId: string;

const context = () => ({ organizationId });
const otherContext = () => ({ organizationId: otherOrganizationId });

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "owner organization" }).returning(),
  ).id;
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "other organization" }).returning(),
  ).id;
});

describe("company-profile choke points", () => {
  it("save→get roundtrips the whole document", async () => {
    await saveCompanyProfile(t.db, context(), { profile: profileDoc });
    await expect(getCompanyProfile(t.db, context())).resolves.toEqual(profileDoc);
  });

  it("a organization without a profile reads null", async () => {
    await expect(getCompanyProfile(t.db, context())).resolves.toBeNull();
  });

  it("a second save replaces the same row (upsert — one row per organization)", async () => {
    await saveCompanyProfile(t.db, context(), { profile: profileDoc });
    const [before] = await t.db.select().from(organizationProfiles);
    const replacement: CompanyProfile = {
      schemaVersion: COMPANY_PROFILE_VERSION,
      intro: "Revised profile.",
    };
    await saveCompanyProfile(t.db, context(), { profile: replacement });

    const rows = await t.db.select().from(organizationProfiles);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(before?.id);
    expect(rows[0]?.profile).toEqual(replacement);
    await expect(getCompanyProfile(t.db, context())).resolves.toEqual(replacement);
  });

  it("another organization's context reads null (invisible, not an error)", async () => {
    await saveCompanyProfile(t.db, context(), { profile: profileDoc });
    await expect(getCompanyProfile(t.db, otherContext())).resolves.toBeNull();
  });

  it("each organization keeps its own single row", async () => {
    const otherDoc: CompanyProfile = {
      schemaVersion: COMPANY_PROFILE_VERSION,
      intro: "Profile from another organization.",
    };
    await saveCompanyProfile(t.db, context(), { profile: profileDoc });
    await saveCompanyProfile(t.db, otherContext(), { profile: otherDoc });
    await expect(getCompanyProfile(t.db, context())).resolves.toEqual(profileDoc);
    await expect(getCompanyProfile(t.db, otherContext())).resolves.toEqual(otherDoc);
  });

  it("parse failure = zero writes (ADR-0065 contract-at-boundary)", async () => {
    const invalid = {
      schemaVersion: COMPANY_PROFILE_VERSION,
      facts: [],
    } as unknown as CompanyProfile;
    await expect(saveCompanyProfile(t.db, context(), { profile: invalid })).rejects.toThrow();
    await expect(t.db.select().from(organizationProfiles)).resolves.toHaveLength(0);

    // A fact carrying `source` is an unknown key at the boundary (D-156):
    // refused as a ZodError, nothing written.
    const withSource = {
      schemaVersion: COMPANY_PROFILE_VERSION,
      facts: [{ label: "Founded", value: "2019", source: "Company website" }],
    } as unknown as CompanyProfile;
    await expect(saveCompanyProfile(t.db, context(), { profile: withSource })).rejects.toThrow(
      /source/,
    );
    await expect(t.db.select().from(organizationProfiles)).resolves.toHaveLength(0);

    // A failed replacement leaves the stored document untouched too.
    await saveCompanyProfile(t.db, context(), { profile: profileDoc });
    const blank = {
      schemaVersion: COMPANY_PROFILE_VERSION,
      intro: "  ",
    } as unknown as CompanyProfile;
    await expect(saveCompanyProfile(t.db, context(), { profile: blank })).rejects.toThrow();
    await expect(getCompanyProfile(t.db, context())).resolves.toEqual(profileDoc);
  });

  it("expectedVersion: 0 creates version 1, the read version saves the next one, and the record read carries the version while the document read does not", async () => {
    await expect(
      saveCompanyProfile(t.db, context(), { profile: profileDoc, expectedVersion: 0 }),
    ).resolves.toEqual({ version: 1 });
    await expect(getCompanyProfileRecord(t.db, context())).resolves.toEqual({
      profile: profileDoc,
      version: 1,
    });
    await expect(getCompanyProfile(t.db, context())).resolves.toEqual(profileDoc);

    const revised: CompanyProfile = { schemaVersion: COMPANY_PROFILE_VERSION, intro: "Revision." };
    await expect(
      saveCompanyProfile(t.db, context(), { profile: revised, expectedVersion: 1 }),
    ).resolves.toEqual({ version: 2 });
    await expect(getCompanyProfileRecord(t.db, context())).resolves.toEqual({
      profile: revised,
      version: 2,
    });
    // No row = version 0 by convention, not a record.
    await expect(getCompanyProfileRecord(t.db, otherContext())).resolves.toBeNull();
  });

  it("a stale expectedVersion refuses profile_moved with zero writes — document and version untouched; a never-saved organization refuses anything but 0 and creates no row", async () => {
    await saveCompanyProfile(t.db, context(), { profile: profileDoc, expectedVersion: 0 });
    const v2: CompanyProfile = { schemaVersion: COMPANY_PROFILE_VERSION, intro: "Second." };
    await saveCompanyProfile(t.db, context(), { profile: v2, expectedVersion: 1 });

    const stale: CompanyProfile = {
      schemaVersion: COMPANY_PROFILE_VERSION,
      intro: "Older version.",
    };
    const refusal = await saveCompanyProfile(t.db, context(), {
      profile: stale,
      expectedVersion: 1,
    }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(CompanyProfileRefusedError);
    expect(refusal).toMatchObject({
      name: "CompanyProfileRefusedError",
      reason: "profile_moved",
      expectedVersion: 1,
      latestVersion: 2,
    });
    await expect(getCompanyProfileRecord(t.db, context())).resolves.toEqual({
      profile: v2,
      version: 2,
    });

    await expect(
      saveCompanyProfile(t.db, otherContext(), { profile: profileDoc, expectedVersion: 3 }),
    ).rejects.toMatchObject({
      name: "CompanyProfileRefusedError",
      reason: "profile_moved",
      expectedVersion: 3,
      latestVersion: 0,
    });
    await expect(getCompanyProfileRecord(t.db, otherContext())).resolves.toBeNull();
    expect(await t.db.select().from(organizationProfiles)).toHaveLength(1);
  });

  it("expectedVersion omitted: latest wins whatever the current version, and every save still bumps it (the seed path)", async () => {
    await expect(saveCompanyProfile(t.db, context(), { profile: profileDoc })).resolves.toEqual({
      version: 1,
    });
    await saveCompanyProfile(t.db, context(), { profile: profileDoc, expectedVersion: 1 });
    const latest: CompanyProfile = {
      schemaVersion: COMPANY_PROFILE_VERSION,
      intro: "Latest version.",
    };
    await expect(saveCompanyProfile(t.db, context(), { profile: latest })).resolves.toEqual({
      version: 3,
    });
    await expect(getCompanyProfileRecord(t.db, context())).resolves.toEqual({
      profile: latest,
      version: 3,
    });
  });

  it("two first saves racing on an organization with no row: the loser's INSERT finds the winner's row — expectedVersion 0 refuses profile_moved, omitted becomes the latest-wins update", async () => {
    // A real race on two connections: the winner holds its INSERT open
    // (uncommitted), the loser's choke call reads no row under FOR UPDATE and
    // blocks on the unique index inside its INSERT ... ON CONFLICT DO NOTHING;
    // the winner commits, the loser's INSERT answers no row, and the fold
    // branch runs on the winner's now-visible row. The loser runs on a
    // recording connection so the branch is read off its statements, not off
    // timing: the fold is two FOR UPDATE reads around one INSERT, where the
    // ordinary update branch reads once and never inserts.
    const winner: CompanyProfile = { schemaVersion: COMPANY_PROFILE_VERSION, intro: "Earlier." };
    const loser: CompanyProfile = { schemaVersion: COMPANY_PROFILE_VERSION, intro: "Later." };
    async function race(
      forOrganizationId: string,
      call: (db: TestDatabase) => Promise<{ version: number }>,
    ): Promise<unknown> {
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let inserted!: () => void;
      const uncommitted = new Promise<void>((resolve) => {
        inserted = resolve;
      });
      const winnerTx = t.db.transaction(async (tx) => {
        await tx
          .insert(organizationProfiles)
          .values({ organizationId: forOrganizationId, profile: winner, version: 1 });
        inserted();
        await held;
      });
      // The loser starts only behind the winner's uncommitted row; a winner
      // that fails settles this wait with its own error.
      await Promise.race([uncommitted, winnerTx]);
      const { db, queries } = recordingDb(t.pool);
      const loserCall = call(db).then(
        (value) => value,
        (error: unknown) => error,
      );
      // The winner commits only once the loser's INSERT is waiting on that row.
      try {
        await waitForLockWaiters(t.db, 1);
      } catch (error) {
        release();
        await Promise.allSettled([winnerTx, loserCall]);
        throw error;
      }
      release();
      await winnerTx;
      const outcome = await loserCall;
      const reads = queries.filter((query) => /for update/i.test(query)).length;
      const inserts = queries.filter((query) =>
        /^insert into "organization_profiles"/i.test(query),
      ).length;
      expect({ reads, inserts }).toEqual({ reads: 2, inserts: 1 });
      return outcome;
    }

    const refusal = await race(organizationId, (db) =>
      saveCompanyProfile(db, context(), { profile: loser, expectedVersion: 0 }),
    );
    expect(refusal).toBeInstanceOf(CompanyProfileRefusedError);
    expect(refusal).toMatchObject({
      reason: "profile_moved",
      expectedVersion: 0,
      latestVersion: 1,
    });
    await expect(getCompanyProfileRecord(t.db, context())).resolves.toEqual({
      profile: winner,
      version: 1,
    });

    // The omitted form on another organization's first-save race: latest wins.
    const update = await race(otherOrganizationId, (db) =>
      saveCompanyProfile(db, otherContext(), { profile: loser }),
    );
    expect(update).toEqual({ version: 2 });
    await expect(getCompanyProfileRecord(t.db, otherContext())).resolves.toEqual({
      profile: loser,
      version: 2,
    });
  });
});
