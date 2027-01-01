import { type Browser, expect, type Page, test } from "@playwright/test";
import { openStableTarget } from "../../helpers/axe-stable-target";
import { E2E_PORT } from "../../helpers/db";
import { pinLocale } from "../../helpers/entrance-catalog";
import {
  collectBoxContents,
  collectReflowGeometry,
  contentWiderThanBox,
  elementsPastRightEdge,
  fineUndersizedTargets,
  overlappingVisibleTargets,
  pageOverflowPx,
  REFLOW_VIEWPORTS,
  TEXT_SPACING_CSS,
} from "../../helpers/reflow-geometry";
import {
  COARSE_TARGET_EXEMPTIONS,
  COARSE_TARGET_MIN_PX,
  collectPressableTargets,
  EDGE_BAND_TOLERANCE_PX,
  FINE_TARGET_EXEMPTIONS,
  FINE_TARGET_MIN_PX,
  overlappingTargets,
  PRESSABLE_TARGET_SELECTOR,
  REPAIRED_TARGET_SELECTORS,
  undersizedTargets,
} from "../../helpers/target-size";
import {
  stableScanTarget,
  themeForProject,
  viewportForProject,
  VRT_STABLE_REALMS,
  type VrtStableRealm,
  type VrtStableScanTargetId,
} from "../../helpers/vrt-inventory";
import { vrtProjectUse } from "../../helpers/vrt-projects";

/**
 * The consent screen with its permission list opened, on both realms. The
 * stable walks read the screen as it loads — the list closed — so the rows a
 * person opens before deciding are read here instead: “View all permissions” and
 * every group under it are pressed open, and nothing is saved.
 *
 * At the reflow lane's own stops and the phone width between them (320 / 390 /
 * 640 / 768 / 1440, ja and en, and again under the WCAG 1.4.12 text-spacing
 * override) the lane's five readings are
 * empty, with no stop table to add a row to, and on every group row the
 * name's drawn lines meet neither the tag nor the chevron — reading 5 says
 * "wider than its box", never "under its neighbour". Without the override,
 * from 640 up, a row's tag sits on the name's row to its right; at 320 in
 * English the notifications row's tag sits under its name. Under touch, at
 * 320 and 390 in both locales, the census collector finds no target under
 * 44×44 and no crossing.
 *
 * Only `desktop-light` runs it — a box does not change with the theme, and
 * the widths are the spec's own.
 */
const FACES: readonly {
  target: VrtStableScanTargetId;
  realm: VrtStableRealm;
  testIdPrefix: string;
  /** A group of this face whose English tag does not fit beside its name at 320. */
  narrowGroupId?: string;
}[] = [
  {
    target: "candidate-oauth-consent",
    realm: "candidate",
    testIdPrefix: "oauth-consent",
    narrowGroupId: "notifications",
  },
  {
    target: "staff-org-oauth-consent",
    realm: "staff",
    testIdPrefix: "org-oauth-consent",
    narrowGroupId: "notifications",
  },
  // The evaluator seat's form of the staff screen: one group, and no row
  // this spec holds to the narrow shape by name.
  {
    target: "evaluator-org-oauth-consent",
    realm: "evaluator",
    testIdPrefix: "org-oauth-consent",
  },
];

const LOCALES = ["ja", "en"] as const;
const TOUCH_WIDTHS = [320, 390] as const;
/** The reflow lane's stops, and the phone width between its first two. */
const STOPS = [
  REFLOW_VIEWPORTS[0],
  { width: 390, height: 800 },
  ...REFLOW_VIEWPORTS.slice(1),
] as const;
/** From here up the row keeps today's one-line shape in ja and en. */
const WIDE_FROM_PX = 640;
/** Sub-pixel slack for a box read against another box. */
const EDGE_SLACK_PX = 0.5;

interface Box {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

interface GroupRow {
  id: string;
  expanded: boolean;
  /** One box per drawn line of the name's text. */
  nameLines: Box[];
  tag: Box | null;
  chevron: Box;
}

function readGroupRows(page: Page, testIdPrefix: string): Promise<GroupRow[]> {
  return page.evaluate((prefix) => {
    const box = (rect: DOMRect) => ({
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
      left: rect.left,
    });
    const marker = `${prefix}-group-`;
    const rows = [...document.querySelectorAll<HTMLElement>(`[data-testid^="${marker}"]`)].filter(
      (row) => row.getClientRects().length > 0,
    );
    return rows.map((row) => {
      const id = (row.dataset.testid ?? "").slice(marker.length);
      // The row's words, in reading order: the name, then the tag when the
      // group has one. The icon is decoration and the chevron is a picture.
      const words = [...row.querySelectorAll<HTMLElement>("span")].filter(
        (element) =>
          element.closest('[aria-hidden="true"]') === null &&
          [...element.childNodes].some(
            (node) => node.nodeType === Node.TEXT_NODE && (node.textContent ?? "").trim() !== "",
          ),
      );
      const [name, tag, ...rest] = words;
      const chevron = row.querySelector(":scope > svg");
      if (name === undefined || rest.length > 0 || chevron === null) {
        throw new Error(`group row ${id}: expected a name, at most one tag, and a chevron`);
      }
      const range = document.createRange();
      range.selectNodeContents(name);
      const nameLines = [...range.getClientRects()].filter((rect) => rect.width > 0).map(box);
      if (nameLines.length === 0) throw new Error(`group row ${id}: the name is not drawn`);
      return {
        id,
        expanded: row.getAttribute("aria-expanded") === "true",
        nameLines,
        tag: tag === undefined ? null : box(tag.getBoundingClientRect()),
        chevron: box(chevron.getBoundingClientRect()),
      };
    });
  }, testIdPrefix);
}

const meets = (a: Box, b: Box): boolean =>
  a.left < b.right - EDGE_SLACK_PX &&
  b.left < a.right - EDGE_SLACK_PX &&
  a.top < b.bottom - EDGE_SLACK_PX &&
  b.top < a.bottom - EDGE_SLACK_PX;

const sharesRow = (a: Box, b: Box): boolean =>
  a.top < b.bottom - EDGE_SLACK_PX && b.top < a.bottom - EDGE_SLACK_PX;

function union(boxes: readonly Box[]): Box {
  return {
    top: Math.min(...boxes.map((entry) => entry.top)),
    right: Math.max(...boxes.map((entry) => entry.right)),
    bottom: Math.max(...boxes.map((entry) => entry.bottom)),
    left: Math.min(...boxes.map((entry) => entry.left)),
  };
}

/** Press the list and every group open, and hold that the opened shape is what stands. */
async function openEveryGroup(page: Page, testIdPrefix: string, at: string): Promise<number> {
  await page.getByTestId(`${testIdPrefix}-scopes-toggle`).click();
  const groups = page.locator(`[data-testid^="${testIdPrefix}-group-"]`);
  const drawn = await groups.count();
  expect(drawn, `${at}: groups drawn`).toBeGreaterThan(0);
  for (let index = 0; index < drawn; index += 1) await groups.nth(index).click();
  const rows = await readGroupRows(page, testIdPrefix);
  expect(rows.length, `${at}: group rows in view`).toBe(drawn);
  expect(rows.filter((row) => row.expanded).length, `${at}: groups opened`).toBe(drawn);
  return drawn;
}

async function newFaceContext(browser: Browser, realm: VrtStableRealm, touch: boolean) {
  return browser.newContext({
    ...vrtProjectUse({ viewport: touch ? "mobile" : "desktop", theme: "light" }),
    ...(touch ? { hasTouch: true } : {}),
    storageState: VRT_STABLE_REALMS[realm].storageState,
    baseURL: `http://localhost:${E2E_PORT}`,
    locale: "ja-JP",
    timezoneId: "Asia/Tokyo",
  });
}

async function readReflowStops(browser: Browser, face: (typeof FACES)[number]): Promise<void> {
  const context = await newFaceContext(browser, face.realm, false);
  const page = await context.newPage();
  try {
    for (const locale of LOCALES) {
      if (locale === "en") {
        await pinLocale(context, `http://localhost:${E2E_PORT}`, "en");
      }
      await openStableTarget(page, "light", stableScanTarget(face.target));
      await expect(page.locator("html")).toHaveAttribute("lang", locale);
      const radios = page.getByRole("radio");
      await expect(radios.first()).toBeChecked();
      await radios.first().press("ArrowDown");
      await expect(radios.last()).toBeChecked();
      await expect(
        page.locator('[data-testid*="oauth-scope-"][data-testid$="_write"]'),
      ).toHaveCount(0);
      await radios.last().press("ArrowUp");
      await expect(radios.first()).toBeChecked();
      const drawn = await openEveryGroup(page, face.testIdPrefix, `${face.target} ${locale}`);
      for (const spacing of ["plain", "wide"] as const) {
        if (spacing === "wide") await page.addStyleTag({ content: TEXT_SPACING_CSS });
        for (const size of STOPS) {
          await page.setViewportSize(size);
          await page.evaluate(() => document.fonts.ready.then(() => undefined));
          const at = `${face.target} ${locale} ${size.width}px${spacing === "wide" ? " +spacing" : ""}`;

          // The reflow lane's five readings, judged with no stop table.
          const geometry = await page.evaluate(collectReflowGeometry, {
            pressable: PRESSABLE_TARGET_SELECTOR,
            exemptions: FINE_TARGET_EXEMPTIONS.map((row) => row.selector),
            repaired: REPAIRED_TARGET_SELECTORS.join(", "),
            bandTolerance: EDGE_BAND_TOLERANCE_PX,
          });
          const contents = await page.evaluate(collectBoxContents, ["body"]);
          expect
            .soft(pageOverflowPx(geometry.page), `${at}: page overflow px`)
            .toBeLessThanOrEqual(1);
          expect
            .soft(
              elementsPastRightEdge(geometry.edge, geometry.page),
              `${at}: visible elements past the right edge`,
            )
            .toEqual([]);
          expect
            .soft(
              fineUndersizedTargets(geometry.targets, FINE_TARGET_MIN_PX),
              `${at}: fine targets under ${FINE_TARGET_MIN_PX}px without the spacing exception`,
            )
            .toEqual([]);
          expect
            .soft(
              overlappingVisibleTargets(geometry.targets),
              `${at}: visible hit boxes that cross`,
            )
            .toEqual([]);
          expect
            .soft(contentWiderThanBox(contents.wider), `${at}: content wider than its box`)
            .toEqual([]);

          const rows = await readGroupRows(page, face.testIdPrefix);
          expect(rows.filter((row) => row.expanded).length, `${at}: every group still open`).toBe(
            drawn,
          );
          for (const row of rows) {
            expect
              .soft(
                row.tag !== null && row.nameLines.some((line) => meets(line, row.tag as Box)),
                `${at}: ${row.id}: the name meets its tag`,
              )
              .toBe(false);
            expect
              .soft(
                row.nameLines.some((line) => meets(line, row.chevron)),
                `${at}: ${row.id}: the name meets the chevron`,
              )
              .toBe(false);
            if (row.tag === null || spacing === "wide") continue;
            const name = union(row.nameLines);
            if (size.width >= WIDE_FROM_PX) {
              expect
                .soft(sharesRow(name, row.tag), `${at}: ${row.id}: the tag shares the name's row`)
                .toBe(true);
              expect
                .soft(row.tag.left, `${at}: ${row.id}: the tag is to the right of the name`)
                .toBeGreaterThanOrEqual(name.right - EDGE_SLACK_PX);
            }
            if (size.width === 320 && locale === "en" && row.id === face.narrowGroupId) {
              expect
                .soft(row.tag.top, `${at}: ${row.id}: the tag sits under the name`)
                .toBeGreaterThanOrEqual(name.bottom - EDGE_SLACK_PX);
            }
          }
          if (
            face.narrowGroupId !== undefined &&
            size.width === 320 &&
            locale === "en" &&
            spacing === "plain"
          ) {
            expect(
              rows.some((row) => row.id === face.narrowGroupId && row.tag !== null),
              `${at}: the ${face.narrowGroupId} row with its tag is drawn`,
            ).toBe(true);
          }
        }
      }
    }
  } finally {
    await context.close();
  }
}

async function readTouch(browser: Browser, face: (typeof FACES)[number]): Promise<void> {
  const context = await newFaceContext(browser, face.realm, true);
  const page = await context.newPage();
  try {
    for (const locale of LOCALES) {
      if (locale === "en") {
        await pinLocale(context, `http://localhost:${E2E_PORT}`, "en");
      }
      await openStableTarget(page, "light", stableScanTarget(face.target));
      await expect(page.locator("html")).toHaveAttribute("lang", locale);
      expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
      const drawn = await openEveryGroup(page, face.testIdPrefix, `${face.target} ${locale} touch`);
      for (const width of TOUCH_WIDTHS) {
        await page.setViewportSize({ width, height: 844 });
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        const at = `${face.target} ${locale} ${width}px touch`;
        const targets = await page.evaluate(collectPressableTargets, {
          pressable: PRESSABLE_TARGET_SELECTOR,
          exemptions: COARSE_TARGET_EXEMPTIONS.map((row) => row.selector),
          repaired: REPAIRED_TARGET_SELECTORS.join(", "),
          crossingHolds: [],
          bandTolerance: EDGE_BAND_TOLERANCE_PX,
        });
        const rows = await readGroupRows(page, face.testIdPrefix);
        expect(rows.filter((row) => row.expanded).length, `${at}: every group still open`).toBe(
          drawn,
        );
        for (const row of rows) {
          expect
            .soft(
              row.tag !== null && row.nameLines.some((line) => meets(line, row.tag as Box)),
              `${at}: ${row.id}: the name meets its tag`,
            )
            .toBe(false);
          expect
            .soft(
              row.nameLines.some((line) => meets(line, row.chevron)),
              `${at}: ${row.id}: the name meets the chevron`,
            )
            .toBe(false);
        }
        // Every opened row is among what the collector read.
        expect(
          rows.filter(
            (row) =>
              !targets.some((target) =>
                target.label.includes(`${face.testIdPrefix}-group-${row.id}`),
              ),
          ),
          `${at}: group rows the collector did not read`,
        ).toEqual([]);
        expect
          .soft(
            undersizedTargets(targets, COARSE_TARGET_MIN_PX),
            `${at}: hit boxes under ${COARSE_TARGET_MIN_PX}px`,
          )
          .toEqual([]);
        expect.soft(overlappingTargets(targets), `${at}: hit boxes that cross`).toEqual([]);
      }
    }
  } finally {
    await context.close();
  }
}

for (const face of FACES) {
  test(`${face.target} keeps names and badges separate with permissions expanded and 44×44 touch targets at 320–1440 in ja/en with wider letter spacing`, async ({
    browser,
  }, testInfo) => {
    test.skip(
      themeForProject(testInfo.project.name) !== "light" ||
        viewportForProject(testInfo.project.name) !== "desktop",
      "Only desktop-light measures these theme-independent boxes because the context sets its own width",
    );
    test.setTimeout(120_000);
    await readReflowStops(browser, face);
    await readTouch(browser, face);
  });
}
