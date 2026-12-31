import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  sleep,
  takeLock,
  typeScene,
  WAIT_MINUTES,
  waitForDesk,
} from "./hands.ts";

// The real Japanese input walk on the installed Firefox (README.md beside this
// file). Firefox is started with a throwaway profile on a page this script
// serves: one modal dialog with one field, closed by a document listener on
// `key === "Escape"` — Radix's own rule, with no composition check. The page
// posts its record back here; this script never drives the page, it only
// types through the OS. Run: node --experimental-strip-types real-ime/firefox.ts

const FIREFOX = process.env.IME_FIREFOX ?? "/Applications/Firefox.app/Contents/MacOS/firefox";
const RUNS = Number(process.env.IME_RUNS ?? 3);
const LABEL = process.env.IME_LABEL ?? "walk";
const scenes = (process.env.IME_SCENES ?? "main").split(",") as Scene[];
for (const scene of scenes)
  if (!Object.hasOwn(SCENES, scene)) throw new Error(`IME_SCENES: no scene ${scene}`);

const PAGE = `<!doctype html><meta charset="utf-8"><title>real IME walk</title>
<body><script>
(${recorder.toString()})();
let reset = -1;
function draw() {
  document.querySelector("[role=dialog]")?.remove();
  const dialog = document.createElement("div");
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  const field = document.createElement("textarea");
  field.rows = 4;
  field.cols = 40;
  dialog.append(field);
  document.body.append(dialog);
  window.__imeRows.length = 0;
  field.focus();
}
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") document.querySelector("[role=dialog]")?.remove();
}, true);
setInterval(async () => {
  const field = document.querySelector("textarea");
  const state = { open: document.querySelector('[role="dialog"][aria-modal="true"]') !== null,
    value: field ? field.value : null, at: performance.now(), ua: navigator.userAgent, rows: window.__imeRows, reset };
  const answer = await (await fetch("/state", { method: "POST", body: JSON.stringify(state) })).json();
  if (answer.reset !== reset) { reset = answer.reset; draw(); }
}, 100);
</script>`;

type PageState = {
  open: boolean;
  value: string | null;
  at: number;
  ua: string;
  rows: Row[];
  reset: number;
};
let state: PageState | undefined;
let wantReset = 0;

const server = createServer((request, response) => {
  if (request.method === "POST") {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      state = JSON.parse(body) as PageState;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ reset: wantReset }));
    });
    return;
  }
  response.setHeader("content-type", "text/html; charset=utf-8");
  response.end(PAGE);
});

/** The page's state once it has answered the reset `n` and posted twice more. */
async function settled(n: number, waitMs = 10_000): Promise<PageState> {
  for (let waited = 0; waited < waitMs; waited += 100) {
    if (state?.reset === n) break;
    await sleep(100);
  }
  await sleep(250);
  if (state?.reset !== n) throw new Error("the page did not answer");
  return state;
}

async function main(): Promise<void> {
  if (!existsSync(FIREFOX)) throw new Error(`no Firefox at ${FIREFOX}`);
  mkdirSync(RUNS_DIR, { recursive: true });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  const profile = mkdtempSync(join(tmpdir(), "mw-ime-firefox-"));
  writeFileSync(
    join(profile, "user.js"),
    [
      'user_pref("browser.shell.checkDefaultBrowser", false);',
      'user_pref("browser.aboutwelcome.enabled", false);',
      'user_pref("trailhead.firstrun.didSeeAboutWelcome", true);',
      'user_pref("datareporting.policy.dataSubmissionPolicyBypassNotification", true);',
      'user_pref("datareporting.healthreport.uploadEnabled", false);',
      'user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);',
      'user_pref("toolkit.telemetry.enabled", false);',
      'user_pref("browser.startup.homepage_override.mstone", "ignore");',
      'user_pref("browser.startup.page", 0);',
      'user_pref("app.update.auto", false);',
    ].join("\n"),
  );
  let firefox: ChildProcess | undefined;
  let hands: Hands | undefined;
  let release: (() => void) | undefined;
  const records: RunRecord[] = [];
  try {
    hands = await Hands.start();
    const preflight = await hands.ask("preflight");
    if (preflight.axTrusted !== true || preflight.postEvents !== true)
      throw new Error(`no permission, and none is asked for: ${JSON.stringify(preflight)}`);
    const deadline = Date.now() + WAIT_MINUTES * 60_000;
    // Firefox takes the front as it opens: only on an idle desk.
    await waitForDesk(hands, -1, deadline);
    release = await takeLock(deadline);
    // Read again under the lock: waiting for it can take minutes.
    await waitForDesk(hands, -1, deadline);
    firefox = spawn(FIREFOX, ["-no-remote", "-profile", profile, `http://127.0.0.1:${port}/`], {
      stdio: "ignore",
    });
    const firefoxPid = firefox.pid ?? -1;
    // A new profile's first start can take tens of seconds.
    await settled(0, 60_000);
    for (const scene of scenes) {
      for (let run = 0; run < RUNS; run += 1) {
        wantReset += 1;
        await settled(wantReset);
        const desk = await waitForDesk(hands, firefoxPid, deadline);
        const from = hands.events.length;
        const reset = wantReset;
        const typed = await typeScene(hands, firefoxPid, scene, async (step): Promise<Snap> => {
          const now = await settled(reset);
          return { step, open: now.open, value: now.value, at: now.at };
        });
        const page = await settled(reset);
        const record: RunRecord = {
          browser: page.ua,
          scene,
          run,
          steps: typed.steps,
          helper: [{ event: "desk", t: Date.now(), ...desk }, ...hands.events.slice(from)],
          rows: page.rows,
          ...(typed.error === undefined ? { verdict: judge(page.rows, typed.steps) } : {}),
          ...(typed.error === undefined ? {} : { error: typed.error }),
        };
        records.push(record);
        writeFileSync(
          join(RUNS_DIR, `${LABEL}-firefox-${scene}-${run}.json`),
          JSON.stringify({ ...record, sequence: sequence(page.rows) }, null, 2),
        );
        console.log(`${scene} #${run}: ${record.error ?? JSON.stringify(record.verdict)}`);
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
    firefox?.kill("SIGTERM");
    await sleep(1500);
    if (firefox?.exitCode === null && firefox.signalCode === null) firefox.kill("SIGKILL");
    rmSync(profile, { recursive: true, force: true });
    server.close();
    writeFileSync(
      join(RUNS_DIR, `${LABEL}-firefox-summary.json`),
      JSON.stringify(
        records.map(({ scene, run, error, verdict }) => ({ scene, run, error, verdict })),
        null,
        2,
      ),
    );
  }
}

await main();
