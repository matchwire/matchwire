import { describe, expect, it } from "vitest";
import { normalizePhoneNumber } from "./phone.server";

describe("normalizePhoneNumber", () => {
  it("strips the trunk zero and formatting, refuses non-numbers and overlong values", () => {
    expect(normalizePhoneNumber("81", "090-1234-5678")).toBe("+819012345678");
    expect(normalizePhoneNumber("81", "9012345678")).toBe("+819012345678");
    expect(normalizePhoneNumber("1", "(212) 555 0100")).toBe("+12125550100");
    expect(normalizePhoneNumber("81", "abc")).toBeNull();
    expect(normalizePhoneNumber("81", "")).toBeNull();
    expect(normalizePhoneNumber("81", "0")).toBeNull();
    expect(normalizePhoneNumber("81", "123456789012345")).toBeNull(); // 17 digits total
    expect(normalizePhoneNumber("081", "9012345678")).toBeNull();
  });
});
