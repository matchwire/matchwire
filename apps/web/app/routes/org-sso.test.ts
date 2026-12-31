import { describe, expect, it } from "vitest";
import { action, loader } from "./org-sso";

/**
 * The retired SSO page answers a permanent redirect to the authentication
 * tab that absorbed it (the org-security.tsx shape). Loader AND action both
 * answer 301 (a stale form post must not 405), with `Cache-Control:
 * no-store` so a signed-out revisit still reaches the staff-shell gate
 * instead of a cached replay (AC7).
 */
describe("/org/sso → /org/auth", () => {
  it("redirects the loader to the authentication tab with 301 and no-store", () => {
    const response = loader();
    expect(response.status).toBe(301);
    expect(response.headers.get("location")).toBe("/org/auth");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("redirects legacy form POST to the same destination with 301 and no-store instead of 405", () => {
    const response = action();
    expect(response.status).toBe(301);
    expect(response.headers.get("location")).toBe("/org/auth");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});
