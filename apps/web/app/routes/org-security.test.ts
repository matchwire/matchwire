import { describe, expect, it } from "vitest";
import { action, loader } from "./org-security";

describe("/org/security → /org?settings=security", () => {
  it("redirects permanently to the modal deep link", () => {
    const response = loader();
    expect(response.status).toBe(301);
    expect(response.headers.get("location")).toBe("/org?settings=security");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("redirects legacy form posts to the same destination with 301 instead of 405", () => {
    const response = action();
    expect(response.status).toBe(301);
    expect(response.headers.get("location")).toBe("/org?settings=security");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});
