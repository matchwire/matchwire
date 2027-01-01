import { describe, expect, it } from "vitest";
import { CHOKE_WRITE_PROTECTION } from "./choke-write-coverage";
import { PERSON_ERASURE_CLASSIFICATION } from "./erasure-coverage";
import { PERSON_OWNED_TABLES } from "./testing/person-owned-tables";
import { listSchemaTables, qualifiedTableName } from "./schema-tables";
import { APP_TABLES } from "./testing/harness";

describe("listSchemaTables", () => {
  it("enumerates every table exported from src/schema.ts, schema-qualified", () => {
    const tables = listSchemaTables();
    expect(tables).toContain("organizations");
    // The Bearer key store is the EE journal's: never in the core's list.
    expect(tables).not.toContain("api_credentials");
    expect(tables).toContain("persons");
    // Retired with the person-globalization ruling: nothing to link.
    expect(tables).not.toContain("person_link");
    expect(tables).toContain("restricted.protected_attributes");
  });

  it("returns the same inventory the registries were counted against", () => {
    // The count is the census the bundle's spec re-measured, not a floor: a table
    // dropped or added moves this number ON PURPOSE, in the PR that moves it.
    const tables = listSchemaTables();
    expect(tables).toHaveLength(130);
    expect(tables).toEqual([...tables].sort());
    expect(new Set(tables).size).toBe(tables.length);
    // Exactly one table lives outside `public` today.
    expect(tables.filter((table) => table.includes("."))).toEqual([
      "restricted.protected_attributes",
    ]);
  });
});

describe("qualifiedTableName (ADR-0225)", () => {
  it("folds every spelling of a public table onto the bare name", () => {
    for (const spelled of [
      qualifiedTableName("persons"),
      qualifiedTableName("persons", "public"),
      qualifiedTableName("public.persons"),
      qualifiedTableName("public.persons", "public"),
      qualifiedTableName("persons", undefined),
    ]) {
      expect(spelled).toBe("persons");
    }
  });

  it("folds every spelling of a non-public table onto schema.table", () => {
    for (const spelled of [
      qualifiedTableName("protected_attributes", "restricted"),
      qualifiedTableName("restricted.protected_attributes"),
      qualifiedTableName("restricted.protected_attributes", "restricted"),
    ]) {
      expect(spelled).toBe("restricted.protected_attributes");
    }
  });

  it("refuses a qualified name whose schema contradicts the argument", () => {
    expect(() => qualifiedTableName("public.persons", "restricted")).toThrow(RangeError);
    expect(() => qualifiedTableName("restricted.protected_attributes", "public")).toThrow(
      RangeError,
    );
  });

  it("is idempotent on its own output", () => {
    for (const table of listSchemaTables()) {
      expect(qualifiedTableName(table)).toBe(table);
    }
  });
});

/**
 * Every registry keyed by table name spells its keys in the ONE form
 * `listSchemaTables()` emits — the fixed point of `qualifiedTableName`.
 * Identity against the inventory is each registry's own gate; this pin is
 * about the SPELLING, so a `public.`-prefixed key (the form the tenancy walk
 * once held, and the form `.tbls.yml` still needs for tbls) cannot enter a
 * registry and pass its identity check as "missing" instead of "misspelt".
 */
describe("registry keys are fixed points of qualifiedTableName (ADR-0225)", () => {
  const registries: Record<string, readonly string[]> = {
    PERSON_OWNED_TABLES,
    APP_TABLES,
    CHOKE_WRITE_PROTECTION: Object.keys(CHOKE_WRITE_PROTECTION),
    PERSON_ERASURE_CLASSIFICATION: Object.keys(PERSON_ERASURE_CLASSIFICATION),
  };

  for (const [registry, keys] of Object.entries(registries)) {
    it(`${registry}: every key is already in the canonical form`, () => {
      // A non-trivial registry, so an emptied list cannot pass vacuously.
      expect(keys.length).toBeGreaterThan(20);
      expect(keys.filter((key) => qualifiedTableName(key) !== key)).toEqual([]);
      // ...and names a real table: the spelling pin must not accept a key
      // the inventory does not know.
      const inventory = new Set(listSchemaTables());
      expect(keys.filter((key) => !inventory.has(key))).toEqual([]);
    });
  }
});
