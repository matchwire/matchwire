import {
  type Browser,
  type BrowserContext,
  expect,
  type Locator,
  type Page,
  type Request,
  test,
} from "@playwright/test";
import { openStableTarget } from "../../helpers/axe-stable-target";
import { E2E_PORT } from "../../helpers/db";
import {
  COARSE_TARGET_MIN_PX,
  collectPressableTargets,
  EDGE_BAND_TOLERANCE_PX,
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

/**
 * The centred dialogs open only after an action, so the stable-face walks
 * never draw them. This spec opens all five — the avatar crop, the job
 * switcher, the member invite, the SSO registration and the import rail's
 * connector picker — in its own `hasTouch` contexts on a low portrait phone,
 * a phone held sideways and the lane's own mobile size, and reads the card's
 * box (D-283): the open card lies inside the viewport, in its middle, with its
 * title and “× Close” in view, never scrolls sideways, and the card's own scroll ends
 * on its last control. The crop frame stays a square inside the card and the
 * picture follows a finger at the frame's drawn size.
 *
 * The connector picker is drawn only by the lane's second server, the one
 * that carries the import sources' clients, for the admin whose Notion row
 * is live. Its search is answered here, in the browser, with made-up names:
 * that row is live, so a search the server received would go on to Notion.
 * The face's context therefore ends every request that is not a GET or a
 * HEAD itself, wherever it is addressed, and the spec reads the wire apart
 * from that: such a request this context did not end, or any request to
 * another origin, is red. With the
 * answer drawn, the same open card is read twice more: a long name folds
 * inside its row and is never cut (D-335), and every pressable target of the
 * card reaches 44×44 without crossing another (D-207).
 *
 * Nothing is saved, so the seeded world the other specs read does not move.
 * Only `mobile-light` runs it — a box does not change with the theme.
 *
 * What it does not read of the picker: the lane with no connection, the
 * English card, a mouse, the Google Drive card (its seeded grant is dead),
 * the server's side of the search, and a list long enough to scroll inside
 * a card that scrolls too.
 */

type Face = "crop" | "switcher" | "invite" | "sso" | "picker";

/**
 * `scrolls` names the faces whose content is taller than the viewport by a
 * margin no font can close (35px and more as measured), `holds` the ones that
 * fit with as much to spare. A face in neither list is read both ways: the
 * member invite on the sideways phone overflows by 18px here, which one
 * wrapped line would turn around.
 */
const SIZES: readonly {
  width: number;
  height: number;
  scrolls: readonly Face[];
  holds: readonly Face[];
}[] = [
  { width: 320, height: 568, scrolls: ["crop", "sso"], holds: ["switcher", "invite"] },
  { width: 844, height: 390, scrolls: ["crop", "sso", "picker"], holds: ["switcher"] },
  { width: 390, height: 844, scrolls: [], holds: ["crop", "switcher", "invite", "sso", "picker"] },
];

/** `scrollHeight` and `clientHeight` each round a fractional box on their own. */
const ROUNDING_PX = 1;

/**
 * What the picker's search is answered with. Every name is made up: a file
 * name with no space in it, one long Japanese sentence, an address and a
 * path with no space in them, and two short ones. The file name and the
 * sentence (`PICKER_LONG_REFS`) are long enough to fold at every size the
 * spec reads.
 */
const PICKER_RESULTS = [
  { ref: "made-up-1", label: "Hiring notes" },
  {
    ref: "made-up-2",
    label: "Internationalization_Recruiting_Workspace_Requirements_2026_Q4_final_final_v12.docx",
  },
  {
    ref: "made-up-3",
    label:
      "二〇二六年度下期エンジニア採用計画および各部門からの増員要望の取りまとめと役員会向け説明資料の下書き第三版",
  },
  { ref: "made-up-4", label: "recruiting.shared.drive.archive.2019.backup@example.com" },
  { ref: "made-up-5", label: "shared/hiring/2026/backend/senior/job-description/drafts/reviewed" },
  { ref: "made-up-6", label: "Job description" },
] as const;
const PICKER_LONG_REFS: readonly string[] = ["made-up-2", "made-up-3"];

/**
 * The search's answer as the router reads it: the flat list of a
 * `{ data: { ok: true, results } }` object, built here so a changed wire
 * shape draws no rows and the wait for them goes red.
 */
function pickerAnswer(): string {
  const list: number[] = [];
  const flat: unknown[] = [{ _1: 2 }, "data", { _3: 4, _5: 6 }, "ok", true, "results", list];
  for (const [index, result] of PICKER_RESULTS.entries()) {
    const at = flat.length;
    list.push(at);
    if (index === 0) flat.push({ _8: 9, _10: 11 }, "ref", result.ref, "label", result.label);
    else flat.push({ _8: at + 1, _10: at + 2 }, result.ref, result.label);
  }
  return `${JSON.stringify(flat)}\n`;
}

/** The wire of the picker's context: what was ended here, and what the context sent at all. */
interface Wire {
  /** The writes the context sent that have come to an end, by either road. */
  settledWrites: () => number;
  /** Red on a write this context did not end itself, and on a request to another origin. */
  judge: (what: string) => void;
  /** The searches answered here. */
  answered: () => number;
}

/** A request a server may take as a write: every method but the two that only read. */
const isWrite = (request: Request) => request.method() !== "GET" && request.method() !== "HEAD";

/**
 * End every write of the context in the browser — the connector search with
 * the made-up answer, anything else cut — and, apart from that, record every
 * request the context sends. The two do not share a matcher: narrow the
 * first and the second still sees what got past it.
 */
async function holdWire(context: BrowserContext, origin: string): Promise<Wire> {
  const ended = new Set<Request>();
  const writes: Request[] = [];
  const settled = new Set<Request>();
  const outside: string[] = [];
  let answered = 0;
  context.on("request", (request) => {
    const url = new URL(request.url());
    if (url.protocol.startsWith("http") && url.origin !== origin) outside.push(url.origin);
    if (isWrite(request)) writes.push(request);
  });
  context.on("requestfinished", (request) => settled.add(request));
  context.on("requestfailed", (request) => settled.add(request));
  await context.route("**/*", async (route) => {
    const request = route.request();
    if (!isWrite(request)) {
      await route.fallback();
      return;
    }
    ended.add(request);
    const form = new URLSearchParams(request.postData() ?? "");
    if (request.method() !== "POST" || form.get("_action") !== "connector-search") {
      await route.abort();
      return;
    }
    answered += 1;
    await route.fulfill({ status: 200, contentType: "text/x-script", body: pickerAnswer() });
  });
  return {
    settledWrites: () => writes.filter((request) => settled.has(request)).length,
    judge: (what) => {
      expect(
        writes
          .filter((request) => !ended.has(request))
          .map((request) => `${request.method()} ${new URL(request.url()).pathname}`),
        `${what}: writes that left the browser`,
      ).toEqual([]);
      expect(outside, `${what}: requests to another origin`).toEqual([]);
    },
    answered: () => answered,
  };
}

const FACES: readonly {
  face: Face;
  realm: "staff" | "orgAdmin";
  target: Parameters<typeof stableScanTarget>[0];
  /** The title is drawn (the job switcher's is `sr-only`). */
  visibleTitle: boolean;
  /** The face's context ends its own writes (`holdWire`). */
  wired?: true;
  open: (page: Page, wire: Wire | null, what: string) => Promise<Locator>;
}[] = [
  {
    face: "crop",
    realm: "staff",
    target: "staff-settings-account",
    visibleTitle: true,
    open: async (page) => {
      // A picture drawn in the page: the dialog needs a file the browser can decode.
      const picture = await page.evaluate(() => {
        const canvas = document.createElement("canvas");
        canvas.width = 1200;
        canvas.height = 600;
        const drawing = canvas.getContext("2d");
        if (drawing === null) throw new Error("no 2d context");
        drawing.fillRect(200, 100, 700, 300);
        return canvas.toDataURL("image/png").split(",")[1] ?? "";
      });
      await page.getByTestId("avatar-file").setInputFiles({
        name: "portrait.png",
        mimeType: "image/png",
        buffer: Buffer.from(picture, "base64"),
      });
      return page.locator('[role="dialog"]', { has: page.getByTestId("avatar-crop-viewport") });
    },
  },
  {
    face: "switcher",
    realm: "staff",
    target: "staff-company",
    visibleTitle: false,
    open: async (page) => {
      await page.getByTestId("job-switcher-trigger").click();
      await expect(page.locator('[data-testid^="job-switcher-option-"]').first()).toBeVisible();
      return page.locator('[role="dialog"]', { has: page.getByTestId("job-switcher-input") });
    },
  },
  {
    face: "invite",
    realm: "orgAdmin",
    target: "admin-org-members",
    visibleTitle: true,
    open: async (page) => {
      await page.getByTestId("org-invite-open").click();
      return page.getByTestId("org-invite-modal");
    },
  },
  {
    face: "sso",
    realm: "orgAdmin",
    target: "admin-org-auth",
    visibleTitle: true,
    open: async (page) => {
      await page.getByTestId("org-sso-add-open").click();
      return page.getByTestId("org-sso-add-modal");
    },
  },
  {
    face: "picker",
    realm: "orgAdmin",
    target: "admin-jobs-new-sources",
    visibleTitle: true,
    wired: true,
    open: async (page, wire, what) => {
      if (wire === null) throw new Error("the picker is never opened on an open wire");
      await page.getByTestId("connector-pick-notion").click();
      await page.getByTestId("connector-search-input").fill("made-up");
      await page.getByTestId("connector-search-run").click();
      // The wire is read before the rows are waited for: a search that got
      // past this context is the red to see, not the rows it never drew.
      await expect.poll(wire.settledWrites, `${what}: the search came to an end`).toBe(1);
      wire.judge(what);
      await expect(page.getByTestId("connector-search-results").locator("li")).toHaveCount(
        PICKER_RESULTS.length,
      );
      // The page reads itself again after the search, and “Search” is off until
      // that read is back: the card is read once it can be pressed again.
      await expect(page.getByTestId("connector-search-run")).toBeEnabled();
      return page.locator('[role="dialog"]', { has: page.getByTestId("connector-search-input") });
    },
  },
];

/** Sub-pixel slack for a box read against the viewport's edge. */
const EDGE_SLACK_PX = 0.5;

async function expectInsideViewport(box: Locator, what: string): Promise<void> {
  const read = await box.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return {
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
      left: rect.left,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    };
  });
  expect(read.top, `${what}: top`).toBeGreaterThanOrEqual(-EDGE_SLACK_PX);
  expect(read.left, `${what}: left`).toBeGreaterThanOrEqual(-EDGE_SLACK_PX);
  expect(read.bottom, `${what}: bottom`).toBeLessThanOrEqual(read.viewportHeight + EDGE_SLACK_PX);
  expect(read.right, `${what}: right`).toBeLessThanOrEqual(read.viewportWidth + EDGE_SLACK_PX);
}

const scrollBox = (card: Locator) =>
  card.evaluate((element) => ({
    scrollHeight: element.scrollHeight,
    clientHeight: element.clientHeight,
    scrollWidth: element.scrollWidth,
    clientWidth: element.clientWidth,
    scrollTop: element.scrollTop,
  }));

/** One finger down at `from`, across to `to`, and up — Chromium's own touch path. */
async function swipe(page: Page, from: [number, number], to: [number, number]): Promise<void> {
  const session = await page.context().newCDPSession(page);
  const point = ([x, y]: [number, number]) => [{ x, y, id: 0 }];
  await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: point(from) });
  const steps = 4;
  for (let step = 1; step <= steps; step += 1) {
    await session.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: point([
        from[0] + ((to[0] - from[0]) * step) / steps,
        from[1] + ((to[1] - from[1]) * step) / steps,
      ]),
    });
  }
  await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await session.detach();
}

async function readCropFrame(page: Page, card: Locator, full: boolean): Promise<void> {
  const frame = page.getByTestId("avatar-crop-viewport");
  const read = () =>
    frame.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const picture = element.querySelector("img")?.getBoundingClientRect();
      if (picture === undefined) throw new Error("no picture in the frame");
      const cardElement = element.closest('[role="dialog"]');
      if (cardElement === null) throw new Error("no card around the frame");
      const cardStyle = getComputedStyle(cardElement);
      return {
        width: rect.width,
        height: rect.height,
        right: rect.right,
        inner: element.clientWidth,
        cardInnerRight:
          cardElement.getBoundingClientRect().right -
          Number.parseFloat(cardStyle.borderRightWidth) -
          Number.parseFloat(cardStyle.paddingRight),
        pictureLeft: picture.left,
        pictureShortSide: Math.min(picture.width, picture.height),
      };
    });
  const before = await read();
  expect(Math.abs(before.width - before.height), "the frame is a square").toBeLessThanOrEqual(1);
  expect(before.right, "the frame ends inside the card").toBeLessThanOrEqual(
    before.cardInnerRight + EDGE_SLACK_PX,
  );
  if (full) {
    expect(before.width).toBe(288);
    expect(before.height).toBe(288);
  } else {
    expect(before.width).toBeGreaterThanOrEqual(44);
    expect(before.width).toBeLessThan(288);
  }
  // Zoom 1: the picture's short side fills the frame's inner square.
  expect(Math.abs(before.pictureShortSide - before.inner)).toBeLessThanOrEqual(1);

  // A finger moves the picture by its own distance, at the frame's drawn size.
  await card.evaluate((element) => {
    element.scrollTop = 0;
  });
  const box = await frame.boundingBox();
  if (!box) throw new Error("unreachable");
  const start: [number, number] = [box.x + box.width / 2 - 20, box.y + box.height / 2];
  await swipe(page, start, [start[0] + 40, start[1]]);
  await expect
    .poll(async () => Math.abs((await read()).pictureLeft - before.pictureLeft - 40))
    .toBeLessThanOrEqual(1);
  // The frame takes the finger: the card under it did not scroll.
  expect((await scrollBox(card)).scrollTop).toBe(0);
}

/**
 * The picker's answer, drawn: a long name is on two lines or more and no
 * line of a name leaves its row — a name cut to one line is red by the
 * first, a name cut after some lines by the second; then, with one row chosen so that “Add N selected items”
 * can be pressed, the census's own collector hands back every target of the
 * card at 44×44 or more, none crossing another.
 */
async function readPickerRows(page: Page, card: Locator, what: string): Promise<void> {
  const list = card.getByTestId("connector-search-results");
  const rows = await list.locator('[data-testid^="connector-result-"]').evaluateAll((buttons) =>
    buttons.map((button) => {
      const name = button.firstElementChild;
      if (name === null) throw new Error("a row with no name");
      const style = getComputedStyle(button);
      const px = (value: string) => Number.parseFloat(value) || 0;
      const outer = button.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(name);
      const lines = [...range.getClientRects()].filter((rect) => rect.width > 0);
      return {
        ref: (button.getAttribute("data-testid") ?? "").replace("connector-result-", ""),
        lines: new Set(lines.map((rect) => Math.round(rect.top))).size,
        textLeft: Math.min(...lines.map((rect) => rect.left)),
        textRight: Math.max(...lines.map((rect) => rect.right)),
        textTop: Math.min(...lines.map((rect) => rect.top)),
        textBottom: Math.max(...lines.map((rect) => rect.bottom)),
        innerLeft: outer.left + px(style.borderLeftWidth) + px(style.paddingLeft),
        innerRight: outer.right - px(style.borderRightWidth) - px(style.paddingRight),
        top: outer.top,
        bottom: outer.bottom,
      };
    }),
  );
  expect(
    rows.map((row) => row.ref),
    `${what}: the rows are the answer's`,
  ).toEqual(PICKER_RESULTS.map((result) => result.ref));
  for (const row of rows) {
    const name = `${what}: ${row.ref}`;
    if (PICKER_LONG_REFS.includes(row.ref)) {
      expect(row.lines, `${name}: a long name folds`).toBeGreaterThanOrEqual(2);
    }
    expect(row.textLeft, `${name}: starts inside its row`).toBeGreaterThanOrEqual(
      row.innerLeft - EDGE_SLACK_PX,
    );
    expect(row.textRight, `${name}: ends inside its row`).toBeLessThanOrEqual(
      row.innerRight + EDGE_SLACK_PX,
    );
    expect(row.textTop, `${name}: no line above its row`).toBeGreaterThanOrEqual(
      row.top - EDGE_SLACK_PX,
    );
    expect(row.textBottom, `${name}: no line below its row`).toBeLessThanOrEqual(
      row.bottom + EDGE_SLACK_PX,
    );
  }

  await page.getByTestId(`connector-result-${PICKER_RESULTS[0].ref}`).tap();
  await expect(page.getByTestId("connector-add-selected")).toBeEnabled();
  const targets = await page.evaluate(collectPressableTargets, {
    pressable: PRESSABLE_TARGET_SELECTOR,
    exemptions: [],
    repaired: REPAIRED_TARGET_SELECTORS.join(", "),
    bandTolerance: EDGE_BAND_TOLERANCE_PX,
  });
  // The open dialog hides everything behind it, so the census is the card's own.
  expect(
    targets.map((target) => target.label.split(" ")[0]).sort(),
    `${what}: the card's targets`,
  ).toEqual(
    [
      'button[data-testid="connector-add-selected"]',
      'button[data-testid="connector-search-run"]',
      'button[data-testid="dialog-close"]',
      'input[data-testid="connector-search-input"]',
      ...PICKER_RESULTS.map((result) => `button[data-testid="connector-result-${result.ref}"]`),
    ].sort(),
  );
  expect(undersizedTargets(targets, COARSE_TARGET_MIN_PX), `${what}: hit boxes under 44px`).toEqual(
    [],
  );
  // The list scrolls inside itself once its rows pass its own height, and a
  // row is pressed only where the list shows it: the rows are cut to the
  // list's box before they are compared with what stands under it. A list
  // that no longer clips shows its rows whole, and they are compared whole.
  const shown = await list.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return {
      top: rect.top,
      bottom: rect.bottom,
      clips: getComputedStyle(element).overflowY !== "visible",
    };
  });
  const pressed = targets.flatMap((target) => {
    if (!shown.clips) return [target];
    if (!target.label.startsWith('button[data-testid="connector-result-')) return [target];
    const top = Math.max(target.hit.y, shown.top);
    const bottom = Math.min(target.hit.y + target.hit.height, shown.bottom);
    if (bottom <= top) return [];
    return [{ ...target, hit: { ...target.hit, y: top, height: bottom - top } }];
  });
  expect(overlappingTargets(pressed), `${what}: hit boxes that cross each other`).toEqual([]);
}

async function readFace(
  browser: Browser,
  size: (typeof SIZES)[number],
  entry: (typeof FACES)[number],
): Promise<void> {
  const what = `${entry.face} ${size.width}×${size.height}`;
  const context = await browser.newContext({
    ...vrtProjectUse({ viewport: "mobile", theme: "light" }),
    viewport: { width: size.width, height: size.height },
    hasTouch: true,
    storageState: VRT_STABLE_REALMS[entry.realm].storageState,
    baseURL: `http://localhost:${E2E_PORT}`,
    locale: "ja-JP",
    timezoneId: "Asia/Tokyo",
  });
  const target = stableScanTarget(entry.target);
  const wire =
    entry.wired === true
      ? await holdWire(context, new URL(target.url, `http://localhost:${E2E_PORT}`).origin)
      : null;
  const page = await context.newPage();
  try {
    await openStableTarget(page, "light", target);
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
    const card = await entry.open(page, wire, what);
    await expect(card).toBeVisible();
    const close = card.getByTestId("dialog-close");
    await expect(close).toBeVisible();

    // As opened: the card, its title and “× Close” are inside the viewport.
    const opened = await scrollBox(card);
    expect(opened.scrollTop, `${what}: opens at the top`).toBe(0);
    await expectInsideViewport(card, `${what}: card`);
    const offCentre = await card.evaluate((element) => {
      const box = element.getBoundingClientRect();
      return {
        x: (box.left + box.right) / 2 - document.documentElement.offsetWidth / 2,
        y: (box.top + box.bottom) / 2 - window.innerHeight / 2,
      };
    });
    expect(Math.abs(offCentre.x), `${what}: card centred across`).toBeLessThanOrEqual(ROUNDING_PX);
    expect(Math.abs(offCentre.y), `${what}: card centred down`).toBeLessThanOrEqual(ROUNDING_PX);
    await expectInsideViewport(close, `${what}: close`);
    if (entry.visibleTitle)
      await expectInsideViewport(card.locator("h2").first(), `${what}: title`);
    expect(opened.scrollWidth, `${what}: no sideways scroll`).toBeLessThanOrEqual(
      opened.clientWidth,
    );

    const overflow = opened.scrollHeight - opened.clientHeight;
    if (size.scrolls.includes(entry.face)) {
      expect(overflow, `${what}: content taller than the card`).toBeGreaterThan(ROUNDING_PX);
    }
    if (size.holds.includes(entry.face)) {
      expect(overflow, `${what}: the card holds its content`).toBeLessThanOrEqual(ROUNDING_PX);
    }

    if (entry.face === "crop") await readCropFrame(page, card, size.width >= 390);
    if (entry.face === "picker") await readPickerRows(page, card, what);

    // Whatever the overflow, the card's own scroll ends on its last control.
    await card.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    const last =
      entry.face === "crop"
        ? [page.getByTestId("avatar-crop-cancel"), page.getByTestId("avatar-crop-apply")]
        : [card.locator(':is(button, a[href]):not([data-testid="dialog-close"])').last()];
    for (const control of last) await expectInsideViewport(control, `${what}: last control`);
    if (entry.face === "crop") {
      // Reached by scrolling, and pressable there.
      await page.getByTestId("avatar-crop-cancel").tap();
      await expect(card).toHaveCount(0);
    }
    if (wire !== null) {
      // Read again at the end: the one search was answered here and nothing else got out.
      wire.judge(what);
      expect(wire.answered(), `${what}: searches answered here`).toBe(1);
    }
  } finally {
    await context.close();
  }
}

for (const size of SIZES) {
  test(`centers the dialog at ${size.width}×${size.height} and scrolls overflowing content inside the card to reach the last button`, async ({
    browser,
  }, testInfo) => {
    test.skip(
      themeForProject(testInfo.project.name) !== "light" ||
        viewportForProject(testInfo.project.name) !== "mobile",
      "Only mobile-light measures these theme-independent boxes because the context sets its own screen size",
    );
    for (const entry of FACES) await readFace(browser, size, entry);
  });
}
