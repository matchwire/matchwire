/**
 * The mask rule, read on small pages in a real Chromium: a mask stays only on
 * an element that shows its own paint everywhere inside the picture, and the
 * others are hidden for the capture and put back after it.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { type Browser, chromium, type Locator, type Page } from "@playwright/test";
import { CLOCK_DERIVED_SURFACES } from "./vrt-clock-registry.ts";
import { type HiddenMask, type Picture, settleMaskPaint } from "./vrt-mask-paint.ts";
import { shootSettled } from "./vrt-shoot.ts";

const VIEWPORT = { width: 400, height: 300 };
const BASE = `<!doctype html><style>
  * { box-sizing: border-box; }
  html, body { margin: 0; background: #fff; font: 12px/20px sans-serif; }
  .row { height: 20px; }
  .panel { position: fixed; top: 0; right: 0; bottom: 0; width: 200px; background: #fff; }
  .scrim { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.6); }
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
    // tsx compiles with esbuild's `keepNames`, which wraps the functions inside
    // an evaluated function in a helper that exists only in the test process.
    // The Playwright runner compiles the VRT lane another way and needs none.
    await page.setContent(`${BASE}${body}`);
    await page.evaluate("globalThis.__name = (fn) => fn;");
    await run(page);
  } finally {
    await page.close();
  }
}

/** The testids the settled mask list reaches, and the ones made invisible. */
async function outcome(page: Page, mask: readonly Locator[]) {
  const masked: string[] = [];
  for (const locator of mask) {
    masked.push(
      ...(await locator.evaluateAll((elements) =>
        elements.map((element) => element.getAttribute("data-testid") ?? ""),
      )),
    );
  }
  const invisible = await page
    .locator("[data-testid]")
    .evaluateAll((elements) =>
      elements
        .filter((element) => getComputedStyle(element).visibility === "hidden")
        .map((element) => element.getAttribute("data-testid") ?? ""),
    );
  return { masked: masked.sort(), invisible: invisible.sort() };
}

const rows = (page: Page): Locator[] => [page.locator('[data-testid^="row-"]')];
const DOCUMENT: Picture = { kind: "document" };

test("A1: a row partly under an opaque fixed surface is hidden; the surface's own row keeps its mask", async () => {
  await withPage(
    `<div class="row" data-testid="row-page-wide">page</div>
     <div class="row" style="width: 150px" data-testid="row-page-clear">page</div>
     <div class="panel" data-testid="panel">
       <div class="row" data-testid="row-panel">panel</div>
     </div>`,
    async (page) => {
      const settled = await settleMaskPaint(page, rows(page), DOCUMENT);
      assert.deepEqual(await outcome(page, settled.mask), {
        masked: ["row-page-clear", "row-panel"],
        invisible: ["row-page-wide"],
      });
      assert.deepEqual(settled.hidden, [{ element: "row-page-wide", reason: "under panel" }]);
    },
  );
});

test("A1: a mask inside a hidden element is not left to paint over nothing", async () => {
  await withPage(
    `<div class="row" data-testid="row-outer"><span data-testid="row-inner">in</span></div>
     <div class="panel" data-testid="panel"></div>`,
    async (page) => {
      const settled = await settleMaskPaint(page, rows(page), DOCUMENT);
      assert.deepEqual((await outcome(page, settled.mask)).masked, []);
    },
  );
});

test("A2: a row under a translucent scrim keeps its mask, with pointer events taken off the page", async () => {
  await withPage(
    `<div class="row" data-testid="row-under-scrim">page</div>
     <div class="scrim" data-testid="scrim"></div>
     <div class="panel" style="opacity: 0.5" data-testid="faded"><div style="height: 100%; background: #fff"></div></div>
     <script>document.body.style.pointerEvents = "none";</script>`,
    async (page) => {
      const settled = await settleMaskPaint(page, rows(page), DOCUMENT);
      assert.deepEqual(await outcome(page, settled.mask), {
        masked: ["row-under-scrim"],
        invisible: [],
      });
      assert.deepEqual(settled.hidden, []);
    },
  );
});

test("A3: a row a scroll frame cuts is hidden — in the page, and in a fixed panel at the viewport's edge", async () => {
  await withPage(
    `<div style="height: 100px; width: 150px; overflow: auto" data-testid="frame">
       <div style="height: 80px"></div>
       <div style="height: 60px" data-testid="row-cut">cut</div>
     </div>
     <div style="height: 600px"></div>
     <div class="panel" style="overflow: auto" data-testid="panel">
       <div style="height: 280px"></div>
       <div style="height: 60px" data-testid="row-panel-cut">cut</div>
     </div>`,
    async (page) => {
      const settled = await settleMaskPaint(page, rows(page), DOCUMENT);
      assert.deepEqual(await outcome(page, settled.mask), {
        masked: [],
        invisible: ["row-cut", "row-panel-cut"],
      });
      assert.deepEqual(settled.hidden, [
        { element: "row-cut", reason: "clipped by its frame" },
        { element: "row-panel-cut", reason: "clipped by its frame" },
      ]);
    },
  );
});

test("A4: rounded, abutting, under a stretched link, and below the fold all keep their masks", async () => {
  await withPage(
    `<div style="background: #ddd; padding: 0 8px">
       <div class="row" style="border-radius: 10px; background: #fff" data-testid="row-rounded">r</div>
       <div class="row" style="border-radius: 9999px; background: #fff" data-testid="row-pill">p</div>
     </div>
     <div style="border-radius: 12px; overflow: hidden; background: #eee">
       <div class="row" data-testid="row-in-rounded-frame-first">a</div>
       <div class="row" data-testid="row-in-rounded-frame-last">b</div>
     </div>
     <table style="border-collapse: collapse; width: 150px"><tbody>
       <tr data-testid="row-table"><td>a</td><td>b</td></tr>
     </tbody></table>
     <div style="height: 20.4px" data-testid="row-abut-1">a</div>
     <div style="height: 20.4px; background: #fff" data-testid="row-abut-2">b</div>
     <div style="position: relative">
       <a href="#" style="position: static"><span style="position: absolute; inset: 0"></span>go</a>
       <span data-testid="row-under-link">when</span>
     </div>
     <div style="position: sticky; top: 0; height: 30px; background: #fff" data-testid="stuck"></div>
     <div style="height: 700px"></div>
     <div class="row" data-testid="row-below-fold">below</div>
     <div style="height: 400px"></div>
     <div class="panel" data-testid="panel" style="left: 0; width: auto; top: 250px"></div>`,
    async (page) => {
      // The fixed surface covers the bottom of the viewport and the sticky bar
      // rides at its top, so both sit over the last row once the reader has
      // scrolled to it — and neither is there in a full-page capture.
      const settled = await settleMaskPaint(page, rows(page), DOCUMENT);
      assert.deepEqual(settled.hidden, []);
      assert.deepEqual((await outcome(page, settled.mask)).masked, [
        "row-abut-1",
        "row-abut-2",
        "row-below-fold",
        "row-in-rounded-frame-first",
        "row-in-rounded-frame-last",
        "row-pill",
        "row-rounded",
        "row-table",
        "row-under-link",
      ]);
    },
  );
});

test("A4: a row crossing the viewport's last pixel row at a fractional offset keeps its mask", async () => {
  await withPage(
    `<div style="height: 270.6px"></div>
     <div style="height: 38.25px" data-testid="row-on-the-edge">edge</div>
     <div style="height: 60px"></div>`,
    async (page) => {
      const settled = await settleMaskPaint(page, rows(page), DOCUMENT);
      assert.deepEqual(settled.hidden, []);
      assert.deepEqual((await outcome(page, settled.mask)).masked, ["row-on-the-edge"]);
    },
  );
});

test("A4: what rides with the viewport is not over a row below the fold in a full-page capture", async () => {
  for (const rider of [
    `<div class="panel" style="left: 0; width: auto" data-testid="rider"></div>`,
    `<div style="position: sticky; top: 0; height: 300px; background: #fff" data-testid="rider"></div>`,
  ]) {
    await withPage(
      `${rider}
       <div style="height: 700px"></div>
       <div class="row" data-testid="row-below-fold">below</div>
       <div style="height: 400px"></div>`,
      async (page) => {
        const settled = await settleMaskPaint(page, rows(page), DOCUMENT);
        assert.deepEqual(settled.hidden, [], rider);
        assert.deepEqual((await outcome(page, settled.mask)).masked, ["row-below-fold"]);
      },
    );
  }
});

test("R1: a row with only a line of pixels inside the picture keeps its mask on that line", async () => {
  for (const top of [298.4, 299.6]) {
    await withPage(
      `<div class="panel" style="overflow: hidden" data-testid="panel">
         <div style="height: ${top}px"></div>
         <div style="height: 60px" data-testid="row-panel-foot">foot</div>
       </div>`,
      async (page) => {
        const settled = await settleMaskPaint(page, rows(page), DOCUMENT);
        assert.deepEqual(
          await outcome(page, settled.mask),
          { masked: ["row-panel-foot"], invisible: [] },
          String(top),
        );
      },
    );
  }
});

/** The colour the full-page picture has at a document point, with no mask on it. */
async function pictureAt(page: Page, x: number, y: number): Promise<string> {
  const data = (await page.screenshot({ fullPage: true })).toString("base64");
  const reader = await browser.newPage();
  try {
    return await reader.evaluate(
      async (shot) => {
        const image = new Image();
        image.src = `data:image/png;base64,${shot.data}`;
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = image.width;
        canvas.height = image.height;
        const context = canvas.getContext("2d");
        if (context === null) throw new Error("no 2d context");
        context.drawImage(image, 0, 0);
        return Array.from(context.getImageData(shot.x, shot.y, 1, 1).data.slice(0, 3)).join(",");
      },
      { data, x, y },
    );
  } finally {
    await reader.close();
  }
}
const RED = "255,0,0";
const red = "background: #f00";
const filler = `<div style="height: 900px"></div>`;

// The reading scroll moves a fixed or sticky element, and what is
// inside one. Each shape first shows, on the unmasked full-page picture, whether
// the row is painted where the capture is taken.
interface MovedShape {
  readonly name: string;
  readonly body: string;
  /** A document point inside each row, and whether the picture paints the row there. */
  readonly rows: Readonly<Record<string, { x: number; y: number; painted: boolean }>>;
  readonly hidden: readonly HiddenMask[];
}
async function readMoved(shape: MovedShape): Promise<void> {
  await withPage(shape.body, async (page) => {
    for (const [row, at] of Object.entries(shape.rows)) {
      const colour = await pictureAt(page, at.x, at.y);
      assert.equal(colour === RED, at.painted, `${shape.name}: ${row} in the picture is ${colour}`);
    }
    const settled = await settleMaskPaint(page, rows(page), DOCUMENT);
    const invisible = shape.hidden.map(({ element }) => element).sort();
    assert.deepEqual(
      await outcome(page, settled.mask),
      {
        masked: Object.keys(shape.rows)
          .filter((row) => !invisible.includes(row))
          .sort(),
        invisible,
      },
      shape.name,
    );
    assert.deepEqual(settled.hidden, shape.hidden, shape.name);
  });
}

test("a sticky element the reading scroll sticks keeps its mask", async () => {
  await readMoved({
    name: "S2: a sticky row whose offset is past the middle of the viewport",
    body: `<div style="height: 500px"></div>
       <div class="row" style="position: sticky; top: 200px; ${red}" data-testid="row-sticky"></div>
       ${filler}`,
    rows: { "row-sticky": { x: 10, y: 510, painted: true } },
    hidden: [],
  });
  await readMoved({
    name: "S3: a sticky element taller than the viewport",
    body: `<div style="position: sticky; top: 0; height: 500px; ${red}" data-testid="row-tall"></div>
       ${filler}`,
    rows: { "row-tall": { x: 10, y: 450, painted: true } },
    hidden: [],
  });
});

test("a row below the fold inside a tall sticky rail keeps its mask", async () => {
  await readMoved({
    name: "S4",
    body: `<div style="position: sticky; top: 0; height: 500px; background: #fff" data-testid="rail">
         <div class="row" style="${red}" data-testid="row-rail-top"></div>
         <div style="height: 380px"></div>
         <div class="row" style="${red}" data-testid="row-rail-low"></div>
       </div>
       ${filler}`,
    rows: {
      "row-rail-top": { x: 10, y: 10, painted: true },
      "row-rail-low": { x: 10, y: 410, painted: true },
    },
    hidden: [],
  });
  // An ancestor that hides its overflow and has no box cuts nothing.
  await readMoved({
    name: "S4 under boxless ancestors that hide their overflow",
    body: `<div style="position: sticky; top: 0; height: 500px; background: #fff" data-testid="rail">
         <div style="display: contents; overflow: hidden">
           <div style="height: 440px"></div>
           <div class="row" style="${red}" data-testid="row-rail-boxless"></div>
         </div>
         <span style="overflow: hidden"><span style="display: inline-block; width: 100px; height: 20px; ${red}" data-testid="row-rail-inline"></span></span>
       </div>
       ${filler}`,
    rows: {
      "row-rail-boxless": { x: 10, y: 450, painted: true },
      "row-rail-inline": { x: 10, y: 470, painted: true },
    },
    hidden: [],
  });
  // A modal puts `overflow: hidden` on `body`; the viewport takes it, and the
  // full-page picture still shows what lies past `body`'s own box.
  await readMoved({
    name: "S4 in a page whose body is one viewport tall and hides its overflow",
    body: `<style>html, body { height: 100%; } body { overflow: hidden; }</style>
       <div>
         <div style="position: sticky; top: 0; height: 500px; background: #fff" data-testid="rail">
           <div style="height: 400px"></div>
           <div class="row" style="${red}" data-testid="row-rail-low"></div>
         </div>
         ${filler}
       </div>`,
    rows: { "row-rail-low": { x: 10, y: 410, painted: true } },
    hidden: [],
  });
});

test("a fixed element past the viewport's foot, and a row inside one, keep their masks", async () => {
  await readMoved({
    name: "F1: a row below the fold in a fixed box no frame cuts",
    body: `${filler}
       <div style="position: fixed; top: 0; left: 0; width: 200px; height: 500px; background: #fff" data-testid="box">
         <div style="height: 400px"></div>
         <div class="row" style="${red}" data-testid="row-box-low"></div>
       </div>`,
    rows: { "row-box-low": { x: 10, y: 410, painted: true } },
    hidden: [],
  });
  await readMoved({
    name: "F1 inside a frame above the fixed box, which does not cut it",
    body: `${filler}
       <div style="height: 100px; overflow: hidden" data-testid="frame">
         <div style="position: fixed; top: 0; left: 0; width: 200px; height: 500px; background: #fff" data-testid="box">
           <div style="height: 400px"></div>
           <div class="row" style="${red}" data-testid="row-box-low"></div>
         </div>
       </div>`,
    rows: { "row-box-low": { x: 10, y: 410, painted: true } },
    hidden: [],
  });
  await readMoved({
    name: "F2: a fixed element across the viewport's foot",
    body: `${filler}
       <div style="position: fixed; top: 250px; left: 0; width: 200px; height: 100px; ${red}" data-testid="row-fixed"></div>`,
    rows: { "row-fixed": { x: 10, y: 340, painted: true } },
    hidden: [],
  });
});

test("a row a fixed panel's frame cuts is hidden as clipped, whatever the page has under it", async () => {
  await readMoved({
    name: "F3",
    body: `<div style="height: 900px; background: #eee" data-testid="page-surface"></div>
       <div class="panel" style="overflow: auto" data-testid="panel">
         <div style="height: 280px"></div>
         <div style="height: 60px; ${red}" data-testid="row-panel-cut"></div>
       </div>`,
    rows: { "row-panel-cut": { x: 300, y: 320, painted: false } },
    hidden: [{ element: "row-panel-cut", reason: "clipped by its frame" }],
  });
});

test("a small sticky row below the fold, and a bar stuck to the viewport's foot, keep their masks", async () => {
  await readMoved({
    name: "S1",
    body: `<div style="height: 500px"></div>
       <div class="row" style="position: sticky; top: 0; ${red}" data-testid="row-sticky"></div>
       ${filler}`,
    rows: { "row-sticky": { x: 10, y: 510, painted: true } },
    hidden: [],
  });
  await readMoved({
    name: "S5",
    body: `${filler}
       <div class="row" style="position: sticky; bottom: 0; ${red}" data-testid="row-bar"></div>`,
    rows: { "row-bar": { x: 10, y: 290, painted: true } },
    hidden: [],
  });
});

test("a surface over the part inside the viewport still hides a row the scroll would move", async () => {
  await readMoved({
    name: "a fixed box's row, covered at the viewport's foot",
    body: `${filler}
       <div style="position: fixed; top: 0; left: 0; width: 200px; height: 500px; background: #fff" data-testid="box">
         <div style="height: 280px"></div>
         <div style="height: 60px; ${red}" data-testid="row-box-covered"></div>
       </div>
       <div style="position: fixed; top: 270px; left: 0; width: 200px; height: 30px; background: #00f" data-testid="cover"></div>`,
    rows: { "row-box-covered": { x: 10, y: 320, painted: true } },
    hidden: [{ element: "row-box-covered", reason: "under cover" }],
  });
});

test("A5: a row with no part in the picture is neither hidden nor masked", async () => {
  const body = `<div class="row" data-testid="row-in">in</div>
     <div class="row" style="position: absolute; left: -500px; width: 100px" data-testid="row-off-left">off</div>
     <div style="height: 700px"></div>
     <div class="row" data-testid="row-below-fold">below</div>`;
  await withPage(body, async (page) => {
    const settled = await settleMaskPaint(page, rows(page), DOCUMENT);
    assert.deepEqual(await outcome(page, settled.mask), {
      masked: ["row-below-fold", "row-in"],
      invisible: [],
    });
  });
  await withPage(body, async (page) => {
    const settled = await settleMaskPaint(page, rows(page), { kind: "viewport" });
    assert.deepEqual(await outcome(page, settled.mask), { masked: ["row-in"], invisible: [] });
    assert.deepEqual(settled.hidden, []);
  });
});

/** Everything the reading may have left on the page. */
async function traces(page: Page) {
  return page.evaluate(() => ({
    marks: document.querySelectorAll("[data-vrt-mask], [data-vrt-mask-style]").length,
    scroll: [window.scrollX, window.scrollY],
    bodyPointerEvents: document.body.style.pointerEvents,
    invisible: [...document.querySelectorAll("*")].filter(
      (element) => getComputedStyle(element).visibility === "hidden",
    ).length,
    inline: document.querySelector('[data-testid="row-page-wide"]')?.getAttribute("style"),
  }));
}

const RESTORE_BODY = `<div style="height: 60px"></div>
  <div class="row" style="color: red" data-testid="row-page-wide">page</div>
  <div style="height: 900px"></div>
  <div class="row" data-testid="row-below-fold">below</div>
  <div class="panel" data-testid="panel"></div>
  <script>document.body.style.pointerEvents = "none"; window.scrollTo(0, 40);</script>`;
const CLEAN = {
  marks: 0,
  scroll: [0, 40],
  bodyPointerEvents: "none",
  invisible: 0,
  inline: "color: red",
};

test("A6: the page is put back after the capture, and after a capture that failed", async () => {
  await withPage(RESTORE_BODY, async (page) => {
    assert.deepEqual(await traces(page), CLEAN);
    const settled = await settleMaskPaint(page, rows(page), DOCUMENT);
    // The reading scrolled to the far row and came back before returning.
    assert.deepEqual(await traces(page), { ...CLEAN, marks: 2, invisible: 1 });
    await settled.restore();
    assert.deepEqual(await traces(page), CLEAN);
  });

  await withPage(RESTORE_BODY, async (page) => {
    let during: Awaited<ReturnType<typeof traces>> | undefined;
    await assert.rejects(
      shootSettled(
        page,
        "page-x.png",
        { fullPage: true, mask: rows(page) },
        {
          capture: async () => {
            during = await traces(page);
            throw new Error("the capture differs");
          },
          note: () => {},
        },
      ),
      /the capture differs/,
    );
    assert.deepEqual(during, { ...CLEAN, marks: 2, invisible: 1 });
    assert.deepEqual(await traces(page), CLEAN);
  });

  await withPage(RESTORE_BODY, async (page) => {
    let during: Awaited<ReturnType<typeof traces>> | undefined;
    await shootSettled(
      page,
      "page-x.png",
      { fullPage: true, mask: rows(page) },
      {
        capture: async () => {
          during = await traces(page);
        },
        note: () => {},
      },
    );
    assert.deepEqual(during, { ...CLEAN, marks: 2, invisible: 1 });
    assert.deepEqual(await traces(page), CLEAN);
  });
});

test("A1: a row the page mounts afresh after the reading falls back to being masked", async () => {
  await withPage(
    `<div class="row" data-testid="row-page-wide">page</div>
     <div class="panel" data-testid="panel"></div>`,
    async (page) => {
      const settled = await settleMaskPaint(page, rows(page), DOCUMENT);
      assert.deepEqual((await outcome(page, settled.mask)).masked, []);
      await page.getByTestId("row-page-wide").evaluate((row) => {
        row.outerHTML = '<div class="row" data-testid="row-remounted">page</div>';
      });
      assert.deepEqual((await outcome(page, settled.mask)).masked, ["row-remounted"]);
    },
  );
});

const CLOCK = CLOCK_DERIVED_SURFACES.find((row) => row.onlyWhen === undefined);
assert.ok(CLOCK, "the registry has a row with no instance filter");
const CLOCK_TESTID = /data-testid="([^"]+)"/.exec(CLOCK.selector)?.[1];
assert.ok(CLOCK_TESTID, `a plain testid selector: ${CLOCK.selector}`);

test("text that paints past its masked box does not reach the picture, and is put back", async () => {
  const shoot = async (date: string): Promise<Buffer> => {
    let picture: Buffer | undefined;
    await withPage(
      `<div class="row" data-testid="row-date" style="margin-left: 40px; text-indent: -4px">${date}</div>`,
      async (page) => {
        const before = await page.content();
        await shootSettled(
          page,
          "page-x.png",
          { fullPage: true, mask: rows(page) },
          {
            capture: async (mask) => {
              picture = await page.screenshot({ fullPage: true, mask });
            },
            note: () => {},
          },
        );
        assert.equal(await page.content(), before);
      },
    );
    assert.ok(picture);
    return picture;
  };
  assert.ok((await shoot("January 1, 2027")).equals(await shoot("December 31, 2026")));
});

test("A7: a registered render inside a hidden element is not demanded, and the shot records the hiding", async () => {
  await withPage(
    `<div class="row" data-testid="row-page-wide"><span data-testid="${CLOCK_TESTID}">3d</span></div>
     <div class="panel" data-testid="panel"></div>`,
    async (page) => {
      const notes: HiddenMask[] = [];
      const captured: string[][] = [];
      await shootSettled(
        page,
        "page-x.png",
        { fullPage: true, mask: rows(page) },
        {
          capture: async (mask) => {
            captured.push((await outcome(page, mask)).masked);
          },
          note: (hidden) => notes.push(hidden),
        },
      );
      assert.deepEqual(captured, [[]]);
      assert.deepEqual(notes, [{ element: "row-page-wide", reason: "under panel" }]);
    },
  );
});

test("A7: a registered render that is visible and unmasked still fails the shot in the same words", async () => {
  await withPage(
    `<div class="row" data-testid="row-page-wide">page</div>
     <div class="row" style="width: 150px"><span data-testid="${CLOCK_TESTID}">3d</span></div>
     <div class="panel" data-testid="panel"></div>`,
    async (page) => {
      let captures = 0;
      await assert.rejects(
        shootSettled(
          page,
          "page-x.png",
          { fullPage: true, mask: rows(page) },
          {
            capture: async () => {
              captures += 1;
            },
            note: () => {},
          },
        ),
        /page-x\.png: 1 clock-driven render\(s\) are in this shot with no mask over them\./,
      );
      assert.equal(captures, 0);
      assert.equal((await traces(page)).marks, 0);
    },
  );
});

const NO_SEAT = { capture: async () => {}, note: () => {} };

test("R4: the clock check runs after the hiding — a visible render in a hidden row's box is not answered by it", async () => {
  await withPage(
    `<div class="row" data-testid="row-page-wide">page</div>
     <span style="position: absolute; top: 0; left: 0; z-index: 1" data-testid="${CLOCK_TESTID}">3d</span>
     <div class="panel" data-testid="panel"></div>`,
    async (page) => {
      await assert.rejects(
        shootSettled(page, "page-x.png", { fullPage: true, mask: rows(page) }, NO_SEAT),
        /1 clock-driven render\(s\) are in this shot with no mask over them\./,
      );
    },
  );
});

test("R3: a masked row outside the picture still answers for the registered render inside it", async () => {
  await withPage(
    `<div style="height: 700px"></div>
     <div class="row" data-testid="row-below-fold"><span data-testid="${CLOCK_TESTID}">3d</span></div>`,
    async (page) => {
      const captured: string[][] = [];
      await shootSettled(
        page,
        "page-x.png",
        { fullPage: false, mask: rows(page) },
        {
          capture: async (mask) => {
            captured.push((await outcome(page, mask)).masked);
          },
          note: () => {},
        },
      );
      assert.deepEqual(captured, [[]]);
    },
  );
});

test("an element capture reads as its viewport part: masks inside it only, its box inside the viewport, and alone hides the rest until it is done", async () => {
  const CARD = `<div class="scrim" data-testid="scrim"></div>
     <div class="row" data-testid="row-page">page</div>
     <div style="position: fixed; top: 40px; left: 40px; width: 200px; height: 120px" data-testid="frame">
       <div style="height: 100%; background: #fff" data-testid="card">
         <div class="row" data-testid="row-in">in</div>
       </div>
     </div>`;
  const shown = (page: Page) =>
    page.locator("[data-testid]").evaluateAll((elements) =>
      elements
        .filter((element) => getComputedStyle(element).visibility === "visible")
        .map((element) => element.getAttribute("data-testid") ?? "")
        .sort(),
    );
  const everything = ["card", "frame", "row-in", "row-page", "scrim"];

  await withPage(CARD, async (page) => {
    const card = page.getByTestId("card");
    // A mask on the page under the card holds pixels of a picture without it.
    await assert.rejects(
      shootSettled(card, "page-x.png", { mask: rows(page), alone: true }, NO_SEAT),
      /takes masks only as its own viewport part[\s\S]*a mask outside the captured element: row-page/,
    );
    assert.deepEqual(await shown(page), everything);

    // Inside it, the mask lands, and alone leaves the card, the frame it sits
    // in and what is inside it — and puts the rest back after the capture.
    const captured: { masked: string[]; shown: string[] }[] = [];
    await shootSettled(
      card,
      "page-x.png",
      { mask: [page.getByTestId("row-in")], alone: true },
      {
        capture: async (mask) => {
          // The capture mounts its mask rectangles on the document's root.
          await page.evaluate(() => {
            const glass = document.createElement("div");
            glass.dataset.testid = "glass";
            document.documentElement.append(glass);
          });
          captured.push({ masked: (await outcome(page, mask)).masked, shown: await shown(page) });
          await page.getByTestId("glass").evaluate((glass) => glass.remove());
        },
        note: () => {},
      },
    );
    assert.deepEqual(captured, [
      { masked: ["row-in"], shown: ["card", "frame", "glass", "row-in"] },
    ]);
    assert.deepEqual(await shown(page), everything);

    // A capture that failed puts it back too.
    await assert.rejects(
      shootSettled(
        card,
        "page-x.png",
        { alone: true },
        {
          capture: async () => {
            throw new Error("the capture differs");
          },
          note: () => {},
        },
      ),
      /the capture differs/,
    );
    assert.deepEqual(await shown(page), everything);
    assert.equal(
      await page.evaluate(
        () => document.querySelectorAll("[data-vrt-alone], [data-vrt-alone-style]").length,
      ),
      0,
    );
  });

  // A box past the viewport's edge would scroll before the capture.
  await withPage(
    `<div style="height: 400px" data-testid="tall"><div class="row" data-testid="row-in">in</div></div>`,
    async (page) => {
      await assert.rejects(
        shootSettled(page.getByTestId("tall"), "sg-x.png", { mask: rows(page) }, NO_SEAT),
        /is not inside the 400×300 viewport/,
      );
      // Without a mask, nothing is read and the capture goes ahead as before.
      await shootSettled(page.getByTestId("tall"), "sg-x.png", {}, NO_SEAT);
    },
  );
});
