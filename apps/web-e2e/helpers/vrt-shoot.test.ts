/**
 * The negative sweep: no VRT spec may capture a screenshot except
 * through `shootMasked`.
 *
 * Why this file exists AS A NEGATIVE. Every other guard in the VRT lane is a
 * positive assertion — "the registry contains X", "this mask covers Y" — and no
 * number of those can stop an ADDITION, because a positive pin is an existence
 * check and appending never removes a match. Restoring a raw
 * capture call beside the wrapper is precisely an addition: every registry assertion stays green while that one shot walks past
 * the coverage check. Banning the SPELLING is the only shape that reaches it.
 *
 * That is also what buys the wrapper its whole point. Folding the check into
 * the shooter converts "someone forgot to call the check" into "someone deleted
 * a spelling", and this file is what makes the second one loud.
 */
import { strict as assert } from "node:assert";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = resolve(HERE, "..");
const VRT_DIR = resolve(HERE, "../tests/vrt");
const WRAPPER = resolve(HERE, "vrt-shoot.ts");

/**
 * RECURSIVE, because `playwright.vrt.config.ts` is `testDir: "./tests/vrt"` with
 * `testMatch: /\.vrt\.spec\.ts$/`, and Playwright's testDir recurses.
 *
 * With a single-level `readdirSync`, a spec at `tests/vrt/sub/x.vrt.spec.ts` would be
 * collected and run by the lane while every assertion over the scan set stayed green. A
 * sweep whose scan set is shallower than the runner's is a sweep with a
 * subdirectory-shaped blind spot.
 */
function walk(
  dir: string,
  keep: (entry: string) => boolean,
  skip: ReadonlySet<string> = new Set(),
): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (skip.has(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) found.push(...walk(full, keep, skip));
    else if (keep(entry)) found.push(full);
  }
  return found;
}

/**
 * Assembled from fragments rather than written whole, for the same two reasons
 * every vocabulary sweep in this repo does it: a verbatim replace-all over the
 * banned word must not be able to rewrite this ban into vacuity, and the token
 * must not appear in a file that any sweep might later scan.
 */
const BANNED = `toHave${"Screen"}shot(`;
/** The wrapper's own licensed call shape — a mention in prose is not one. */
const CALL = `).${BANNED}`;

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

const SPEC_FILES = walk(VRT_DIR, (entry) => entry.endsWith(".vrt.spec.ts"))
  .map((file) => relative(VRT_DIR, file))
  .sort();

test("the scan set is the whole VRT spec directory, pinned by identity", () => {
  // Found by walking, then pinned by identity. The walk is what makes the set
  // COMPLETE — and it must recurse as far as the runner does, or the set is
  // complete only for the directory you happened to look in. The identity pin
  // is what makes a NEW spec file loud: adding a fourth shooter, at any depth,
  // reddens here, so it cannot join the lane un-swept. A cardinality floor
  // would let exactly that through. Paths are relative to the VRT directory so
  // a nested file cannot collide with a top-level name.
  assert.deepEqual(SPEC_FILES, [
    "legal-notice.vrt.spec.ts",
    "pages.vrt.spec.ts",
    "styleguide.vrt.spec.ts",
  ]);
});

test("each scanned file is real, non-empty, and actually a shooter", () => {
  // A spec in the lane that never calls the wrapper takes its shots past the
  // coverage check, and a mis-resolved path reads back as an empty file.
  // Requiring the wrapper's name in every scanned file is the strongest cheap
  // witness that the read returned the real shooter.
  for (const file of SPEC_FILES) {
    const text = readFileSync(join(VRT_DIR, file), "utf8");
    assert.ok(text.length > 1_000, `${file}: read ${text.length} bytes`);
    assert.ok(
      text.includes("shootMasked("),
      `${file}: is in the VRT lane but calls no shooter — route its shots through shootMasked`,
    );
  }
});

test("the page pictures have one road to the shooter, and it waits for the face's own reads", () => {
  // The page spec shot from three places once, one per width, each repeating
  // open → prepare → CSS → shoot; six entries had no wait for a read their
  // face starts after it opens, and nothing reddened. The wait now sits in the
  // one procedure in front of the one call, so a second call is a second road
  // that can skip it — a COUNT, because the spelling itself is the licensed one.
  const pages = readFileSync(join(VRT_DIR, "pages.vrt.spec.ts"), "utf8");
  assert.equal(
    countOccurrences(pages, "shootMasked("),
    1,
    "pages.vrt.spec.ts: a page picture is taken in one place only (shootPages) — route a new shot through it",
  );
  const road = pages.slice(pages.indexOf("function shootPages("));
  const settle = road.indexOf("await settlePageShot(");
  const shoot = road.indexOf("await shootMasked(");
  assert.ok(
    settle !== -1 && shoot !== -1 && settle < shoot,
    "shootPages must settle the page (settlePageShot) before it shoots",
  );
  const procedure = pages.slice(
    pages.indexOf("async function settlePageShot("),
    pages.indexOf("function shootPages("),
  );
  assert.ok(
    procedure.includes("await settleOwnReads("),
    "settlePageShot must wait for the face's own reads (helpers/own-reads-settle.ts)",
  );
  // The counter is not blind: a second road is counted.
  assert.equal(
    countOccurrences(`${pages}\nawait shootMasked(page, "page-x.png", {});`, "shootMasked("),
    2,
  );
});

test("exactly one file in this package spells a capture at all", () => {
  // A ban on the spelling in the SPEC files alone would be a
  // directory-and-suffix shaped guarantee, and this package routinely holds
  // non-spec `.ts` beside the specs (tests/vrt/baseline-platform.guard.ts) as
  // well as helpers — either could capture, and a spec could reach it with an
  // import that spells nothing banned.
  //
  // So the real rule is not per-directory: across the WHOLE package, at any
  // depth, exactly one file may spell a capture.
  //
  // Matched on the BARE token rather than the `).` call shape. The narrower
  // form was the first spelling of this guard and it left a hole a reviewer
  // walked straight through: binding `expect(page)` to a variable on one line
  // and awaiting the capture off that variable on the next is a working
  // capture with no `).` in front of it, which the call shape never sees.
  // The bare token has no such seam — the cost was one
  // prose mention in vrt-diff-summary.ts, reworded rather than exempted,
  // because an exemption list is the thing that grows.
  //
  // The skip set holds only directories that .gitignore keeps out of the repo,
  // and that is the whole justification: a file that cannot be committed
  // cannot be imported by a spec that is. `__screenshots__` is NOT skipped —
  // it is tracked, so a `.ts` dropped there would ship and would be reachable.
  //
  // This file needs no self-exclusion, and that is exactly what assembling the
  // token from fragments buys: the literal never appears in this source.
  const skip = new Set(["node_modules", "test-results", "playwright-report"]);
  const spellers = walk(PACKAGE_DIR, (entry) => entry.endsWith(".ts"), skip)
    .filter((file) => countOccurrences(readFileSync(file, "utf8"), BANNED) > 0)
    .map((file) => relative(PACKAGE_DIR, file))
    .sort();
  assert.deepEqual(spellers, ["helpers/vrt-shoot.ts"]);
});

test("exactly one module is licensed to capture, and it captures twice", () => {
  // The wrapper needs separate calls because only page screenshots accept fullPage.
  const wrapper = readFileSync(WRAPPER, "utf8");
  assert.equal(countOccurrences(wrapper, CALL), 2, "helpers/vrt-shoot.ts capture sites");
});
