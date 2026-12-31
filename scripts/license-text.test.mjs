// The root LICENSE is the AGPL-3.0 text and nothing else (docs/decisions/0037):
// no licensing overview in front of it, no carve-out for a commercial tree, no
// note after it. GitHub's detector judges a LICENSE by similarity, so a short
// preamble may pass or fail it unpredictably; the pin here is the stronger
// invariant — byte identity with gnu.org's canonical file — and the detection
// result follows from it. The test reads the working tree only and never
// touches the network.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** sha256 of https://www.gnu.org/licenses/agpl-3.0.txt as fetched on 2026-10-17. */
const CANONICAL_AGPL_3_0_SHA256 =
  "0d96a4ff68ad6d4b6f1f30f713b18d5184912ba8dd389f86aa7710db079abcb0";
/** Line count of that same file — read next to the digest when it goes red. */
const CANONICAL_AGPL_3_0_LINES = 661;
/** The SPDX expression the text grants, as the root manifest must declare it. */
const DECLARED_LICENSE = "AGPL-3.0-or-later";

const licenseBytes = readFileSync(join(REPO_ROOT, "LICENSE"));
const licenseText = licenseBytes.toString("utf8");
const licenseLines = licenseText.split("\n");

test("LICENSE is byte-identical to the canonical AGPL-3.0 text", () => {
  assert.equal(createHash("sha256").update(licenseBytes).digest("hex"), CANONICAL_AGPL_3_0_SHA256);
  // One trailing newline: split() yields the lines plus one empty tail.
  assert.equal(licenseLines.length, CANONICAL_AGPL_3_0_LINES + 1);
  assert.equal(licenseLines.at(-1), "");
});

test("the root package.json declares the license the text grants", () => {
  const manifest = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  assert.equal(manifest.license, DECLARED_LICENSE);
  assert.match(licenseText, /^\s*Version 3, 19 November 2007$/m);
});
