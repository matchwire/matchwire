import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { VRT_FONT_CONTRACT } from "../../helpers/vrt-font-contract.ts";

const caseCount = Number(process.env.MW_VRT_FONT_PROBE_CASES);
const outputDir = process.env.MW_VRT_FONT_PROBE_OUTPUT;
if (!Number.isInteger(caseCount) || caseCount < 2 || !outputDir) {
  throw new Error("VRT font probe requires launcher-provided cases >= 2 and an output directory");
}
mkdirSync(outputDir, { recursive: true });

test.describe.configure({ mode: "parallel" });

for (let caseIndex = 0; caseIndex < caseCount; caseIndex += 1) {
  test(`CJK platform font and pixels are deterministic slot=${caseIndex}`, async ({
    page,
  }, testInfo) => {
    await page.setContent(`<style>
      html, body { margin: 0; background: white; }
      #main-content {
        display: inline-block;
        color: #1a1a2e;
        font-family: ${VRT_FONT_CONTRACT.productStack};
        font-size: 32px;
        line-height: 1.7;
        font-feature-settings: "palt";
      }
    </style><div id="main-content">採用候補者（理由）</div>`);
    await page.evaluate(() => document.fonts.ready);

    const cdp = await page.context().newCDPSession(page);
    await cdp.send("DOM.enable");
    await cdp.send("CSS.enable");
    const { root } = await cdp.send("DOM.getDocument");
    const { nodeId } = await cdp.send("DOM.querySelector", {
      nodeId: root.nodeId,
      selector: "#main-content",
    });
    const { fonts } = await cdp.send("CSS.getPlatformFontsForNode", { nodeId });
    const families = [
      ...new Set(
        fonts.filter(({ glyphCount }) => glyphCount > 0).map(({ familyName }) => familyName),
      ),
    ].sort();
    expect(families).toEqual([VRT_FONT_CONTRACT.platformFamily]);

    const png = await page.locator("#main-content").screenshot({
      animations: "disabled",
      caret: "hide",
    });
    const sha256 = createHash("sha256").update(png).digest("hex");
    writeFileSync(join(outputDir, `slot-${caseIndex}.png`), png);
    writeFileSync(
      join(outputDir, `slot-${caseIndex}.json`),
      `${JSON.stringify({ caseIndex, parallelIndex: testInfo.parallelIndex, families, sha256 })}\n`,
    );
  });
}
