import { describe, expect, it } from "vitest";
import {
  listNearOrganizationsByName,
  resolveOrganizationsByName,
  searchOrganizations,
} from "./org";

describe("searchOrganizations (bounded registered-name search, ADR-0203 §5)", () => {
  it("whitespace-only query returns [] without touching the database", async () => {
    const poisoned = new Proxy(
      {},
      {
        get() {
          throw new Error("the empty-query short-circuit must not touch the database");
        },
      },
    ) as Parameters<typeof searchOrganizations>[0];
    expect(await searchOrganizations(poisoned, { query: "   " })).toEqual([]);
  });
});

describe("resolveOrganizationsByName certain matching (ADR-0203 ruling 3)", () => {
  it("a bare legal form or whitespace folds to an empty core: [] without touching the database", async () => {
    const poisoned = new Proxy(
      {},
      {
        get() {
          throw new Error("the empty-core short-circuit must not touch the database");
        },
      },
    ) as Parameters<typeof resolveOrganizationsByName>[0];
    for (const name of ["株式会社", "(株)", " ㈱ ", "有限会社", "   ", ""]) {
      expect(await resolveOrganizationsByName(poisoned, { name })).toEqual([]);
    }
  });
});

describe("listNearOrganizationsByName (the suggestion lane's near read)", () => {
  it("a bare legal form or whitespace folds to an empty core: [] without touching the database", async () => {
    const poisoned = new Proxy(
      {},
      {
        get() {
          throw new Error("the empty-core short-circuit must not touch the database");
        },
      },
    ) as Parameters<typeof listNearOrganizationsByName>[0];
    for (const name of ["株式会社", "(株)", " ㈱ ", "   ", ""]) {
      expect(await listNearOrganizationsByName(poisoned, { name })).toEqual([]);
    }
  });
});
