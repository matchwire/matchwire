import { describe, expect, it } from "vitest";
import { base32Encode, totpAuthUri } from "./two-factor-registration.server";

describe("totpAuthUri", () => {
  it("encodes the secret in RFC 4648 base32 without padding", () => {
    // RFC 4648 §10 vectors.
    expect(base32Encode(new TextEncoder().encode(""))).toBe("");
    expect(base32Encode(new TextEncoder().encode("f"))).toBe("MY");
    expect(base32Encode(new TextEncoder().encode("fo"))).toBe("MZXQ");
    expect(base32Encode(new TextEncoder().encode("foo"))).toBe("MZXW6");
    expect(base32Encode(new TextEncoder().encode("foobar"))).toBe("MZXW6YTBOI");
  });

  it("is the plugin's own otpauth URI: label, secret, issuer, digits and period in that order", () => {
    expect(totpAuthUri({ issuer: "matchwire", account: "a@b.example", secret: "foobar" })).toBe(
      "otpauth://totp/matchwire:a%40b.example?secret=MZXW6YTBOI&issuer=matchwire&digits=6&period=30",
    );
  });
});
