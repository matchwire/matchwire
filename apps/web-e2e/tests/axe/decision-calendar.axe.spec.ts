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
} from "../../helpers/vrt-inventory";
import { vrtProjectUse } from "../../helpers/vrt-projects";
import { VRT_SCHEDULE_CANDIDACY_ID } from "../../helpers/vrt-seed";

/**
 * The decision calendar's panel, which no address opens: the schedule card's
 * “Open” on the company's decisions is pressed, and nothing is saved. The
 * stable walks read the decisions as they load — the panel closed.
 *
 * At the reflow lane's own stops and the phone width between them (320 / 390 /
 * 640 / 768 / 1440, ja and en, and again under the WCAG 1.4.12 text-spacing
 * override) the lane's five readings are empty, with no stop table to add a
 * row to, and two things no lane reading says are read by name. The hour
 * ruler: every label's drawn text starts inside the scroll region — a label
 * wider than its column leaves to the left, where the region cuts it and
 * neither "past the right edge" nor "wider than its box" sees it — and the
 * weekday row and the time grid keep one ruler width and the same day
 * columns. The slot block: every line of its times is whole — inside the
 * block's border, or cut away entirely, never cut part-way — and a drawn line
 * keeps inside the border across too; the block cuts what leaves it, and a
 * cutting box is not read by "wider than its box". A slot of an hour or more
 * draws every line. At 320px the times stack on two lines without a
 * separator. From 390px the separator has a box. At 390px each range fits
 * on one line or wraps just after the separator, even when the slot hides
 * a line. At normal spacing the range fits on one line from 640px.
 * The half-hour slot shows one line starting with the start time. It shows
 * both times from 768px even with wider spacing. The quarter-hour slot
 * shows no lines.
 * Under touch, at 320 and 390 in both locales, the census collector finds no
 * target under 44×44 and no crossing.
 *
 * Only `desktop-light` runs it — a box does not change with the theme, and
 * the widths are the spec's own.
 */
const TARGET = "staff-decisions";
const REALM = "staff";

const LOCALES = ["ja", "en"] as const;
const TOUCH_WIDTHS = [320, 390] as const;
/** The reflow lane's stops, and the phone width between its first two. */
const STOPS = [
  REFLOW_VIEWPORTS[0],
  { width: 390, height: 800 },
  ...REFLOW_VIEWPORTS.slice(1),
] as const;
/** The panel draws three days at every width. */
const PANEL_DAYS = 3;
/** At this width the slot block is narrower than the width it stacks its times under. */
const STACKED_AT_PX = 320;
/** From here up the block has room for “12:00” plus the separator on a line, override or not. */
const SEPARATOR_FROM_PX = 390;
/** From here up, without the override, the times are today's one line. */
const ONE_LINE_FROM_PX = 640;
/** From here up the half-hour slot's one line holds both times, override or not. */
const BOTH_TIMES_FROM_PX = 768;
/** Sub-pixel slack for a box read against another box. */
const EDGE_SLACK_PX = 0.5;
/** The seed's two short slots, in minutes: one line's worth of block, and less than a line's. */
const ONE_LINE_SLOT_MIN = 30;
const NO_LINE_SLOT_MIN = 15;
/** From this length a block holds both lines of folded times. */
const EVERY_LINE_FROM_MIN = 60;

interface Box {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

interface Line extends Box {
  /** The characters on the line, in document order. */
  text: string;
}

interface SlotBlock {
  id: string;
  /** The block's box inside its border: what it does not cut. */
  inside: Box;
  /** What the times can be seen through: the inside, cut again down the page by every box around them that cuts. */
  seen: Box;
  /** One box per line of the visible times, drawn or cut away. */
  lines: Line[];
  /** The separator between the two times has a box. */
  separatorDrawn: boolean;
  /** The times as the document holds them. */
  text: string;
}

interface CalendarReading {
  dayColumns: number;
  /** The left edge the scroll region cuts at. */
  regionLeft: number;
  /** The drawn text of each hour label. */
  rulerLabels: Box[];
  headRulerWidth: number;
  gridRulerWidth: number;
  headDayLefts: number[];
  gridDayLefts: number[];
  slots: SlotBlock[];
}

function readCalendar(page: Page, separator: string): Promise<CalendarReading> {
  return page.evaluate((separator) => {
    const box = (rect: DOMRect) => ({
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
      left: rect.left,
    });
    const drawnText = (element: Node) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return [...range.getClientRects()].filter((rect) => rect.width > 0 && rect.height > 0);
    };
    const panel = document.querySelector<HTMLElement>('[data-testid="decision-calendar-panel"]');
    const region = panel?.querySelector<HTMLElement>('[data-testid="availability-scroll-region"]');
    const heads = panel?.querySelector<HTMLElement>('[data-testid="availability-day-heads"]');
    const grid = region?.firstElementChild;
    if (!panel || !region || !heads || !grid) throw new Error("the calendar is not drawn");
    const [headRuler, ...headDays] = [...heads.children];
    const [gridRuler, ...gridRest] = [...grid.children];
    const gridDays = gridRest.filter((child) => child.hasAttribute("data-col-index"));
    if (headRuler === undefined || gridRuler === undefined) {
      throw new Error("the calendar has no ruler column");
    }
    const rulerLabels = [...gridRuler.children]
      .filter((child) => getComputedStyle(child).visibility !== "hidden")
      .flatMap((label) => drawnText(label).map(box));
    const marker = "availability-block-slot-";
    const slots = [...panel.querySelectorAll<HTMLElement>(`[data-testid^="${marker}"]`)].map(
      (block) => {
        const rect = block.getBoundingClientRect();
        const visible = block.querySelector<HTMLElement>(':scope > [aria-hidden="true"]');
        if (visible === null) throw new Error("a slot block has no visible times");
        // The separator is drawn when the element holding it has a box, or when it is
        // bare text among the times.
        const separatorElement = [...visible.querySelectorAll("*")].find(
          (part) => part.textContent === separator,
        );
        // Lines, not fragments: one box per row of text, with its characters.
        const lines: {
          top: number;
          right: number;
          bottom: number;
          left: number;
          text: string;
        }[] = [];
        const inside = {
          top: rect.top + block.clientTop,
          left: rect.left + block.clientLeft,
          right: rect.left + block.clientLeft + block.clientWidth,
          bottom: rect.top + block.clientTop + block.clientHeight,
        };
        const seen = { ...inside };
        const texts = document.createTreeWalker(visible, NodeFilter.SHOW_TEXT);
        for (let node = texts.nextNode(); node !== null; node = texts.nextNode()) {
          // A box between the text and the block that cuts down the page
          // narrows what is seen; a line's own box does not say so.
          for (
            let around = node.parentElement;
            around !== null && around !== block;
            around = around.parentElement
          ) {
            if (getComputedStyle(around).overflowY === "visible") continue;
            const cut = around.getBoundingClientRect();
            seen.top = Math.max(seen.top, cut.top);
            seen.bottom = Math.min(seen.bottom, cut.bottom);
          }
          for (const fragment of drawnText(node)) {
            const line = lines.find(
              (entry) => fragment.top < entry.bottom - 1 && entry.top < fragment.bottom - 1,
            );
            if (line === undefined) lines.push({ ...box(fragment), text: node.textContent ?? "" });
            else {
              line.top = Math.min(line.top, fragment.top);
              line.right = Math.max(line.right, fragment.right);
              line.bottom = Math.max(line.bottom, fragment.bottom);
              line.left = Math.min(line.left, fragment.left);
              line.text += node.textContent ?? "";
            }
          }
        }
        lines.sort((a, b) => a.top - b.top);
        return {
          id: (block.dataset.testid ?? "").slice(marker.length),
          inside,
          seen,
          lines,
          separatorDrawn:
            separatorElement === undefined
              ? (visible.textContent ?? "").includes(separator)
              : separatorElement.getClientRects().length > 0,
          text: visible.textContent ?? "",
        };
      },
    );
    return {
      dayColumns: gridDays.length,
      regionLeft: region.getBoundingClientRect().left + region.clientLeft,
      rulerLabels,
      headRulerWidth: headRuler.getBoundingClientRect().width,
      gridRulerWidth: gridRuler.getBoundingClientRect().width,
      headDayLefts: headDays.map((day) => day.getBoundingClientRect().left),
      gridDayLefts: gridDays.map((day) => day.getBoundingClientRect().left),
      slots,
    };
  }, separator);
}

/** Press the schedule card's “Open” and wait for the panel's own read. */
async function openCalendarPanel(page: Page): Promise<void> {
  await page
    .getByTestId(`decision-card-schedule-${VRT_SCHEDULE_CANDIDACY_ID}`)
    .getByTestId("decision-open")
    .click();
  await expect(page.getByTestId("decision-calendar-body")).toHaveAttribute("aria-busy", "false");
  await expect(
    page.getByTestId("decision-calendar-panel").locator('[data-testid^="availability-highlight-"]'),
  ).toHaveCount(1);
}

async function newPanelContext(browser: Browser, touch: boolean) {
  return browser.newContext({
    ...vrtProjectUse({ viewport: touch ? "mobile" : "desktop", theme: "light" }),
    ...(touch ? { hasTouch: true } : {}),
    storageState: VRT_STABLE_REALMS[REALM].storageState,
    baseURL: `http://localhost:${E2E_PORT}`,
    locale: "ja-JP",
    timezoneId: "Asia/Tokyo",
  });
}

async function readReflowStops(browser: Browser): Promise<void> {
  const context = await newPanelContext(browser, false);
  const page = await context.newPage();
  try {
    for (const locale of LOCALES) {
      if (locale === "en") {
        await pinLocale(context, `http://localhost:${E2E_PORT}`, "en");
      }
      await openStableTarget(page, "light", stableScanTarget(TARGET));
      await expect(page.locator("html")).toHaveAttribute("lang", locale);
      await openCalendarPanel(page);
      for (const spacing of ["plain", "wide"] as const) {
        if (spacing === "wide") await page.addStyleTag({ content: TEXT_SPACING_CSS });
        for (const size of STOPS) {
          await page.setViewportSize(size);
          await page.evaluate(() => document.fonts.ready.then(() => undefined));
          const at = `${TARGET} calendar ${locale} ${size.width}px${spacing === "wide" ? " +spacing" : ""}`;
          await expect(
            page.getByTestId("decision-calendar-panel").locator("[data-col-index]"),
            `${at}: day columns`,
          ).toHaveCount(PANEL_DAYS);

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

          const separator = locale === "en" ? "–" : "〜";
          const calendar = await readCalendar(page, separator);
          expect(calendar.dayColumns, `${at}: day columns read`).toBe(PANEL_DAYS);

          // The ruler: no label starts left of where the region cuts.
          expect(calendar.rulerLabels.length, `${at}: hour labels drawn`).toBeGreaterThan(0);
          expect
            .soft(
              calendar.rulerLabels.filter(
                (label) => label.left < calendar.regionLeft - EDGE_SLACK_PX,
              ),
              `${at}: hour labels cut at the region's left edge`,
            )
            .toEqual([]);
          expect
            .soft(
              Math.abs(calendar.headRulerWidth - calendar.gridRulerWidth),
              `${at}: the weekday row and the time grid differ in ruler width`,
            )
            .toBeLessThanOrEqual(EDGE_SLACK_PX);
          expect(calendar.headDayLefts.length, `${at}: weekday heads`).toBe(PANEL_DAYS);
          calendar.gridDayLefts.forEach((left, index) => {
            expect
              .soft(
                Math.abs(left - (calendar.headDayLefts[index] ?? Number.NaN)),
                `${at}: day ${index + 1}: the head and the column differ in left edge`,
              )
              .toBeLessThanOrEqual(EDGE_SLACK_PX);
          });
          if (spacing === "plain") {
            // The column's floor: without the override the labels do not reach it.
            expect.soft(calendar.gridRulerWidth, `${at}: ruler width`).toBeLessThan(44.5);
          }

          // The slot block: every line of its times is whole — drawn inside
          // its border, or cut away entirely.
          expect(calendar.slots.length, `${at}: slot blocks drawn`).toBeGreaterThan(0);
          const lengths: number[] = [];
          for (const slot of calendar.slots) {
            expect(slot.lines.length, `${at}: slot ${slot.id}: lines of times`).toBeGreaterThan(0);
            const times = /^(\d{2}):(\d{2})[–〜](\d{2}):(\d{2})$/.exec(slot.text);
            expect(times, `${at}: slot ${slot.id}: the times in the document`).not.toBeNull();
            const [startHour, startMinute, endHour, endMinute] = (times ?? []).slice(1).map(Number);
            const minutes =
              ((endHour ?? 0) - (startHour ?? 0)) * 60 + (endMinute ?? 0) - (startMinute ?? 0);
            lengths.push(minutes);
            const [start, end] = slot.text.split(separator);
            expect(end).toBeDefined();
            const drawn = slot.lines.filter(
              (line) =>
                line.top >= slot.seen.top - EDGE_SLACK_PX &&
                line.bottom <= slot.seen.bottom + EDGE_SLACK_PX,
            );
            const cutAway = slot.lines.filter(
              (line) =>
                line.top >= slot.seen.bottom - EDGE_SLACK_PX ||
                line.bottom <= slot.seen.top + EDGE_SLACK_PX,
            );
            expect
              .soft(
                slot.lines.filter((line) => !drawn.includes(line) && !cutAway.includes(line)),
                `${at}: slot ${slot.id} (${minutes}min): lines of times cut part-way`,
              )
              .toEqual([]);
            expect
              .soft(
                drawn.filter(
                  (line) =>
                    line.left < slot.inside.left - EDGE_SLACK_PX ||
                    line.right > slot.inside.right + EDGE_SLACK_PX,
                ),
                `${at}: slot ${slot.id}: drawn lines of times past the block's border`,
              )
              .toEqual([]);
            // The start comes first: whatever is drawn is the top of the times.
            expect
              .soft(drawn, `${at}: slot ${slot.id}: the drawn lines are the first ones`)
              .toEqual(slot.lines.slice(0, drawn.length));
            if (size.width === STACKED_AT_PX) {
              expect.soft(slot.lines.length, `${at}: slot ${slot.id}: lines`).toBe(2);
              expect
                .soft(slot.separatorDrawn, `${at}: slot ${slot.id}: range separator drawn`)
                .toBe(false);
            }
            if (size.width >= SEPARATOR_FROM_PX) {
              expect
                .soft(slot.separatorDrawn, `${at}: slot ${slot.id}: range separator drawn`)
                .toBe(true);
            }
            if (size.width === SEPARATOR_FROM_PX) {
              expect
                .soft(
                  slot.lines.map((line) => line.text),
                  `${at}: slot ${slot.id}: range fits or wraps after the separator`,
                )
                .toEqual(slot.lines.length === 1 ? [slot.text] : [`${start}${separator}`, end]);
            }
            const oneLine = size.width >= ONE_LINE_FROM_PX && spacing === "plain";
            if (oneLine) {
              expect.soft(slot.lines.length, `${at}: slot ${slot.id}: lines`).toBe(1);
            }
            if (minutes >= EVERY_LINE_FROM_MIN) {
              expect
                .soft(drawn.length, `${at}: slot ${slot.id} (${minutes}min): drawn lines`)
                .toBe(slot.lines.length);
            }
            if (minutes === ONE_LINE_SLOT_MIN) {
              expect
                .soft(
                  drawn.map((line) => line.text),
                  `${at}: slot ${slot.id} (${minutes}min): the one drawn line`,
                )
                .toEqual([
                  slot.lines.length === 1 || size.width >= BOTH_TIMES_FROM_PX
                    ? `${start}${separator}${end}`
                    : slot.lines[0]?.text,
                ]);
              expect
                .soft(
                  drawn[0]?.text.startsWith(start ?? "-"),
                  `${at}: slot ${slot.id} (${minutes}min): the drawn line starts with the start time`,
                )
                .toBe(true);
            }
            if (minutes === NO_LINE_SLOT_MIN) {
              expect.soft(drawn, `${at}: slot ${slot.id} (${minutes}min): drawn lines`).toEqual([]);
            }
          }
          // The seed keeps one slot of each shape on the panel's days.
          for (const length of [ONE_LINE_SLOT_MIN, NO_LINE_SLOT_MIN]) {
            expect(lengths, `${at}: a ${length}-minute slot is drawn`).toContain(length);
          }
          expect(
            lengths.some((length) => length >= EVERY_LINE_FROM_MIN),
            `${at}: a slot of an hour or more is drawn`,
          ).toBe(true);
        }
      }
    }
  } finally {
    await context.close();
  }
}

async function readTouch(browser: Browser): Promise<void> {
  const context = await newPanelContext(browser, true);
  const page = await context.newPage();
  try {
    for (const locale of LOCALES) {
      if (locale === "en") {
        await pinLocale(context, `http://localhost:${E2E_PORT}`, "en");
      }
      await openStableTarget(page, "light", stableScanTarget(TARGET));
      await expect(page.locator("html")).toHaveAttribute("lang", locale);
      expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
      await openCalendarPanel(page);
      for (const width of TOUCH_WIDTHS) {
        await page.setViewportSize({ width, height: 844 });
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        const at = `${TARGET} calendar ${locale} ${width}px touch`;
        await expect(page.getByTestId("decision-calendar-panel")).toBeVisible();
        const targets = await page.evaluate(collectPressableTargets, {
          pressable: PRESSABLE_TARGET_SELECTOR,
          exemptions: COARSE_TARGET_EXEMPTIONS.map((row) => row.selector),
          repaired: REPAIRED_TARGET_SELECTORS.join(", "),
          crossingHolds: [],
          bandTolerance: EDGE_BAND_TOLERANCE_PX,
        });
        // The panel's own controls are among what the collector read.
        for (const testId of ["slide-over-close", "availability-prev", "availability-next"]) {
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
    }
  } finally {
    await context.close();
  }
}

test(`${TARGET} keeps ticks visible, times inside slots and touch targets at 44×44 in the schedule card calendar at 320–1440 in ja/en with wider letter spacing`, async ({
  browser,
}, testInfo) => {
  test.skip(
    themeForProject(testInfo.project.name) !== "light" ||
      viewportForProject(testInfo.project.name) !== "desktop",
    "Only desktop-light measures these theme-independent boxes because the context sets its own width",
  );
  // The shapes are read at named widths: each must be a stop this spec walks.
  for (const width of [STACKED_AT_PX, SEPARATOR_FROM_PX, ONE_LINE_FROM_PX, BOTH_TIMES_FROM_PX]) {
    expect(
      STOPS.some((stop) => stop.width === width),
      `${width}px is a stop`,
    ).toBe(true);
  }
  test.setTimeout(120_000);
  await readReflowStops(browser);
  await readTouch(browser);
});
