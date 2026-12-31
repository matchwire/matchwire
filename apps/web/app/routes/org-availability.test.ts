import { describe, expect, it } from "vitest";
import { action, loader } from "./org-availability";

describe("/org/availability → /org/calendar", () => {
  it("redirects the loader permanently to the weekly grid", () => {
    const response = loader();
    expect(response.status).toBe(301);
    expect(response.headers.get("location")).toBe("/org/calendar");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("redirects legacy form posts to the same destination with 301 instead of 405", () => {
    const response = action();
    expect(response.status).toBe(301);
    expect(response.headers.get("location")).toBe("/org/calendar");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});
