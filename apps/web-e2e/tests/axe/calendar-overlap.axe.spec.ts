import { type Browser, expect, type Page, test } from "@playwright/test";
import { openStableTarget } from "../../helpers/axe-stable-target";
import { E2E_PORT } from "../../helpers/db";
import { pinLocale } from "../../helpers/entrance-catalog";
import { TEXT_SPACING_CSS } from "../../helpers/reflow-geometry";
import {
  stableScanTarget,
  themeForProject,
  viewportForProject,
  VRT_STABLE_REALMS,
} from "../../helpers/vrt-inventory";
import { vrtProjectUse } from "../../helpers/vrt-projects";
import enAvailability from "../../../web/app/locales/en/availability.json" with { type: "json" };
import jaAvailability from "../../../web/app/locales/ja/availability.json" with { type: "json" };

/**
 * The candidate's calendar where an interview lies over an availability slot,
 * which no stable face shows: the stable faces draw this week, and the seed's
 * proposed interviews are later. The candidate's home is opened through the
 * stable target, the navigation's calendar link is pressed, and the window is
 * stepped to the two days the seed proposes on — one proposal at exactly a
 * slot's times, one in the middle of a longer slot — reading each in the
 * window that holds it. Nothing is saved.
 *
 * At 320 and 1280 — the three-day and the seven-day grid — in ja and en, and
 * again under the WCAG 1.4.12 text-spacing override, four things are read by
 * name; 390 and 768, the same two grids where a block is not narrow and a
 * name does not always fit, are read in the same visit. No drawn line of a slot's times meets an interview block. Every drawn
 * line is whole and inside the slot's border: a slot draws all the lines of
 * its times or none. The proposed interview's ground lets nothing through.
 * The slot wholly under an interview draws no times; the slot with an
 * interview in its middle draws them above it at 1280, where they are one
 * line.
 *
 * The interview blocks of those windows are read too. Every line of a block's
 * name is whole — inside the block's border, or cut away entirely — the drawn
 * lines are the first ones, and a drawn line keeps inside the border across.
 * At 320 the drawn text is the state word alone (“Proposed”); at
 * 1280 without the override it is the full name on one line. At every stop
 * the drawn text is the whole full name or the whole state word, never the
 * head of the full name (D-323); at 768 that is by name the state word in en
 * and the full name in ja, with and without the override. 390 is read for
 * the either-or alone: a proposal's text has 61px there, one from the narrow
 * block's 60, and the ruler's width moves with the font.
 *
 * Only `desktop-light` runs it — a box does not change with the theme, and
 * the widths are the spec's own. Head and tail overlaps, a confirmed
 * interview and two interviews on one slot are not in the seed: the
 * component's unit tests read where the times go there.
 */
const TARGET = "candidate-home";
const REALM = "candidate";

const LOCALES = ["ja", "en"] as const;
const STOPS = [
  { width: 320, height: 800, days: 3 },
  { width: 390, height: 800, days: 3 },
  { width: 768, height: 900, days: 7 },
  { width: 1280, height: 900, days: 7 },
] as const;
/** From here the times are one line, which the half hour above the interview holds. */
const DRAWN_ABOVE_FROM_PX = 1280;
/** The seed's two proposals, each over a slot. */
const SEEDED_OVERLAPS = 2;
/** Sub-pixel slack for a box read against another box. */
const EDGE_SLACK_PX = 0.5;
/** Steps of the window before the seed's proposals count as missing. */
const SEEK_STEPS = 20;
/** Steps back to this week: more than the horizon's twelve weeks of three-day windows. */
const REWIND_STEPS = 40;
/** At this width an interview block is narrow: it draws its state word. */
const SHORT_NAME_AT_PX = 320;
/** At this width the full name is one line in both locales, without the override. */
const FULL_NAME_ONE_LINE_AT_PX = 1280;
/**
 * At this width a block is not narrow and the ja name fits. The en name is
 * named only with the text-spacing override: without it the name is within a
 * pixel of the block and the face decides — it does not fit on macOS and fits
 * on CI's Linux — so that stop is held by "whole name or whole state word".
 */
const NAME_FIT_BY_NAME_AT_PX = 768;
/** A line break swallows the space it falls on: names are compared without spaces. */
const unspaced = (text: string) => text.replace(/\s+/g, "");
/** The seed's interviews on the candidate's calendar are proposals. */
const PROPOSED_NAMES = {
  ja: { full: jaAvailability.blocks.proposed, short: jaAvailability.blocks.proposedShort },
  en: { full: enAvailability.blocks.proposed, short: enAvailability.blocks.proposedShort },
} as const;

interface Box {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

interface SlotReading {
  id: string;
  column: string;
  /** The block's box inside its border. */
  inside: Box;
  /** What the block lets its times be seen through: its inside, cut again by the box the times sit in. */
  seen: Box;
  /** One box per line of the times, drawn or cut away. */
  lines: Box[];
}

interface Line extends Box {
  /** The characters drawn on the line, in document order. */
  text: string;
}

interface InterviewReading {
  id: string;
  column: string;
  box: Box;
  /** The block's box inside its border. */
  inside: Box;
  /** What the name can be seen through: the inside, cut down the page by the box the name sits in. */
  seen: Box;
  /** One box per line of the name, drawn or cut away. */
  lines: Line[];
  /** The alpha of the block's computed ground colour. */
  groundAlpha: number;
}

/** A slot with the interviews over it, and every interview block of the window it was read in. */
interface Overlap {
  slot: SlotReading;
  over: InterviewReading[];
  interviews: InterviewReading[];
}

function readOverlap(
  page: Page,
): Promise<{ slots: SlotReading[]; interviews: InterviewReading[] }> {
  return page.evaluate(() => {
    const box = (rect: { top: number; right: number; bottom: number; left: number }) => ({
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
      left: rect.left,
    });
    const insideOf = (element: HTMLElement) => {
      const rect = element.getBoundingClientRect();
      return {
        top: rect.top + element.clientTop,
        left: rect.left + element.clientLeft,
        right: rect.left + element.clientLeft + element.clientWidth,
        bottom: rect.top + element.clientTop + element.clientHeight,
      };
    };
    const columnOf = (element: HTMLElement) =>
      element.closest<HTMLElement>("[data-col-index]")?.dataset.colIndex ?? "";
    const root = document.querySelector<HTMLElement>('[data-testid="availability-calendar"]');
    if (root === null) throw new Error("the calendar is not drawn");
    const slotMarker = "availability-block-slot-";
    const slots = [...root.querySelectorAll<HTMLElement>(`[data-testid^="${slotMarker}"]`)].map(
      (block) => {
        const inside = insideOf(block);
        const holder = block.querySelector<HTMLElement>(
          '[data-testid^="availability-slot-times-"]',
        );
        const held = holder === null ? inside : insideOf(holder);
        // The text alone: a range over the block would also give the boxes
        // of the elements in it, the edge handles among them.
        const fragments: DOMRect[] = [];
        const texts = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
        for (let node = texts.nextNode(); node !== null; node = texts.nextNode()) {
          const range = document.createRange();
          range.selectNodeContents(node);
          fragments.push(...range.getClientRects());
        }
        // Lines, not fragments: one box per row of text.
        const lines: { top: number; right: number; bottom: number; left: number }[] = [];
        for (const fragment of fragments) {
          if (fragment.width === 0 || fragment.height === 0) continue;
          const line = lines.find(
            (entry) => fragment.top < entry.bottom - 1 && entry.top < fragment.bottom - 1,
          );
          if (line === undefined) lines.push(box(fragment));
          else {
            line.top = Math.min(line.top, fragment.top);
            line.right = Math.max(line.right, fragment.right);
            line.bottom = Math.max(line.bottom, fragment.bottom);
            line.left = Math.min(line.left, fragment.left);
          }
        }
        return {
          id: (block.dataset.testid ?? "").slice(slotMarker.length),
          column: columnOf(block),
          inside,
          seen: {
            top: Math.max(inside.top, held.top),
            left: Math.max(inside.left, held.left),
            right: Math.min(inside.right, held.right),
            bottom: Math.min(inside.bottom, held.bottom),
          },
          lines,
        };
      },
    );
    const interviewMarker = "availability-block-interview-";
    const interviews = [
      ...root.querySelectorAll<HTMLElement>(`[data-testid^="${interviewMarker}"]`),
    ].map((block) => {
      const colour = getComputedStyle(block).backgroundColor;
      const parts = /^rgba?\(([^)]+)\)$/.exec(colour)?.[1]?.split(/[\s,/]+/);
      if (parts === undefined) throw new Error(`an interview's ground is ${colour}`);
      const inside = insideOf(block);
      const seen = { ...inside };
      const lines: { top: number; right: number; bottom: number; left: number; text: string }[] =
        [];
      const texts = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
      for (let node = texts.nextNode(); node !== null; node = texts.nextNode()) {
        // A box between the text and the block that cuts down the page
        // narrows what is seen.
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
        // One character at a time, so a line holds exactly what is drawn on it.
        const characters = node.textContent ?? "";
        for (let index = 0; index < characters.length; index += 1) {
          const range = document.createRange();
          range.setStart(node, index);
          range.setEnd(node, index + 1);
          for (const fragment of range.getClientRects()) {
            if (fragment.width === 0 || fragment.height === 0) continue;
            const line = lines.find(
              (entry) => fragment.top < entry.bottom - 1 && entry.top < fragment.bottom - 1,
            );
            if (line === undefined) lines.push({ ...box(fragment), text: characters[index] ?? "" });
            else {
              line.top = Math.min(line.top, fragment.top);
              line.right = Math.max(line.right, fragment.right);
              line.bottom = Math.max(line.bottom, fragment.bottom);
              line.left = Math.min(line.left, fragment.left);
              line.text += characters[index] ?? "";
            }
          }
        }
      }
      lines.sort((a, b) => a.top - b.top);
      return {
        id: (block.dataset.testid ?? "").slice(interviewMarker.length),
        column: columnOf(block),
        box: box(block.getBoundingClientRect()),
        inside,
        seen,
        lines,
        groundAlpha: parts[3] === undefined ? 1 : Number(parts[3]),
      };
    });
    return { slots, interviews };
  });
}

const meets = (a: Box, b: Box) =>
  a.left < b.right - EDGE_SLACK_PX &&
  b.left < a.right - EDGE_SLACK_PX &&
  a.top < b.bottom - EDGE_SLACK_PX &&
  b.top < a.bottom - EDGE_SLACK_PX;

const within = (a: Box, b: Box) =>
  a.left >= b.left - EDGE_SLACK_PX &&
  a.right <= b.right + EDGE_SLACK_PX &&
  a.top >= b.top - EDGE_SLACK_PX &&
  a.bottom <= b.bottom + EDGE_SLACK_PX;

/**
 * The slots under an interview, read from as many windows as it takes: the
 * seed's two proposals sit 11 and 12 days after the run day, so they are
 * never in the first window, and the three-day grid steps by three, so on
 * some days the two fall in two windows. The page keeps its window when the
 * width changes, so a stop would start where the stop before it ended, which
 * on those days is the second proposal's window with the first one behind
 * it: each stop steps back until “Previous” is switched off — this week's
 * Monday, the furthest back the grid goes — and reads forward from there. A
 * slot is counted once, by its id.
 */
async function readSeededOverlaps(page: Page): Promise<Overlap[]> {
  const blocks = page.locator('[data-testid^="availability-block-interview-"]');
  const previous = page.getByTestId("availability-prev");
  for (let taken = 0; taken < REWIND_STEPS && !(await previous.isDisabled()); taken += 1) {
    await previous.click();
  }
  await expect(previous, "the window is back at this week").toBeDisabled();
  const found = new Map<string, Overlap>();
  const readWindow = async () => {
    if ((await blocks.count()) === 0) return;
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    // What a reader sees is a painted frame: a block picks between its full
    // name and its short one when its size is observed, which a frame runs
    // before it paints and a script reading boxes straight after a resize
    // does not wait for.
    await page.evaluate(
      () =>
        new Promise<void>((painted) => {
          requestAnimationFrame(() => requestAnimationFrame(() => painted()));
        }),
    );
    const { slots, interviews } = await readOverlap(page);
    for (const slot of slots) {
      const over = interviews.filter(
        (interview) => interview.column === slot.column && meets(interview.box, slot.inside),
      );
      if (over.length > 0) found.set(slot.id, { slot, over, interviews });
    }
  };
  await readWindow();
  const next = page.getByTestId("availability-next");
  for (let taken = 0; taken < SEEK_STEPS && found.size < SEEDED_OVERLAPS; taken += 1) {
    if (await next.isDisabled()) break;
    await next.click();
    await readWindow();
  }
  return [...found.values()];
}

async function readStops(browser: Browser): Promise<void> {
  const context = await browser.newContext({
    ...vrtProjectUse({ viewport: "desktop", theme: "light" }),
    storageState: VRT_STABLE_REALMS[REALM].storageState,
    baseURL: `http://localhost:${E2E_PORT}`,
    locale: "ja-JP",
    timezoneId: "Asia/Tokyo",
  });
  const page = await context.newPage();
  try {
    for (const locale of LOCALES) {
      if (locale === "en") {
        await pinLocale(context, `http://localhost:${E2E_PORT}`, "en");
      }
      await openStableTarget(page, "light", stableScanTarget(TARGET));
      await expect(page.locator("html")).toHaveAttribute("lang", locale);
      await page.locator('nav a[href="/calendar"]:visible').first().click();
      await expect(page.getByTestId("availability-calendar")).toBeVisible();
      for (const spacing of ["plain", "wide"] as const) {
        if (spacing === "wide") await page.addStyleTag({ content: TEXT_SPACING_CSS });
        for (const size of STOPS) {
          await page.setViewportSize({ width: size.width, height: size.height });
          // The grid has changed between three and seven days before a window is read.
          await expect(
            page.getByTestId("availability-calendar").locator("[data-col-index]"),
          ).toHaveCount(size.days);
          const at = `candidate calendar ${locale} ${size.width}px${spacing === "wide" ? " +spacing" : ""}`;
          const overlapped = await readSeededOverlaps(page);
          expect(overlapped.length, `${at}: slots with an interview over them`).toBe(
            SEEDED_OVERLAPS,
          );

          // The proposed interview's ground lets nothing through.
          expect
            .soft(
              overlapped
                .flatMap(({ interviews }) => interviews)
                .filter((interview) => interview.groundAlpha < 1)
                .map(({ id }) => id),
              `${at}: interview blocks whose ground lets what is under them through`,
            )
            .toEqual([]);

          // Each interview block's name, once per block.
          const interviews = new Map(
            overlapped.flatMap(({ interviews: read }) => read).map((entry) => [entry.id, entry]),
          );
          expect(interviews.size, `${at}: interview blocks read`).toBeGreaterThanOrEqual(
            SEEDED_OVERLAPS,
          );
          for (const interview of interviews.values()) {
            const drawn = interview.lines.filter((line) => meets(line, interview.seen));
            expect
              .soft(
                drawn.filter((line) => !within(line, interview.seen)),
                `${at}: interview ${interview.id}: lines of its name cut part-way or outside its border`,
              )
              .toEqual([]);
            expect
              .soft(
                drawn.map((line) => line.text),
                `${at}: interview ${interview.id}: the drawn lines are the name's first lines`,
              )
              .toEqual(interview.lines.slice(0, drawn.length).map((line) => line.text));
            const text = drawn.map((line) => line.text).join("");
            if (size.width === SHORT_NAME_AT_PX) {
              expect
                .soft(text, `${at}: interview ${interview.id}: a narrow block draws the state word`)
                .toBe(PROPOSED_NAMES[locale].short);
            } else if (size.width === FULL_NAME_ONE_LINE_AT_PX && spacing === "plain") {
              expect
                .soft(
                  { lines: drawn.length, text },
                  `${at}: interview ${interview.id}: a wide block draws the full name on one line`,
                )
                .toEqual({ lines: 1, text: PROPOSED_NAMES[locale].full });
            }
            // The whole full name or the whole state word: never the head of the full name.
            const names = PROPOSED_NAMES[locale];
            expect
              .soft(
                [unspaced(names.full), unspaced(names.short)],
                `${at}: interview ${interview.id}: draws its full name whole, or its state word whole`,
              )
              .toContain(unspaced(text));
            if (size.width === NAME_FIT_BY_NAME_AT_PX && (locale === "ja" || spacing === "wide")) {
              expect
                .soft(
                  unspaced(text),
                  `${at}: interview ${interview.id}: ${locale === "en" ? "the full name does not fit, so the state word" : "the full name fits, so the full name"}`,
                )
                .toBe(unspaced(locale === "en" ? names.short : names.full));
            }
          }

          for (const { slot, over } of overlapped) {
            const drawn = slot.lines.filter((line) => meets(line, slot.seen));
            expect
              .soft(
                drawn.filter((line) => over.some((interview) => meets(line, interview.box))),
                `${at}: slot ${slot.id}: drawn lines of its times that meet an interview block`,
              )
              .toEqual([]);
            expect
              .soft(
                drawn.filter((line) => !within(line, slot.seen)),
                `${at}: slot ${slot.id}: lines of its times cut part-way or outside its border`,
              )
              .toEqual([]);
            expect
              .soft(
                drawn.length === 0 || drawn.length === slot.lines.length,
                `${at}: slot ${slot.id}: draws ${drawn.length} of the ${slot.lines.length} lines of its times`,
              )
              .toBe(true);

            const whollyCovered = over.some(
              (interview) =>
                interview.box.top <= slot.inside.top + EDGE_SLACK_PX &&
                interview.box.bottom >= slot.inside.bottom - EDGE_SLACK_PX,
            );
            if (whollyCovered) {
              expect
                .soft(drawn, `${at}: slot ${slot.id}: times drawn under an interview`)
                .toEqual([]);
            } else if (size.width >= DRAWN_ABOVE_FROM_PX) {
              expect.soft(drawn.length, `${at}: slot ${slot.id}: lines of its times drawn`).toBe(1);
              for (const line of drawn) {
                expect
                  .soft(
                    over.every((interview) => line.bottom <= interview.box.top + EDGE_SLACK_PX),
                    `${at}: slot ${slot.id}: its times are above the interview`,
                  )
                  .toBe(true);
              }
            }
          }
          // The seed's two shapes are both read: one slot wholly under its interview, one not.
          expect(
            overlapped.filter(({ slot, over }) =>
              over.some(
                (interview) =>
                  interview.box.top <= slot.inside.top + EDGE_SLACK_PX &&
                  interview.box.bottom >= slot.inside.bottom - EDGE_SLACK_PX,
              ),
            ).length,
            `${at}: slots wholly under an interview`,
          ).toBe(1);
        }
      }
    }
  } finally {
    await context.close();
  }
}

test("avoids partial or overlapping availability times, keeps proposed meetings opaque and shows a full meeting name or status in both layouts at 320/390/768/1280 in ja/en with wider letter spacing", async ({
  browser,
}, testInfo) => {
  test.skip(
    themeForProject(testInfo.project.name) !== "light" ||
      viewportForProject(testInfo.project.name) !== "desktop",
    "Only desktop-light measures these theme-independent boxes because the context sets its own width",
  );
  test.setTimeout(60_000);
  await readStops(browser);
});
