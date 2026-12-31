import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import AxeBuilder from "@axe-core/playwright";
import { test } from "@playwright/test";
import {
  AXE_IMPACTS,
  compareAxeFindings,
  isAxeViewport,
  parseAxeBaseline,
  type AxeFinding,
  type AxeImpact,
  type AxeViewport,
} from "../../helpers/axe-baseline";
import { openStableTarget } from "../../helpers/axe-stable-target";
import { readControlRows, readsAnchorRow, unevenControlRows } from "../../helpers/control-rows";
import {
  scansViewport,
  themeForProject,
  viewportForProject,
  VRT_STABLE_REALMS,
  VRT_STABLE_SCAN_TARGETS,
  type VrtTheme,
} from "../../helpers/vrt-inventory";

const baselinePath = resolve(dirname(fileURLToPath(import.meta.url)), "baseline.jsonl");
const validScans = new Set(VRT_STABLE_SCAN_TARGETS.map((target) => target.id));
const baseline = parseAxeBaseline(readFileSync(baselinePath, "utf8"), validScans);

function axeFindings(
  scan: string,
  theme: VrtTheme,
  viewport: AxeViewport,
  violations: Awaited<ReturnType<AxeBuilder["analyze"]>>["violations"],
): AxeFinding[] {
  return violations.flatMap((violation) => {
    if (!AXE_IMPACTS.includes(violation.impact as AxeImpact)) {
      throw new Error(`axe rule ${violation.id} returned no supported impact`);
    }
    return violation.nodes.map((node) => ({
      scan,
      theme,
      viewport,
      impact: violation.impact as AxeImpact,
      rule: violation.id,
      target: node.target
        .map((part) => (typeof part === "string" ? part : JSON.stringify(part)))
        .join(" >>> "),
    }));
  });
}

for (const realm of Object.keys(VRT_STABLE_REALMS) as Array<keyof typeof VRT_STABLE_REALMS>) {
  test.describe(realm, () => {
    test.use({ storageState: VRT_STABLE_REALMS[realm].storageState });

    for (const target of VRT_STABLE_SCAN_TARGETS.filter((entry) => entry.realm === realm)) {
      test(`${target.id} has no untracked axe findings`, async ({ page }, testInfo) => {
        const theme = themeForProject(testInfo.project.name);
        const viewport = viewportForProject(testInfo.project.name);
        if (!isAxeViewport(viewport)) {
          // playwright.axe.config.ts filters the projects to AXE_VIEWPORTS;
          // a VRT-only viewport (tablet) reaching here is a config drift.
          throw new Error(`axe never scans at ${viewport}: the ledger has no word for it`);
        }
        test.skip(
          !scansViewport(target, viewport),
          `${target.id} narrows itself away from ${viewport}: the PR fixing its finding there lifts this`,
        );
        await openStableTarget(page, theme, target);
        const results = await new AxeBuilder({ page })
          // WCAG 2.5.8 Target Size (Minimum): axe-core ships the rule
          // disabled, so the `wcag22aa` tag alone never measured a target.
          // Switched on here (D-207), the desktop half of the ruling is
          // judged by axe — 24×24, or the 24px-circle spacing exception —
          // with no baseline row: a finding is a fix, never debt. `options`
          // REPLACES the builder's option object, so it goes first and
          // `withTags` adds `runOnly` on top; the other order silently runs
          // every rule, best-practice ones included (measured: `region`).
          .options({ rules: { "target-size": { enabled: true } } })
          .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
          .analyze();
        const actual = axeFindings(target.id, theme, viewport, results.violations);
        const expected = baseline.filter(
          (finding) =>
            finding.scan === target.id && finding.theme === theme && finding.viewport === viewport,
        );
        const compared = compareAxeFindings(actual, expected);
        if (compared.newFindings.length > 0 || compared.staleFindings.length > 0) {
          throw new Error(
            [
              `${target.id}/${theme}/${viewport}: axe baseline mismatch`,
              `new findings (fix; baseline additions are forbidden): ${JSON.stringify(compared.newFindings)}`,
              `stale findings (remove from baseline): ${JSON.stringify(compared.staleFindings)}`,
            ].join("\n"),
          );
        }
        // The same opened face, read once more: a field and the control
        // beside it in one row are one height (design §8).
        const rows = await page.evaluate(readControlRows);
        const uneven = unevenControlRows(rows, viewport);
        const anchorRead = readsAnchorRow(target.id, viewport, rows);
        if (uneven.length > 0 || !anchorRead) {
          throw new Error(
            [
              `${target.id}/${theme}/${viewport}: a field's row is not one height`,
              `uneven rows (give the button the row's size or the select the row's height; a row that is no field-with-its-button is named in helpers/control-rows.ts): ${JSON.stringify(uneven)}`,
              `the row this face must yield was read: ${anchorRead}`,
            ].join("\n"),
          );
        }
      });
    }
  });
}
