import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Browser,
  type BrowserServer,
  chromium,
  expect,
  type Page,
  test,
} from "@playwright/test";
import { E2E_PORT } from "../helpers/db.ts";
import { signIn } from "../helpers/session.ts";
import {
  Hands,
  judge,
  RUNS_DIR,
  type RunRecord,
  type Row,
  recorder,
  SCENES,
  type Scene,
  type Snap,
  sequence,
  takeLock,
  typeScene,
  WAIT_MINUTES,
  waitForDesk,
} from "./hands.ts";

// The real Japanese input walk on Chrome for Testing (README.md beside this
// file): the candidate's settings modal, the instruction for answering a
// match, typed through the macOS input method by ime.swift.

const DRY = process.env.IME_DRY === "1";
const RUNS = Number(process.env.IME_RUNS ?? 3);
const LABEL = process.env.IME_LABEL ?? "walk";
const scenes = (process.env.IME_SCENES ?? "main,ni,space,enter").split(",") as Scene[];
for (const scene of scenes)
  if (!Object.hasOwn(SCENES, scene)) throw new Error(`IME_SCENES: no scene ${scene}`);

const FIELD = '[data-testid="drafting-match"]';

async function openField(page: Page): Promise<void> {
  await page.goto("/profile?settings=coordinator");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await expect(page.getByTestId("settings-modal")).toBeVisible();
  await page.locator(FIELD).click();
  await page.keyboard.press("End");
  await page.evaluate(() => {
    (window as unknown as { __imeRows: unknown[] }).__imeRows.length = 0;
  });
}

function snapper(page: Page) {
  return async (step: string): Promise<Snap> => ({
    step,
    ...(await page.evaluate((field) => {
      const node = document.querySelector<HTMLTextAreaElement>(field);
      return {
        open: document.querySelector('[role="dialog"][aria-modal="true"]') !== null,
        value: node?.value ?? null,
        at: performance.now(),
      };
    }, FIELD)),
  });
}

test("the settings modal under the real Japanese input method", async () => {
  test.setTimeout((WAIT_MINUTES + 15) * 60_000);
  mkdirSync(RUNS_DIR, { recursive: true });
  const records: RunRecord[] = [];
  const deadline = Date.now() + WAIT_MINUTES * 60_000;
  let hands: Hands | undefined;
  let release: (() => void) | undefined;
  let server: BrowserServer | undefined;
  let browser: Browser | undefined;
  try {
    if (!DRY) {
      hands = await Hands.start();
      const preflight = await hands.ask("preflight");
      if (preflight.axTrusted !== true || preflight.postEvents !== true)
        throw new Error(`no permission, and none is asked for: ${JSON.stringify(preflight)}`);
      // A headed browser takes the front as it opens: only on an idle desk.
      await waitForDesk(hands, -1, deadline);
      release = await takeLock(deadline);
      // Read again under the lock: waiting for it can take minutes.
      await waitForDesk(hands, -1, deadline);
    }
    // launchServer, not the fixture: the helper needs the browser's process id
    // to tell its window from any other Chrome for Testing in front.
    server = await chromium.launchServer({ headless: DRY });
    const browserPid = server.process().pid ?? -1;
    browser = await chromium.connect(server.wsEndpoint());
    const context = await browser.newContext({
      baseURL: `http://localhost:${E2E_PORT}`,
      locale: "ja-JP",
    });
    const page = await context.newPage();
    await page.addInitScript(recorder);
    page.on("pageerror", (error) => console.log(`[pageerror] ${error.message}`));
    // A cold production server can take the sign-up form's submit before the
    // page has hydrated; a fresh address per try keeps a retry a new sign-up.
    for (let tries = 1; ; tries += 1) {
      try {
        await signIn(page, `ime-${randomUUID().slice(0, 8)}@example.com`, "IME Walk");
        break;
      } catch (error) {
        if (tries >= 3) throw error;
      }
    }
    const snap = snapper(page);
    if (hands === undefined) {
      for (const scene of scenes) {
        await openField(page);
        console.log(`dry ${scene}: ${JSON.stringify(await snap("start"))}`);
      }
      return;
    }
    for (const scene of scenes) {
      for (let run = 0; run < RUNS; run += 1) {
        await openField(page);
        const desk = await waitForDesk(hands, browserPid, deadline);
        await page.bringToFront();
        const from = hands.events.length;
        const typed = await typeScene(hands, browserPid, scene, snap);
        const rows = (await page.evaluate(
          () => (window as unknown as { __imeRows: unknown[] }).__imeRows,
        )) as Row[];
        const record: RunRecord = {
          browser: "chrome-for-testing",
          scene,
          run,
          steps: typed.steps,
          helper: [{ event: "desk", t: Date.now(), ...desk }, ...hands.events.slice(from)],
          rows,
          ...(typed.error === undefined ? { verdict: judge(rows, typed.steps) } : {}),
          ...(typed.error === undefined ? {} : { error: typed.error }),
        };
        records.push(record);
        writeFileSync(
          join(RUNS_DIR, `${LABEL}-chrome-${scene}-${run}.json`),
          JSON.stringify({ ...record, sequence: sequence(rows) }, null, 2),
        );
        console.log(
          `${scene} #${run}: ${record.error ?? JSON.stringify(record.verdict)}\n  ${typed.steps
            .map((step) => `${step.step}:${step.open ? "open" : "CLOSED"}:${step.value?.slice(-8)}`)
            .join("  ")}`,
        );
        // A desk somebody took ends the sitting: never retake it at once.
        if (hands.alarm !== undefined) throw new Error(`stopped: ${JSON.stringify(hands.alarm)}`);
      }
    }
  } finally {
    if (hands !== undefined) {
      await hands.ask("restore");
      console.log(`input source: ${JSON.stringify((await hands.ask("source")).now)}`);
      hands.quit();
    }
    release?.();
    writeFileSync(
      join(RUNS_DIR, `${LABEL}-chrome-summary.json`),
      JSON.stringify(
        records.map(({ scene, run, error, verdict }) => ({ scene, run, error, verdict })),
        null,
        2,
      ),
    );
    await browser?.close().catch(() => {});
    await server?.close().catch(() => {});
  }
});
