import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { type Browser, chromium, type Locator, type Page } from "@playwright/test";
import type { ClockRect, YearlessPaintRow } from "./vrt-clock-registry.ts";
import type { Picture } from "./vrt-mask-paint.ts";
import { shootSettled } from "./vrt-shoot.ts";
import { findYearlessPaint, reportYearlessPaint } from "./vrt-yearless-paint.ts";

const VIEWPORT = { width: 400, height: 300 };
const BASE = `<!doctype html><style>
  * { box-sizing: border-box; }
  html, body { margin: 0; background: #fff; font: 12px/20px monospace; }
  .row { height: 20px; }
  .sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
    overflow: hidden; clip-path: inset(50%); white-space: nowrap; border-width: 0; }
  .sr-only-clip { position: absolute; width: 1px; height: 1px; overflow: hidden;
    clip: rect(0, 0, 0, 0); white-space: nowrap; }
  .pinned { display: inline-block; width: 40px; overflow: hidden; white-space: nowrap; }
  .panel { position: fixed; top: 0; right: 0; bottom: 0; width: 200px; background: #fff; }
</style>`;

let browser: Browser;
before(async () => {
  browser = await chromium.launch();
});
after(async () => {
  await browser.close();
});

async function withPage(body: string, run: (page: Page) => Promise<void>): Promise<void> {
  const page = await browser.newPage({ viewport: VIEWPORT });
  try {
    // See vrt-mask-paint.test.ts: tsx wraps the functions inside an evaluated
    // function in a helper that exists only in the test process.
    await page.setContent(`${BASE}${body}`);
    await page.evaluate("globalThis.__name = (fn) => fn;");
    await run(page);
  } finally {
    await page.close();
  }
}

const DOCUMENT: Picture = { kind: "document" };
const VIEW: Picture = { kind: "viewport" };

async function rectsOf(locator: Locator): Promise<ClockRect[]> {
  return locator.evaluateAll((elements) =>
    elements.map((element) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return { x, y, width, height };
    }),
  );
}

/** `match @ element` for each finding, with the masks on `[data-mask]`. */
async function read(
  page: Page,
  picture: Picture = DOCUMENT,
  scope: ClockRect | null = null,
  ledger?: readonly YearlessPaintRow[],
): Promise<string[]> {
  const masks = await rectsOf(page.locator("[data-mask]"));
  const { unlisted } = await findYearlessPaint(page, masks, scope, picture, ledger);
  return unlisted.map((one) => `${one.match} @ ${one.element}`);
}

test("a year-less month/day outside every mask is found; the same text inside a mask is not", async () => {
  await withPage(
    `<p class="row" data-testid="arrived">Received on 1/17</p>
     <p class="row" data-testid="masked" data-mask>Received on 1/17</p>
     <div class="row" data-testid="block" data-mask><span>Received on <b>1/18</b></span></div>`,
    async (page) => {
      assert.deepEqual(await read(page), ["1/17 @ arrived"]);
    },
  );
});

test("the finding carries the string, its sentence, the nearest testid and the painted box", async () => {
  await withPage(
    `<div data-testid="card"><p class="row">  Interview dates\n 10/26–11/22 </p></div>`,
    async (page) => {
      const { unlisted: found } = await findYearlessPaint(page, [], null, DOCUMENT);
      assert.deepEqual(
        found.map(({ match, text, element, refusedBy }) => ({ match, text, element, refusedBy })),
        [
          {
            match: "10/26",
            text: "Interview dates 10/26–11/22",
            element: "p in card",
            refusedBy: null,
          },
          {
            match: "11/22",
            text: "Interview dates 10/26–11/22",
            element: "p in card",
            refusedBy: null,
          },
        ],
      );
      const [first, second] = found;
      assert.ok(first !== undefined && second !== undefined);
      // The box is the matched characters' own, not the paragraph's.
      assert.ok(first.rect.width > 0 && first.rect.width < 100, `width ${first.rect.width}`);
      assert.ok(second.rect.x > first.rect.x + first.rect.width - 0.5);
    },
  );
});

test("a date with its year, and text that is no date shape, are not found", async () => {
  await withPage(
    `<p class="row" data-testid="full">Received 1/17/2026</p>
     <p class="row" data-testid="time">12:00–13:00 3 items</p>`,
    async (page) => {
      assert.deepEqual(await read(page), []);
    },
  );
});

test("text that is not painted is not found: visually hidden, invisible, not displayed", async () => {
  await withPage(
    `<span class="sr-only" data-testid="sr">Available 12/2(Wed)12:00–14:00</span>
     <span class="sr-only-clip" data-testid="sr-clip">Available 12/3(Thu)12:00–14:00</span>
     <p class="row" style="visibility: hidden" data-testid="hidden">1/17</p>
     <div style="visibility: hidden"><p class="row" data-testid="hidden-in">1/18</p></div>
     <p class="row" style="display: none" data-testid="none">1/19</p>
     <div style="visibility: hidden"><p class="row" style="visibility: visible" data-testid="shown-again">1/20</p></div>`,
    async (page) => {
      assert.deepEqual(await read(page), ["1/20 @ shown-again"]);
    },
  );
});

test("text a width-pinned element cuts off past its mask is not found; the same text spilling out is", async () => {
  await withPage(
    `<div class="row"><span class="pinned" data-testid="cut" data-mask>Confirmed 2027/1/5(Tue) and 1/17(Sun)12:00</span></div>
     <div class="row"><span class="pinned" style="overflow: visible" data-testid="spill" data-mask>Confirmed 2027/1/5(Tue) and 1/18(Mon)12:00</span></div>`,
    async (page) => {
      assert.deepEqual(await read(page), ["1/18 @ spill"]);
    },
  );
});

test("text a scroll frame has cut is not found, and an absolutely positioned box is cut by its containing block only", async () => {
  await withPage(
    `<div style="height: 40px; overflow: auto" data-testid="frame">
       <p class="row" data-testid="in-frame">1/17</p>
       <p class="row">.</p>
       <p class="row" data-testid="scrolled-away">1/18</p>
     </div>
     <div style="position: relative; height: 40px">
       <div style="height: 20px; overflow: hidden">
         <p style="position: absolute; top: 20px; margin: 0" data-testid="escapes">1/19</p>
       </div>
     </div>
     <div style="position: relative; height: 20px; overflow: hidden">
       <p style="position: absolute; top: 20px; margin: 0" data-testid="cut-by-block">1/20</p>
     </div>`,
    async (page) => {
      assert.deepEqual(await read(page), ["1/17 @ in-frame", "1/19 @ escapes"]);
    },
  );
});

test("a mask has to hold the whole of the painted match: one that only reaches into it does not answer", async () => {
  await withPage(
    `<p class="row" style="position: relative" data-testid="half">12/17<span data-mask
        style="position: absolute; left: 0; top: 0; width: 12px; height: 20px"></span></p>
     <p class="row" style="position: relative" data-testid="whole">12/18<span data-mask
        style="position: absolute; left: 0; top: 0; width: 200px; height: 20px"></span></p>`,
    async (page) => {
      assert.deepEqual(await read(page), ["12/17 @ half"]);
    },
  );
});

test("each way of clipping is read on its own: clip-path, clip, one axis, and none of them", async () => {
  // No `overflow: hidden` beside the clip here, so each branch answers alone.
  await withPage(
    `<div style="position: relative; height: 120px">
       <span style="position: absolute; top: 0; clip-path: inset(50%)" data-testid="clip-path">1/11</span>
       <span style="position: absolute; top: 20px; clip-path: inset(10%)" data-testid="clip-path-partial">1/12</span>
       <span style="position: absolute; top: 40px; clip: rect(0, 0, 0, 0)" data-testid="clip-zero">1/13</span>
       <span style="position: absolute; top: 60px; clip: rect(auto, auto, auto, auto)" data-testid="clip-auto">1/14</span>
       <span style="top: 80px; clip: rect(0, 0, 0, 0)" data-testid="clip-static">1/15</span>
     </div>
     <div style="width: 20px; height: 20px; overflow-y: clip; white-space: nowrap" data-testid="one-axis">xxxxxxxx 1/16</div>
     <div style="width: 20px; height: 20px; overflow-x: clip; white-space: nowrap" data-testid="other-axis">xxxxxxxx 1/17</div>`,
    async (page) => {
      assert.deepEqual(await read(page), [
        "1/12 @ clip-path-partial",
        "1/14 @ clip-auto",
        "1/15 @ clip-static",
        "1/16 @ one-axis",
      ]);
    },
  );
});

test("a frame with a scrollbar cuts at its client edge, and one of a fractional size at its own", async () => {
  // Headless Chromium hides scrollbars, so this one page is opened with them.
  const withBars = await chromium.launch({ ignoreDefaultArgs: ["--hide-scrollbars"] });
  try {
    const page = await withBars.newPage({ viewport: VIEWPORT });
    await page.setContent(
      `${BASE}<style>.bar::-webkit-scrollbar { width: 15px; }</style>
       <div class="bar" style="width: 100px; height: 60px; overflow-y: scroll; white-space: nowrap" data-testid="scrolls"><span data-testid="under-bar">1/17</span><div style="height: 200px"></div></div>
       <div style="width: 100.5px; height: 20px; overflow: hidden; white-space: nowrap"><span style="display: inline-block; width: 100.5px"></span><span data-testid="past-edge">1/18</span></div>`,
    );
    await page.evaluate("globalThis.__name = (fn) => fn;");
    // Push the first date to where the scrollbar is: inside the box, outside the client area.
    const client = await page.getByTestId("scrolls").evaluate((frame) => {
      (frame.firstElementChild as HTMLElement).style.marginLeft = `${frame.clientWidth}px`;
      return frame.clientWidth;
    });
    assert.equal(client, 85);
    assert.deepEqual(await read(page), []);
  } finally {
    await withBars.close();
  }
});

test("what is not a frame does not cut: the page's own overflow, an inline box, and anything above a fixed box", async () => {
  await withPage(
    `<div style="height: 20px; overflow: hidden">
       <div style="position: fixed; top: 100px; left: 0" data-testid="fixed">1/11</div>
     </div>
     <span style="overflow: hidden"><span style="position: relative; top: 40px" data-testid="in-inline">1/12</span></span>
     <div style="height: 900px"></div>
     <p class="row" data-testid="below-fold">1/13</p>
     <script>document.body.style.overflow = "hidden"; document.documentElement.style.overflow = "hidden";</script>`,
    async (page) => {
      assert.deepEqual(await read(page), ["1/11 @ fixed", "1/12 @ in-inline", "1/13 @ below-fold"]);
    },
  );
});

test("a viewport picture reads the viewport, a document picture reads all of it, an element picture reads its own box", async () => {
  await withPage(
    `<p class="row" data-testid="top">1/17</p>
     <div style="height: 600px"></div>
     <p class="row" data-testid="below">1/18</p>`,
    async (page) => {
      assert.deepEqual(await read(page, VIEW), ["1/17 @ top"]);
      assert.deepEqual(await read(page, DOCUMENT), ["1/17 @ top", "1/18 @ below"]);
      const [scope] = await rectsOf(page.getByTestId("below"));
      assert.deepEqual(await read(page, VIEW, scope), ["1/18 @ below"]);
      await page.evaluate("window.scrollTo(0, 400)");
      assert.deepEqual(await read(page, VIEW), ["1/18 @ below"]);
    },
  );
});

test("text under an opaque surface is still read", async () => {
  // The red direction, on purpose: the answer is a mask, and the shooter
  // hides a masked element that a surface covers.
  await withPage(
    `<p class="row" style="text-align: right" data-testid="under">1/17</p>
     <div class="panel" data-testid="panel"></div>`,
    async (page) => {
      assert.deepEqual(await read(page), ["1/17 @ under"]);
    },
  );
});

test("the ledger: a count row lets its element through and no other", async () => {
  await withPage(
    `<p class="row" data-testid="decision-evaluation-progress">Interview feedback: <b>1/3</b> received</p>
     <p class="row" data-testid="some-other-line">Interview feedback: 1/3 received</p>
     <span data-testid="request-progress-abc">1/1 reviewed</span>
     <span data-testid="request-progress">1/1 reviewed</span>`,
    async (page) => {
      assert.deepEqual(await read(page), ["1/3 @ some-other-line"]);
    },
  );
});

test("the ledger: a clock-year date row lets its listed dates through and refuses another date on the same element", async () => {
  await withPage(
    `<span data-testid="member-added-1">1/21 added</span>
     <span data-testid="member-added-2">1/22 added</span>
     <span data-testid="member-added-3">1/17 added</span>
     <span data-testid="candidate-intent-chip">Continue (1/20)</span>
     <span data-testid="candidate-intent-chip">Continue (1/21)</span>`,
    async (page) => {
      const { unlisted: found } = await findYearlessPaint(page, [], null, DOCUMENT);
      assert.deepEqual(
        found.map(({ match, element, refusedBy }) => ({ match, element, refusedBy })),
        [
          { match: "1/17", element: "member-added-3", refusedBy: '[data-testid^="member-added-"]' },
          {
            match: "1/21",
            element: "candidate-intent-chip",
            refusedBy: '[data-testid="candidate-intent-chip"]',
          },
        ],
      );
    },
  );
});

test("an empty ledger lets nothing through", async () => {
  // The control for the two tests above: without the rows, every one is found.
  await withPage(
    `<span data-testid="member-added-1">1/21 added</span>
     <p class="row" data-testid="decision-evaluation-progress">1/3 reviewers</p>`,
    async (page) => {
      assert.deepEqual(await read(page, DOCUMENT, null, []), [
        "1/21 @ member-added-1",
        "1/3 @ decision-evaluation-progress",
      ]);
    },
  );
});

test("the shooter fails the shot before the capture, and names the string, the element and the three answers", async () => {
  await withPage(
    `<p class="row" data-testid="row-masked">1/16</p>
     <p class="row" data-testid="arrived">Received on 1/17</p>`,
    async (page) => {
      let captures = 0;
      const seat = {
        capture: async () => {
          captures += 1;
        },
        note: () => {},
      };
      await assert.rejects(
        shootSettled(
          page,
          "page-x.png",
          { fullPage: true, mask: [page.getByTestId("row-masked")] },
          seat,
        ),
        (error: Error) => {
          assert.match(error.message, /^page-x\.png: 1 year-less month\/day string/);
          assert.match(error.message, /“1\/17” in “Received on 1\/17” @ arrived/);
          assert.doesNotMatch(error.message, /1\/16/);
          assert.match(error.message, /CLOCK_DERIVED_SURFACES/);
          assert.match(error.message, /`clock-year-date` row/);
          assert.match(error.message, /`count` row/);
          assert.match(error.message, /Do not answer this by moving the seed instant/);
          return true;
        },
      );
      assert.equal(captures, 0);
      // With the string under a mask as well, the same shot is taken.
      await shootSettled(
        page,
        "page-x.png",
        { fullPage: true, mask: [page.getByTestId("row-masked"), page.getByTestId("arrived")] },
        seat,
      );
      assert.equal(captures, 1);
    },
  );
});

test("the report says which ledger row refused a date", () => {
  const message = reportYearlessPaint("page-x.png", [
    {
      match: "1/17",
      text: "1/17 added",
      element: "member-added-3",
      rect: { x: 1, y: 2, width: 3, height: 4 },
      refusedBy: '[data-testid^="member-added-"]',
    },
  ]);
  assert.match(message, /box: x=1 y=2 w=3 h=4/);
  assert.match(
    message,
    /the ledger row \[data-testid\^="member-added-"\] reaches it and does not list this date/,
  );
});
