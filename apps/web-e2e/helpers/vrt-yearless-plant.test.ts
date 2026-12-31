/**
 * The planting, on small pages in a real Chromium: which boxes it reads as
 * moved once the masked dates carry their year, what it leaves alone, that the
 * page is as it was afterwards, and that the shooter fails the shot on it
 * before the capture.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { type Browser, chromium, type Page } from "@playwright/test";
import { YEARLESS_PLANTED_DATE } from "./vrt-clock-registry.ts";
import type { Picture } from "./vrt-mask-paint.ts";
import { shootSettled } from "./vrt-shoot.ts";
import {
  type PlantedYear,
  plantedYearHolds,
  plantYear,
  reportPlantedYear,
} from "./vrt-yearless-paint.ts";

const VIEWPORT = { width: 400, height: 300 };
// Monospace, so a width is a number of characters on every platform.
const BASE = `<!doctype html><style>
  * { box-sizing: border-box; }
  html, body { margin: 0; background: #fff; font: 12px/20px monospace; }
  p { margin: 0; }
  .sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
    overflow: hidden; clip-path: inset(50%); white-space: nowrap; border-width: 0; }
  .held { display: inline-block; width: 60px; overflow: hidden; white-space: nowrap; }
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

/** Planted with the masks on `[data-mask]`. */
function plant(page: Page): Promise<PlantedYear> {
  return plantYear(page, [page.locator("[data-mask]")], null, DOCUMENT);
}

/** Every text node of the page, in order. */
function textOf(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const all: string[] = [];
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      all.push((node as Text).data);
    }
    return all;
  });
}

test("a masked span as wide as its text pushes what stands beside it; the same span with its box held does not", async () => {
  await withPage(
    `<div><span data-testid="label" data-mask>1/17</span><span data-testid="beside"> confirmed</span></div>`,
    async (page) => {
      const planted = await plant(page);
      assert.equal(plantedYearHolds(planted), false);
      assert.deepEqual(
        planted.moved.map((one) => `${one.element}${one.masked ? " (masked)" : ""}`),
        ["label (masked)", "beside"],
      );
      const beside = planted.moved[1];
      assert.ok(beside !== undefined && beside.after.x > beside.before.x);
      assert.deepEqual(planted.bare, []);
    },
  );
  await withPage(
    `<div><span class="held" data-testid="label" data-mask>1/17</span><span data-testid="beside"> confirmed</span></div>`,
    async (page) => {
      const planted = await plant(page);
      assert.deepEqual(planted.planted, [{ text: "1/17", element: "label" }]);
      assert.equal(planted.movedCount, 0);
      assert.equal(plantedYearHolds(planted), true);
    },
  );
});

test("a box held without cutting its overflow keeps every box and shows the planted date past its mask", async () => {
  await withPage(
    `<div><span class="held" style="overflow: visible" data-testid="label" data-mask>1/17</span></div>`,
    async (page) => {
      const planted = await plant(page);
      assert.equal(planted.movedCount, 0);
      assert.deepEqual(
        planted.bare.map(({ text, element }) => ({ text, element })),
        [{ text: "1/17", element: "label" }],
      );
      assert.equal(plantedYearHolds(planted), false);
    },
  );
});

test("what the longer date pushes past its mask is read too: the words after it, the element beside it, the line below", async () => {
  // Each box is held, and the date itself stays inside it.
  const cases: [string, PlantedYear["bare"][number]["text"], string][] = [
    [
      `<span class="held" style="width: 120px; overflow: visible" data-testid="label" data-mask>1/17(Sun)12:00 confirmed</span>`,
      "1/17(Sun)12:00 confirmed",
      "label",
    ],
    [
      `<span class="held" style="width: 100px; overflow: visible" data-testid="label" data-mask><span>1/17</span><b data-testid="verb">confirmed</b></span>`,
      "confirmed",
      "verb",
    ],
    [
      `<p style="width: 200px; height: 20px" data-testid="line" data-mask>slot 1/17 12:00 to 13:00</p>`,
      "slot 1/17 12:00 to 13:00",
      "line",
    ],
  ];
  for (const [body, text, element] of cases) {
    await withPage(`<div>${body}</div>`, async (page) => {
      const planted = await plant(page);
      assert.equal(planted.movedCount, 0, body);
      assert.ok(
        planted.bare.some((one) => one.text === text && one.element === element),
        `${body}: ${JSON.stringify(planted.bare)}`,
      );
      assert.equal(plantedYearHolds(planted), false);
    });
  }
  // The second case again with the overflow cut: nothing shows, and it holds.
  await withPage(
    `<div><span class="held" style="width: 100px" data-mask><span>1/17</span><b>confirmed</b></span></div>`,
    async (page) => {
      assert.equal(plantedYearHolds(await plant(page)), true);
    },
  );
});

test("a row held to one line of a fractional height cuts at its own edge, not at its rounded client height", async () => {
  // The lane's single-line rows: the longer date wraps the row's tail onto a
  // second line the row cuts off, and the row's height is not a whole pixel.
  // 4 + 18 characters and the gap fit 200px at this size; 10 + 18 do not.
  await withPage(
    `<ul style="margin: 0; padding: 0; list-style: none; width: 200px" data-testid="events" data-mask>
       <li style="display: flex; flex-wrap: wrap; gap: 0 8px; height: 19.5px; line-height: 19.5px; overflow: hidden">
         <span>1/17</span><span data-testid="tail">xxxxxxxxxxxxxxxxxx</span>
       </li>
     </ul>`,
    async (page) => {
      const planted = await plant(page);
      assert.deepEqual(planted.bare, []);
      assert.equal(plantedYearHolds(planted), true);
    },
  );
});

test("a box that moves counts whether or not the picture shows it: what it pushes may be text with no element of its own", async () => {
  const cases = [
    // The words beside an invisible date are bare text of the paragraph.
    `<p style="width: 300px"><span style="visibility: hidden" data-testid="unseen">1/17</span> shown words</p>`,
    // The same span as the shooter leaves a mask it took out from under a surface.
    `<p style="width: 300px"><span style="visibility: hidden" data-testid="unseen" data-mask>1/17</span> shown words</p>`,
    // An element inside visually hidden text.
    `<span class="sr-only">Free <b data-testid="unseen">12/2</b>(Wed)</span>`,
  ];
  for (const body of cases) {
    await withPage(body, async (page) => {
      const planted = await plant(page);
      assert.deepEqual(
        planted.moved.map((one) => one.element),
        ["unseen"],
        body,
      );
      assert.equal(plantedYearHolds(planted), false);
    });
  }
});

test("the written date is read on its own: text already past its mask does not hide a date that joins it", async () => {
  // The frame cuts the line at the same place before and after, so the text
  // node's painted boxes are the same; the date's own characters are not.
  await withPage(
    `<div style="width: 100px; overflow: hidden; white-space: nowrap"><span class="held" style="overflow: visible" data-testid="label" data-mask>1/17 confirmed aaaa bbbb</span></div>`,
    async (page) => {
      const planted = await plant(page);
      assert.equal(planted.movedCount, 0);
      assert.deepEqual(
        planted.bare.map(({ text, element }) => ({ text, element })),
        [{ text: "1/17 confirmed aaaa bbbb", element: "label" }],
      );
    },
  );
});

test("an element under a mask that the longer date pushes past it is read by its own box", async () => {
  const chips = [
    `<i data-testid="chip" style="display: inline-block; width: 30px; height: 10px; background: #000"></i>`,
    // All border: its own overflow frame is empty, and does not cut its own box.
    `<i data-testid="chip" style="display: inline-block; width: 0; height: 10px; overflow: hidden; border-left: 30px solid #000"></i>`,
  ];
  for (const chip of chips) {
    await withPage(
      `<div><span class="held" style="width: 80px; overflow: visible" data-mask><span>1/17</span>${chip}</span></div>`,
      async (page) => {
        const planted = await plant(page);
        assert.equal(planted.movedCount, 0);
        assert.deepEqual(
          planted.bare.map(({ text, element }) => ({ text, element })),
          [{ text: null, element: "chip" }],
          chip,
        );
      },
    );
  }
});

test("a rule or a statement that holds the shape is not text, and is not written over", async () => {
  await withPage(
    `<style>.ratio { aspect-ratio: 4/3; width: 40px; }</style>
     <div class="ratio" data-testid="ratio"></div>
     <script>window.label = "1/17(Sun)";</script>`,
    async (page) => {
      const planted = await plant(page);
      assert.deepEqual(planted.planted, []);
      assert.equal(plantedYearHolds(planted), true);
      assert.deepEqual(await shoot(page, []), { captures: 1, plantings: 0, error: null });
    },
  );
});

test("each of the four readings fails the shot on its own", () => {
  const size = { width: 400, height: 300 };
  const box = { x: 1, y: 2, width: 3, height: 4 };
  const held: PlantedYear = {
    planted: [{ text: "1/17", element: "label" }],
    movedCount: 0,
    moved: [],
    page: { before: size, after: size },
    bare: [],
    restored: true,
  };
  assert.equal(plantedYearHolds(held), true);
  assert.equal(plantedYearHolds({ ...held, movedCount: 1 }), false);
  assert.equal(
    plantedYearHolds({ ...held, page: { before: size, after: { ...size, height: 320 } } }),
    false,
  );
  assert.equal(
    plantedYearHolds({ ...held, page: { before: size, after: { ...size, width: 420 } } }),
    false,
  );
  assert.equal(
    plantedYearHolds({ ...held, bare: [{ text: null, element: "chip", rect: box }] }),
    false,
  );
  assert.equal(plantedYearHolds({ ...held, restored: false }), false);
});

test("a masked paragraph across the page holds while the longer text fits its line, and grows the page when it wraps", async () => {
  const tail = `<div style="height: 400px" data-testid="below"></div>`;
  await withPage(
    `<p data-testid="line" data-mask>slot 1/17 12:00 to 13:00</p>${tail}`,
    async (page) => {
      assert.equal(plantedYearHolds(await plant(page)), true);
    },
  );
  // 24 characters fit 200px at this size; 30 do not.
  await withPage(
    `<p style="width: 200px" data-testid="line" data-mask>slot 1/17 12:00 to 13:00</p>${tail}`,
    async (page) => {
      const planted = await plant(page);
      assert.equal(plantedYearHolds(planted), false);
      assert.deepEqual(
        planted.moved.map((one) => one.element),
        ["line", "below"],
      );
      assert.equal(planted.page.after.height, planted.page.before.height + 20);
      assert.match(
        reportPlantedYear("page-x.png", planted),
        new RegExp(
          `the page went from 400x${planted.page.before.height} to 400x${planted.page.after.height}\\.`,
        ),
      );
    },
  );
});

test("what is planted: every year-less month/day no ledger row reaches, painted or not — never a date with its year, never a ledger element", async () => {
  await withPage(
    `<p data-testid="full" data-mask>Received 1/17/2026</p>
     <span data-testid="member-added-1">1/21 added</span>
     <p data-testid="decision-evaluation-progress">Interview feedback: 1/3 received</p>
     <span class="sr-only" data-testid="sr">Available 12/2(Wed)12:00–14:00</span>
     <p data-testid="range" data-mask>10/26–11/22</p>
     <p style="visibility: hidden" data-testid="hidden">1/19</p>`,
    async (page) => {
      const planted = await plant(page);
      assert.deepEqual(planted.planted, [
        { text: "Available 12/2(Wed)12:00–14:00", element: "sr" },
        { text: "10/26–11/22", element: "range" },
        { text: "1/19", element: "hidden" },
      ]);
      // Visually hidden text keeps its one pixel, and the paragraphs their lines.
      assert.equal(plantedYearHolds(planted), true);
    },
  );
});

test("the text written is the planted date over each match, and it is on the page while the boxes are read", async () => {
  await withPage(`<p data-testid="range" data-mask>10/26–11/22 inclusive</p>`, async (page) => {
    await page.evaluate(() => {
      const real = Element.prototype.getBoundingClientRect;
      const seen = new Set<string>();
      Element.prototype.getBoundingClientRect = function () {
        seen.add(document.body.textContent ?? "");
        return real.call(this);
      };
      (window as unknown as { seen: Set<string> }).seen = seen;
    });
    await plant(page);
    const seen = await page.evaluate(() => [...(window as unknown as { seen: Set<string> }).seen]);
    assert.deepEqual(seen, [
      "10/26–11/22 inclusive",
      `${YEARLESS_PLANTED_DATE}–${YEARLESS_PLANTED_DATE} inclusive`,
    ]);
  });
});

test("the page reads the same afterwards, character for character — held, failed, and when a reading throws", async () => {
  const body = `<div><span data-testid="label" data-mask>Set 1/17(Sun)12:00</span><span> confirmed</span></div>
     <p data-testid="line" data-mask>  Interview dates\n 10/26–11/22 </p>
     <span class="sr-only">12/2(Wed)</span>`;
  await withPage(body, async (page) => {
    const text = await textOf(page);
    const planted = await plant(page);
    assert.equal(plantedYearHolds(planted), false);
    assert.equal(planted.restored, true);
    assert.deepEqual(await textOf(page), text);

    // A reading that throws once the planted text is on the page.
    await page.evaluate((needle) => {
      const real = Element.prototype.getBoundingClientRect;
      Element.prototype.getBoundingClientRect = function () {
        if ((document.body.textContent ?? "").includes(needle)) throw new Error("no box today");
        return real.call(this);
      };
    }, YEARLESS_PLANTED_DATE);
    await assert.rejects(plant(page), /no box today/);
    assert.deepEqual(await textOf(page), text);
  });
  await withPage(`<p data-testid="line" data-mask>10/26–11/22</p>`, async (page) => {
    const text = await textOf(page);
    assert.equal(plantedYearHolds(await plant(page)), true);
    assert.deepEqual(await textOf(page), text);
  });
});

/** The shooter over `page`, counting captures and plantings. */
async function shoot(
  page: Page,
  masked: string[],
): Promise<{ captures: number; plantings: number; error: Error | null }> {
  let captures = 0;
  let plantings = 0;
  const evaluate = page.evaluate.bind(page);
  page.evaluate = ((fn: unknown, arg: unknown) => {
    if (typeof arg === "object" && arg !== null && "plant" in arg && arg.plant !== null) {
      plantings += 1;
    }
    return evaluate(fn as never, arg as never);
  }) as Page["evaluate"];
  let error: Error | null = null;
  try {
    await shootSettled(
      page,
      "page-x.png",
      { fullPage: true, mask: masked.map((testId) => page.getByTestId(testId)) },
      {
        capture: async () => {
          captures += 1;
        },
        note: () => {},
      },
    );
  } catch (thrown) {
    error = thrown as Error;
  } finally {
    page.evaluate = evaluate;
  }
  return { captures, plantings, error };
}

test("a page with no year-less month/day to plant is shot without the planting's trip to the page", async () => {
  await withPage(
    `<p data-testid="full" data-mask>Received 1/17/2026</p>
     <span data-testid="member-added-1">1/21 added</span>
     <p data-testid="time">12:00–13:00 3 items</p>`,
    async (page) => {
      assert.deepEqual(await shoot(page, ["full"]), { captures: 1, plantings: 0, error: null });
    },
  );
  // The control: one masked date, one trip.
  await withPage(`<p data-testid="line">Received on 1/17</p>`, async (page) => {
    assert.deepEqual(await shoot(page, ["line"]), { captures: 1, plantings: 1, error: null });
  });
});

test("the shooter fails the shot before the capture, and names the text, the boxes and the two answers", async () => {
  await withPage(
    `<div><span data-testid="label">Set 1/17(Sun)</span><span data-testid="beside"> confirmed</span></div>`,
    async (page) => {
      const { captures, plantings, error } = await shoot(page, ["label"]);
      assert.equal(captures, 0);
      assert.equal(plantings, 1);
      assert.ok(error !== null);
      assert.match(
        error.message,
        /^page-x\.png: with the year on its 1 year-less month\/day text\(s\) \(“12\/28\/2028” written over each\), this shot does not hold still\./,
      );
      assert.match(error.message, /“Set 1\/17\(Sun\)” @ label/);
      assert.match(error.message, /2 box\(es\) outside the masks moved:/);
      assert.match(error.message, / {2}- label \(masked\)\n {6}x=0 y=\d+ w=[\d.]+ h=[\d.]+ → x=0 /);
      assert.match(error.message, / {2}- beside\n/);
      assert.match(error.message, /helpers\/vrt-clock-css\.ts/);
      assert.match(error.message, /widen the mask to the row/);
      assert.match(error.message, /Do not answer this by moving the seed instant/);
    },
  );
});

test("the report counts what it does not list, and says when the page did not come back", () => {
  const box = { x: 1, y: 2, width: 3, height: 4 };
  const message = reportPlantedYear("page-x.png", {
    planted: Array.from({ length: 10 }, (_, index) => ({ text: `1/${index + 1}`, element: "row" })),
    movedCount: 12,
    moved: [{ element: "beside", masked: false, before: box, after: { ...box, x: 9 } }],
    page: { before: { width: 400, height: 300 }, after: { width: 400, height: 300 } },
    bare: [
      { text: "1/17", element: "label", rect: box },
      { text: null, element: "chip", rect: box },
    ],
    restored: false,
  });
  assert.match(message, / {2}- “1\/8” @ row\n {2}… and 2 more\n/);
  assert.doesNotMatch(message, /“1\/9”/);
  // One of the twelve is listed, so eleven are not.
  assert.match(message, /x=1 y=2 w=3 h=4 → x=9 y=2 w=3 h=4\n {2}… and 11 more\n/);
  assert.match(message, /2 thing\(s\) come to be painted outside every mask:/);
  assert.match(message, / {2}- “1\/17” @ label\n {6}box: x=1 y=2 w=3 h=4\n/);
  assert.match(message, / {2}- the box of chip\n/);
  assert.match(message, /did not read the same again once the text was put back/);
  assert.doesNotMatch(message, /the page went from/);
});
