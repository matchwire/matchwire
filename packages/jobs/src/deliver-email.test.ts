import { describe, expect, it } from "vitest";
import { parseMailFrom, withSmtpTimeouts } from "./deliver-email";

/** The mail worker's string helpers; its sends are the integration lane's. */

describe("withSmtpTimeouts", () => {
  it("an operator-supplied timeout parameter on MW_SMTP_URL wins over the defaults", () => {
    const url = new URL(withSmtpTimeouts("smtp://localhost:2525/?socketTimeout=60000"));
    expect(url.searchParams.get("socketTimeout")).toBe("60000");
    expect(url.searchParams.get("connectionTimeout")).toBe("10000");
    expect(url.searchParams.get("greetingTimeout")).toBe("10000");
    expect(url.searchParams.get("dnsTimeout")).toBe("10000");
  });
});

describe("parseMailFrom — the invite ORGANIZER's source", () => {
  it("splits a display-name From into name and address", () => {
    expect(parseMailFrom("matchwire <noreply@example.com>")).toEqual({
      address: "noreply@example.com",
      name: "matchwire",
    });
  });

  it("unquotes a quoted display name", () => {
    expect(parseMailFrom('"matchwire scheduling" <noreply@example.com>')).toEqual({
      address: "noreply@example.com",
      name: "matchwire scheduling",
    });
  });

  it("a bare address carries no name (the CN parameter is omitted downstream)", () => {
    expect(parseMailFrom("noreply@example.com")).toEqual({
      address: "noreply@example.com",
      name: null,
    });
    expect(parseMailFrom("<noreply@example.com>")).toEqual({
      address: "noreply@example.com",
      name: null,
    });
  });
});
