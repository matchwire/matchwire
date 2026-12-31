import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetBrandWarnings, resolveBrand } from "./brand.server";

const BRAND_VARS = ["MW_BRAND_WIRE", "MW_BRAND_WIRE_DARK", "MW_BRAND_BG", "MW_BRAND_BG_DARK"];

describe("resolveBrand", () => {
  beforeEach(() => {
    for (const name of BRAND_VARS) vi.stubEnv(name, undefined);
    resetBrandWarnings();
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("returns null tokens and the canon theme colors when nothing is set", () => {
    expect(resolveBrand()).toEqual({
      tokens: null,
      themeColorLight: "#fafafa",
      themeColorDark: "#12122a",
    });
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("derives the full wire map from MW_BRAND_WIRE alone (dark reuses light)", () => {
    vi.stubEnv("MW_BRAND_WIRE", "#10b981");
    expect(resolveBrand().tokens).toEqual({
      wire: "light-dark(#10b981, #10b981)",
      wireText: "light-dark(#10b981, #10b981)",
      wireSolid: "light-dark(#10b981, #10b981)",
      wireTint: "light-dark(rgba(16, 185, 129, 0.1), rgba(16, 185, 129, 0.14))",
      wireTintStrong: "light-dark(rgba(16, 185, 129, 0.17), rgba(16, 185, 129, 0.22))",
    });
  });

  it("uses MW_BRAND_WIRE_DARK for the dark legs when both are set", () => {
    vi.stubEnv("MW_BRAND_WIRE", "#10b981");
    vi.stubEnv("MW_BRAND_WIRE_DARK", "#0e7490");
    expect(resolveBrand().tokens).toEqual({
      wire: "light-dark(#10b981, #0e7490)",
      wireText: "light-dark(#10b981, #0e7490)",
      wireSolid: "light-dark(#10b981, #0e7490)",
      wireTint: "light-dark(rgba(16, 185, 129, 0.1), rgba(14, 116, 144, 0.14))",
      wireTintStrong: "light-dark(rgba(16, 185, 129, 0.17), rgba(14, 116, 144, 0.22))",
    });
  });

  it("normalizes uppercase hex to lowercase", () => {
    vi.stubEnv("MW_BRAND_WIRE", "#10B981");
    expect(resolveBrand().tokens?.wire).toBe("light-dark(#10b981, #10b981)");
  });

  it("injects --color-bg and resolves both theme colors from the bg pair", () => {
    vi.stubEnv("MW_BRAND_BG", "#fafafa");
    vi.stubEnv("MW_BRAND_BG_DARK", "#0e7490");
    expect(resolveBrand()).toEqual({
      tokens: { bg: "light-dark(#fafafa, #0e7490)" },
      themeColorLight: "#fafafa",
      themeColorDark: "#0e7490",
    });
  });

  it("reuses MW_BRAND_BG for the dark theme color when _DARK is unset", () => {
    vi.stubEnv("MW_BRAND_BG", "#0e7490");
    expect(resolveBrand()).toEqual({
      tokens: { bg: "light-dark(#0e7490, #0e7490)" },
      themeColorLight: "#0e7490",
      themeColorDark: "#0e7490",
    });
  });

  it("ignores invalid values with one warning each and keeps the defaults", () => {
    vi.stubEnv("MW_BRAND_WIRE", "red");
    vi.stubEnv("MW_BRAND_BG", "#12");
    vi.stubEnv("MW_BRAND_BG_DARK", "rgba(1, 2, 3)");
    expect(resolveBrand()).toEqual({
      tokens: null,
      themeColorLight: "#fafafa",
      themeColorDark: "#12122a",
    });
    // Degrade, never break: three warnings once, silence on later requests.
    expect(console.warn).toHaveBeenCalledTimes(3);
    resolveBrand();
    expect(console.warn).toHaveBeenCalledTimes(3);
  });

  it("ignores a _DARK variant whose base variable is unset (with a warning)", () => {
    vi.stubEnv("MW_BRAND_WIRE_DARK", "#0e7490");
    expect(resolveBrand().tokens).toBeNull();
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it("keeps an orphan MW_BRAND_BG_DARK fully inert — the dark meta stays canon", () => {
    vi.stubEnv("MW_BRAND_BG_DARK", "#0e7490");
    expect(resolveBrand()).toEqual({
      tokens: null,
      themeColorLight: "#fafafa",
      themeColorDark: "#12122a",
    });
    expect(console.warn).toHaveBeenCalledTimes(1);
  });
});
