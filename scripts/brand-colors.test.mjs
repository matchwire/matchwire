import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_WIRE, DEFAULT_WIRE_DARK, resolveBrandAssetColors } from "./brand-colors.mjs";

const silent = () => {};

test("empty env resolves the default wire pair without warnings", () => {
  const warnings = [];
  assert.deepEqual(
    resolveBrandAssetColors({}, (m) => warnings.push(m)),
    {
      wire: DEFAULT_WIRE,
      wireDark: DEFAULT_WIRE_DARK,
    },
  );
  assert.deepEqual(warnings, []);
});

test("MW_BRAND_WIRE alone overrides both schemes", () => {
  assert.deepEqual(resolveBrandAssetColors({ MW_BRAND_WIRE: "#10B981" }, silent), {
    wire: "#10b981",
    wireDark: "#10b981",
  });
});

test("MW_BRAND_WIRE_DARK extends its base when both are set", () => {
  assert.deepEqual(
    resolveBrandAssetColors({ MW_BRAND_WIRE: "#10b981", MW_BRAND_WIRE_DARK: "#0e7490" }, silent),
    { wire: "#10b981", wireDark: "#0e7490" },
  );
});

test("invalid values warn and fall back to the defaults", () => {
  const warnings = [];
  assert.deepEqual(
    resolveBrandAssetColors({ MW_BRAND_WIRE: "teal" }, (m) => warnings.push(m)),
    {
      wire: DEFAULT_WIRE,
      wireDark: DEFAULT_WIRE_DARK,
    },
  );
  assert.equal(warnings.length, 1);
});

test("MW_BRAND_WIRE_DARK without its base is ignored with a warning", () => {
  const warnings = [];
  assert.deepEqual(
    resolveBrandAssetColors({ MW_BRAND_WIRE_DARK: "#0e7490" }, (m) => warnings.push(m)),
    { wire: DEFAULT_WIRE, wireDark: DEFAULT_WIRE_DARK },
  );
  assert.equal(warnings.length, 1);
});
