import { describe, expect, it } from "vitest";
import { action, loader } from "./org-connections";

describe("/org/connections → /org?settings=connections", () => {
  it("redirects permanently to the modal deep link", () => {
    const response = loader();
    expect(response.status).toBe(301);
    expect(response.headers.get("location")).toBe("/org?settings=connections");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("redirects legacy form posts to the same destination with 301 instead of 405", () => {
    const response = action();
    expect(response.status).toBe(301);
    expect(response.headers.get("location")).toBe("/org?settings=connections");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});
