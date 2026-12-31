import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { organizations } from "../schema";
import { createTestDb, first, type TestDb, truncateAll } from "../testing/harness";
import { getOrCreateOrganizationByName, resolveBootstrapOrganization } from "./org-resolution";

/**
 * Real-database coverage of the operator scripts' shared name → organization
 * resolution: creation on an empty install, sole-row default, and explicit
 * selection under coexistence (never an implicit guess).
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

describe("resolveBootstrapOrganization", () => {
  it("zero rows: creates the (default-)named organization", async () => {
    const resolved = await resolveBootstrapOrganization(t.db, { defaultName: "fresh dev" });
    expect(resolved).toMatchObject({ ok: true, created: true });
    const [org] = await t.db.select().from(organizations);
    expect(org?.name).toBe("fresh dev");
    if (resolved.ok) expect(org?.id).toBe(resolved.id);
  });

  it("one row: selects it whatever its name, creating nothing", async () => {
    const seeded = first(await t.db.insert(organizations).values({ name: "sole org" }).returning());
    const resolved = await resolveBootstrapOrganization(t.db, {
      name: "some other name",
      defaultName: "fresh dev",
    });
    expect(resolved).toEqual({ ok: true, id: seeded.id, created: false });
    expect(await t.db.select().from(organizations)).toHaveLength(1);
  });

  it("several rows: an exact name selects; a missing or unmatched name returns the roster", async () => {
    const orgA = first(await t.db.insert(organizations).values({ name: "org A" }).returning());
    const orgB = first(await t.db.insert(organizations).values({ name: "org B" }).returning());

    const named = await resolveBootstrapOrganization(t.db, {
      name: "org B",
      defaultName: "fresh dev",
    });
    expect(named).toEqual({ ok: true, id: orgB.id, created: false });

    for (const name of [undefined, "org C"]) {
      const missed = await resolveBootstrapOrganization(t.db, { name, defaultName: "fresh dev" });
      expect(missed.ok).toBe(false);
      if (missed.ok) continue;
      expect(missed.organizations.map((org) => org.id)).toEqual([orgA.id, orgB.id]);
    }
    // Never creates under ambiguity.
    expect(await t.db.select().from(organizations)).toHaveLength(2);
  });
});

describe("getOrCreateOrganizationByName", () => {
  it("is idempotent by name, and other organizations are neighbors, never an error", async () => {
    await t.db.insert(organizations).values({ name: "neighbor" });
    const created = await getOrCreateOrganizationByName(t.db, "target org", {
      requireStaffTwoFactor: false,
    });
    expect(created.created).toBe(true);
    const again = await getOrCreateOrganizationByName(t.db, "target org");
    expect(again).toEqual({ id: created.id, created: false });
    const rows = await t.db.select().from(organizations);
    expect(rows).toHaveLength(2);
    // Creation values applied; the existing row untouched on reuse.
    expect(rows.find((row) => row.id === created.id)?.requireStaffTwoFactor).toBe(false);
  });
});
