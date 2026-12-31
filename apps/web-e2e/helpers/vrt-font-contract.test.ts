import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  assertTrackedVrtFontconfig,
  isVrtFontProbeRecordFile,
  renderVrtFontconfig,
  VRT_FONT_CONTRACT,
} from "./vrt-font-contract.ts";
import {
  type LinuxFontSnapshot,
  runLinuxFontPreflight,
  validateLinuxFontSnapshot,
} from "./vrt-font-preflight.ts";

const NOTO_FILE = "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc";
// A different version of the same font can change glyphs.
const DRIFTED_VERSION = "1:20240730+repack1-1";
const VALID: LinuxFontSnapshot = {
  packageStatus: "install ok installed",
  packageVersion: VRT_FONT_CONTRACT.packageVersion,
  listedFonts: [{ families: [VRT_FONT_CONTRACT.platformFamily], file: NOTO_FILE }],
  requestedMatch: { families: [VRT_FONT_CONTRACT.platformFamily], file: NOTO_FILE },
  platformMatch: { families: [VRT_FONT_CONTRACT.platformFamily], file: NOTO_FILE },
};

test("tracked VRT fontconfig matches the typed, requested-family-only alias", () => {
  assertTrackedVrtFontconfig();
  assert.equal(readFileSync(VRT_FONT_CONTRACT.configFile, "utf8"), renderVrtFontconfig());
  assert.doesNotMatch(renderVrtFontconfig(), /<family>(?:sans-serif|system-ui)<\/family>/);
});

test("probe aggregation ignores Playwright metadata JSON", () => {
  assert.equal(isVrtFontProbeRecordFile("slot-2.json"), true);
  assert.equal(isVrtFontProbeRecordFile(".last-run.json"), false);
});

test("Linux font preflight accepts the installed Noto alias at the pinned version", () => {
  // The positive fixture tracks the contract (see VALID) instead of repeating a
  // literal, so bumping the pin can never leave this arm asserting a stale
  // version — and the pin must never be "fixed" by copying the drift value in.
  assert.notEqual(VRT_FONT_CONTRACT.packageVersion, DRIFTED_VERSION);
  assert.doesNotThrow(() => validateLinuxFontSnapshot(VALID));
});

test("Linux font preflight reads package, list, requested alias, and platform family", () => {
  const calls: Array<{ command: string; args: readonly string[] }> = [];
  const snapshot = runLinuxFontPreflight(
    { FONTCONFIG_FILE: VRT_FONT_CONTRACT.configFile },
    (command, args) => {
      calls.push({ command, args });
      if (command === "dpkg-query")
        return `install ok installed\t${VRT_FONT_CONTRACT.packageVersion}\n`;
      return `${VRT_FONT_CONTRACT.platformFamily}\t${NOTO_FILE}\n`;
    },
  );
  assert.equal(snapshot.packageVersion, VRT_FONT_CONTRACT.packageVersion);
  assert.deepEqual(
    calls.map(({ command }) => command),
    ["dpkg-query", "fc-list", "fc-match", "fc-match"],
  );
  const expectedDpkgFormat = ["-f=", "$", "{Status}", "\\t", "$", "{Version}", "\\n"].join("");
  assert.equal(calls[0]?.args[1], expectedDpkgFormat);
});

test("Linux font preflight fails closed when the package is missing", () => {
  assert.throws(
    () => validateLinuxFontSnapshot({ ...VALID, packageStatus: "missing" }),
    /package expected=installed actual=missing/,
  );
});

test("Linux font preflight fails closed when the package version drifted from the pin", () => {
  assert.throws(
    () => validateLinuxFontSnapshot({ ...VALID, packageVersion: DRIFTED_VERSION }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      // Both sides are named, so the log says what moved rather than "mismatch".
      assert.ok(
        error.message.includes(
          `package version expected=${VRT_FONT_CONTRACT.packageVersion} actual=${DRIFTED_VERSION}`,
        ),
        error.message,
      );
      return true;
    },
  );
});

test("Linux font preflight compares the package version exactly", () => {
  // Near misses, not just obvious drift: the comparison must not widen into a
  // range, an upstream-release prefix, or an epoch-stripped form.
  const nearMisses = [
    "1:20230817+repack1-4", // same upstream release, different Debian repack
    "1:20230818+repack1-3", // one day upstream
    "20230817+repack1-3", // the pin with its epoch stripped
  ];
  for (const packageVersion of nearMisses) {
    assert.notEqual(packageVersion, VRT_FONT_CONTRACT.packageVersion);
    assert.throws(
      () => validateLinuxFontSnapshot({ ...VALID, packageVersion }),
      /package version expected=.+ actual=.+/,
      `expected rejection for packageVersion=${JSON.stringify(packageVersion)}`,
    );
  }
});

test("Linux font preflight fails closed on an unresolved package-version sentinel", () => {
  for (const packageVersion of ["unknown", ""]) {
    assert.throws(
      () => validateLinuxFontSnapshot({ ...VALID, packageVersion }),
      /package version expected=.+ actual=unknown/,
      `expected rejection for packageVersion=${JSON.stringify(packageVersion)}`,
    );
  }
});

test("Linux font preflight version failure names baseline re-take and contract update", () => {
  assert.throws(
    () => validateLinuxFontSnapshot({ ...VALID, packageVersion: DRIFTED_VERSION }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /recovery=.*ADR-0097/);
      assert.match(error.message, /recovery=.*VRT_FONT_CONTRACT\.packageVersion/);
      // Re-installing the package cannot resolve a version mismatch.
      assert.doesNotMatch(error.message, /recovery=.*apt-get install/);
      return true;
    },
  );
});

test("Linux font preflight fails closed when the actual family is different", () => {
  assert.throws(
    () =>
      validateLinuxFontSnapshot({
        ...VALID,
        platformMatch: {
          families: ["IPAGothic"],
          file: "/usr/share/fonts/opentype/ipafont-gothic.ttf",
        },
      }),
    /platform family resolved to a different actual family/,
  );
});

test("Linux font preflight fails closed when the requested alias is not active", () => {
  assert.throws(
    () =>
      validateLinuxFontSnapshot({
        ...VALID,
        requestedMatch: {
          families: ["IPAGothic"],
          file: "/usr/share/fonts/opentype/ipafont-gothic.ttf",
        },
      }),
    /strong alias did not resolve to the platform family/,
  );
});
