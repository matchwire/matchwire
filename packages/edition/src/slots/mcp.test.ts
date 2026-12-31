import { describe, expect, it } from "vitest";
import { mcpToolBundleSlot } from "./mcp";

describe("mcpToolBundleSlot", () => {
  it("is a stable production slot: the id, and the Symbol.for key a separately bundled copy derives too", () => {
    expect(mcpToolBundleSlot.id).toBe("mcp-tools");
    expect(mcpToolBundleSlot.key).toBe(Symbol.for("matchwire.edition.slot:mcp-tools"));
  });
});
