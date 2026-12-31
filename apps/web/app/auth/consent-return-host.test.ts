import { describe, expect, it } from "vitest";
import { consentReturnHost } from "./consent-return-host";

describe("consentReturnHost", () => {
  it("returns the hostname of an http(s) redirect URI", () => {
    expect(consentReturnHost("https://claude.ai/api/mcp/auth_callback")).toBe("claude.ai");
    expect(consentReturnHost("http://localhost:3334/callback")).toBe("localhost");
  });

  it("fails closed on non-http(s) schemes — the redirect URI is attacker input", () => {
    expect(consentReturnHost("customapp://steal-code")).toBeNull();
    expect(consentReturnHost("javascript:alert(1)")).toBeNull();
  });

  it("fails closed on unparsable or missing values", () => {
    expect(consentReturnHost("not a url")).toBeNull();
    expect(consentReturnHost("")).toBeNull();
    expect(consentReturnHost(null)).toBeNull();
  });
});
