import { ZodError } from "zod";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  addOrganizationKnownName,
  listOrganizationKnownNames,
  ORGANIZATION_KNOWN_NAME_MAX_COUNT,
  removeOrganizationKnownName,
} from "./org-known-names";
import { organizationKnownNames, organizations } from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";

let t: TestDb;
let organizationId: string;
let otherOrganizationId: string;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "株式会社Hoge" }).returning(),
  ).id;
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "organization B" }).returning(),
  ).id;
});

describe("addOrganizationKnownName / listOrganizationKnownNames / removeOrganizationKnownName", () => {
  it("rides the add → list (declaration order) → remove roundtrip, trimming the declared name", async () => {
    const added = await addOrganizationKnownName(t.db, { organizationId, name: "  Hoge Labs  " });
    expect(added.outcome).toBe("added");
    if (added.outcome !== "added") throw new Error("unreachable");
    expect(added.row.name).toBe("Hoge Labs");
    await addOrganizationKnownName(t.db, { organizationId, name: "Hoge Inc." });
    const rows = await listOrganizationKnownNames(t.db, { organizationId });
    expect(rows.map((row) => row.name)).toEqual(["Hoge Labs", "Hoge Inc."]);
    const removed = await removeOrganizationKnownName(t.db, {
      organizationId,
      knownNameId: added.row.id,
    });
    expect(removed?.id).toBe(added.row.id);
    expect(await listOrganizationKnownNames(t.db, { organizationId })).toHaveLength(1);
  });

  it("a key-duplicate declaration (spelling variance included) is a no-op returning the existing row", async () => {
    const added = await addOrganizationKnownName(t.db, { organizationId, name: "Hoge Labs" });
    if (added.outcome !== "added") throw new Error("expected added");
    // Width, case, and whitespace variance all fold onto the same key.
    const again = await addOrganizationKnownName(t.db, {
      organizationId,
      name: "ｈｏｇｅ　Ｌａｂｓ",
    });
    expect(again).toEqual({ outcome: "already", row: added.row });
    expect(await listOrganizationKnownNames(t.db, { organizationId })).toHaveLength(1);
    // The same spelling is free in ANOTHER organization — the fold is per-org.
    const other = await addOrganizationKnownName(t.db, {
      organizationId: otherOrganizationId,
      name: "Hoge Labs",
    });
    expect(other.outcome).toBe("added");
  });

  it("a declaration whose key IS the official name's is a no-op writing nothing", async () => {
    expect(await addOrganizationKnownName(t.db, { organizationId, name: "株式会社 Hoge" })).toEqual(
      { outcome: "official" },
    );
    expect(await listOrganizationKnownNames(t.db, { organizationId })).toEqual([]);
  });

  it(`the ${ORGANIZATION_KNOWN_NAME_MAX_COUNT + 1}th declaration refuses with no write`, async () => {
    for (let i = 0; i < ORGANIZATION_KNOWN_NAME_MAX_COUNT; i += 1) {
      const added = await addOrganizationKnownName(t.db, { organizationId, name: `Alias${i}` });
      expect(added.outcome).toBe("added");
    }
    expect(
      await addOrganizationKnownName(t.db, { organizationId, name: "Overflow Alias" }),
    ).toEqual({
      outcome: "limit",
    });
    expect(await listOrganizationKnownNames(t.db, { organizationId })).toHaveLength(
      ORGANIZATION_KNOWN_NAME_MAX_COUNT,
    );
    // At the cap, folding no-ops still answer (the cap refuses ADDITIONS only).
    const refold = await addOrganizationKnownName(t.db, { organizationId, name: "Alias0" });
    expect(refold.outcome).toBe("already");
  });

  it("an empty and an over-SHORT name reject at the boundary parse with no write", async () => {
    for (const name of ["   ", "x".repeat(257)]) {
      const error = await addOrganizationKnownName(t.db, { organizationId, name }).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(ZodError);
    }
    expect(await listOrganizationKnownNames(t.db, { organizationId })).toEqual([]);
  });

  it("remove is org-scoped and oracle-free: foreign, missing, and malformed ids are null no-ops", async () => {
    const added = await addOrganizationKnownName(t.db, { organizationId, name: "Hoge Labs" });
    if (added.outcome !== "added") throw new Error("expected added");
    for (const attempt of [
      { organizationId: otherOrganizationId, knownNameId: added.row.id },
      { organizationId, knownNameId: "1b671a64-40d5-491e-99b0-da01ff1f3341" },
      { organizationId, knownNameId: "not-a-uuid" },
    ]) {
      expect(await removeOrganizationKnownName(t.db, attempt)).toBeNull();
    }
    expect(await listOrganizationKnownNames(t.db, { organizationId })).toHaveLength(1);
  });

  it("the key unique refuses a same-org same-key double insert outside the choke", async () => {
    await t.db.insert(organizationKnownNames).values({ organizationId, name: "Hoge Labs" });
    const error = await t.db
      .insert(organizationKnownNames)
      .values({ organizationId, name: "hoge labs" })
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    // drizzle wraps the pg error; the constraint that fired sits in `cause`.
    expect(error).toBeInstanceOf(Error);
    expect(String((error as Error).cause)).toMatch(/organization_known_names_key_unique/);
    expect(await listOrganizationKnownNames(t.db, { organizationId })).toHaveLength(1);
  });
});
