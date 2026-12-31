import assert from "node:assert/strict";
import { test } from "node:test";
import {
  changedBand,
  groupScreens,
  main,
  PAD,
  parseBaselineName,
  PLACEHOLDER,
  renderMarkdown,
} from "./pr-screens.mjs";

/** A picture of one-pixel-wide rows, each row one byte value repeated. */
function picture(rows, width = 1) {
  const data = Buffer.alloc(rows.length * width * 4);
  for (const [y, value] of rows.entries()) data.fill(value, y * width * 4, (y + 1) * width * 4);
  return { data, width, height: rows.length };
}

const rows = (count, value) => Array.from({ length: count }, () => value);

test("a baseline name gives its screen, viewport and theme", () => {
  assert.deepEqual(parseBaselineName("a/b/page-jobs-list-desktop-light-linux.png"), {
    screen: "page-jobs-list",
    viewport: "desktop",
    theme: "light",
  });
  assert.equal(parseBaselineName("page-jobs-list-desktop-light-darwin.png"), null);
});

test("screens keep light pictures only, desktop before mobile", () => {
  const screens = groupScreens([
    { status: "M", path: "x/page-b-mobile-light-linux.png" },
    { status: "M", path: "x/page-b-desktop-dark-linux.png" },
    { status: "M", path: "x/page-b-desktop-light-linux.png" },
    { status: "A", path: "x/page-a-desktop-light-linux.png" },
    { status: "D", path: "x/page-c-desktop-light-linux.png" },
    { status: "M", path: "x/page-d-desktop-dark-linux.png" },
  ]);
  assert.deepEqual(
    screens.map(({ screen, shots }) => [
      screen,
      shots.map((s) => `${s.viewport}:${s.before}:${s.after}`),
    ]),
    [
      ["page-a", ["desktop:false:true"]],
      ["page-b", ["desktop:true:true", "mobile:true:true"]],
      ["page-c", ["desktop:true:false"]],
    ],
  );
});

test("the band is the changed rows with padding, clamped to the picture", () => {
  const before = picture([...rows(100, 1), ...rows(10, 2), ...rows(100, 3)]);
  const after = picture([...rows(100, 1), ...rows(10, 9), ...rows(100, 3)]);
  const band = { top: 100 - PAD, height: 10 + 2 * PAD };
  assert.deepEqual(changedBand(before, after), { before: band, after: band });
  const edge = changedBand(picture([2, 1, 1]), picture([9, 1, 1]));
  assert.deepEqual(edge, { before: { top: 0, height: 3 }, after: { top: 0, height: 3 } });
});

test("rows inserted in the middle move the bottom of the after band only", () => {
  const before = picture([...rows(100, 1), ...rows(100, 3)]);
  const after = picture([...rows(100, 1), ...rows(20, 7), ...rows(100, 3)]);
  assert.deepEqual(changedBand(before, after), {
    before: { top: 100 - PAD, height: 2 * PAD },
    after: { top: 100 - PAD, height: 20 + 2 * PAD },
  });
});

test("equal pictures and pictures of two widths have no band", () => {
  assert.equal(changedBand(picture([1, 2]), picture([1, 2])), null);
  assert.equal(changedBand(picture([1, 2]), picture([1, 3], 2)), null);
});

test("the body stacks desktop, sets mobile side by side and names the rest", () => {
  const body = renderMarkdown(
    [
      {
        screen: "page-a",
        shots: [
          { viewport: "desktop", beforeUrl: "u1", afterUrl: "u2" },
          { viewport: "mobile", beforeUrl: "u3", afterUrl: "u4" },
        ],
      },
      { screen: "page-b", shots: [{ viewport: "mobile", afterUrl: "u5" }] },
    ],
    ["page-z"],
  );
  assert.equal(
    body,
    [
      "## page-a",
      PLACEHOLDER,
      "**Desktop, before**\n\n![before](u1)\n\n**Desktop, after**\n\n![after](u2)",
      "| Mobile, before | Mobile, after |\n| --- | --- |\n| ![before](u3) | ![after](u4) |",
      "## page-b",
      PLACEHOLDER,
      "**Mobile, after**\n\n![after](u5)",
      "Also changed: page-z.",
      "",
    ]
      .join("\n\n")
      .replace(/\n\n$/, "\n"),
  );
});

test("a wrong call exits 2 before touching git", async () => {
  assert.equal(await main(["post"]), 2);
  assert.equal(await main(["prepare", "--base"]), 2);
});
