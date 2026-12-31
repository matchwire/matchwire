import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { axeEntranceRefusals, FIXTURE_ONLY_AXE_SPECS } from "./axe-entrance.ts";

// The entrance of the accessibility lane: every spec under tests/axe/ opens a
// product face through `openStableTarget`, or is one of the named specs that
// read fixture pages only. Read from the sources — no browser, no database.

const AXE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../tests/axe");
const AXE_SPEC = /\.axe\.spec\.ts$/;

function axeSpecPaths(): string[] {
  return readdirSync(AXE_DIR, { recursive: true, encoding: "utf8" })
    .filter((entry) => AXE_SPEC.test(entry))
    .map((entry) => join(AXE_DIR, entry))
    .sort();
}

const OPENING_SPEC = `
import { test } from "@playwright/test";
import { openStableTarget } from "../../helpers/axe-stable-target";
test("reads a face", async ({ page }) => {
  await openStableTarget(page, "light", target);
});
`;

test("the specs that read fixture pages only are these three, by name", () => {
  assert.deepEqual(FIXTURE_ONLY_AXE_SPECS, [
    "box-contents.axe.spec.ts",
    "edge-band.axe.spec.ts",
    "media-switch-widths.axe.spec.ts",
  ]);
});

test("every spec under tests/axe/ opens its face through openStableTarget or is a named fixture spec", () => {
  const paths = axeSpecPaths();
  const names = paths.map((path) => basename(path));
  // Check the regular and fixture specs by name so a walk of the wrong
  // directory cannot pass with an empty list.
  for (const expected of [
    "pages.axe.spec.ts",
    "targets.axe.spec.ts",
    "reflow.axe.spec.ts",
    ...FIXTURE_ONLY_AXE_SPECS,
  ]) {
    assert.ok(names.includes(expected), `the walk of tests/axe/ did not find ${expected}`);
  }
  const refusals = paths.flatMap((path) =>
    axeEntranceRefusals(basename(path), readFileSync(path, "utf8")),
  );
  assert.deepEqual(refusals, []);
});

test("a spec that opens through openStableTarget and never navigates is in order", () => {
  assert.deepEqual(axeEntranceRefusals("new.axe.spec.ts", OPENING_SPEC), []);
});

test("a spec that navigates by itself is refused, beside the opener or without it", () => {
  const own = `
import { test } from "@playwright/test";
test("reads a face", async ({ page }) => {
  await page.goto("/company?settings=account");
});
`;
  const ownRefusals = axeEntranceRefusals("new.axe.spec.ts", own);
  assert.equal(ownRefusals.length, 2);
  assert.match(ownRefusals[0] ?? "", /navigates by itself/);
  assert.match(ownRefusals[1] ?? "", /does not open its face through/);

  const both = OPENING_SPEC.replace(
    'await openStableTarget(page, "light", target);',
    'await openStableTarget(page, "light", target);\n  await page.goto("/jobs");',
  );
  assert.match(axeEntranceRefusals("new.axe.spec.ts", both).join("\n"), /navigates by itself/);

  const bracket = OPENING_SPEC.replace(
    'await openStableTarget(page, "light", target);',
    'await openStableTarget(page, "light", target);\n  await page["goto"]("/jobs");',
  );
  assert.match(axeEntranceRefusals("new.axe.spec.ts", bracket).join("\n"), /navigates by itself/);
});

test("the name goto is refused wherever the file spells it", () => {
  const spellings = [
    'await page.goto("/jobs");',
    'await page["goto"]("/jobs");',
    'await page[`goto`]("/jobs");',
    'await (page.goto)("/jobs");',
    'await page.goto!("/jobs");',
    'await page?.goto("/jobs");',
    'await page.goto.call(page, "/jobs");',
    "const go = page.goto.bind(page);",
    "const { goto } = page;",
    'const { ["goto"]: go } = page;',
    "let go; ({ goto: go } = page);",
    "let goto; ({ goto } = page);",
    'await Reflect.get(page, "goto").call(page, "/jobs");',
    'type Go = Page["goto"];',
    "const { goto: go } = page;",
  ];
  for (const spelling of spellings) {
    const text = OPENING_SPEC.replace(
      'await openStableTarget(page, "light", target);',
      `await openStableTarget(page, "light", target);\n  ${spelling}`,
    );
    assert.notEqual(text, OPENING_SPEC);
    assert.match(
      axeEntranceRefusals("new.axe.spec.ts", text).join("\n"),
      /navigates by itself/,
      spelling,
    );
  }
});

test("a spec that opens nothing is refused unless it is a named fixture spec", () => {
  const fixture = `
import { test } from "@playwright/test";
test("reads a fixture", async ({ page }) => {
  await page.setContent("<p>fixture</p>");
});
`;
  assert.match(
    axeEntranceRefusals("new.axe.spec.ts", fixture).join("\n"),
    /does not open its face through/,
  );
  assert.deepEqual(axeEntranceRefusals("edge-band.axe.spec.ts", fixture), []);
});

test("an opener of the same name that is not the shared helper's does not count", () => {
  const local = `
import { test } from "@playwright/test";
async function openStableTarget(): Promise<void> {}
test("reads a face", async () => {
  await openStableTarget();
});
`;
  assert.match(
    axeEntranceRefusals("new.axe.spec.ts", local).join("\n"),
    /does not open its face through/,
  );
  const shadowed = OPENING_SPEC.replace(
    'test("reads a face", async ({ page }) => {',
    'test("reads a face", async ({ page }) => {\n  const openStableTarget = async (..._rest: unknown[]) => undefined;',
  );
  assert.notEqual(shadowed, OPENING_SPEC);
  assert.match(
    axeEntranceRefusals("new.axe.spec.ts", shadowed).join("\n"),
    /does not open its face through/,
  );
  const aliased = OPENING_SPEC.replace(
    "import { openStableTarget }",
    "import { openStableTarget as open }",
  ).replace("await openStableTarget(", "await open(");
  assert.match(
    axeEntranceRefusals("new.axe.spec.ts", aliased).join("\n"),
    /does not open its face through/,
  );
});

test("a named fixture spec that starts opening a product face is refused", () => {
  assert.match(
    axeEntranceRefusals("box-contents.axe.spec.ts", OPENING_SPEC).join("\n"),
    /take it off FIXTURE_ONLY_AXE_SPECS/,
  );
});
