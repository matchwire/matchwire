import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { candidateEvaluationSchema } from "./evaluation";
import { isoDatetimeSchema } from "./iso-datetime";
import { jobContactSchema } from "./job";
import { talentPoolMemberEntrySchema } from "./talent-pool";

const valid = ["2000-02-29T12:34", "2000-02-29T12:34:56", "2000-02-29T12:34:56.123456"];
const invalid = [
  "1900-02-29T12:34Z",
  "2001-04-31T12:34Z",
  "2000-02-29T24:00Z",
  "2000-02-29T12:60Z",
  "2000-02-29T12:34:60Z",
  "2000-02-29T12:34:56.Z",
  "2000-02-29T12:34+24:00",
  "2000-02-29T12:34+09:60",
  "2000-02-29T12:34+0900",
  "2000-02-29T12:34+09",
  "2000-02-29T12:34",
  "garbage",
];

describe("public datetime compatibility", () => {
  it.each([false, true])(
    "preserves precision, zone policy and error shape (offset=%s)",
    (offset) => {
      const schema = isoDatetimeSchema({ offset });
      const json = z.toJSONSchema(schema);
      expect(json.format).toBe("date-time");
      const pattern = new RegExp(json.pattern as string);
      for (const prefix of valid)
        for (const zone of ["Z", "+09:00", "-04:30"]) {
          const value = prefix + zone;
          expect(schema.safeParse(value).success).toBe(zone === "Z" || offset);
          expect(pattern.test(value)).toBe(zone === "Z" || offset);
          if (zone === "Z" || offset) expect(schema.parse(value)).toBe(value);
        }
      for (const value of invalid) {
        expect(pattern.test(value)).toBe(false);
        const result = schema.safeParse(value);
        expect(result.success).toBe(false);
        if (result.success) throw new Error("invalid accepted");
        expect(result.error.issues).toHaveLength(1);
        expect(result.error.issues[0]).toMatchObject({
          code: "invalid_format",
          format: "datetime",
          message: "Invalid ISO datetime",
        });
      }
      expect(schema.max(10).safeParse(`${valid[0]}Z`).success).toBe(false);
    },
  );

  it.each([
    ["candidate-evaluation.v1", candidateEvaluationSchema.shape.updatedAt, "updatedAt"],
    ["talent-pool-member-entry.v3", talentPoolMemberEntrySchema.shape.addedAt, "addedAt"],
  ] as const)("preserves runtime and published %s %s", (contract, schema, field) => {
    const snapshot = JSON.parse(
      readFileSync(new URL(`../contracts/${contract}.schema.json`, import.meta.url), "utf8"),
    );
    const pattern = new RegExp(snapshot.properties[field].pattern);
    for (const value of [
      ...valid.map((s) => `${s}Z`),
      ...invalid,
      ...valid.map((s) => `${s}+09:00`),
    ]) {
      const accepted = valid.some((s) => value === `${s}Z`);
      expect(schema.safeParse(value).success).toBe(accepted);
      expect(pattern.test(value)).toBe(accepted);
    }
  });

  it("keeps published contact email acceptance while upstream rewrites its pattern", () => {
    const cases = [
      ["a@example.com", true],
      ["a.b+tag@example.co.jp", true],
      ["a_b@example.com", true],
      [".a@example.com", false],
      ["a..b@example.com", false],
      ["a.@example.com", false],
      ["a@example", false],
      ["a@-example.com", false],
      ["a b@example.com", false],
    ] as const;
    const snapshot = JSON.parse(
      readFileSync(new URL("../contracts/job-posting.v3.schema.json", import.meta.url), "utf8"),
    );
    const pattern = new RegExp(snapshot.properties.contact.properties.email.pattern);
    for (const [email, accepted] of cases) {
      expect(jobContactSchema.safeParse({ email }).success).toBe(accepted);
      expect(pattern.test(email)).toBe(accepted);
    }
  });
});
