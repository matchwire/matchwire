import { describe, expect, it } from "vitest";
import {
  COUNTRY_CALLING_CODES,
  isDestinationAllowed,
  resolveAllowedCallingCodes,
  resolveAllowedCountries,
} from "./country";

describe("COUNTRY_CALLING_CODES", () => {
  it("spot-checks well-known assignments", () => {
    expect(COUNTRY_CALLING_CODES.get("JP")).toBe("81");
    expect(COUNTRY_CALLING_CODES.get("US")).toBe("1");
    expect(COUNTRY_CALLING_CODES.get("GB")).toBe("44");
    expect(COUNTRY_CALLING_CODES.get("DE")).toBe("49");
    expect(COUNTRY_CALLING_CODES.get("KZ")).toBe("7");
    expect(COUNTRY_CALLING_CODES.get("TW")).toBe("886");
    expect(COUNTRY_CALLING_CODES.get("XK")).toBe("383");
  });

  it("shares a calling plan's code across its members (+1, +44, +61)", () => {
    expect(COUNTRY_CALLING_CODES.get("CA")).toBe("1");
    expect(COUNTRY_CALLING_CODES.get("PR")).toBe("1");
    expect(COUNTRY_CALLING_CODES.get("JE")).toBe("44");
    expect(COUNTRY_CALLING_CODES.get("CX")).toBe("61");
  });

  it("holds no entry for territories without an E.164 assignment", () => {
    expect(COUNTRY_CALLING_CODES.has("AQ")).toBe(false);
    expect(COUNTRY_CALLING_CODES.has("BV")).toBe(false);
  });

  it("covers the ISO territory list broadly", () => {
    expect(COUNTRY_CALLING_CODES.size).toBeGreaterThan(230);
  });
});

describe("resolveAllowedCallingCodes", () => {
  it("defaults to JP when unset or blank", () => {
    expect(resolveAllowedCallingCodes(undefined)).toEqual(["81"]);
    expect(resolveAllowedCallingCodes("")).toEqual(["81"]);
    expect(resolveAllowedCallingCodes("   ")).toEqual(["81"]);
  });

  it("resolves a comma-separated list, tolerating surrounding whitespace", () => {
    expect(resolveAllowedCallingCodes("JP,US")).toEqual(["81", "1"]);
    expect(resolveAllowedCallingCodes(" JP , GB ")).toEqual(["81", "44"]);
  });

  it("fails loudly on an unassigned country code, quoting it", () => {
    expect(() => resolveAllowedCallingCodes("XX")).toThrow('"XX"');
    expect(() => resolveAllowedCallingCodes("JP,XX")).toThrow('"XX"');
  });

  it("fails loudly on anything that is not an UPPERCASE alpha-2 code", () => {
    expect(() => resolveAllowedCallingCodes("jp")).toThrow("ISO 3166-1");
    expect(() => resolveAllowedCallingCodes("JPN")).toThrow("ISO 3166-1");
    expect(() => resolveAllowedCallingCodes("JP,")).toThrow("ISO 3166-1");
  });
});

describe("resolveAllowedCountries", () => {
  it("defaults to JP when unset or blank", () => {
    const japan = [{ alpha2: "JP", callingCode: "81" }];
    expect(resolveAllowedCountries(undefined)).toEqual(japan);
    expect(resolveAllowedCountries("")).toEqual(japan);
    expect(resolveAllowedCountries("   ")).toEqual(japan);
  });

  it("resolves each listed country with its calling code, in order", () => {
    expect(resolveAllowedCountries("JP,US")).toEqual([
      { alpha2: "JP", callingCode: "81" },
      { alpha2: "US", callingCode: "1" },
    ]);
    expect(resolveAllowedCountries(" JP , GB ")).toEqual([
      { alpha2: "JP", callingCode: "81" },
      { alpha2: "GB", callingCode: "44" },
    ]);
  });

  it.each([
    ["JP,", '""'],
    [",JP", '""'],
    ["JP,,US", '""'],
    ["JP, ,US", '" "'],
  ])("fails loudly on the empty entry in %j, naming the setting", (raw, quoted) => {
    expect(() => resolveAllowedCountries(raw)).toThrow(
      new Error(`MW_SMS_ALLOWED_COUNTRIES entries must be ISO 3166-1 alpha-2 codes, got ${quoted}`),
    );
  });
});

describe("isDestinationAllowed", () => {
  it("prefix-matches the destination against resolved calling codes", () => {
    expect(isDestinationAllowed("+818012345678", ["81"])).toBe(true);
    expect(isDestinationAllowed("+12025550123", ["81"])).toBe(false);
    expect(isDestinationAllowed("+12025550123", ["81", "1"])).toBe(true);
  });
});
