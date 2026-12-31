import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";
import { seedApplicationGrant, withDb } from "../helpers/db.ts";
import { personByEmail, seedStaffInvitation, signInStaff } from "../helpers/session.ts";
import {
  alarmReason,
  Hands,
  IDLE_BEFORE_ON_SECONDS,
  onTimeLeft,
  RUNS_DIR,
  Speech,
  sleep,
  voiceOverOff,
  voiceOverOn,
  voiceOverRunning,
} from "./instrument.ts";
import { installRecorder } from "./recorder.ts";
import {
  lastsLike,
  nearestOffPercent,
  RULER_TIMES,
  readsOf,
  rulerLength,
  type TimelineEntry,
  timeline,
  type Utterance,
  utterances,
} from "./timeline.ts";

// The close-beat walk (README.md): what VoiceOver says in the seconds after
// a face closes and hands focus back while a toast or a banner arrives.

const DRY = process.env.VO_DRY === "1";
// With VO_DRY: the browser's accessibility notifications are recorded with
// VoiceOver off. What the browser asked for, never what was spoken.
const WATCH = DRY && process.env.VO_WATCH === "1";
// Leave a scene at its first run that was not read exactly once.
const STOP_ON_MISS = process.env.VO_STOP_ON_MISS === "1";
const BUDGET_SECONDS = Number(process.env.VO_BUDGET_SECONDS ?? 30 * 60);
const RUNS = Number(process.env.VO_RUNS ?? 5);
const SCENES = (process.env.VO_SCENES ?? "c0,c1,s1,s4,s2,s1v").split(",");
const LABEL = process.env.VO_LABEL ?? "walk";
const KNOWN_SCENES = [
  "c0",
  "c0t",
  "c0v",
  "c0k",
  "c1",
  "s1",
  "s1t",
  "s1v",
  "s1v+s3",
  "s3",
  "s3h",
  "s5",
  "s4",
  "s2",
  "s2u",
];
const CHROME = "com.google.chrome.for.testing";
const WINDOW_MS = 15_000;
const HAND_REST_MS = Number(process.env.VO_HAND_REST_MS ?? 1500);
// How long after the modal has left the page the send held under it is cut
// off (`s5`).
const CUT_AFTER_MS = Number(process.env.VO_CUT_MS ?? 150);
// How long the person takes, once the sentence has ended, to start reaching
// for the toast (`s2u`).
const REACT_MS = Number(process.env.VO_REACT_MS ?? 1000);
const MODIFIERS = new Set(["Control", "Alt", "Shift", "Meta"]);

type PageEntry = {
  t: number;
  kind: string;
  key?: string;
  target?: string;
  role?: string;
  live?: string;
  hidden?: boolean;
  text?: string;
};

/**
 * `fill` is how the page tells the notice, and so how its ruler is made: a
 * region Radix makes and fills two frames later (a toast with no face
 * about), or words added to a region that was already there (the standing
 * region a toast born with a face is told from).
 */
type Sentence = { pattern: RegExp; role: "alert" | "status"; fill?: "frames" | "later" } | null;

/**
 * A sentence's ruler: its length (`rulerLength`, 0 when a saying went
 * unspoken), each saying's length, whether an alert was said as the page drew
 * it, and the words VoiceOver copied after the first saying.
 */
type Ruler = { ms: number; measured: number[]; shape: "drawn" | "words" | "mixed"; text: string };
const NO_RULER: Ruler = { ms: 0, measured: [], shape: "words", text: "" };

type RunRecord = {
  scene: string;
  run: number;
  discarded: string | null;
  sentence: string;
  rulerMs: number | null;
  /** Each of the ruler's sayings; `rulerMs` is their middle one. */
  rulerMeasuredMs: number[];
  rulerShape: Ruler["shape"];
  rulerText: string;
  spoken: number[];
  matches: number;
  /** The uncut utterance in the window nearest the ruler, as % off it. */
  nearestOffPercent: number | null;
  lastPhrase: string;
  read: boolean;
  keysOnPage: string[];
  /** Keys that reached the page after the window: the copy command's own. */
  keysAfterWindow: string[];
  /** The browser's "changed" notifications in the window. */
  changed: number;
  /** From the last focus notification before the first "changed" to it. */
  changedAfterFocusMs: number | null;
  /** From the first "changed" to the next focus notification, if one came. */
  focusAfterChangedMs: number | null;
  /** From the action to the end of the utterance counted as the notice. */
  noticeEndMs: number | null;
  /** From the action to the toast's box leaving the page. */
  boxOutMs: number | null;
  /** Whether the toast's box was still on the page when the notice ended. */
  boxAtNoticeEnd: boolean | null;
  windowMs: number;
  timeline: string;
};

/** One `s2u` run: the sentence heard out, then undo reached and pressed. */
type UndoRecord = {
  scene: string;
  run: number;
  discarded: string | null;
  sentence: string;
  rulerMs: number | null;
  rulerMeasuredMs: number[];
  /** The utterance taken as the sentence, and whether the ruler agrees. */
  heardMs: number | null;
  heardIsSentence: boolean;
  /** From the action to the end of the sentence. */
  noticeEndMs: number | null;
  /** Whether the undo button was on the page when the sentence ended. */
  undoAtNoticeEnd: boolean;
  /** From the action to F8 reaching the page. */
  reachMs: number | null;
  /** Whether focus stood on the undo button before the activate key. */
  focusedUndo: boolean;
  /** From the action to the undo button's press. */
  pressMs: number | null;
  /** Whether the slot reads as cancelled afterwards. */
  undone: boolean;
  keysOnPage: string[];
  timeline: string;
};

class Stop extends Error {}
/** A run was not read exactly once: the scene's remaining runs are skipped. */
class SceneStop extends Error {}

class Walk {
  readonly records: RunRecord[] = [];
  private readonly rulers = new Map<string, Ruler>();
  stopAt = Number.POSITIVE_INFINITY;
  osKeys = 0;
  private rulerKeys: string[] = [];

  constructor(
    readonly page: Page,
    readonly hands: Hands,
    readonly speech: Speech,
  ) {}

  private check(): void {
    const alarm = this.hands.alarm;
    if (alarm !== undefined) throw new Stop(alarmReason(alarm));
    if (Date.now() > this.stopAt) throw new Stop("the on-time budget is spent");
  }

  /** Wait for what the last step made VoiceOver say to finish. */
  async settle(since: number): Promise<void> {
    if (DRY) return sleep(300);
    const deadline = since + 9000;
    while (Date.now() < deadline) {
      const after = utterances(this.speech.marks).filter((spoken) => spoken.start >= since);
      const { speaking } = this.speech.state();
      if (after.length > 0 && !speaking) break;
      if (after.length === 0 && !speaking && Date.now() - since > 2500) break;
      await sleep(40);
    }
    await sleep(150);
  }

  private async pageLog(since: number): Promise<PageEntry[]> {
    const log = await this.page.evaluate(
      () => (window as unknown as { __walk?: PageEntry[] }).__walk ?? [],
    );
    return log.filter((entry) => entry.t >= since);
  }

  private async key(name: "copy" | "activate"): Promise<boolean> {
    if (DRY) return false;
    this.check();
    const sent = (await this.hands.ask(`key ${name}`)).sent === true;
    if (sent) this.osKeys += 1;
    return sent;
  }

  /** The last phrase VoiceOver spoke, through its own copy command. */
  private async lastPhrase(): Promise<string> {
    if (DRY) return "";
    await this.hands.ask("clip clear");
    if (!(await this.key("copy"))) return "";
    await sleep(2600);
    return String((await this.hands.ask("clip read")).text ?? "");
  }

  /**
   * How long VoiceOver takes to say `text` when nothing else is going on:
   * the middle of `RULER_TIMES` sayings (`rulerLength`). An alert is said in
   * the shape the page drew it — a copy of the page's own node, its button
   * included — since VoiceOver says a node's controls differently from the
   * same words run together; with no such node on the page, the words alone.
   */
  private async ruler(
    text: string,
    role: "alert" | "status",
    fill: "frames" | "later",
  ): Promise<Ruler> {
    const known = this.rulers.get(`${role} ${fill} ${text}`);
    if (known !== undefined || DRY) return known ?? NO_RULER;
    const pageT0 = Date.now();
    const measured: number[] = [];
    let drawnTimes = 0;
    let copied = "";
    for (let time = 0; time < RULER_TIMES; time += 1) {
      await this.speech.quiet(700, 12_000);
      const from = Date.now();
      const asDrawn = await this.page.evaluate(
        ({ text: words, role: kind, fill: when }) => {
          const drawn =
            kind === "alert"
              ? [...document.querySelectorAll('[role="alert"]:not([data-walk-ruler])')]
                  .filter((node) => (node.textContent ?? "").trim().slice(0, 300) === words)
                  .at(-1)
              : undefined;
          const node =
            drawn === undefined
              ? document.createElement("span")
              : (drawn.cloneNode(true) as Element);
          // The copy answers to no locator of the page.
          for (const part of [node, ...node.querySelectorAll("[id],[data-testid]")]) {
            part.removeAttribute("id");
            part.removeAttribute("data-testid");
          }
          node.setAttribute("role", kind);
          // An earlier saying's node may still be on the page: it is no node the page drew.
          node.setAttribute("data-walk-ruler", "");
          if (kind === "alert") {
            if (drawn === undefined) node.textContent = words;
            document.body.append(node);
          } else {
            node.setAttribute("aria-live", "assertive");
            document.body.append(node);
            if (when === "frames")
              requestAnimationFrame(() => requestAnimationFrame(() => (node.textContent = words)));
            // Well after the node: a browser may fold a filling that follows
            // the making closely into it, and then reports no change.
            else setTimeout(() => (node.textContent = words), 400);
          }
          setTimeout(() => node.remove(), kind === "alert" ? 4000 : 1400);
          return drawn !== undefined;
        },
        { text, role, fill },
      );
      if (asDrawn) drawnTimes += 1;
      let spoken: Utterance | undefined;
      for (let tries = 0; tries < 400 && spoken === undefined; tries += 1) {
        await sleep(40);
        spoken = utterances(this.speech.marks).find((entry) => entry.start >= from);
      }
      measured.push(spoken?.ms ?? 0);
      // The words are copied once, after the first saying.
      if (time === 0) copied = await this.lastPhrase();
    }
    this.rulerKeys = (await this.pageLog(pageT0))
      .filter((entry) => entry.kind === "keydown" || entry.kind === "keyup")
      .map((entry) => `${entry.kind}:${entry.key}`);
    const shape = drawnTimes === 0 ? "words" : drawnTimes === RULER_TIMES ? "drawn" : "mixed";
    const ruler: Ruler = { ms: rulerLength(measured), measured, shape, text: copied };
    // A ruler with an unspoken saying measures nothing: the next run of the text tries again.
    if (ruler.ms > 0) this.rulers.set(`${role} ${fill} ${text}`, ruler);
    return ruler;
  }

  /**
   * One run: act, listen for the window, copy the last phrase, and judge
   * whether an utterance as long as the sentence was spoken.
   */
  async measure(
    scene: string,
    run: number,
    sentence: Sentence,
    act: () => Promise<void>,
    usesActivate = false,
  ): Promise<void> {
    this.check();
    let discarded: string | null = null;
    if (!DRY && (await this.hands.ask("front")).bundle !== CHROME) discarded = "front app changed";
    const t0 = Date.now();
    if (usesActivate && !DRY) {
      if (!(await this.key("activate"))) discarded = "the activate key was refused";
    } else await act();
    // The window is fifteen seconds; a phrase still being spoken at its end is
    // heard out, because the copy command below stops speech.
    while (Date.now() - t0 < (WATCH ? 3500 : DRY ? 1500 : 45_000)) {
      const elapsed = Date.now() - t0;
      const { speaking, lastEnd } = this.speech.state();
      if (!DRY && elapsed > 6000 && !speaking && Date.now() - lastEnd > 2500) break;
      if (!DRY && elapsed > WINDOW_MS && !speaking) break;
      await sleep(40);
    }
    const tEnd = Date.now();
    const lastPhrase = await this.lastPhrase();
    const log = await this.pageLog(t0 - 50);
    const inWindow = log.filter((entry) => entry.t <= tEnd);
    // The toast's own box holds the words and tells nothing: the sentence is
    // what an announcing node took.
    const said =
      sentence === null
        ? undefined
        : inWindow
            .filter((entry) => entry.kind === "in" || entry.kind === "change")
            .filter((entry) => entry.role === "alert" || entry.role === "status")
            .filter((entry) => sentence.pattern.test(entry.text ?? ""))
            .at(-1);
    const sentenceText = said?.text ?? "";
    this.rulerKeys = [];
    const ruler =
      sentence !== null && sentenceText !== ""
        ? await this.ruler(sentenceText, sentence.role, sentence.fill ?? "later")
        : NO_RULER;
    const spoken = utterances(this.speech.marks).filter(
      (entry) => entry.start >= t0 && entry.start <= Math.min(tEnd, t0 + WINDOW_MS),
    );
    const matches = readsOf(spoken, ruler.ms);
    const isKey = (entry: PageEntry): boolean => entry.kind === "keydown" || entry.kind === "keyup";
    const keys = inWindow.filter(isKey);
    const keysAfterWindow = [
      ...log.filter((entry) => entry.t > tEnd && isKey(entry)).map((e) => `${e.kind}:${e.key}`),
      ...this.rulerKeys,
    ];
    if (
      keys.some((entry) => !MODIFIERS.has(entry.key ?? "")) ||
      keysAfterWindow.some((key) => !MODIFIERS.has(key.slice(key.indexOf(":") + 1)))
    )
      discarded = "a non-modifier key reached the page";
    const ax = this.hands.events.filter(
      (event) => event.event === "ax" && event.t >= t0 && event.t <= tEnd,
    );
    const changes = ax.filter((event) => event.name === "AXLiveRegionChanged");
    const focuses = ax.filter((event) => event.name === "AXFocusedUIElementChanged");
    const firstChange = changes[0]?.t;
    const focusBefore = focuses.filter((event) => event.t <= (firstChange ?? 0)).at(-1)?.t;
    const focusAfter = focuses.find((event) => event.t > (firstChange ?? Number.POSITIVE_INFINITY));
    const noticeEnd = spoken.find((entry) => ruler.ms > 0 && lastsLike(entry, ruler.ms))?.end;
    const boxOut = log.find(
      (entry) => entry.kind === "out" && entry.target === "toast" && entry.t > t0,
    )?.t;
    const boxIn = log.some(
      (entry) => entry.kind === "in" && entry.target === "toast" && entry.t > t0,
    );
    if (usesActivate && !DRY && inWindow.filter((entry) => entry.kind === "click").length !== 1) {
      discarded = "the activate key did not press exactly once";
    }
    if (sentence !== null && sentenceText === "")
      discarded = "the scene did not produce its notice";
    if (!DRY && sentenceText !== "" && ruler.ms === 0 && !lastPhrase.includes(sentenceText))
      discarded = "the ruler was not spoken";
    if (!DRY && (await this.hands.ask("front")).bundle !== CHROME) discarded = "front app changed";
    if (!DRY && !voiceOverRunning()) discarded = "VoiceOver was turned off during the run";
    const entries: TimelineEntry[] = [
      ...inWindow.map((entry) => ({
        t: entry.t,
        what: `page ${entry.kind} ${entry.key ?? entry.target ?? ""}${
          entry.text ? ` "${entry.text.slice(0, 60)}"` : ""
        }${entry.hidden === true ? " (hidden)" : ""}`,
      })),
      ...ax.map((event) => ({ t: event.t, what: `browser ${event.name} ${event.role}` })),
      ...spoken.map((entry) => ({
        t: entry.start,
        what: `speech ${entry.ms}ms${entry.cut ? " (cut)" : ""}`,
      })),
    ];
    const record: RunRecord = {
      scene,
      run,
      discarded,
      sentence: sentenceText,
      rulerMs: ruler.ms > 0 ? ruler.ms : null,
      rulerMeasuredMs: ruler.measured,
      rulerShape: ruler.shape,
      rulerText: ruler.text,
      spoken: spoken.map((entry) => (entry.cut ? -entry.ms : entry.ms)),
      matches,
      nearestOffPercent: nearestOffPercent(spoken, ruler.ms),
      lastPhrase,
      read: matches > 0 || (sentenceText !== "" && lastPhrase.includes(sentenceText)),
      keysOnPage: keys.map((entry) => `${entry.kind}:${entry.key}`),
      keysAfterWindow,
      changed: changes.length,
      changedAfterFocusMs:
        firstChange === undefined || focusBefore === undefined
          ? null
          : Math.round(firstChange - focusBefore),
      focusAfterChangedMs:
        firstChange === undefined || focusAfter === undefined
          ? null
          : Math.round(focusAfter.t - firstChange),
      noticeEndMs: noticeEnd === undefined ? null : Math.round(noticeEnd - t0),
      boxOutMs: boxOut === undefined ? null : Math.round(boxOut - t0),
      boxAtNoticeEnd:
        noticeEnd === undefined || !boxIn
          ? null
          : boxOut === undefined
            ? tEnd > noticeEnd
            : boxOut > noticeEnd,
      windowMs: tEnd - t0,
      timeline: timeline(t0, entries),
    };
    this.records.push(record);
    const { timeline: _omitted, ...line } = record;
    console.log(JSON.stringify(line));
    const once = record.read && matches <= 1;
    if (STOP_ON_MISS && !DRY && sentence !== null && discarded === null && !once)
      throw new SceneStop(scene);
  }

  readonly undoRecords: UndoRecord[] = [];

  /**
   * One `s2u` run: act, wait for the toast's sentence to be spoken to its
   * end, rest `REACT_MS`, then reach the toast the way the region offers —
   * F8 into it, Tab to the toast, Tab to its undo — and press undo with
   * VoiceOver's own activate command. The utterance taken as the sentence is
   * the first one of four seconds or more that began after the sentence was
   * written; the ruler, made after the run, says whether it was.
   */
  async undoAfterHearing(
    scene: string,
    run: number,
    pattern: RegExp,
    act: () => Promise<void>,
    undone: () => Promise<boolean>,
  ): Promise<void> {
    this.check();
    const { page } = this;
    // Every reason is kept: a later one does not hide an earlier one.
    const reasons: string[] = [];
    if (!DRY && (await this.hands.ask("front")).bundle !== CHROME)
      reasons.push("front app changed");
    const t0 = Date.now();
    await act();
    let writtenAt: number | undefined;
    let sentence = "";
    for (let tries = 0; tries < 200 && writtenAt === undefined; tries += 1) {
      await sleep(40);
      const said = (await this.pageLog(t0 - 50))
        .filter((entry) => entry.kind === "in" || entry.kind === "change")
        .filter((entry) => entry.role === "status" && pattern.test(entry.text ?? ""))
        .at(0);
      writtenAt = said?.t;
      sentence = said?.text ?? "";
    }
    let heard: Utterance | undefined;
    while (!DRY && writtenAt !== undefined && heard === undefined && Date.now() - t0 < 30_000) {
      this.check();
      heard = utterances(this.speech.marks).find(
        (entry) => entry.start >= (writtenAt ?? 0) - 50 && entry.ms >= 4000 && !entry.cut,
      );
      if (heard === undefined) await sleep(40);
    }
    if (DRY) await sleep(1500);
    const undo = page.getByTestId("toast-action");
    const undoAtNoticeEnd = (await undo.count()) > 0;
    await sleep(REACT_MS);
    const reachAt = Date.now();
    await page.keyboard.press("F8");
    await sleep(700);
    await page.keyboard.press("Tab");
    await sleep(700);
    await page.keyboard.press("Tab");
    await sleep(900);
    const focusedUndo = await page.evaluate(
      () => document.activeElement?.getAttribute("data-testid") === "toast-action",
    );
    if (focusedUndo) {
      if (DRY) await undo.press("Enter");
      else if (!(await this.key("activate"))) reasons.push("the activate key was refused");
    }
    let isUndone = false;
    for (let tries = 0; tries < 50 && focusedUndo && !isUndone; tries += 1) {
      await sleep(200);
      isUndone = await undone();
    }
    if (!DRY) await this.speech.quiet(1200, 15_000);
    const tEnd = Date.now();
    const log = await this.pageLog(t0 - 50);
    const presses = log.filter(
      (entry) => entry.kind === "click" && entry.target === "toast-action" && entry.t > reachAt,
    );
    const pressed = presses[0];
    if (focusedUndo && presses.length !== 1) reasons.push("undo was not pressed exactly once");
    const keys = log
      .filter((entry) => entry.kind === "keydown" && entry.t <= tEnd)
      .map((entry) => entry.key ?? "");
    // Without VoiceOver, Enter on the button stands in for the activate key.
    const reached = DRY && focusedUndo ? ["F8", "Tab", "Tab", "Enter"] : ["F8", "Tab", "Tab"];
    const arrived = keys.filter((key) => !MODIFIERS.has(key));
    if (arrived.join(",") !== reached.join(",")) reasons.push("keys other than F8, Tab, Tab");
    this.rulerKeys = [];
    const ruler = sentence !== "" ? await this.ruler(sentence, "status", "later") : NO_RULER;
    if (this.rulerKeys.some((key) => !MODIFIERS.has(key.slice(key.indexOf(":") + 1))))
      reasons.push("a non-modifier key reached the page with the ruler");
    if (!DRY && (await this.hands.ask("front")).bundle !== CHROME)
      reasons.push("front app changed");
    if (!DRY && !voiceOverRunning()) reasons.push("VoiceOver was turned off during the run");
    if (sentence === "") reasons.push("the scene did not produce its notice");
    const heardIsSentence = heard !== undefined && ruler.ms > 0 && lastsLike(heard, ruler.ms);
    // Reaching after another utterance, or after none, is not hearing the sentence out.
    if (!DRY && sentence !== "" && ruler.ms === 0) reasons.push("the ruler was not spoken");
    else if (!DRY && !heardIsSentence)
      reasons.push("the utterance waited for was not the sentence");
    const spoken = utterances(this.speech.marks).filter(
      (entry) => entry.start >= t0 && entry.start <= tEnd,
    );
    const ax = this.hands.events.filter(
      (event) => event.event === "ax" && event.t >= t0 && event.t <= tEnd,
    );
    const record: UndoRecord = {
      scene,
      run,
      discarded: reasons.length > 0 ? reasons.join("; ") : null,
      sentence,
      rulerMs: ruler.ms > 0 ? ruler.ms : null,
      rulerMeasuredMs: ruler.measured,
      heardMs: heard?.ms ?? null,
      heardIsSentence,
      noticeEndMs: heard === undefined ? null : Math.round(heard.end - t0),
      undoAtNoticeEnd,
      reachMs: Math.round(reachAt - t0),
      focusedUndo,
      pressMs: pressed === undefined ? null : Math.round(pressed.t - t0),
      undone: isUndone,
      keysOnPage: keys,
      timeline: timeline(t0, [
        ...log
          .filter((entry) => entry.t <= tEnd)
          .map((entry) => ({
            t: entry.t,
            what: `page ${entry.kind} ${entry.key ?? entry.target ?? ""}${
              entry.text ? ` "${entry.text.slice(0, 60)}"` : ""
            }`,
          })),
        ...ax.map((event) => ({ t: event.t, what: `browser ${event.name} ${event.role}` })),
        ...spoken.map((entry) => ({
          t: entry.start,
          what: `speech ${entry.ms}ms${entry.cut ? " (cut)" : ""}`,
        })),
      ]),
    };
    this.undoRecords.push(record);
    const { timeline: _omitted, ...line } = record;
    console.log(JSON.stringify(line));
  }
}

// --- scenes -----------------------------------------------------------------

const stamp = Date.now().toString(36);
const adminEmail = `walk-admin-${stamp}@example.com`;
const TOAST: (pattern: RegExp) => Sentence = (pattern) => ({ pattern, role: "status" });
/** A toast with no face about: Radix makes its region and tells it. */
const RADIX_TOAST: (pattern: RegExp) => Sentence = (pattern) => ({
  pattern,
  role: "status",
  fill: "frames",
});

async function arrive(walk: Walk, path: string): Promise<void> {
  await walk.page.goto(path);
  await expect(walk.page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  if (!DRY) await walk.speech.quiet(1200, 45_000);
}

/** C0: a notice with no face closing — a toast, then (`c0`) a banner, on one page. */
async function c0(
  walk: Walk,
  withBanner: boolean,
  press: "click" | "activate" | "key" = "click",
): Promise<void> {
  const { page } = walk;
  await arrive(walk, "/org/profile");
  const submit = page.getByTestId("org-rename-submit");
  for (let run = 1; run <= RUNS; run += 1) {
    let since = Date.now();
    await page.getByTestId("org-rename-input").fill(`matchwire walk ${run}`);
    await walk.settle(since);
    if (press !== "click") {
      since = Date.now();
      await submit.focus();
      await walk.settle(since);
    }
    // `key` presses the button that already holds focus from the keyboard,
    // so nothing moves focus as it is pressed. Without VoiceOver only: the
    // key reaches the page.
    await walk.measure(
      press === "activate" ? "c0v-toast" : press === "key" ? "c0k-toast" : "c0-toast",
      run,
      RADIX_TOAST(/保存しました/),
      () => (press === "key" ? page.keyboard.press("Enter") : submit.click()),
      press === "activate",
    );
    if (!withBanner) continue;
    since = Date.now();
    await page.getByTestId("org-rename-input").fill("");
    await walk.settle(since);
    await walk.measure("c0-banner", run, { pattern: /組織名を入力/, role: "alert" }, () =>
      submit.click(),
    );
  }
}

async function openInvite(walk: Walk, email: string, role: "member" | "admin"): Promise<void> {
  const { page } = walk;
  const since = Date.now();
  await page.getByTestId("org-invite-open").click();
  await page.getByTestId("org-invite-emails").fill(email);
  await page.getByTestId("org-invite-role").selectOption(role);
  await walk.settle(since);
}

/** C1: the invite modal opened and closed without sending. Nothing to announce. */
async function c1(walk: Walk): Promise<void> {
  await arrive(walk, "/org/members");
  for (let run = 1; run <= RUNS; run += 1) {
    await openInvite(walk, "", "member");
    await walk.measure("c1", run, null, () => walk.page.getByTestId("dialog-close").click());
    await expect(walk.page.getByTestId("org-invite-modal")).toHaveCount(0);
  }
}

/**
 * S1 and S3 on one page, in turn: a new address closes the modal with a
 * toast; an address pending under another role closes it with a banner. The
 * toast run clears the banner the run before it left.
 */
async function s1(
  walk: Walk,
  adminId: string,
  viaVoiceOver: boolean,
  withBanner: boolean,
): Promise<void> {
  const { page } = walk;
  const pending = `walk-pending-${stamp}-${viaVoiceOver ? "v" : "p"}@example.com`;
  await withDb((client) =>
    seedStaffInvitation(client, { email: pending, role: "member", invitedByPersonId: adminId }),
  );
  await arrive(walk, "/org/members");
  const submit = page.getByTestId("org-invite-submit");
  const send = async (
    scene: string,
    run: number,
    sentence: Sentence,
    byVoiceOver: boolean,
  ): Promise<void> => {
    if (byVoiceOver) {
      const since = Date.now();
      await submit.focus();
      await walk.settle(since);
    }
    await walk.measure(scene, run, sentence, () => submit.click(), byVoiceOver);
    await expect(page.getByTestId("org-invite-modal")).toHaveCount(0);
  };
  for (let run = 1; run <= RUNS; run += 1) {
    const fresh = `walk-${stamp}-${viaVoiceOver ? "v" : "p"}${run}@example.com`;
    await openInvite(walk, fresh, "member");
    await send(viaVoiceOver ? "s1v" : "s1", run, TOAST(/招待を作成しました/), viaVoiceOver);
    if (!withBanner) continue;
    await openInvite(walk, pending, "admin");
    await send("s3", run, { pattern: /招待中です/, role: "alert" }, false);
  }
}

/**
 * S3 alone, on a fresh page each run. With a hand: focus is put on the
 * banner's own button while the close is still settling, rests there, and
 * then leaves for the invite button — the banner is drawn after that.
 */
async function s3(walk: Walk, adminId: string, withHand: boolean): Promise<void> {
  const { page } = walk;
  const pending = `walk-pending-${stamp}-${withHand ? "h" : "b"}@example.com`;
  await withDb((client) =>
    seedStaffInvitation(client, { email: pending, role: "member", invitedByPersonId: adminId }),
  );
  const modal = page.getByTestId("org-invite-modal");
  const hand = page.locator('[data-testid^="org-invite-replace-"]:not([data-testid*="confirm"])');
  for (let run = 1; run <= RUNS; run += 1) {
    await arrive(walk, "/org/members");
    await openInvite(walk, pending, "admin");
    await walk.measure(
      withHand ? "s3h" : "s3",
      run,
      { pattern: /招待中です/, role: "alert" },
      async () => {
        await page.getByTestId("org-invite-submit").click();
        await expect(modal).toHaveCount(0);
        if (!withHand) return;
        await hand.focus();
        await sleep(HAND_REST_MS);
        await page.getByTestId("org-invite-open").focus();
      },
    );
    await expect(modal).toHaveCount(0);
  }
}

/**
 * S5: a banner that enters after the face has left. A new address is sent,
 * the modal is closed with its own close button while the send is held, and
 * the send is cut off `CUT_AFTER_MS` after the modal has left the page: the
 * page's send-failed banner enters with no face about. A fresh page each run,
 * so the banner enters anew.
 */
async function s5(walk: Walk): Promise<void> {
  const { page } = walk;
  const sends = "**/org/members.data*";
  for (let run = 1; run <= RUNS; run += 1) {
    await arrive(walk, "/org/members");
    await openInvite(walk, `walk-cut-${stamp}-${run}@example.com`, "member");
    let cut: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      cut = resolve;
    });
    await page.route(sends, async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      await held;
      await route.abort("internetdisconnected");
    });
    await walk.measure("s5", run, { pattern: /送れませんでした/, role: "alert" }, async () => {
      await page.getByTestId("org-invite-submit").click();
      await page.getByTestId("dialog-close").click();
      await expect(page.getByTestId("org-invite-modal")).toHaveCount(0);
      await sleep(CUT_AFTER_MS);
      cut();
    });
    await page.unroute(sends);
  }
}

/** S4: revoke from the row menu. The menu closes; the toast follows the answer. */
async function s4(walk: Walk, adminId: string): Promise<void> {
  const { page } = walk;
  for (let run = 1; run <= RUNS; run += 1) {
    const email = `walk-revoke-${stamp}-${run}@example.com`;
    await withDb((client) =>
      seedStaffInvitation(client, { email, role: "member", invitedByPersonId: adminId }),
    );
  }
  await arrive(walk, "/org/members?tab=invites");
  for (let run = 1; run <= RUNS; run += 1) {
    const row = page.locator('tr[data-testid^="org-invite-"]', {
      hasText: `walk-revoke-${stamp}-${run}@`,
    });
    const id = ((await row.getAttribute("data-testid")) ?? "").replace("org-invite-", "");
    const since = Date.now();
    await page.getByTestId(`org-invite-menu-${id}`).click();
    await page.getByTestId(`org-invite-revoke-${id}`).click();
    await expect(page.getByTestId(`org-invite-revoke-confirm-${id}`)).toBeVisible();
    await walk.settle(since);
    await walk.measure("s4", run, RADIX_TOAST(/招待を取り消しました/), () =>
      page.getByTestId(`org-invite-revoke-confirm-${id}`).click(),
    );
  }
}

/**
 * S2: confirm an agreed slot in the calendar panel. It closes with an undo
 * toast. `s2u`: the sentence is heard out, then undo is reached and pressed.
 */
async function s2(
  walk: Walk,
  adminId: string,
  organizationId: string,
  pressUndo = false,
): Promise<void> {
  const { page } = walk;
  const seed = `${stamp}${pressUndo ? "u" : ""}`;
  await withDb(async (client) => {
    const title = `Walk schedule ${seed}`;
    const posting = {
      schemaVersion: JOB_POSTING_VERSION,
      title,
      description: "VoiceOver walk posting.",
      hiringOrganization: { name: "matchwire" },
    };
    const job = await client.query<{ id: string }>(
      "INSERT INTO jobs (organization_id, title, posting, published_at) VALUES ($1, $2, $3, now()) RETURNING id",
      [organizationId, title, JSON.stringify(posting)],
    );
    const jobId = job.rows[0]?.id;
    const requisition = await client.query<{ id: string }>(
      "INSERT INTO requisitions (organization_id, job_id) VALUES ($1, $2) RETURNING id",
      [organizationId, jobId],
    );
    await client.query(
      "INSERT INTO job_staff_assignments (organization_id, job_id, person_id, role) VALUES ($1, $2, $3, 'owner') ON CONFLICT DO NOTHING",
      [organizationId, jobId, adminId],
    );
    for (let run = 1; run <= RUNS; run += 1) {
      const name = `日程 ${pressUndo ? "取消" : "候補者"}${run}`;
      const person = await client.query<{ id: string }>(
        "INSERT INTO persons (name, email, resume) VALUES ($1, $2, $3) RETURNING id",
        [
          name,
          `walk-candidate-${seed}-${run}@example.com`,
          JSON.stringify({ schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } }),
        ],
      );
      const personId = person.rows[0]?.id as string;
      const candidacy = await client.query<{ id: string }>(
        `INSERT INTO candidacies
           (organization_id, requisition_id, person_id, state, applied_at, state_changed_at)
         VALUES ($1, $2, $3, 'interviewing', now(), now()) RETURNING id`,
        [organizationId, requisition.rows[0]?.id, personId],
      );
      await seedApplicationGrant(client, organizationId, personId);
      await client.query(
        `INSERT INTO interview_slots
           (organization_id, candidacy_id, starts_at, ends_at, status, candidate_response, responded_at)
         VALUES ($1, $2,
                 date_trunc('day', now()) + make_interval(days => $3, hours => 2),
                 date_trunc('day', now()) + make_interval(days => $3, hours => 3),
                 'proposed', 'accepted', now())`,
        [organizationId, candidacy.rows[0]?.id, run + 1],
      );
    }
  });
  await arrive(walk, "/org/decisions");
  for (let run = 1; run <= RUNS; run += 1) {
    const since = Date.now();
    // By name: a slot undone in an earlier run leaves its own card behind.
    const card = page
      .locator('[data-testid^="decision-card-schedule-"]', {
        hasText: new RegExp(`日程 ${pressUndo ? "取消" : "候補者"}${run}(?!\\d)`),
      })
      .first();
    await card.getByTestId("decision-open").click();
    await expect(page.getByTestId("decision-calendar-body")).toHaveAttribute("aria-busy", "false");
    const confirm = page
      .getByTestId("decision-calendar-panel")
      .locator('[data-testid^="decision-schedule-confirm-"]')
      .first();
    await expect(confirm).toBeVisible();
    await walk.settle(since);
    if (!pressUndo) {
      await walk.measure("s2", run, TOAST(/で確定しました/), () => confirm.click());
      await expect(page.getByTestId("decision-calendar-panel")).toHaveCount(0);
      continue;
    }
    const slotId = ((await confirm.getAttribute("data-testid")) ?? "").replace(
      "decision-schedule-confirm-",
      "",
    );
    await walk.undoAfterHearing(
      "s2u",
      run,
      /で確定しました/,
      () => confirm.click(),
      () =>
        withDb(async (client) => {
          const row = await client.query<{ status: string }>(
            "SELECT status FROM interview_slots WHERE id = $1",
            [slotId],
          );
          return row.rows[0]?.status === "cancelled";
        }),
    );
    // Whatever the run left — a toast, focus in the region — the next run
    // starts from the page as it arrives.
    await arrive(walk, "/org/decisions");
  }
}

test("close-beat walk", async ({ page }) => {
  mkdirSync(RUNS_DIR, { recursive: true });
  const hands = await Hands.start();
  const speech = new Speech();
  const walk = new Walk(page, hands, speech);
  let stopped = "";
  const sceneStops: string[] = [];
  let hardStop: NodeJS.Timeout | undefined;
  let turnedOn = false;
  const unknown = SCENES.filter((scene) => !KNOWN_SCENES.includes(scene));
  expect(unknown, "unknown VO_SCENES entries").toEqual([]);
  expect(DRY || !SCENES.includes("c0k"), "c0k sends a key to the page: VO_DRY only").toBe(true);
  try {
    const preflight = await hands.ask("preflight");
    expect(preflight.axTrusted === true && preflight.postEvents === true).toBe(true);
    await page.addInitScript(installRecorder);
    await signInStaff(page, adminEmail, "Walk Admin");
    const admin = await personByEmail(adminEmail);
    await withDb((client) =>
      client.query(
        `INSERT INTO org_memberships (organization_id, person_id, role, onboarded_at)
         VALUES ($1, $2, 'admin', now())
         ON CONFLICT (organization_id, person_id) DO UPDATE SET role = EXCLUDED.role`,
        [admin.organizationId, admin.id],
      ),
    );
    await page.goto("/org/profile");
    await page.bringToFront();
    if (WATCH) {
      const guard = await hands.ask("guard");
      expect(guard.readable).toBe(true);
      expect(guard.windows).toEqual([]);
      expect(((await hands.ask("observe")).attached as number) > 0).toBe(true);
    }
    if (!DRY) {
      const guard = await hands.ask("guard");
      expect(guard.readable).toBe(true);
      expect(guard.windows).toEqual([]);
      expect((await hands.ask("front")).bundle).toBe(CHROME);
      const left = onTimeLeft(BUDGET_SECONDS);
      expect(left).toBeGreaterThan(90);
      expect(await hands.idleSeconds(), "seconds nobody touched the desk").toBeGreaterThanOrEqual(
        IDLE_BEFORE_ON_SECONDS,
      );
      walk.stopAt = Date.now() + (left - 20) * 1000;
      hardStop = setTimeout(() => voiceOverOff(), (left - 5) * 1000);
      await hands.ask("clip save");
      await hands.ask("observe");
      speech.start(join(RUNS_DIR, `${LABEL}-speech.ndjson`));
      await sleep(400);
      turnedOn = true;
      await voiceOverOn();
      for (let tries = 0; tries < 150 && speech.marks.length === 0; tries += 1) await sleep(200);
      await speech.quiet(1500, 60_000);
      // From here the helper itself turns VoiceOver off and restores the
      // clipboard if the browser loses the front or this process goes away.
      expect((await hands.ask("arm")).front).toBe(CHROME);
    }
    for (const scene of SCENES) {
      try {
        if (scene === "c0") await c0(walk, true);
        if (scene === "c0t") await c0(walk, false);
        if (scene === "c0v") await c0(walk, false, "activate");
        if (scene === "c0k") await c0(walk, false, "key");
        if (scene === "c1") await c1(walk);
        if (scene === "s1") await s1(walk, admin.id, false, true);
        if (scene === "s1t") await s1(walk, admin.id, false, false);
        if (scene === "s1v") await s1(walk, admin.id, true, false);
        if (scene === "s1v+s3") await s1(walk, admin.id, true, true);
        if (scene === "s3") await s3(walk, admin.id, false);
        if (scene === "s3h") await s3(walk, admin.id, true);
        if (scene === "s5") await s5(walk);
        if (scene === "s4") await s4(walk, admin.id);
        if (scene === "s2") await s2(walk, admin.id, admin.organizationId);
        if (scene === "s2u") await s2(walk, admin.id, admin.organizationId, true);
      } catch (error) {
        if (!(error instanceof SceneStop)) throw error;
        sceneStops.push(error.message);
      }
    }
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    stopped = error.message;
  } finally {
    clearTimeout(hardStop);
    try {
      if (turnedOn) voiceOverOff();
    } finally {
      speech.stop();
      const summary = {
        label: LABEL,
        stopped,
        sceneStops,
        osKeys: walk.osKeys,
        alarm: hands.alarm ?? null,
        refusedKeys: hands.events.filter((event) => event.event === "key" && event.sent !== true)
          .length,
        records: walk.records,
        undoRecords: walk.undoRecords,
      };
      writeFileSync(join(RUNS_DIR, `${LABEL}.json`), JSON.stringify(summary, null, 2));
      console.log(`STOPPED=${stopped} OSKEYS=${walk.osKeys} ALARM=${hands.alarm !== undefined}`);
      // A helper that stood down has put the clipboard back already; a second
      // restore would overwrite what the person at the desk copied since.
      const stoodDown = hands.events.some((event) => event.event === "stood-down");
      if (turnedOn && !stoodDown) await hands.ask("clip restore");
      hands.quit();
    }
  }
});
