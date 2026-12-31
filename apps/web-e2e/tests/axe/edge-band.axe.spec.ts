import { expect, test } from "@playwright/test";
import { collectReflowGeometry, overlappingVisibleTargets } from "../../helpers/reflow-geometry";
import {
  collectPressableTargets,
  EDGE_BAND_TOLERANCE_PX,
  overlappingTargets,
  PRESSABLE_TARGET_SELECTOR,
  REPAIRED_TARGET_SELECTORS,
} from "../../helpers/target-size";
import { themeForProject, viewportForProject } from "../../helpers/vrt-inventory";

/**
 * The edge-band rule (`EDGE_BAND_TOLERANCE_PX`) runs inside the browser, so
 * the unit tests can pin its spelling but not what it decides. This spec does:
 * fixture pages read by BOTH collectors at 320 wide — the width where the
 * root's stable scrollbar gutter leaves a scrollport (`offsetWidth` 305)
 * narrower than the viewport (`clientWidth` 320), so a band is full-width
 * against the scrollport. Each page draws exactly two targets whose boxes
 * cross, and the rule decides whether the pair is compared.
 *
 * What reddens a page when it is changed in both collectors alike: dropping
 * `fixed`, `sticky` or the whole position clause; the pointer clause; the
 * left-edge or the right-edge clause; the top or the bottom attachment; the
 * overhang's top or bottom side, or sending an overhanging target to the flow;
 * and a tolerance of 0 or of 2 and more (a band half a pixel off the edge is a
 * band, a box 2px clear of the top or the bottom edge is not). Not pinned
 * here: a band that starts LEFT of the scrollport, a box wider than the
 * scrollport by more than the tolerance (both are the overflow readings'
 * reds), and that two bands get two numbers.
 */
const PAGE_HEAD = `<!doctype html><html><head><style>
  html { scrollbar-gutter: stable; }
  body { margin: 0; font: 14px sans-serif; }
  button { display: inline-block; box-sizing: border-box; width: 120px; height: 44px; }
</style></head><body>`;
const FLOW_UNDER_BOTTOM = `<div style="height:770px"></div>
  <button data-testid="flow" style="margin-left:150px">flow</button><div style="height:400px"></div>`;
const BAND_BUTTON = `<button data-testid="band" style="margin-left:180px">band</button>`;
const bottomBand = (style: string, inner = BAND_BUTTON) =>
  `${FLOW_UNDER_BOTTOM}<div style="bottom:0;background:#fff;padding:8px 0;${style}">${inner}</div>`;
// A box on the top edge with a flow button pulled up under it.
const topBox = (style: string) =>
  `<div style="top:0;width:100%;height:60px;background:#fff;${style}"><button data-testid="band">band</button></div>
   <button data-testid="flow" style="position:relative;top:-30px;left:60px">flow</button><div style="height:2000px"></div>`;

const CASES: readonly { name: string; body: string; compared: boolean }[] = [
  {
    name: "a full-width sticky band on the bottom edge is its own layer",
    body: bottomBand("position:sticky;width:100%"),
    compared: false,
  },
  {
    name: "a full-width fixed band on the bottom edge is its own layer, gutter and all",
    body: bottomBand("position:fixed;left:0;right:0"),
    compared: false,
  },
  {
    // The shape of the unmeasured residue too: at scroll position 0 nothing brings this flow button clear.
    name: "a full-width sticky band on the top edge is its own layer",
    body: topBox("position:sticky"),
    compared: false,
  },
  {
    name: "a full-width box on the top edge that is neither fixed nor sticky stays in the flow",
    body: topBox("position:relative"),
    compared: true,
  },
  {
    name: "a sticky box that starts away from the left edge stays in the flow",
    body: bottomBand(
      "position:sticky;width:70%;margin-left:30%",
      `<button data-testid="band">band</button>`,
    ),
    compared: true,
  },
  {
    name: "a sticky box that stops short of the right edge stays in the flow",
    body: bottomBand(
      "position:sticky;width:70%",
      `<button data-testid="band" style="margin-left:100px">band</button>`,
    ),
    compared: true,
  },
  {
    name: "a full-width fixed box half a pixel off the bottom edge is still a band",
    body: bottomBand("position:fixed;left:0;right:0;bottom:0.5px"),
    compared: false,
  },
  {
    name: "a full-width fixed box that floats 2px clear of the bottom edge stays in the flow",
    body: bottomBand("position:fixed;left:0;right:0;bottom:2px"),
    compared: true,
  },
  {
    name: "a full-width fixed box that floats 2px clear of the top edge stays in the flow",
    body: `<div style="position:fixed;top:2px;left:0;right:0;height:60px;background:#fff"><button data-testid="band">band</button></div>
      <button data-testid="flow" style="position:relative;top:10px;left:60px">flow</button><div style="height:2000px"></div>`,
    compared: true,
  },
  {
    name: "a click-through full-width frame is no band: what shows through it is still pressed",
    body: `<div style="height:700px"></div><button data-testid="flow" style="margin-left:90px">flow</button>
      <div style="position:fixed;left:0;right:0;bottom:0;height:120px;pointer-events:none">
        <button data-testid="band" style="pointer-events:auto;margin:10px 0 0 120px">pill</button></div>`,
    compared: true,
  },
  {
    name: "a target hanging below its top band is compared with the flow under it",
    body: `<header style="position:sticky;top:0;background:#fff;height:56px"><div style="position:relative">
        <button data-testid="band" style="position:absolute;top:60px;left:0">item</button></div></header>
      <div style="height:10px"></div><button data-testid="flow">flow</button><div style="height:2000px"></div>`,
    compared: true,
  },
  {
    name: "a target rising above its bottom band is compared with the flow under it",
    body: bottomBand(
      "position:sticky;width:100%;height:44px",
      `<div style="position:relative"><button data-testid="band" style="position:absolute;top:-16px;left:180px">item</button></div>`,
    ),
    compared: true,
  },
  {
    name: "a target hanging below its band is still compared with the band's own targets",
    body: `<header style="position:sticky;top:0;background:#fff;height:56px"><div style="position:relative">
        <button data-testid="inside" style="position:absolute;top:6px;left:0">inside</button>
        <button data-testid="band" style="position:absolute;top:30px;left:60px">item</button></div></header>
      <div style="height:2000px"></div>`,
    compared: true,
  },
  {
    name: "a toggle inside a band reads its label's layer",
    body: bottomBand(
      "position:sticky;width:100%",
      `<label data-testid="band" style="display:inline-block;width:120px;height:44px;margin-left:180px"><input type="checkbox"></label>`,
    ),
    compared: false,
  },
];

const INPUT = {
  pressable: PRESSABLE_TARGET_SELECTOR,
  exemptions: [],
  repaired: REPAIRED_TARGET_SELECTORS.join(", "),
  bandTolerance: EDGE_BAND_TOLERANCE_PX,
};

for (const { name, body, compared } of CASES) {
  test(`edge band: ${name}`, async ({ page }, testInfo) => {
    test.skip(
      themeForProject(testInfo.project.name) === "dark" ||
        viewportForProject(testInfo.project.name) !== "desktop",
      "fixture pages: one project reads them",
    );
    await page.setViewportSize({ width: 320, height: 800 });
    await page.setContent(`${PAGE_HEAD}${body}</body></html>`);
    const census = await page.evaluate(collectPressableTargets, INPUT);
    const reflow = await page.evaluate(collectReflowGeometry, INPUT);
    expect(census, "the fixture draws exactly its two targets").toHaveLength(2);
    expect(reflow.targets).toHaveLength(2);
    // The pair really crosses: with every target put back in the flow, both readings report it.
    const flat = <T extends { layer?: number | "every" | null }>(targets: readonly T[]) =>
      targets.map((target) => ({ ...target, layer: null }));
    expect(overlappingTargets(flat(census))).toHaveLength(1);
    expect(overlappingVisibleTargets(flat(reflow.targets))).toHaveLength(1);
    expect(overlappingTargets(census), "census").toHaveLength(compared ? 1 : 0);
    expect(overlappingVisibleTargets(reflow.targets), "reflow").toHaveLength(compared ? 1 : 0);
  });
}
