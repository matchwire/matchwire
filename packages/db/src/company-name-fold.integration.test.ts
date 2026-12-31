import { companyNameCoreForm, companyNameKey } from "@matchwire/schema";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "./testing/harness";

/**
 * The documented parity corpus. Every entry runs through BOTH twins; adding
 * a spelling here is how a new observed reality earns its parity proof.
 */
const CORPUS: readonly string[] = [
  "Hoge合資会社",
  "Hoge(名)",
  "㈲Hoge",
  "株式会社Hoge",
  "Hoge株式会社",
  "(株)Hoge",
  "Hoge(株)",
  "㈱Hoge",
  "Hoge㈱",
  "（株）Hoge",
  "有限会社Hoge",
  "合同会社Hoge",
  "合資会社Hoge",
  "合名会社Hoge",
  "(有)Hoge",
  "(同)Hoge",
  "(資)Hoge",
  "(名)Hoge",
  "株式会社　Hoge",
  " 株式会社 hoge ",
  "株式会社ｈｏｇｅ",
  "株式会社HOGE",
  "株式会社",
  "(株)",
  "ホゲ",
  "ほげ",
  "ホゲ株式会社",
  "株式会社ほげ",
  "未登録　商事",
  "Acme Inc.",
  "ＡＣＭＥ ｉｎｃ．",
  "Tab\tSpace Newline\nName",
  "日本電気株式会社",
  "株式会社日立製作所",
  "",
];

let t: TestDb;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});

describe("company-name fold TS↔SQL parity", () => {
  it("mw_company_name_key agrees with companyNameKey over the corpus", async () => {
    for (const raw of CORPUS) {
      const result = await t.db.execute(sql`SELECT mw_company_name_key(${raw}) AS key`);
      const row = result.rows[0] as { key: string } | undefined;
      expect(row?.key, `key(${JSON.stringify(raw)})`).toBe(companyNameKey(raw));
    }
  });

  it("mw_company_name_core agrees with companyNameCoreForm(...).core over the corpus", async () => {
    for (const raw of CORPUS) {
      const result = await t.db.execute(sql`SELECT mw_company_name_core(${raw}) AS core`);
      const row = result.rows[0] as { core: string } | undefined;
      expect(row?.core, `core(${JSON.stringify(raw)})`).toBe(
        companyNameCoreForm(companyNameKey(raw)).core,
      );
    }
  });

  it("mw_company_name_form agrees with companyNameCoreForm(...).form over the corpus (the certain-candidate predicate's SQL half)", async () => {
    for (const raw of CORPUS) {
      const result = await t.db.execute(sql`SELECT mw_company_name_form(${raw}) AS form`);
      const row = result.rows[0] as { form: string | null } | undefined;
      expect(row?.form, `form(${JSON.stringify(raw)})`).toBe(
        companyNameCoreForm(companyNameKey(raw)).form,
      );
    }
  });

  it("the corpus is non-trivial: it exercises every legal-form token and both positions", () => {
    // Anti-vacuity: an emptied or narrowed corpus must fail here, not pass
    // the parity loops over nothing.
    expect(CORPUS.length).toBeGreaterThanOrEqual(30);
    for (const token of ["株式会社", "有限会社", "合同会社", "合資会社", "合名会社"]) {
      expect(
        CORPUS.some((raw) => companyNameKey(raw).startsWith(token)),
        `leading ${token}`,
      ).toBe(true);
    }
    expect(CORPUS.some((raw) => companyNameCoreForm(companyNameKey(raw)).form !== null)).toBe(true);
    expect(CORPUS.some((raw) => companyNameKey(raw).endsWith("株式会社"))).toBe(true);
    expect(CORPUS.some((raw) => companyNameCoreForm(companyNameKey(raw)).core === "")).toBe(true);
  });
});
