import { describe, expect, it } from "vitest";
import { httpRouteBundleSlot } from "./http";

describe("httpRouteBundleSlot", () => {
  it("is a stable production slot: the id, and the Symbol.for key a separately bundled copy derives too", () => {
    expect(httpRouteBundleSlot.id).toBe("http-routes");
    expect(httpRouteBundleSlot.key).toBe(Symbol.for("matchwire.edition.slot:http-routes"));
  });
});
