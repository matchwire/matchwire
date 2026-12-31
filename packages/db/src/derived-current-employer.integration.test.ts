import { randomUUID } from "node:crypto";
import { isCertainCompanyNameMatch, CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { matchEligibilitySql, type MatchServeDirection } from "./match-eligibility";
import { candidateRefusals, organizationKnownNames, organizations, persons } from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";

let t: TestDb;
let orgId: string;
let otherOrgId: string;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  orgId = first(
    await t.db.insert(organizations).values({ name: "株式会社Aoba Trading" }).returning(),
  ).id;
  otherOrgId = first(
    await t.db.insert(organizations).values({ name: "株式会社Sugina Books" }).returning(),
  ).id;
});

/**
 * A person with structured material and desired locations (so this suite
 * keeps measuring the derivation gate, never the material/locations gates),
 * plus the given work entries.
 */
async function seedPerson(name: string, work: Record<string, unknown>[]): Promise<string> {
  return first(
    await t.db
      .insert(persons)
      .values({
        name,
        resume: {
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name },
          work,
          desiredLocations: ["JP-13"],
          mobility: "open_to_move",
          openToWork: true,
        } as never,
      })
      .returning(),
  ).id;
}

async function setWork(personId: string, work: Record<string, unknown>[]): Promise<void> {
  await t.db.execute(sql`
    UPDATE ${persons}
    SET resume = jsonb_set(resume, '{work}', ${JSON.stringify(work)}::jsonb)
    WHERE ${persons.id} = ${personId}
  `);
}

/** Evaluate the ONE eligibility seam's predicate for a (org, person) pair, per direction. */
async function eligible(
  organizationId: string,
  personId: string,
  direction: MatchServeDirection,
): Promise<boolean> {
  const predicate = matchEligibilitySql({
    organizationId: sql`${organizationId}::uuid`,
    personId: sql`${personId}::uuid`,
    servedJobId: sql`${randomUUID()}::uuid`,
    direction,
  });
  const [row] = (await t.db.execute(sql`SELECT ${predicate} AS ok`)).rows as { ok: boolean }[];
  return row?.ok === true;
}

async function refusalRowCount(): Promise<number> {
  const [row] = (await t.db.execute(sql`SELECT count(*)::int AS n FROM ${candidateRefusals}`))
    .rows as { n: number }[];
  return row?.n ?? 0;
}

describe("certain current-employer matches block both directions at evaluation time", () => {
  it("an official name match blocks both directions without writes while preserving unrelated people and organizations (AC1)", async () => {
    const blocked = await seedPerson("Ichiro Current", [
      { name: "Aoba Trading", position: "Engineer", startDate: "2020-04", current: true },
    ]);
    const bystander = await seedPerson("Jiro Unrelated", [
      { name: "Other Company", position: "Engineer", startDate: "2020-04", current: true },
    ]);

    expect(await eligible(orgId, blocked, "person->jobs")).toBe(false);
    expect(await eligible(orgId, blocked, "job->persons")).toBe(false);
    // The derivation is per (person, organization): the same person stays
    // eligible elsewhere, and an unmatched current name blocks nothing.
    expect(await eligible(otherOrgId, blocked, "person->jobs")).toBe(true);
    expect(await eligible(orgId, bystander, "person->jobs")).toBe(true);
    expect(await eligible(orgId, bystander, "job->persons")).toBe(true);
    expect(await refusalRowCount()).toBe(0);
  });

  it("a declared alias match blocks even without an official name match (AC2)", async () => {
    await t.db
      .insert(organizationKnownNames)
      .values({ organizationId: otherOrgId, name: "Sugina Press" });
    const person = await seedPerson("Hana Alias", [
      { name: "Sugina Press", position: "Engineer", startDate: "2021-04", current: true },
    ]);

    expect(await eligible(otherOrgId, person, "person->jobs")).toBe(false);
    expect(await eligible(otherOrgId, person, "job->persons")).toBe(false);
    // The declaration belongs to otherOrg alone — orgId is untouched by it.
    expect(await eligible(orgId, person, "person->jobs")).toBe(true);
  });

  it("conflicting corporate forms allow matching, abbreviations block and empty company cores match nothing (AC3)", async () => {
    // The organization and current entry use different Japanese corporate
    // forms, so we cannot infer intent (ADR-0203 ruling 3).
    const conflicted = await seedPerson("Saburo Conflict", [
      { name: "有限会社Aoba Trading", position: "Engineer", startDate: "2020-04", current: true },
    ]);
    expect(await eligible(orgId, conflicted, "person->jobs")).toBe(true);
    expect(await eligible(orgId, conflicted, "job->persons")).toBe(true);

    // The abbreviated and full corporate forms agree, yielding a definite match and a block.
    const abbreviated = await seedPerson("Shiro Short", [
      { name: "(株)Aoba Trading", position: "Engineer", startDate: "2020-04", current: true },
    ]);
    expect(await eligible(orgId, abbreviated, "person->jobs")).toBe(false);
    expect(await eligible(orgId, abbreviated, "job->persons")).toBe(false);

    // A name that is ONLY a legal form has an empty core — matches nothing.
    const formOnly = await seedPerson("Goro Empty", [
      { name: "株式会社", position: "Engineer", startDate: "2020-04", current: true },
    ]);
    expect(await eligible(orgId, formOnly, "person->jobs")).toBe(true);
    expect(await eligible(orgId, formOnly, "job->persons")).toBe(true);
  });

  it("only explicit current true entries count, excluding past roles and omitted flags (AC4)", async () => {
    const past = await seedPerson("Mutsumi Past", [
      {
        name: "Aoba Trading",
        position: "Engineer",
        startDate: "2018-04",
        endDate: "2023-03",
      },
    ]);
    expect(await eligible(orgId, past, "person->jobs")).toBe(true);
    expect(await eligible(orgId, past, "job->persons")).toBe(true);

    // A legacy entry carrying neither endDate nor current derives nothing —
    // its self-heal to current: true is the write boundary's job, and the
    // read must not guess ahead of it.
    const legacy = await seedPerson("Nanami Former", [
      { name: "Aoba Trading", position: "Engineer", startDate: "2018-04" },
    ]);
    expect(await eligible(orgId, legacy, "person->jobs")).toBe(true);
    expect(await eligible(orgId, legacy, "job->persons")).toBe(true);
  });

  it("ending a current role restores eligibility at the next evaluation without any candidate_refusals writes (AC5)", async () => {
    const person = await seedPerson("Yakumo Switch", [
      { name: "Aoba Trading", position: "Engineer", startDate: "2020-04", current: true },
    ]);
    expect(await eligible(orgId, person, "person->jobs")).toBe(false);
    expect(await refusalRowCount()).toBe(0);

    // The person ends the tenure — the profile's truth changes, and the very
    // next evaluation derives nothing. Nothing to revoke anywhere.
    await setWork(person, [
      {
        name: "Aoba Trading",
        position: "Engineer",
        startDate: "2020-04",
        endDate: "2026-08",
      },
    ]);
    expect(await eligible(orgId, person, "person->jobs")).toBe(true);
    expect(await eligible(orgId, person, "job->persons")).toBe(true);
    expect(await refusalRowCount()).toBe(0);
  });
});

/**
 * The documented exact match corpus (ADR-0203 ruling 3): legal form agreement,
 * conflict and absence; prefix and suffix forms; parenthesized abbreviations; NFKC folds
 * (㈱, full-width); whitespace and case; empty cores. Each row is judged by
 * BOTH engines — `isCertainCompanyNameMatch` in TypeScript and the seam's
 * SQL predicate over the 0173/0185 twins — and the two verdicts must agree
 * (the same TS↔SQL matrix treatment as the material/locations gates).
 */
const CERTAIN_MATCH_CORPUS: ReadonlyArray<[a: string, b: string, certain: boolean]> = [
  ["株式会社アオバ", "株式会社アオバ", true],
  ["アオバ株式会社", "株式会社アオバ", true], // prefix and suffix forms — position never enters
  ["(株)アオバ", "株式会社アオバ", true], // abbreviation maps to its full form
  ["㈱アオバ", "株式会社アオバ", true], // NFKC maps ㈱ onto (株)
  ["（株）アオバ", "(株)アオバ", true], // NFKC maps full-width parens
  ["アオバ", "株式会社アオバ", true], // one side carries no form
  ["アオバ", "アオバ", true],
  ["有限会社アオバ", "(有)アオバ", true],
  ["合同会社アオバ", "アオバ合同会社", true],
  ["(同)アオバ", "合同会社アオバ", true],
  ["(資)アオバ", "合資会社アオバ", true],
  ["(名)アオバ", "合名会社アオバ", true],
  ["株式会社 アオバ", "株式会社アオバ", true], // interior whitespace stripped
  [" アオバ ", "アオバ", true],
  ["AOBA", "aoba", true], // case fold
  ["ＡＯＢＡ", "aoba", true], // NFKC width fold
  ["株式会社アオバ", "有限会社アオバ", false], // forms disagree
  ["合資会社アオバ", "合名会社アオバ", false],
  ["株式会社", "株式会社", false], // empty cores match nothing
  ["株式会社", "株式会社アオバ", false],
  ["(株)", "株式会社アオバ", false],
  ["アオバ", "スギナ", false],
  ["株式会社有限会社", "有限会社", false], // leading token first: core 有限会社 vs empty core
];

describe("TypeScript and SQL agree across the documented company name corpus", () => {
  it("SQL requires equal nonempty cores and compatible corporate forms, matching isCertainCompanyNameMatch throughout", async () => {
    for (const [a, b, certain] of CERTAIN_MATCH_CORPUS) {
      expect(isCertainCompanyNameMatch(a, b), `TS: ${a} vs ${b}`).toBe(certain);
      // The exact shape the seam's derivation gate composes (one non-empty
      // check suffices — equality carries it to the other side).
      const [row] = (
        await t.db.execute(sql`
          SELECT (
            mw_company_name_core(${a}) <> ''
            AND mw_company_name_core(${a}) = mw_company_name_core(${b})
            AND (
              mw_company_name_form(${a}) IS NULL
              OR mw_company_name_form(${b}) IS NULL
              OR mw_company_name_form(${a}) = mw_company_name_form(${b})
            )
          ) AS ok
        `)
      ).rows as { ok: boolean }[];
      expect(row?.ok, `SQL: ${a} vs ${b}`).toBe(certain);
    }
  });
});
