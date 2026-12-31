import { describe, expect, it } from "vitest";
import { hashOAuthToken } from "./oauth-tokens";

describe("hashOAuthToken", () => {
  it('is SHA-256, base64url without padding — the plugin\'s `storeTokens: "hashed"` hasher', () => {
    // The same vector the magic-link store is pinned against: the
    // two stores share one hasher, so one vector guards both.
    expect(hashOAuthToken("abc")).toBe("ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0");
    expect(hashOAuthToken("abc")).not.toMatch(/=$/);
  });
});
