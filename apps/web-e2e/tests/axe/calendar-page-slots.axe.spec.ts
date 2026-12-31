import { type Browser, expect, type Page, test } from "@playwright/test";
import { openStableTarget } from "../../helpers/axe-stable-target";
import { E2E_PORT } from "../../helpers/db";
import { TEXT_SPACING_CSS } from "../../helpers/reflow-geometry";
import {
  stableScanTarget,
  themeForProject,
  viewportForProject,
  VRT_STABLE_REALMS,
} from "../../helpers/vrt-inventory";
import { vrtProjectUse } from "../../helpers/vrt-projects";

/**
 * The staff calendar's page where it holds availability slots, which the
 * stable face does not show: the face draws this week, and the seed's slots
 * are nine and ten days after the run day. The page is opened through the
 * stable target and the window is stepped to the slots. Nothing is saved.
 *
 * The page's day column is the narrowest a slot block gets — narrower than
 * the decision panel's at the same width — and at 320 under the WCAG 1.4.12
 * text-spacing override a time is wider than the room the block's padding
 * leaves. At 320, 360 and 390, and again under the override, every slot of an
 * hour or more that nothing lies on is read by name. Each line of its times
 * is one whole time — “12:00”, or “12:00” plus the separator where the block has room for
 * the separator — or both times on one line; a time never breaks inside
 * itself, and every line is drawn. A drawn line keeps inside the block's
 * border across. At 320 the lines sit in the middle of the block's inside.
 *
 * Only `desktop-light` runs it, in ja — a box does not change with the theme
 * and a time's digits do not change with the language — at widths that are
 * the spec's own. The candidate's page is not read here: its seeded slots lie
 * under interviews (`calendar-overlap.axe.spec.ts`).
 */
const TARGET = "staff-calendar";
const REALM = "staff";

const WIDTHS = [320, 360, 390] as const;
const HEIGHT = 800;
/** The page draws three days at every width read here. */
const PAGE_DAYS = 3;
/** At this width the lines are read for sitting in the middle of the block. */
const CENTRED_AT_PX = 320;
/** How far the room left of a line may differ from the room right of it. */
const CENTRE_SLACK_PX = 1;
/** Sub-pixel slack for a box read against another box. */
const EDGE_SLACK_PX = 0.5;
/** The seed's slots of an hour or more: one hour on one day, two on the next. */
const SEEDED_LONG_SLOTS = 2;
/** From this length a block holds both lines of stacked times. */
const EVERY_LINE_FROM_MIN = 60;
/** Steps of the window before the seed's slots count as missing. */
const SEEK_STEPS = 20;
/** Steps back to this week: more than the horizon's twelve weeks of three-day windows. */
const REWIND_STEPS = 40;

const ONE_TIME = /^\d{2}:\d{2}〜?$/;
const BOTH_TIMES = /^\d{2}:\d{2}〜\d{2}:\d{2}$/;

interface Box {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

interface Line extends Box {
  /** The characters drawn on the line, in document order. */
  text: string;
}

interface SlotReading {
  id: string;
  /** The block's length on the time axis. */
  minutes: number;
  /** The block's box inside its border. */
  inside: Box;
  /** What the times can be seen through: the inside, cut down the page by the box they sit in. */
  seen: Box;
  /** One box per line of the times, drawn or cut away. */
  lines: Line[];
}

function readSlots(page: Page): Promise<SlotReading[]> {
  return page.evaluate(() => {
    const root = document.querySelector<HTMLElement>('[data-testid="availability-calendar"]');
    if (root === null) throw new Error("the calendar is not drawn");
    const marker = "availability-block-slot-";
    return [...root.querySelectorAll<HTMLElement>(`[data-testid^="${marker}"]`)].map((block) => {
      const rect = block.getBoundingClientRect();
      const inside = {
        top: rect.top + block.clientTop,
        left: rect.left + block.clientLeft,
        right: rect.left + block.clientLeft + block.clientWidth,
        bottom: rect.top + block.clientTop + block.clientHeight,
      };
      const seen = { ...inside };
      const lines: { top: number; right: number; bottom: number; left: number; text: string }[] =
        [];
      const texts = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
      for (let node = texts.nextNode(); node !== null; node = texts.nextNode()) {
        // The spoken line of a display block is not drawn text.
        if (node.parentElement?.closest(".sr-only") != null) continue;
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
        // One character at a time: a time broken inside itself shows as two
        // lines that each hold a part of it.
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
            if (line === undefined) {
              lines.push({
                top: fragment.top,
                right: fragment.right,
                bottom: fragment.bottom,
                left: fragment.left,
                text: characters[index] ?? "",
              });
            } else {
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
        id: (block.dataset.testid ?? "").slice(marker.length),
        // The block states its height in the grid's 0.75px to the minute.
        minutes: Number.parseFloat(block.style.getPropertyValue("--blk-h")) / 0.75,
        inside,
        seen,
        lines,
      };
    });
  });
}

const meets = (a: Box, b: Box) =>
  a.left < b.right - EDGE_SLACK_PX &&
  b.left < a.right - EDGE_SLACK_PX &&
  a.top < b.bottom - EDGE_SLACK_PX &&
  b.top < a.bottom - EDGE_SLACK_PX;

/**
 * The seed's slots of an hour or more, read from as many windows as it
 * takes: the three-day grid steps by three from this week's Monday, so on
 * some run days the two fall in two windows. The page keeps its window when
 * the width changes, so every stop first walks back to this week — the first
 * window, where “Previous” is switched off — and reads forward from there. A
 * slot is counted once, by id.
 */
async function readSeededSlots(page: Page): Promise<SlotReading[]> {
  const blocks = page.locator('[data-testid^="availability-block-slot-"]');
  const previous = page.getByTestId("availability-prev");
  for (let taken = 0; taken < REWIND_STEPS && !(await previous.isDisabled()); taken += 1) {
    await previous.click();
  }
  await expect(previous, "the window is back at this week").toBeDisabled();
  const found = new Map<string, SlotReading>();
  const readWindow = async () => {
    if ((await blocks.count()) === 0) return;
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    for (const slot of await readSlots(page)) {
      if (slot.minutes >= EVERY_LINE_FROM_MIN) found.set(slot.id, slot);
    }
  };
  await readWindow();
  const next = page.getByTestId("availability-next");
  for (let taken = 0; taken < SEEK_STEPS && found.size < SEEDED_LONG_SLOTS; taken += 1) {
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
    await openStableTarget(page, "light", stableScanTarget(TARGET));
    await expect(page.getByTestId("availability-calendar")).toBeVisible();
    for (const spacing of ["plain", "wide"] as const) {
      if (spacing === "wide") await page.addStyleTag({ content: TEXT_SPACING_CSS });
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: HEIGHT });
        await expect(
          page.getByTestId("availability-calendar").locator("[data-col-index]"),
        ).toHaveCount(PAGE_DAYS);
        const at = `staff calendar ${width}px${spacing === "wide" ? " +spacing" : ""}`;
        const slots = await readSeededSlots(page);
        expect(slots.length, `${at}: slots of an hour or more`).toBe(SEEDED_LONG_SLOTS);

        for (const slot of slots) {
          const drawn = slot.lines.filter((line) => meets(line, slot.seen));
          const texts = drawn.map((line) => line.text);
          // Every line is drawn, and each is a whole time.
          expect
            .soft(
              { lines: slot.lines.length, drawn: texts },
              `${at}: slot ${slot.id}: the lines of its times`,
            )
            .toEqual(
              texts.length === 1
                ? { lines: 1, drawn: [expect.stringMatching(BOTH_TIMES)] }
                : {
                    lines: 2,
                    drawn: [expect.stringMatching(ONE_TIME), expect.stringMatching(ONE_TIME)],
                  },
            );
          expect
            .soft(
              drawn.filter(
                (line) =>
                  line.left < slot.inside.left - EDGE_SLACK_PX ||
                  line.right > slot.inside.right + EDGE_SLACK_PX,
              ),
              `${at}: slot ${slot.id}: drawn lines that leave the block's border across`,
            )
            .toEqual([]);
          if (width === CENTRED_AT_PX) {
            expect
              .soft(
                drawn
                  .map((line) =>
                    Math.abs(line.left - slot.inside.left - (slot.inside.right - line.right)),
                  )
                  .filter((difference) => difference > CENTRE_SLACK_PX),
                `${at}: slot ${slot.id}: lines off the middle of the block, by px`,
              )
              .toEqual([]);
          }
        }
      }
    }
  } finally {
    await context.close();
  }
}

test("keeps times for hour-long or longer slots unbroken and inside the recruiter calendar at 320/360/390 with wider letter spacing, centered at 320", async ({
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
