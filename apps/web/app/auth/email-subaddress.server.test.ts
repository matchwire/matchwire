import { describe, expect, it } from "vitest";
import { isEmailSubaddressBanEnabled, isSubaddressedEmail } from "./email-subaddress.server";

describe("isEmailSubaddressBanEnabled", () => {
  it("is on only for the strict string 'true'", () => {
    expect(isEmailSubaddressBanEnabled({ MW_EMAIL_SUBADDRESS_BAN: "true" })).toBe(true);
  });

  it.each([undefined, "", "1", "TRUE", "yes"])("stays off for %j", (value) => {
    expect(isEmailSubaddressBanEnabled({ MW_EMAIL_SUBADDRESS_BAN: value })).toBe(false);
  });
});

describe("isSubaddressedEmail", () => {
  it.each([
    ["a+b@example.com", true],
    ["a+b+c@example.com", true],
    ['"a+b"@example.com', true],
    ["a@example.com", false],
    // Only the local part counts — split at the LAST @ (a quoted local
    // part may itself contain @; the domain never contains + or @).
    ['"a@b"@x+y.example', false],
    ["no-at-sign+tag", true],
  ])("%s → %s", (email, subaddressed) => {
    expect(isSubaddressedEmail(email)).toBe(subaddressed);
  });
});
