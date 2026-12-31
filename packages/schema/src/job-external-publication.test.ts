import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  type GrantJobExternalPublicationInput,
  grantJobExternalPublicationInputSchema as grantSchema,
  JOB_EXTERNAL_PUBLICATION_POLICY_VERSION,
  jobExternalPublicationModeSchema as modeSchema,
  jobExternalPublicationPermissionVersionSchema as permissionSchema,
  jobExternalPublicationPolicyVersionSchema as policySchema,
  jobExternalPublicationPostingVersionSchema as postingSchema,
  type WithdrawJobExternalPublicationInput,
  withdrawJobExternalPublicationInputSchema as withdrawSchema,
} from "./index";

const grant: GrantJobExternalPublicationInput = {
  jobId: "12345678-1234-4234-8234-123456789abc",
  expectedPermissionVersion: 0,
  expectedPostingVersion: 1,
  policyVersion: 1,
  originalPublishedAt: "2000-02-29T12:34:56+09:00",
  validThrough: "2001-01-01T00:00Z",
};
const withdraw: WithdrawJobExternalPublicationInput = {
  jobId: grant.jobId,
  expectedPermissionVersion: 0,
};
const grantKeys = [
  "jobId",
  "expectedPermissionVersion",
  "expectedPostingVersion",
  "policyVersion",
  "originalPublishedAt",
  "validThrough",
];
const withdrawKeys = ["jobId", "expectedPermissionVersion"];
const inputs = [
  { schema: grantSchema, value: grant, keys: grantKeys },
  { schema: withdrawSchema, value: withdraw, keys: withdrawKeys },
];
const dateKeys = ["originalPublishedAt", "validThrough"] as const;
const badTypes = [undefined, null, true, "1", {}, []];
const pad = (n: number) => String(n).padStart(2, "0");
const calendar = fc
  .record({
    year: fc.integer({ min: 1900, max: 2100 }),
    month: fc.integer({ min: 1, max: 12 }),
    daySeed: fc.integer({ min: 0, max: 30 }),
    hour: fc.integer({ min: 0, max: 23 }),
    minute: fc.integer({ min: 0, max: 59 }),
    second: fc.option(fc.integer({ min: 0, max: 59 }), { nil: undefined }),
    zone: fc.oneof(
      fc.constant("Z"),
      fc
        .tuple(
          fc.constantFrom("+", "-"),
          fc.integer({ min: 0, max: 23 }),
          fc.integer({ min: 0, max: 59 }),
        )
        .map(([sign, hour, minute]) => `${sign}${pad(hour)}:${pad(minute)}`),
    ),
  })
  .map(({ year, month, daySeed, hour, minute, second, zone }) => {
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const days = month === 2 ? (leap ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31;
    const date = `${year}-${pad(month)}-${pad((daySeed % days) + 1)}`;
    const time = `${pad(hour)}:${pad(minute)}${second === undefined ? "" : `:${pad(second)}`}`;
    return { date, time, zone, timestamp: `${date}T${time}${zone}` };
  });

function checkDate(value: unknown, accepted: boolean) {
  for (const key of dateKeys) {
    const input = { ...grant, [key]: value };
    expect(grantSchema.safeParse(input).success).toBe(accepted);
    if (accepted) expect(grantSchema.parse(input)).toEqual(input);
  }
}

// P1-P5: independent sets and generators exercise the exported boundary.
describe("external publication input contracts", () => {
  it("P1a: closes mode and policy vocabulary", () => {
    expect(modeSchema.options).toEqual(["market-only", "indexable"]);
    expect(JOB_EXTERNAL_PUBLICATION_POLICY_VERSION).toBe(1);
    for (const mode of ["market-only", "indexable"]) expect(modeSchema.parse(mode)).toBe(mode);
    expect(policySchema.parse(1)).toBe(1);
    for (const value of ["share-only", "other", 0, 1, ...badTypes]) {
      expect(modeSchema.safeParse(value).success).toBe(false);
    }
    for (const value of [0, 2, -1, 1.5, NaN, Infinity, -Infinity, ...badTypes]) {
      expect(policySchema.safeParse(value).success).toBe(false);
      expect(grantSchema.safeParse({ ...grant, policyVersion: value }).success).toBe(false);
    }
    fc.assert(
      fc.property(
        fc.string().filter((s) => !["market-only", "indexable"].includes(s)),
        (value) => {
          expect(modeSchema.safeParse(value).success).toBe(false);
        },
      ),
    );
    fc.assert(
      fc.property(
        fc.integer().filter((n) => n !== 1),
        (value) => {
          expect(policySchema.safeParse(value).success).toBe(false);
          expect(grantSchema.safeParse({ ...grant, policyVersion: value }).success).toBe(false);
        },
      ),
    );
  });

  for (const { schema, min, field } of [
    { schema: permissionSchema, min: 0, field: "expectedPermissionVersion" },
    { schema: postingSchema, min: 1, field: "expectedPostingVersion" },
  ] as const) {
    it(`P1b/P3: ${field} finite integer endpoints and disjoint partitions`, () => {
      const check = (value: unknown, accepted: boolean) => {
        expect(schema.safeParse(value).success).toBe(accepted);
        expect(grantSchema.safeParse({ ...grant, [field]: value }).success).toBe(accepted);
        if (field === "expectedPermissionVersion") {
          expect(withdrawSchema.safeParse({ ...withdraw, [field]: value }).success).toBe(accepted);
        }
      };
      for (const value of [min, 2147483647]) check(value, true);
      for (const value of [
        min - 1,
        -1,
        2147483648,
        0.5,
        1.5,
        NaN,
        Infinity,
        -Infinity,
        ...badTypes,
      ]) {
        check(value, false);
      }
      fc.assert(fc.property(fc.integer({ min, max: 2147483647 }), (n) => check(n, true)));
      for (const partition of [
        fc.integer({ min: -2147483648, max: -1 }),
        fc.integer({ min: 2147483648, max: Number.MAX_SAFE_INTEGER }),
        fc.integer({ min, max: 2147483646 }).map((n) => n + 0.5),
      ])
        fc.assert(fc.property(partition, (n) => check(n, false)));
    });
  }

  it("P2a: exact output keys, required fields and withdrawal's smaller shape", () => {
    for (const { schema, value, keys } of inputs) {
      expect(schema.parse(value)).toEqual(value);
      expect(Object.keys(schema.parse(value)).sort()).toEqual([...keys].sort());
      for (const key of keys) {
        const missing: Record<string, unknown> = { ...value };
        delete missing[key];
        expect(schema.safeParse(missing).success).toBe(false);
        for (const replacement of [undefined, null, {}, []]) {
          expect(schema.safeParse({ ...value, [key]: replacement }).success).toBe(false);
        }
      }
      for (const invalid of [undefined, null, false, 1, "", []]) {
        expect(schema.safeParse(invalid).success).toBe(false);
      }
    }
    for (const key of ["expectedPostingVersion", "policyVersion", ...dateKeys] as const) {
      expect(withdrawSchema.safeParse({ ...withdraw, [key]: grant[key] }).success).toBe(false);
    }
  });

  it("P2b/P3: UUIDs and illegal-character/structure mutations", () => {
    fc.assert(
      fc.property(fc.uuid({ version: 4 }), (jobId) => {
        for (const { schema, value } of inputs) {
          expect(schema.parse({ ...value, jobId }).jobId).toBe(jobId);
          for (const invalid of [`g${jobId.slice(1)}`, jobId.replaceAll("-", ""), `${jobId}-`]) {
            expect(schema.safeParse({ ...value, jobId: invalid }).success).toBe(false);
          }
        }
      }),
    );
    for (const jobId of ["", "x".repeat(257), 1, ...badTypes]) {
      for (const { schema, value } of inputs) {
        expect(schema.safeParse({ ...value, jobId }).success).toBe(false);
      }
    }
  });

  it("P2b/P3: calendar, time and zone boundaries on both date fields", () => {
    for (const value of [
      "2000-02-29T00:00Z",
      "1999-12-31T23:59:59-12:00",
      "2000-01-01T00:00+09:00",
      "2000-04-30T12:30:01.123Z",
      "2001-02-28T12:00Z",
      "1900-02-28T12:00Z",
    ])
      checkDate(value, true);
    for (const value of [
      "1900-02-29T00:00Z",
      "2001-02-29T00:00Z",
      "2000-04-31T00:00Z",
      "2000-00-01T00:00Z",
      "2000-13-01T00:00Z",
      "2000-01-00T00:00Z",
      "2000-01-32T00:00Z",
      "2000-01-01T00:00",
      "2000-01-01T00:00+24:00",
      "2000-01-01T00:00+09:60",
      "2000-01-01T00:00+0900",
      "2000-01-01T24:00:00Z",
      "2000-01-01T00:60:00Z",
      "2000-01-01T00:00:60Z",
      "2000-01-01",
      1,
      ...badTypes,
    ])
      checkDate(value, false);
    fc.assert(
      fc.property(calendar, ({ date, time, zone, timestamp }) => {
        checkDate(timestamp, true);
        for (const invalid of [
          `${date}T${time}`,
          `${date}T${time}+24:00`,
          `${date}T${time}-09:60`,
          `${date}T${time}+0900`,
          `${date}T24:00${zone}`,
          `${date}T00:60${zone}`,
          `${date}T00:00:60${zone}`,
          `${date.slice(0, 8)}32T${time}${zone}`,
        ])
          checkDate(invalid, false);
      }),
    );
  });

  it("P2b: a valid fractional timestamp fits exactly 256 characters", () => {
    const timestamp = (length: number) => `2000-01-01T00:00:00.${"1".repeat(length - 21)}Z`;
    for (const length of [256, 257]) {
      const value = timestamp(length);
      expect(value).toHaveLength(length);
      expect(Number.isFinite(Date.parse(value))).toBe(true);
      checkDate(value, length === 256);
    }
  });

  it("P3: rejects authority keys, even with null, undefined or nested values", () => {
    const authority = [
      "actor",
      "organization",
      "person",
      "subjectToken",
      "credential",
      "client",
      "token",
      "hash",
      "hint",
    ];
    const keys = [
      "mode",
      ...authority.flatMap((key) => [key, `${key}Id`, `${key}ID`, `${key}_id`]),
    ];
    for (const { schema, value } of inputs) {
      for (const key of keys) {
        for (const extra of [null, undefined, { id: "claimed" }]) {
          expect(schema.safeParse({ ...value, [key]: extra }).success).toBe(false);
        }
      }
    }
  });

  it("P3: arbitrary extra own keys and JSON prototype-named keys fail without stripping", () => {
    for (const { schema, value, keys } of inputs) {
      fc.assert(
        fc.property(
          fc.string().filter((key) => !keys.includes(key)),
          fc.jsonValue(),
          (key, extra) => {
            const input = { ...value, [key]: extra };
            expect(Object.hasOwn(input, key)).toBe(true);
            expect(schema.safeParse(input).success).toBe(false);
          },
        ),
      );
      for (const key of ["__proto__", "constructor", "toString"]) {
        const input = JSON.parse(`{${JSON.stringify(value).slice(1, -1)},"${key}":null}`);
        expect(Object.hasOwn(input, key)).toBe(true);
        expect(schema.safeParse(input).success).toBe(false);
        expect(schema.safeParse({ ...value, [key]: undefined }).success).toBe(false);
      }
    }
  });

  it("P4: date order, equal dates and far-apart clocks do not change parsing", () => {
    const equal = { ...grant, validThrough: grant.originalPublishedAt };
    const reversed = {
      ...grant,
      originalPublishedAt: grant.validThrough,
      validThrough: grant.originalPublishedAt,
    };
    vi.useFakeTimers();
    try {
      for (const input of [grant, equal, reversed]) {
        vi.setSystemTime(new Date("1900-01-01T00:00:00Z"));
        const before = grantSchema.parse(input);
        vi.setSystemTime(new Date("2200-01-01T00:00:00Z"));
        expect(grantSchema.parse(input)).toEqual(before);
        expect(before).toEqual(input);
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
