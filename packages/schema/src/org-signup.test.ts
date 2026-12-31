import { describe, expect, it } from "vitest";
import { orgSignupRequestInputSchema } from "./org-signup";

describe("orgSignupRequestInputSchema", () => {
  const valid = {
    companyName: "  Test Ltd.  ",
    founderName: " Taro Founder ",
    email: "  Founder@Example.COM ",
    locale: "ja",
  };

  it("trims and lowercases on the way in (every persons/staff email write normalizes)", () => {
    const parsed = orgSignupRequestInputSchema.parse(valid);
    expect(parsed).toEqual({
      companyName: "Test Ltd.",
      founderName: "Taro Founder",
      email: "founder@example.com",
      locale: "ja",
    });
  });

  it("bounds the pre-auth free-text fields at 200 characters", () => {
    expect(
      orgSignupRequestInputSchema.safeParse({ ...valid, companyName: "a".repeat(201) }).success,
    ).toBe(false);
    expect(
      orgSignupRequestInputSchema.safeParse({ ...valid, founderName: "a".repeat(201) }).success,
    ).toBe(false);
    expect(
      orgSignupRequestInputSchema.safeParse({ ...valid, companyName: "€".repeat(200) }).success,
    ).toBe(true);
  });

  it("refuses a non-address email and an unknown locale", () => {
    expect(orgSignupRequestInputSchema.safeParse({ ...valid, email: "a@b" }).success).toBe(false);
    expect(orgSignupRequestInputSchema.safeParse({ ...valid, locale: "fr" }).success).toBe(false);
  });
});
