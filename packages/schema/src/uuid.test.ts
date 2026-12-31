import { describe, expect, it } from "vitest";
import { STRICT_UUID_PATTERN, UUID_PATTERN } from "./uuid";

const RFC_UUID = "3f2504e0-4f89-41d3-9a0c-0305e82c3301"; // version 4, variant 9
const ANY_NIBBLE_UUID = "3f2504e0-4f89-01d3-0a0c-0305e82c3301"; // version 0, variant 0

describe("UUID_PATTERN (relaxed)", () => {
  it("accepts any-nibble UUID shapes, including version 0", () => {
    expect(UUID_PATTERN.test(RFC_UUID)).toBe(true);
    expect(UUID_PATTERN.test(ANY_NIBBLE_UUID)).toBe(true);
  });

  it("accepts uppercase (/i)", () => {
    expect(UUID_PATTERN.test(RFC_UUID.toUpperCase())).toBe(true);
  });

  it("rejects missing digits, missing hyphens, and surrounding junk", () => {
    expect(UUID_PATTERN.test("3f2504e0-4f89-41d3-9a0c-0305e82c330")).toBe(false); // digit short
    expect(UUID_PATTERN.test("3f2504e04f8941d39a0c0305e82c3301")).toBe(false); // no hyphens
    expect(UUID_PATTERN.test(` ${RFC_UUID}`)).toBe(false); // leading junk
    expect(UUID_PATTERN.test(`${RFC_UUID}x`)).toBe(false); // trailing junk
    expect(UUID_PATTERN.test("")).toBe(false);
    expect(UUID_PATTERN.test("not-a-uuid")).toBe(false);
  });
});

describe("STRICT_UUID_PATTERN (RFC 9562 version/variant nibbles)", () => {
  it("accepts RFC 9562-shaped UUIDs, case-insensitively", () => {
    expect(STRICT_UUID_PATTERN.test(RFC_UUID)).toBe(true);
    expect(STRICT_UUID_PATTERN.test(RFC_UUID.toUpperCase())).toBe(true);
  });

  it("rejects version/variant nibble violations that UUID_PATTERN accepts", () => {
    const badVersion = "3f2504e0-4f89-01d3-9a0c-0305e82c3301"; // version 0
    const badVariant = "3f2504e0-4f89-41d3-0a0c-0305e82c3301"; // variant 0
    for (const id of [badVersion, badVariant, ANY_NIBBLE_UUID]) {
      expect(UUID_PATTERN.test(id)).toBe(true);
      expect(STRICT_UUID_PATTERN.test(id)).toBe(false);
    }
  });

  it("rejects malformed shapes outright", () => {
    expect(STRICT_UUID_PATTERN.test("3f2504e04f8941d39a0c0305e82c3301")).toBe(false);
    expect(STRICT_UUID_PATTERN.test(`${RFC_UUID} `)).toBe(false);
  });
});
