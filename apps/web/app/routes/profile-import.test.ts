import { describe, expect, it } from "vitest";
import { loader as importRedirectLoader } from "./profile-import";

describe("/profile/import", () => {
  it("permanently redirects to /profile", () => {
    const response = importRedirectLoader();
    expect(response.status).toBe(301);
    expect(response.headers.get("location")).toBe("/profile");
  });
});
