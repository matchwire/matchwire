import { expect } from "vitest";
import { verifyUpgrade } from "./testing/initial-schema";

verifyUpgrade(
  "keeps all four names, requires English and leaves out the alias table",
  234,
  `INSERT INTO occupations(name_en,name_ja,name_zh_hans,name_zh_hant)
 VALUES('Engineer','技術者','工程师','工程師');`,
  ["occupations"],
  async (t) => {
    await expect(t.pool.query("UPDATE occupations SET name_en=NULL")).rejects.toMatchObject({
      code: "23502",
    });
    expect((await t.pool.query("SELECT to_regclass('occupation_labels') AS legacy")).rows).toEqual([
      { legacy: null },
    ]);
  },
);
