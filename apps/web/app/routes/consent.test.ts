import { describe, expect, it } from "vitest";
import { action, loader } from "./consent";

describe("/consent no longer collects legal consent", () => {
  it("redirects both loader and action permanently to /privacy", () => {
    for (const result of [loader(), action()]) {
      expect(result).toBeInstanceOf(Response);
      expect(result.status).toBe(301);
      expect(result.headers.get("location")).toBe("/privacy");
    }
  });
});
