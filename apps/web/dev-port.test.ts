import { describe, expect, it } from "vitest";
import { devPort } from "./dev-port";

describe("devPort", () => {
  it("defaults to 5173 when MW_WEB_PORT is unset", () => {
    expect(devPort(undefined)).toBe(5173);
  });

  it("reads a bare decimal port", () => {
    expect(devPort("19920")).toBe(19920);
  });

  it("throws on a value it cannot bind instead of falling back to 5173", () => {
    for (const raw of [
      "\u001b[33m19920\u001b[39m",
      "",
      " 19920",
      "19920\n",
      "0x4dd0",
      "1e4",
      "0",
      "70000",
    ]) {
      expect(() => devPort(raw), JSON.stringify(raw)).toThrow(/MW_WEB_PORT/);
    }
  });
});
