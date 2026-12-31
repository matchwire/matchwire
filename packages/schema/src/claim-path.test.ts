import { describe, expect, it } from "vitest";
import { claimPathSchema, resolveClaimPath } from "./claim-path";
import { completeProfile } from "./candidate.test";

describe("claimPathSchema", () => {
  it.each([
    "/skills/0",
    "/currentSalary",
    "/languages/1/fluency",
    "/basics/name",
    "/skills/0/~0tilde~1slash",
  ])("accepts %s", (path) => {
    expect(claimPathSchema.safeParse(path).success).toBe(true);
  });

  it.each([
    ["", "empty (whole-document) pointer"],
    ["skills/0", "no leading slash"],
    ["/~2", "bad escape"],
    ["/skills/~", "bare tilde"],
  ])("rejects %j (%s)", (path) => {
    expect(claimPathSchema.safeParse(path).success).toBe(false);
  });
});

describe("resolveClaimPath", () => {
  it("returns the pointed-at value from a canonical profile", () => {
    expect(resolveClaimPath(completeProfile, "/currentSalary")).toEqual(
      completeProfile.currentSalary,
    );
    expect(resolveClaimPath(completeProfile, "/skills/0")).toEqual(completeProfile.skills?.[0]);
    expect(resolveClaimPath(completeProfile, "/languages/1/fluency")).toBe("business");
    expect(resolveClaimPath(completeProfile, "/basics/name")).toBe("Hana Smith");
  });

  it("returns undefined for paths that do not exist in this document", () => {
    expect(resolveClaimPath(completeProfile, "/skills/99")).toBeUndefined();
    expect(resolveClaimPath(completeProfile, "/skills/notanindex")).toBeUndefined();
    expect(resolveClaimPath(completeProfile, "/basics/name/deeper")).toBeUndefined();
    expect(resolveClaimPath(completeProfile, "/nonexistent")).toBeUndefined();
  });

  it("resolves own keys only — never the prototype chain", () => {
    expect(resolveClaimPath(completeProfile, "/constructor")).toBeUndefined();
    expect(resolveClaimPath(completeProfile, "/__proto__")).toBeUndefined();
    expect(resolveClaimPath(completeProfile, "/basics/toString")).toBeUndefined();
    expect(resolveClaimPath(completeProfile, "/skills/constructor")).toBeUndefined();
  });

  it("throws on syntactically invalid pointers", () => {
    expect(() => resolveClaimPath(completeProfile, "skills/0")).toThrow();
    expect(() => resolveClaimPath(completeProfile, "")).toThrow();
  });
});
