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
  VRT_STABLE_REALMS,
  type VrtStableRealm,
  type VrtStableScanTargetId,
  viewportForProject,
} from "../../helpers/vrt-inventory";
import { vrtProjectUse } from "../../helpers/vrt-projects";

/**
 * The consent card and the permission list that opens over it, on both
 * realms and in the evaluator seat. The stable walks read the card as it
 * loads, the list closed and the switch on; what a person can do to it
 * before deciding is read here, and nothing is saved.
 *
 * - The card of the candidate and of the hiring team fits the screen: at
 *   360×668, 375×667, 390×664 and 393×659 on a phone and at 1366×650, in ja
 *   and en, the page has nothing to scroll to and the link under the two
 *   buttons is in view. Both requests are for every permission, so this is
 *   the tallest card a person meets.
 *   It is measured in Arial's widths, which are close to a phone's own Latin
 *   letters. The CI runner's default, DejaVu Sans, is much wider and
 *   wraps English lines that Arial's widths do not.
 * - The switch decides what the approving button says and what the list
 *   holds: on, the list has the views and the acts; off, the views alone.
 * - With the list open, at the reflow lane's own stops and the phone width
 *   between them (320 / 390 / 640 / 768 / 1440, ja and en, and again under
 *   the WCAG 1.4.12 text-spacing override) the lane's five readings are
 *   empty, with no stop table to add a row to, and the list stays inside the
 *   screen. Without the override the two parts stand side by side from 640
 *   up and one under the other below it.
 * - Under touch, at 320 and 390 in both locales, the census collector finds
 *   no target under 44×44 and no crossing, with the list closed and open.
 *
 * Only `desktop-light` runs it — a box does not change with the theme, and
 * the widths are the spec's own.
 */
const FACES: readonly {
  target: VrtStableScanTargetId;
  realm: VrtStableRealm;
  testIdPrefix: string;
  /** The face whose card is held to the screen's height. */
  fits: boolean;
}[] = [
  {
    target: "candidate-oauth-consent",
    realm: "candidate",
    testIdPrefix: "oauth-consent",
    fits: true,
  },
  {
    target: "staff-org-oauth-consent",
    realm: "staff",
    testIdPrefix: "org-oauth-consent",
    fits: true,
  },
  // The evaluator seat's form of the staff screen: one more sentence, and
  // the seat's own lines.
  {
    target: "evaluator-org-oauth-consent",
    realm: "evaluator",
    testIdPrefix: "org-oauth-consent",
    fits: false,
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
/** From here up the list's two parts stand side by side. */
const TWO_COLUMNS_FROM_PX = 640;
/** Sub-pixel slack for a box read against another box. */
const EDGE_SLACK_PX = 0.5;

/**
 * The screens the card is held to without scrolling: four phones as a
 * browser leaves them under its own bars, and a short laptop window.
 */
const FIT_VIEWPORTS = [
  { width: 360, height: 668, touch: true },
  { width: 375, height: 667, touch: true },
  { width: 390, height: 664, touch: true },
  { width: 393, height: 659, touch: true },
  { width: 1366, height: 650, touch: false },
] as const;

interface Box {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/**
 * `phone` is a phone's browser: touch, and a scroll bar that lies over the
 * page. `touch` alone keeps the desktop's bar, whose reserved gutter
 * (`scrollbar-gutter: stable` in `app.css`) takes its width from every line,
 * so a screen's height is read on a phone and never there.
 */
async function newFaceContext(
  browser: Browser,
  realm: VrtStableRealm,
  device: "desktop" | "touch" | "phone",
) {
  return browser.newContext({
    ...vrtProjectUse({ viewport: device === "desktop" ? "desktop" : "mobile", theme: "light" }),
    ...(device === "desktop" ? {} : { hasTouch: true, isMobile: device === "phone" }),
    storageState: VRT_STABLE_REALMS[realm].storageState,
    baseURL: `http://localhost:${E2E_PORT}`,
    locale: "ja-JP",
    timezoneId: "Asia/Tokyo",
  });
}

async function openFace(
  page: Page,
  face: (typeof FACES)[number],
  locale: (typeof LOCALES)[number],
): Promise<void> {
  if (locale === "en") await pinLocale(page.context(), `http://localhost:${E2E_PORT}`, "en");
  await openStableTarget(page, "light", stableScanTarget(face.target));
  await expect(page.locator("html")).toHaveAttribute("lang", locale);
}

const boxOf = (page: Page, testId: string): Promise<Box> =>
  page.getByTestId(testId).evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return { top: rect.top, right: rect.right, bottom: rect.bottom, left: rect.left };
  });

/** Which of the approving button's two labels is drawn: the one for the views and acts, or for the views alone. */
async function approvingLabel(page: Page, testIdPrefix: string): Promise<"full" | "read"> {
  const labels = page.getByTestId(`${testIdPrefix}-approve`).locator("span > span");
  await expect(labels).toHaveCount(2);
  const [full, read] = [await labels.nth(0).isVisible(), await labels.nth(1).isVisible()];
  expect(full, "exactly one label is drawn").not.toBe(read);
  return full ? "full" : "read";
}

/** Open the list over the card and hold which parts it has. */
async function openList(
  page: Page,
  testIdPrefix: string,
  parts: readonly ("views" | "acts")[],
): Promise<void> {
  await page.getByTestId(`${testIdPrefix}-scopes-toggle`).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  for (const part of ["views", "acts"] as const) {
    await expect(page.getByTestId(`${testIdPrefix}-scopes-${part}`)).toHaveCount(
      parts.includes(part) ? 1 : 0,
    );
  }
  // The card stays under the list: the decision is not replaced by it.
  await expect(page.getByTestId(`${testIdPrefix}-approve`)).toBeAttached();
}

/** Close the list; the focus goes back to the link that opened it. */
async function closeList(page: Page, testIdPrefix: string): Promise<void> {
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByTestId(`${testIdPrefix}-scopes-toggle`)).toBeFocused();
}

/** Latin letters as wide as Arial's: Liberation Sans and Arimo share its metrics. */
const PHONE_LATIN = 'Arial, "Liberation Sans", Arimo';
const LATIN_SAMPLE = "Reply, schedule interviews and withdraw";
/** The sample's width in Arial at 100px. */
const LATIN_SAMPLE_WIDTH_PX = 1793;

/** Draw Latin letters in Arial's widths and prove that the font was found. */
async function drawPhoneLatin(page: Page): Promise<void> {
  const width = await page.evaluate(
    ([latin, sample]) => {
      const root = document.documentElement;
      const stack = getComputedStyle(root).getPropertyValue("--font-sans");
      root.style.setProperty("--font-sans", `${latin}, ${stack}`);
      const probe = document.createElement("span");
      probe.style.cssText =
        "position:absolute;white-space:nowrap;font-size:100px;font-weight:400;letter-spacing:0";
      probe.textContent = sample;
      document.body.append(probe);
      const measured = probe.getBoundingClientRect().width;
      probe.remove();
      return measured;
    },
    [PHONE_LATIN, LATIN_SAMPLE] as const,
  );
  expect(
    Math.abs(width - LATIN_SAMPLE_WIDTH_PX),
    `no font with Arial's widths: the sample is ${width}px wide, not ${LATIN_SAMPLE_WIDTH_PX}px`,
  ).toBeLessThanOrEqual(LATIN_SAMPLE_WIDTH_PX * 0.01);
}

async function readFit(browser: Browser, face: (typeof FACES)[number]): Promise<void> {
  for (const touch of [true, false]) {
    const context = await newFaceContext(browser, face.realm, touch ? "phone" : "desktop");
    const page = await context.newPage();
    try {
      for (const locale of LOCALES) {
        await openFace(page, face, locale);
        expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(touch);
        await drawPhoneLatin(page);
        for (const size of FIT_VIEWPORTS.filter((entry) => entry.touch === touch)) {
          await page.setViewportSize({ width: size.width, height: size.height });
          await page.evaluate(() => document.fonts.ready.then(() => undefined));
          const at = `${face.target} ${locale} ${size.width}×${size.height}`;
          const read = await page.evaluate(() => ({
            scrollHeight: (document.scrollingElement ?? document.documentElement).scrollHeight,
            viewport: window.innerHeight,
            width: document.body.getBoundingClientRect().width,
          }));
          // A phone gives the page its whole width; a reserved gutter would wrap lines no phone wraps.
          if (touch) expect(read.width, `${at}: the page has the whole width`).toBe(size.width);
          expect
            .soft(read.scrollHeight, `${at}: the page is no taller than the screen`)
            .toBeLessThanOrEqual(read.viewport + EDGE_SLACK_PX);
          const link = await boxOf(page, `${face.testIdPrefix}-scopes-toggle`);
          expect
            .soft(link.bottom, `${at}: the link under the buttons is in view`)
            .toBeLessThanOrEqual(read.viewport + EDGE_SLACK_PX);
        }
      }
    } finally {
      await context.close();
    }
  }
}

async function readList(browser: Browser, face: (typeof FACES)[number]): Promise<void> {
  const context = await newFaceContext(browser, face.realm, "desktop");
  const page = await context.newPage();
  const prefix = face.testIdPrefix;
  try {
    for (const locale of LOCALES) {
      await openFace(page, face, locale);
      const actSwitch = page.getByTestId(`${prefix}-act`);

      // The switch starts on; off, the button says so and the list loses the acts.
      await expect(actSwitch).toBeChecked();
      expect(await approvingLabel(page, prefix)).toBe("full");
      await actSwitch.focus();
      await page.keyboard.press("Space");
      await expect(actSwitch).not.toBeChecked();
      expect(await approvingLabel(page, prefix)).toBe("read");
      await openList(page, prefix, ["views"]);
      await closeList(page, prefix);
      await actSwitch.focus();
      await page.keyboard.press("Space");
      await expect(actSwitch).toBeChecked();
      expect(await approvingLabel(page, prefix)).toBe("full");

      await openList(page, prefix, ["views", "acts"]);
      for (const spacing of ["plain", "wide"] as const) {
        if (spacing === "wide") await page.addStyleTag({ content: TEXT_SPACING_CSS });
        for (const size of STOPS) {
          await page.setViewportSize(size);
          await page.evaluate(() => document.fonts.ready.then(() => undefined));
          const at = `${face.target} ${locale} ${size.width}px${spacing === "wide" ? " +spacing" : ""}`;
          await expect(page.getByRole("dialog"), `${at}: the list is still open`).toBeVisible();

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

          // The list stays inside the screen, and its own words inside it.
          const list = await page.getByRole("dialog").evaluate((element) => {
            const rect = element.getBoundingClientRect();
            return {
              top: rect.top,
              right: rect.right,
              bottom: rect.bottom,
              left: rect.left,
              scrollWidth: element.scrollWidth,
              clientWidth: element.clientWidth,
            };
          });
          expect
            .soft(list.left, `${at}: the list starts inside the screen`)
            .toBeGreaterThanOrEqual(0);
          expect
            .soft(list.right, `${at}: the list ends inside the screen`)
            .toBeLessThanOrEqual(size.width + EDGE_SLACK_PX);
          expect.soft(list.top, `${at}: the list's top is in view`).toBeGreaterThanOrEqual(0);
          expect
            .soft(list.bottom, `${at}: the list's bottom is in view`)
            .toBeLessThanOrEqual(size.height + EDGE_SLACK_PX);
          expect
            .soft(list.scrollWidth, `${at}: the list scrolls no way sideways`)
            .toBeLessThanOrEqual(list.clientWidth);

          if (spacing === "wide") continue;
          const views = await boxOf(page, `${prefix}-scopes-views`);
          const acts = await boxOf(page, `${prefix}-scopes-acts`);
          if (size.width >= TWO_COLUMNS_FROM_PX) {
            expect
              .soft(Math.abs(views.top - acts.top), `${at}: the two parts start on one line`)
              .toBeLessThanOrEqual(EDGE_SLACK_PX);
            expect
              .soft(acts.left, `${at}: the acts stand to the right of the views`)
              .toBeGreaterThanOrEqual(views.right - EDGE_SLACK_PX);
          } else {
            expect
              .soft(acts.top, `${at}: the acts stand under the views`)
              .toBeGreaterThanOrEqual(views.bottom - EDGE_SLACK_PX);
            expect
              .soft(Math.abs(views.left - acts.left), `${at}: the two parts share their left edge`)
              .toBeLessThanOrEqual(EDGE_SLACK_PX);
          }
        }
      }
    }
  } finally {
    await context.close();
  }
}

async function readTouch(browser: Browser, face: (typeof FACES)[number]): Promise<void> {
  const context = await newFaceContext(browser, face.realm, "touch");
  const page = await context.newPage();
  try {
    for (const locale of LOCALES) {
      await openFace(page, face, locale);
      expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
      for (const listed of [false, true]) {
        if (listed) await openList(page, face.testIdPrefix, ["views", "acts"]);
        for (const width of TOUCH_WIDTHS) {
          await page.setViewportSize({ width, height: 844 });
          await page.evaluate(() => document.fonts.ready.then(() => undefined));
          const at = `${face.target} ${locale} ${width}px touch${listed ? ", list open" : ""}`;
          const targets = await page.evaluate(collectPressableTargets, {
            pressable: PRESSABLE_TARGET_SELECTOR,
            exemptions: COARSE_TARGET_EXEMPTIONS.map((row) => row.selector),
            repaired: REPAIRED_TARGET_SELECTORS.join(", "),
            crossingHolds: [],
            bandTolerance: EDGE_BAND_TOLERANCE_PX,
          });
          // What a finger presses on this face is among what the collector read.
          for (const testId of listed
            ? ["dialog-close"]
            : [
                `${face.testIdPrefix}-act`,
                `${face.testIdPrefix}-deny`,
                `${face.testIdPrefix}-approve`,
                `${face.testIdPrefix}-scopes-toggle`,
              ]) {
            expect(
              targets.some((target) => target.label.includes(testId)),
              `${at}: the collector read ${testId}`,
            ).toBe(true);
          }
          expect
            .soft(
              undersizedTargets(targets, COARSE_TARGET_MIN_PX),
              `${at}: hit boxes under ${COARSE_TARGET_MIN_PX}px`,
            )
            .toEqual([]);
          expect.soft(overlappingTargets(targets), `${at}: hit boxes that cross`).toEqual([]);
        }
        if (listed) await closeList(page, face.testIdPrefix);
      }
    }
  } finally {
    await context.close();
  }
}

for (const face of FACES) {
  test(`${face.target} fits the screen, follows its switch, and keeps its permission list inside 320–1440 in ja/en with 44×44 touch targets`, async ({
    browser,
  }, testInfo) => {
    test.skip(
      themeForProject(testInfo.project.name) !== "light" ||
        viewportForProject(testInfo.project.name) !== "desktop",
      "Only desktop-light measures these theme-independent boxes because the context sets its own width",
    );
    test.setTimeout(180_000);
    if (face.fits) await readFit(browser, face);
    await readList(browser, face);
    await readTouch(browser, face);
  });
}
