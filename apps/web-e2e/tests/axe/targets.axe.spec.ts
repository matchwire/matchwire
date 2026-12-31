import { expect, test } from "@playwright/test";
import { openStableTarget } from "../../helpers/axe-stable-target";
import { E2E_PORT } from "../../helpers/db";
import { pinLocale } from "../../helpers/entrance-catalog";
import {
  collectBoxContents,
  contentWiderThanBox,
  TEXT_SPACING_CSS,
} from "../../helpers/reflow-geometry";
import {
  COARSE_CROSSING_HOLDS,
  COARSE_TARGET_EXEMPTIONS,
  COARSE_TARGET_MIN_PX,
  CONTENT_WIDTH_SELECTOR,
  collectContentWidths,
  collectPressableTargets,
  crossingHoldsOnFace,
  EDGE_BAND_TOLERANCE_PX,
  fineBoxMismatches,
  NARROW_COARSE_STOP,
  narrowerThanOwnContent,
  overlappingTargets,
  PRESSABLE_TARGET_SELECTOR,
  REPAIRED_TARGET_SELECTORS,
  reExemptedTargets,
  SPACED_COARSE_STOP,
  staleCrossingHolds,
  staleExemptionsOnFace,
  undersizedTargets,
  WIDE_COARSE_STOP,
} from "../../helpers/target-size";
import {
  scansViewport,
  stableScanTarget,
  themeForProject,
  viewportForProject,
  VRT_STABLE_REALMS,
  VRT_STABLE_SCAN_TARGETS,
  type VrtStableRealm,
} from "../../helpers/vrt-inventory";
import { vrtProjectUse } from "../../helpers/vrt-projects";

/**
 * The coarse-pointer census (D-207): on the mobile projects every pressable
 * target of every stable face — the same inventory the rule scan walks,
 * company side and candidate side — is measured under `hasTouch` — the
 * VRT mobile project itself stays fine-pointer so the baselines never move —
 * and must reach 44×44 CSS px unless the shrink-only exemption table names
 * its kind; the hit boxes of one layer must not cross each other (D-064; an
 * edge band and the content under it are two layers) unless the
 * shrink-only hold table names one side of the pair on that face; and every
 * exemption row and every hold must still match something on its declared face. The
 * same context then opens the face a second time, in English at 320 wide
 * (D-296): the shared Button face keeps its width by its own content, not by a
 * CSS floor, so the stop where a label is longest and the row narrowest reads
 * that no target is under 44×44, none crosses another, no content is wider
 * than its box, and no element wearing `.coarse-hit-height` is narrower than
 * its own content. Without opening the face again, the same page is then
 * read at two more stops: English at 1024 wide, the first width that draws
 * the wide navigation — no target under 44×44, none crossing another — and
 * English at 768 wide under the WCAG 1.4.12 text spacing, where a target
 * whose 44 came from its line height would lose it — no target under 44×44.
 * The three English stops
 * have no hold table: a red there is repaired. On the
 * desktop projects the same walk checks the other half of the ruling: a
 * wordless outer target fits its face exactly. Dark projects are skipped —
 * a hit box does not change with the theme — and the record says so.
 */
const EXEMPTION_SELECTORS = COARSE_TARGET_EXEMPTIONS.map((row) => row.selector);
const REPAIRED_SELECTOR = REPAIRED_TARGET_SELECTORS.join(", ");

for (const realm of Object.keys(VRT_STABLE_REALMS) as VrtStableRealm[]) {
  test.describe(realm, () => {
    for (const target of VRT_STABLE_SCAN_TARGETS.filter((entry) => entry.realm === realm)) {
      test(`${target.id} uses a 44×44 coarse pointer target and matches the visible bounds for fine pointers`, async ({
        browser,
      }, testInfo) => {
        const theme = themeForProject(testInfo.project.name);
        const viewport = viewportForProject(testInfo.project.name);
        test.skip(
          theme === "dark",
          "Only light projects measure hit areas because theme has no effect",
        );
        test.skip(
          !scansViewport(target, viewport),
          `${target.id} narrows itself away from ${viewport}: the PR fixing its finding there lifts this`,
        );
        const coarse = viewport === "mobile";
        // Two openings on the coarse walk, one on the fine one.
        if (coarse) test.setTimeout(60_000);
        const context = await browser.newContext({
          ...vrtProjectUse({ viewport, theme }),
          hasTouch: coarse,
          storageState: VRT_STABLE_REALMS[realm].storageState,
          baseURL: `http://localhost:${E2E_PORT}`,
          locale: "ja-JP",
          timezoneId: "Asia/Tokyo",
        });
        const page = await context.newPage();
        // Held only where the finger is measured: the desktop walk reads no crossing.
        const faceHolds = coarse ? crossingHoldsOnFace(target.id, COARSE_CROSSING_HOLDS) : [];
        try {
          await openStableTarget(page, theme, target);
          expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(coarse);
          const targets = await page.evaluate(collectPressableTargets, {
            pressable: PRESSABLE_TARGET_SELECTOR,
            exemptions: EXEMPTION_SELECTORS,
            repaired: REPAIRED_SELECTOR,
            crossingHolds: faceHolds.map((row) => row.selector),
            bandTolerance: EDGE_BAND_TOLERANCE_PX,
          });
          await testInfo.attach(`${target.id}-${viewport}-targets.json`, {
            body: JSON.stringify(targets, null, 2),
            contentType: "application/json",
          });
          expect(targets.length, `${target.id}: no pressable target found`).toBeGreaterThan(0);
          if (coarse) {
            expect
              .soft(
                undersizedTargets(targets, COARSE_TARGET_MIN_PX),
                "coarse: hit boxes under 44px (not exempt)",
              )
              .toEqual([]);
            expect
              .soft(overlappingTargets(targets), "coarse: hit boxes that cross each other")
              .toEqual([]);
            expect
              .soft(
                reExemptedTargets(targets, COARSE_TARGET_EXEMPTIONS),
                "coarse: exempt targets that are repaired kinds",
              )
              .toEqual([]);
            expect
              .soft(
                staleExemptionsOnFace(target.id, targets, COARSE_TARGET_EXEMPTIONS),
                "coarse: stale exemption rows on this face",
              )
              .toEqual([]);
            expect
              .soft(
                staleCrossingHolds(targets, faceHolds),
                "coarse: stale crossing holds on this face",
              )
              .toEqual([]);
            // The second stop: the same face, English, 320 wide.
            const at = `${target.id} ${NARROW_COARSE_STOP.locale} ${NARROW_COARSE_STOP.viewport.width}px`;
            await pinLocale(context, `http://localhost:${E2E_PORT}`, NARROW_COARSE_STOP.locale);
            await openStableTarget(page, theme, target);
            await expect(page.locator("html")).toHaveAttribute("lang", NARROW_COARSE_STOP.locale);
            await page.setViewportSize(NARROW_COARSE_STOP.viewport);
            await page.evaluate(() => document.fonts.ready.then(() => undefined));
            const narrowTargets = await page.evaluate(collectPressableTargets, {
              pressable: PRESSABLE_TARGET_SELECTOR,
              exemptions: EXEMPTION_SELECTORS,
              repaired: REPAIRED_SELECTOR,
              crossingHolds: [],
              bandTolerance: EDGE_BAND_TOLERANCE_PX,
            });
            const contentWidths = await page.evaluate(collectContentWidths, CONTENT_WIDTH_SELECTOR);
            const contents = await page.evaluate(collectBoxContents, ["body"]);
            await testInfo.attach(`${target.id}-narrow-coarse.json`, {
              body: JSON.stringify({ targets: narrowTargets, contentWidths, contents }, null, 2),
              contentType: "application/json",
            });
            expect(narrowTargets.length, `${at}: no pressable target found`).toBeGreaterThan(0);
            expect
              .soft(
                undersizedTargets(narrowTargets, COARSE_TARGET_MIN_PX),
                `${at}: hit boxes under 44px`,
              )
              .toEqual([]);
            expect
              .soft(overlappingTargets(narrowTargets), `${at}: hit boxes that cross each other`)
              .toEqual([]);
            expect
              .soft(contentWiderThanBox(contents.wider), `${at}: content wider than its box`)
              .toEqual([]);
            expect
              .soft(
                narrowerThanOwnContent(contentWidths),
                `${at}: content-width elements narrower than their own content`,
              )
              .toEqual([]);
            // The third and fourth stops: the same page, resized — never reopened.
            const readAt = async (stop: { viewport: { width: number; height: number } }) => {
              await page.setViewportSize(stop.viewport);
              await page.evaluate(() => document.fonts.ready.then(() => undefined));
              return page.evaluate(collectPressableTargets, {
                pressable: PRESSABLE_TARGET_SELECTOR,
                // No table at these stops: a row added for the first stop excuses nothing here.
                exemptions: [],
                repaired: REPAIRED_SELECTOR,
                crossingHolds: [],
                bandTolerance: EDGE_BAND_TOLERANCE_PX,
              });
            };
            const wideAt = `${target.id} ${WIDE_COARSE_STOP.locale} ${WIDE_COARSE_STOP.viewport.width}px`;
            const wideTargets = await readAt(WIDE_COARSE_STOP);
            expect(wideTargets.length, `${wideAt}: no pressable target found`).toBeGreaterThan(0);
            expect
              .soft(
                undersizedTargets(wideTargets, COARSE_TARGET_MIN_PX),
                `${wideAt}: hit boxes under 44px`,
              )
              .toEqual([]);
            expect
              .soft(overlappingTargets(wideTargets), `${wideAt}: hit boxes that cross each other`)
              .toEqual([]);
            const spacedAt = `${target.id} ${SPACED_COARSE_STOP.locale} ${SPACED_COARSE_STOP.viewport.width}px text spacing`;
            await page.addStyleTag({ content: TEXT_SPACING_CSS });
            const spacedTargets = await readAt(SPACED_COARSE_STOP);
            await testInfo.attach(`${target.id}-wide-and-spaced-coarse.json`, {
              body: JSON.stringify({ wide: wideTargets, spaced: spacedTargets }, null, 2),
              contentType: "application/json",
            });
            expect(spacedTargets.length, `${spacedAt}: no pressable target found`).toBeGreaterThan(
              0,
            );
            expect
              .soft(
                undersizedTargets(spacedTargets, COARSE_TARGET_MIN_PX),
                `${spacedAt}: hit boxes under 44px`,
              )
              .toEqual([]);
          } else {
            expect(
              fineBoxMismatches(targets),
              "fine: outer target box differs from its face",
            ).toEqual([]);
          }
        } finally {
          await context.close();
        }
      });
    }
  });
}

/**
 * The consent face's two buttons share their row by `flex-1` (D-291): a row
 * that cannot hold both at their own content's width wraps, deny above
 * approve. Under a coarse pointer that holds only while the Button face has
 * no CSS width floor of its own (D-296). At 240 wide the row is 143 here and
 * the two buttons ask for 176 plus the gap between them — a margin wide enough
 * that the verdict does not ride on the font.
 */
const CONSENT_STACK_VIEWPORT = { width: 240, height: 800 } as const;
const STACK_TOLERANCE_PX = 0.5;

test("stacks the two consent buttons on a 240px English touch screen", async ({
  browser,
}, testInfo) => {
  const theme = themeForProject(testInfo.project.name);
  const viewport = viewportForProject(testInfo.project.name);
  test.skip(theme === "dark" || viewport !== "mobile", "Only mobile-light measures this");
  const target = stableScanTarget("candidate-oauth-consent");
  const context = await browser.newContext({
    ...vrtProjectUse({ viewport, theme }),
    hasTouch: true,
    storageState: VRT_STABLE_REALMS[target.realm].storageState,
    baseURL: `http://localhost:${E2E_PORT}`,
    locale: "ja-JP",
    timezoneId: "Asia/Tokyo",
  });
  const page = await context.newPage();
  try {
    await pinLocale(context, `http://localhost:${E2E_PORT}`, "en");
    await openStableTarget(page, theme, target);
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
    await page.setViewportSize(CONSENT_STACK_VIEWPORT);
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const read = (testId: string) =>
      page.getByTestId(testId).evaluate((element) => {
        const box = element.getBoundingClientRect();
        const row = (element.parentElement as HTMLElement).getBoundingClientRect();
        return {
          top: box.top,
          bottom: box.bottom,
          width: box.width,
          height: box.height,
          rowWidth: row.width,
          scrollWidth: element.scrollWidth,
          clientWidth: element.clientWidth,
        };
      });
    const deny = await read("oauth-consent-deny");
    const approve = await read("oauth-consent-approve");
    await testInfo.attach("consent-stack.json", {
      body: JSON.stringify({ deny, approve }, null, 2),
      contentType: "application/json",
    });
    expect(approve.top, "approve sits below deny").toBeGreaterThanOrEqual(
      deny.bottom - STACK_TOLERANCE_PX,
    );
    for (const [name, button] of [
      ["deny", deny],
      ["approve", approve],
    ] as const) {
      expect(Math.abs(button.width - button.rowWidth), `${name} fills the row`).toBeLessThanOrEqual(
        STACK_TOLERANCE_PX,
      );
      expect(button.scrollWidth, `${name} keeps its label inside`).toBeLessThanOrEqual(
        button.clientWidth,
      );
      expect(button.height, `${name} keeps the 44 height`).toBeGreaterThanOrEqual(
        COARSE_TARGET_MIN_PX,
      );
    }
  } finally {
    await context.close();
  }
});

/**
 * The wide navigation under touch (D-300): each link of its two rows is an
 * outer target of 44×44 around a pill that keeps the density it has under a
 * mouse, and the lower band gives its own padding to those boxes. The census
 * stop at 1024 reads that nothing is under 44; a zero there cannot say that
 * the wide form was the one on screen, or that the pill itself did not grow —
 * this reading says both.
 *
 * The same opening reads the row's yielding order (D-303): the upper row's
 * links stand on one line and the right cluster stays inside the row; then,
 * with the name in the pill swapped for a long one and the count for "99+" on
 * the same page, the links still stand on one line because the name gave way —
 * the pill under the cap a long name otherwise fills, still a 44 box with its
 * avatar and chevron, the job switcher's word on one line. A census zero cannot say any
 * of this: a wrapped row keeps its 44 boxes and overflows nothing.
 */
const WIDE_NAV_FACE = "staff-org-home";
const WIDE_NAV_LONG_NAME = "Christopher Montgomery-Anderson";
/** The user-menu pill's cap (`max-w-56`). */
const PILL_CAP_PX = 224;
/** One line of the header's `text-meta` type; a folded word is two. */
const ONE_LINE_MAX_HEIGHT_PX = 30;
const NAV_PILL_MAX_HEIGHT_PX = 34;
const SUBNAV_PILL_MAX_HEIGHT_PX = 28;
const SUBNAV_BAND_MAX_HEIGHT_PX = 46;

test("keeps both navigation rows at 44×44 touch targets without enlarging pills and shortens names to fit the first row at 1024px in English", async ({
  browser,
}, testInfo) => {
  const theme = themeForProject(testInfo.project.name);
  const viewport = viewportForProject(testInfo.project.name);
  test.skip(theme === "dark" || viewport !== "mobile", "Only mobile-light measures this");
  const target = stableScanTarget(WIDE_NAV_FACE);
  const context = await browser.newContext({
    ...vrtProjectUse({ viewport, theme }),
    hasTouch: true,
    storageState: VRT_STABLE_REALMS[target.realm].storageState,
    baseURL: `http://localhost:${E2E_PORT}`,
    locale: "ja-JP",
    timezoneId: "Asia/Tokyo",
  });
  const page = await context.newPage();
  try {
    await pinLocale(context, `http://localhost:${E2E_PORT}`, WIDE_COARSE_STOP.locale);
    await openStableTarget(page, theme, target);
    await expect(page.locator("html")).toHaveAttribute("lang", WIDE_COARSE_STOP.locale);
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
    await page.setViewportSize(WIDE_COARSE_STOP.viewport);
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    await expect(page.getByTestId("shell-nav")).toBeVisible();
    await expect(page.getByTestId("shell-subnav")).toBeVisible();
    const read = (testId: string) =>
      page.getByTestId(testId).evaluate((root) => {
        const box = (element: Element) => {
          const rect = element.getBoundingClientRect();
          return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
        };
        return {
          band: box(root),
          links: [...root.querySelectorAll("a[href]")].map((link) => ({
            label: (link.textContent ?? "").trim(),
            target: box(link),
            pills: [...link.querySelectorAll(":scope > span")].map(box),
          })),
        };
      });
    const nav = await read("shell-nav");
    const subnav = await read("shell-subnav");
    await testInfo.attach("wide-nav.json", {
      body: JSON.stringify({ nav, subnav }, null, 2),
      contentType: "application/json",
    });
    for (const [name, row, pillMax] of [
      ["shell-nav", nav, NAV_PILL_MAX_HEIGHT_PX],
      ["shell-subnav", subnav, SUBNAV_PILL_MAX_HEIGHT_PX],
    ] as const) {
      expect(row.links.length, `${name}: links`).toBeGreaterThan(0);
      for (const link of row.links) {
        const at = `${name} ${link.label}`;
        expect(link.target.width, `${at}: target width`).toBeGreaterThanOrEqual(
          COARSE_TARGET_MIN_PX,
        );
        expect(link.target.height, `${at}: target height`).toBeGreaterThanOrEqual(
          COARSE_TARGET_MIN_PX,
        );
        expect(link.pills, `${at}: one pill`).toHaveLength(1);
        expect(link.pills[0]?.height, `${at}: pill height`).toBeGreaterThan(0);
        expect(link.pills[0]?.height, `${at}: pill height`).toBeLessThanOrEqual(pillMax);
      }
    }
    expect(subnav.band.height, "the lower band").toBeLessThanOrEqual(SUBNAV_BAND_MAX_HEIGHT_PX);
    const boxes = [...nav.links, ...subnav.links];
    const crossings: string[] = [];
    for (const [index, one] of boxes.entries()) {
      for (const other of boxes.slice(index + 1)) {
        const overlapX =
          Math.min(one.target.x + one.target.width, other.target.x + other.target.width) -
          Math.max(one.target.x, other.target.x);
        const overlapY =
          Math.min(one.target.y + one.target.height, other.target.y + other.target.height) -
          Math.max(one.target.y, other.target.y);
        if (overlapX > STACK_TOLERANCE_PX && overlapY > STACK_TOLERANCE_PX) {
          crossings.push(`${one.label} × ${other.label}`);
        }
      }
    }
    expect(crossings, "link boxes that cross each other").toEqual([]);

    const readRow = () =>
      page.getByTestId("shell-header").evaluate((header) => {
        const row = header.firstElementChild;
        const trigger = header.querySelector('[data-testid="shell-context-trigger"]');
        const cluster = trigger?.parentElement ?? null;
        const name = trigger?.querySelector(".truncate") ?? null;
        const word = header.querySelector('[data-testid="job-switcher-trigger"] span');
        if (row === null || trigger === null || cluster === null || name === null) return null;
        const links = [...header.querySelectorAll('[data-testid="shell-nav"] a[href]')];
        const rowRect = row.getBoundingClientRect();
        return {
          linkTops: [...new Set(links.map((link) => Math.round(link.getBoundingClientRect().top)))],
          rowInnerRight: rowRect.right - Number.parseFloat(getComputedStyle(row).paddingRight),
          clusterRight: cluster.getBoundingClientRect().right,
          pillWidth: trigger.getBoundingClientRect().width,
          pillParts: [...trigger.children].map((part) => part.getBoundingClientRect().width),
          nameWidth: name.getBoundingClientRect().width,
          nameTextWidth: name.scrollWidth,
          wordHeight: word?.getBoundingClientRect().height ?? null,
        };
      });
    const seeded = await readRow();
    await page.getByTestId("shell-header").evaluate((header, longName) => {
      const name = header.querySelector('[data-testid="shell-context-trigger"] .truncate');
      const count = header.querySelector(
        '[data-testid="shell-badge-decisions"] [aria-hidden="true"]',
      );
      if (name === null || count === null) throw new Error("the name or the count is not drawn");
      name.textContent = longName;
      count.textContent = "99+";
    }, WIDE_NAV_LONG_NAME);
    const crowded = await readRow();
    await testInfo.attach("wide-row.json", {
      body: JSON.stringify({ seeded, crowded }, null, 2),
      contentType: "application/json",
    });
    for (const [name, row] of [
      ["seeded name", seeded],
      ["long name and 99+", crowded],
    ] as const) {
      if (row === null) throw new Error(`${name}: the header row is not drawn`);
      expect(row.linkTops, `${name}: the upper row's links on one line`).toHaveLength(1);
      expect(row.clusterRight, `${name}: the right cluster inside the row`).toBeLessThanOrEqual(
        row.rowInnerRight + STACK_TOLERANCE_PX,
      );
    }
    if (crowded === null) throw new Error("the header row is not drawn");
    // Avatar, name, chevron: the two ends keep their own width.
    expect(crowded.pillParts, "the pill's three parts").toHaveLength(3);
    expect(crowded.pillParts[0], "the avatar").toBeGreaterThanOrEqual(24);
    expect(crowded.pillParts[2], "the chevron").toBeGreaterThanOrEqual(14);
    // A long name is cut at the pill's cap on any row; under the cap is the yield.
    expect(
      crowded.nameTextWidth + (crowded.pillParts[0] ?? 0) + (crowded.pillParts[2] ?? 0),
      "the long name alone would fill the pill to its cap",
    ).toBeGreaterThan(PILL_CAP_PX);
    expect(crowded.pillWidth, "the pill gave way below its cap").toBeLessThan(PILL_CAP_PX);
    expect(crowded.pillWidth, "the pill under touch").toBeGreaterThanOrEqual(COARSE_TARGET_MIN_PX);
    expect(crowded.wordHeight, "the job switcher's word on one line").not.toBeNull();
    expect(crowded.wordHeight ?? 0).toBeGreaterThan(0);
    expect(crowded.wordHeight ?? 0).toBeLessThanOrEqual(ONE_LINE_MAX_HEIGHT_PX);
  } finally {
    await context.close();
  }
});
