import { expect, type TestInfo, test } from "@playwright/test";
import { bandWidthTableProblems, collectMediaSwitchWidths } from "../../helpers/reflow-geometry";
import { themeForProject, viewportForProject } from "../../helpers/vrt-inventory";

/**
 * The band-width table's collector runs inside the browser, so the unit tests
 * pin the comparison over its numbers but not which widths it hands back.
 * This spec does, over fixture pages: every spelling of a width condition is
 * resolved by the browser, a condition that is not about width switches
 * nowhere, and the page is left as it was.
 */
const RANGE = { from: 768, to: 1440, height: 900 };
const fixture = (css: string, extra = "") =>
  `<!doctype html><html><head><style>${css}</style>${extra}</head><body><p>fixture</p></body></html>`;

const oneProject = (testInfo: TestInfo) =>
  test.skip(
    themeForProject(testInfo.project.name) === "dark" ||
      viewportForProject(testInfo.project.name) !== "desktop",
    "fixture pages: one project reads them",
  );

test("range, legacy, rem and nested conditions each give their switching width; a hover condition gives none", async ({
  page,
}, testInfo) => {
  oneProject(testInfo);
  await page.setContent(
    fixture(`
      @media (width >= 950px) { p { color: red; } }
      @media (max-width: 1099px) { p { margin: 0; } }
      @media (hover: hover) {
        @media (min-width: 60rem) { p { padding: 0; } }
      }
      @layer base {
        @media (min-width: 950px) { p { border: 0; } }
      }
    `),
  );
  const reading = await page.evaluate(collectMediaSwitchWidths, RANGE);
  expect(reading.widths).toEqual([950, 960, 1100]);
  expect(reading.sheets).toBe(1);
  // Five conditions as written: the two spellings of 950 are two.
  expect(reading.conditions).toBe(5);
  expect(bandWidthTableProblems(reading, [950, 960, 1100], RANGE)).toEqual([]);
  expect(await page.locator("iframe").count()).toBe(0);
});

test("a stylesheet's own media attribute is a condition too, and a second sheet is counted", async ({
  page,
}, testInfo) => {
  oneProject(testInfo);
  await page.setContent(
    fixture(
      "@media (min-width: 800px) { p { color: red; } }",
      `<style media="(min-width: 1200px)">p { margin: 0; }</style>`,
    ),
  );
  const reading = await page.evaluate(collectMediaSwitchWidths, RANGE);
  expect(reading).toEqual({ sheets: 2, conditions: 2, widths: [800, 1200] });
});

test("the ends of the range are reported as read, and conditions outside it are not", async ({
  page,
}, testInfo) => {
  oneProject(testInfo);
  await page.setContent(
    fixture(`
      @media (min-width: 768px) { p { color: red; } }
      @media (min-width: 1440px) { p { margin: 0; } }
      @media (min-width: 640px) { p { padding: 0; } }
      @media (min-width: 1536px) { p { border: 0; } }
    `),
  );
  const reading = await page.evaluate(collectMediaSwitchWidths, RANGE);
  expect(reading.widths).toEqual([768, 1440]);
  expect(bandWidthTableProblems(reading, [], RANGE)).toHaveLength(1);
});

test("a page with no @media reads zero widths, which the comparison refuses", async ({
  page,
}, testInfo) => {
  oneProject(testInfo);
  await page.setContent(fixture("p { color: red; }"));
  const reading = await page.evaluate(collectMediaSwitchWidths, RANGE);
  expect(reading).toEqual({ sheets: 1, conditions: 0, widths: [] });
  expect(bandWidthTableProblems(reading, [], RANGE)).toHaveLength(1);
  expect(await page.locator("iframe").count()).toBe(0);
});

test("a condition nested in a style rule, the way the product's stylesheet writes a variant, is read", async ({
  page,
}, testInfo) => {
  oneProject(testInfo);
  await page.setContent(
    fixture(`
      .rail { display: none; @media (width >= 61.25rem) { display: block; } }
      @layer utilities { .list { @media (width < 980px) { display: flex; } } }
    `),
  );
  const reading = await page.evaluate(collectMediaSwitchWidths, RANGE);
  expect(reading).toEqual({ sheets: 1, conditions: 2, widths: [980] });
});

test("a condition that also asks for a height answers at the height a band stop is read at", async ({
  page,
}, testInfo) => {
  oneProject(testInfo);
  await page.setContent(
    fixture(`
      @media (min-width: 1000px) and (min-height: 600px) { p { color: red; } }
      @media (min-width: 1100px) and (min-height: 901px) { p { margin: 0; } }
    `),
  );
  const reading = await page.evaluate(collectMediaSwitchWidths, RANGE);
  expect(reading.widths).toEqual([1000]);
});

test("the reading leaves the page as it was: no frame, no added node, the same width", async ({
  page,
}, testInfo) => {
  oneProject(testInfo);
  await page.setViewportSize({ width: 1000, height: 700 });
  await page.setContent(fixture("@media (min-width: 900px) { p { color: red; } }"));
  const state = () => ({
    nodes: document.querySelectorAll("*").length,
    frames: window.frames.length,
    scroll: document.documentElement.scrollWidth,
    inner: window.innerWidth,
  });
  const before = await page.evaluate(state);
  await page.evaluate(collectMediaSwitchWidths, RANGE);
  expect(await page.evaluate(state)).toEqual(before);
});
