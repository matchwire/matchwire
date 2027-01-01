import { describe, expect, it } from "vitest";
import {
  containsNumericPin,
  deterministicPin,
  hasDigit,
  normalizeNumerals,
} from "../promptfoo/numeric-pin.mjs";

describe("normalizeNumerals", () => {
  it("removes half- and full-width grouping commas between digits", () => {
    expect(normalizeNumerals("1,200万")).toBe("1200万");
    expect(normalizeNumerals("1，200万")).toBe("1200万");
    expect(normalizeNumerals("6,000,000")).toBe("6000000");
  });

  it("folds full-width digits to ASCII, separator included", () => {
    expect(normalizeNumerals("７年")).toBe("7年");
    expect(normalizeNumerals("１，２００万")).toBe("1200万");
    expect(normalizeNumerals("２０２６年")).toBe("2026年");
  });

  it("leaves commas that are not between digits untouched", () => {
    expect(normalizeNumerals("Kubernetes, Go")).toBe("Kubernetes, Go");
    expect(normalizeNumerals("45 minutes, then 8")).toBe("45 minutes, then 8");
    expect(normalizeNumerals("1, 2")).toBe("1, 2");
  });

  it("preserves spaces between digits and before English words", () => {
    expect(normalizeNumerals("1 2 and 45 minutes")).toBe("1 2 and 45 minutes");
  });

  it("leaves digit-free text untouched", () => {
    expect(normalizeNumerals("営業、人事、有名企業")).toBe("営業、人事、有名企業");
  });
});

describe("containsNumericPin", () => {
  it("matches grouped and ungrouped notation both ways", () => {
    expect(containsNumericPin("月間1,200万件の規模で運用", "1200万")).toBe(true);
    expect(containsNumericPin("月間1200万件の規模で運用", "1,200万")).toBe(true);
  });

  it("matches a full-width figure against a half-width pin", () => {
    expect(containsNumericPin("約７年やってきました", "7年")).toBe(true);
    expect(containsNumericPin("決済領域で１，２００万件を運用", "1200万")).toBe(true);
  });

  it("still fails a changed value in either width", () => {
    expect(containsNumericPin("月間1300万件の規模で運用", "1200万")).toBe(false);
    expect(containsNumericPin("8年", "7年")).toBe(false);
    expect(containsNumericPin("約８年やってきました", "7年")).toBe(false);
  });

  it("reads the people counters 名 and 人 as one, both ways", () => {
    expect(containsNumericPin("５名のチームで開発", "5人")).toBe(true);
    expect(containsNumericPin("５人のチームで開発", "5名")).toBe(true);
    expect(containsNumericPin("6名のチームで開発", "5人")).toBe(false);
    expect(containsNumericPin("6人のチームで開発", "5名")).toBe(false);
  });

  it("is case-insensitive, matching icontains semantics", () => {
    expect(containsNumericPin("cut from 45 MINUTES to 8", "45 minutes")).toBe(true);
  });
});

describe("hasDigit", () => {
  it("recognizes digits in either width and nothing else", () => {
    expect(hasDigit("7年")).toBe(true);
    expect(hasDigit("７年")).toBe(true);
    expect(hasDigit("Kubernetes")).toBe(false);
  });
});

describe("deterministicPin", () => {
  it.each([
    ["1200万", "月間 1200 万件"],
    ["1200 万", "月間1200万件"],
    ["1200万", "１，２００　万件"],
    ["3名", "3 名"],
    ["3 名", "3名"],
    ["3人", "３ 名"],
    ["3名", "3 人"],
    ["3名", "13 名から3 名へ"],
    ["3名", "人数です．3 名"],
    ["7年", "７　年"],
    ["2倍", "2 倍"],
    ["4時間", "4 時間"],
    ["20分", "20 分"],
    ["1件", "1 件"],
  ])("finds %s in %s despite spacing before a Japanese unit", (phrase, output) => {
    const pin = deterministicPin(phrase);
    expect(pin.type).toBe("javascript");
    if (pin.type === "javascript") expect(pin.value(output)).toBe(true);
  });

  it.each([
    ["1200万", "1300 万件"],
    ["1200万", "11200 万件"],
    ["1200万", "1200 億件"],
    ["1200万", "1 200 万件"],
    ["3名", "13 名"],
    ["3名", "13名"],
    ["3名", "1.3 名"],
    ["3名", "3 件"],
    ["45 minutes", "45minutes"],
  ])("rejects %s when the output says %s", (phrase, output) => {
    const pin = deterministicPin(phrase);
    expect(pin.type).toBe("javascript");
    if (pin.type === "javascript") expect(pin.value(output)).toBe(false);
  });

  it("keeps digit-free phrases as plain icontains", () => {
    expect(deterministicPin("Kubernetes")).toEqual({ type: "icontains", value: "Kubernetes" });
    expect(deterministicPin("unmatchedTerms")).toEqual({
      type: "icontains",
      value: "unmatchedTerms",
    });
  });

  it("builds a value-tolerant javascript assert for digit-bearing phrases", () => {
    const pin = deterministicPin("1200万");
    expect(pin.type).toBe("javascript");
    if (pin.type !== "javascript") return;
    expect(pin.metric).toBe("numeric-pin: 1200万");
    expect(pin.value("月間1,200万件")).toBe(true);
    expect(pin.value("月間1200万件")).toBe(true);
    expect(pin.value("月間1300万件")).toBe(false);
  });

  it("routes a full-width-digit phrase to the value-tolerant assert too", () => {
    const pin = deterministicPin("７年");
    expect(pin.type).toBe("javascript");
    if (pin.type !== "javascript") return;
    expect(pin.value("約7年やってきました")).toBe(true);
    expect(pin.value("約8年やってきました")).toBe(false);
  });
});
