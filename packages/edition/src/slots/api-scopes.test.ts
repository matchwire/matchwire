import { describe, expect, it } from "vitest";
import { apiScopeBundleSlot } from "./api-scopes";

describe("apiScopeBundleSlot", () => {
  it("is a stable production slot: the id, and the Symbol.for key a separately bundled copy derives too", () => {
    expect(apiScopeBundleSlot.id).toBe("api-scopes");
    expect(apiScopeBundleSlot.key).toBe(Symbol.for("matchwire.edition.slot:api-scopes"));
  });
});
