import { describe, expect, it } from "vitest";
import { formatEditionBootLog } from "./boot-log";

/**
 * The shared boot-log contract: exactly two forms. Consumers (apps/web,
 * apps/backend) assert their own wiring; the wording itself is pinned once,
 * here.
 */
describe("formatEditionBootLog", () => {
  it("community reads `edition: community`", () => {
    expect(formatEditionBootLog("community")).toBe("edition: community");
  });

  it("ee with metadata reads the module name and version", () => {
    expect(formatEditionBootLog("ee", { name: "@matchwire/ee", version: "0.0.0" })).toBe(
      "edition: ee — @matchwire/ee v0.0.0",
    );
  });

  it("ee without metadata degrades to the bare edition (never `undefined vundefined`)", () => {
    expect(formatEditionBootLog("ee")).toBe("edition: ee");
  });
});
