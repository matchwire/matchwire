import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, rmdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/** Per-run records and the compiled helper. Untracked. */
export const RUNS_DIR = join(here, ".runs");

export const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

export type HandEvent = { event: string; t: number; [field: string]: unknown };

/** The Swift helper (ime.swift): window watch, input source, the typing keys. */
export class Hands {
  readonly events: HandEvent[] = [];
  private readonly waiters: { event: string; resolve: (event: HandEvent) => void }[] = [];
  private readonly proc: ChildProcess;
  quitting = false;
  private constructor(proc: ChildProcess) {
    this.proc = proc;
  }

  static async start(): Promise<Hands> {
    mkdirSync(RUNS_DIR, { recursive: true });
    const source = join(here, "ime.swift");
    const binary = join(RUNS_DIR, "ime");
    if (!existsSync(binary) || statSync(binary).mtimeMs < statSync(source).mtimeMs) {
      execFileSync("swiftc", ["-O", "-o", binary, source]);
    }
    const proc = spawn(binary, [], { stdio: ["pipe", "pipe", "inherit"] });
    const hands = new Hands(proc);
    if (proc.stdout === null) throw new Error("the helper has no stdout");
    createInterface({ input: proc.stdout }).on("line", (line) => hands.take(JSON.parse(line)));
    // A helper that exits (a signal, a crash) answers every pending question
    // with an alarm, so the walk stops instead of waiting forever. "close"
    // comes after the helper's last line, so its own alarm is recorded first.
    proc.stdin?.on("error", () => {});
    proc.on("close", () => {
      if (hands.quitting) return;
      const gone = { event: "alarm", t: Date.now(), reason: "helper exited" };
      hands.events.push(gone);
      for (const waiter of hands.waiters.splice(0)) waiter.resolve(gone);
    });
    await hands.next("ready");
    return hands;
  }

  private take(event: HandEvent): void {
    this.events.push(event);
    const index = this.waiters.findIndex((waiter) => waiter.event === event.event);
    if (index >= 0) this.waiters.splice(index, 1)[0]?.resolve(event);
  }

  private next(event: string): Promise<HandEvent> {
    return new Promise((resolve) => this.waiters.push({ event, resolve }));
  }

  /** Send one command and wait for the event it answers with. */
  ask(command: string): Promise<HandEvent> {
    if (this.proc.exitCode !== null || this.proc.signalCode !== null)
      return Promise.resolve(
        this.alarm ?? { event: "alarm", t: Date.now(), reason: "helper exited" },
      );
    const answer = this.next(command.split(" ")[0] ?? command);
    this.proc.stdin?.write(`${command}\n`);
    return answer;
  }

  /** The first alarm the helper raised: once raised, it sends no key again. */
  get alarm(): HandEvent | undefined {
    return this.events.find((event) => event.event === "alarm");
  }

  quit(): void {
    this.quitting = true;
    this.proc.stdin?.write("quit\n");
  }
}

// --- the desk: the lock and the wait for nobody at it -----------------------------

/** One real IME walk at a time: a directory in the main checkout's git dir. */
function lockPath(): string {
  const common = execFileSync("git", ["rev-parse", "--git-common-dir"], {
    cwd: here,
    encoding: "utf8",
  }).trim();
  return join(resolve(here, common), "mw-os-hands.lock");
}

/** `mkdir` the lock, waiting under a minute at a time; throws past the deadline. */
export async function takeLock(deadline: number): Promise<() => void> {
  const path = lockPath();
  for (;;) {
    try {
      mkdirSync(path);
      return () => rmdirSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (Date.now() > deadline) throw new Error(`stall: ${path} is held`);
      await sleep(50_000);
    }
  }
}

export const IDLE_SECONDS = Number(process.env.IME_IDLE_SECONDS ?? 60);
export const WAIT_MINUTES = Number(process.env.IME_WAIT_MINUTES ?? 30);

/**
 * Wait until nobody has used the desk: no input at all for `IDLE_SECONDS`, or
 * (between runs of one sitting) none since this helper's own last key while
 * the browser kept the front. Throws past the deadline: the walk never takes
 * the front from a person.
 */
export async function waitForDesk(hands: Hands, browserPid: number, deadline: number) {
  for (;;) {
    const idle = await hands.ask("idle");
    const any = Number(idle.any);
    const ownKey = Number(idle.ownKey);
    const front = await hands.ask("front");
    const untouched = ownKey >= 0 && any >= ownKey - 0.5 && front.pid === browserPid;
    if (any >= IDLE_SECONDS || untouched) return { any, ownKey, untouched };
    if (Date.now() > deadline) throw new Error(`stall: the desk is in use (idle ${any}s)`);
    await sleep(10_000);
  }
}

// --- the walk ---------------------------------------------------------------------

/** Each scene's presses after かな; a step is one burst of keys. */
export const SCENES = {
  // Commit テスト, convert 日本語, then Esc until the face closes.
  main: ["t e s u t o", "ret", "n i h o n n g o", "esc", "esc", "esc"],
  // Only に is being composed when Esc comes.
  ni: ["t e s u t o", "ret", "n i", "esc", "esc", "esc"],
  // Space opens the candidates first.
  space: ["t e s u t o", "ret", "n i h o n n g o", "space", "esc", "esc", "esc"],
  // 日本語 is committed with Enter before Esc.
  enter: ["t e s u t o", "ret", "n i h o n n g o", "ret", "esc"],
} as const;
export type Scene = keyof typeof SCENES;

/** The page after a step; `at` is the page's clock, the one event `timeStamp`s use. */
export type Snap = { step: string; open: boolean; value: string | null; at: number };

export type Row = {
  type: string;
  ts: number;
  key?: string;
  code?: string;
  kc?: number;
  comp?: boolean;
  data?: string | null;
  openBefore: boolean;
  openAfter?: boolean;
  prevented?: boolean;
};

/**
 * The in-page record: every key, composition and input event, on the page's
 * clock, with whether a modal dialog was open before the event and just after
 * every listener ran. Self-contained, so it serializes into a page.
 */
export function recorder(): void {
  const w = window as unknown as { __imeRows?: unknown[] };
  if (w.__imeRows) return;
  const rows: Record<string, unknown>[] = [];
  w.__imeRows = rows;
  const open = () => document.querySelector('[role="dialog"][aria-modal="true"]') !== null;
  const kinds = [
    "keydown",
    "keyup",
    "compositionstart",
    "compositionupdate",
    "compositionend",
    "input",
  ];
  for (const kind of kinds) {
    window.addEventListener(
      kind,
      (event) => {
        const e = event as KeyboardEvent & CompositionEvent;
        const row: Record<string, unknown> = {
          type: e.type,
          ts: Math.round(e.timeStamp * 10) / 10,
          key: e.key,
          code: e.code,
          kc: e.keyCode,
          comp: e.isComposing,
          data: e.data,
          openBefore: open(),
        };
        rows.push(row);
        setTimeout(() => {
          row.prevented = e.defaultPrevented;
          row.openAfter = open();
        }, 0);
      },
      { capture: true },
    );
  }
}

export type RunRecord = {
  browser: string;
  scene: Scene;
  run: number;
  steps: Snap[];
  helper: HandEvent[];
  rows: Row[];
  error?: string;
  verdict?: Verdict;
};

/**
 * Take the front, switch to Japanese with かな, press the scene's steps and put
 * the input source back. `snap` reads the page after each step.
 */
export async function typeScene(
  hands: Hands,
  browserPid: number,
  scene: Scene,
  snap: (step: string) => Promise<Snap>,
): Promise<{ steps: Snap[]; error?: string }> {
  const steps: Snap[] = [];
  const from = hands.events.length;
  try {
    const guard = await hands.ask("guard");
    if (guard.readable !== true || (guard.owners as unknown[]).length > 0)
      throw new Error(`consent window: ${JSON.stringify(guard)}`);
    await hands.ask(`target ${browserPid}`);
    const front = await hands.ask("activate");
    if (front.frontPid !== browserPid) throw new Error(`not in front: ${String(front.owner)}`);
    await hands.ask("save");
    await hands.ask("arm");
    await hands.ask("keys kana");
    await sleep(300);
    const source = await hands.ask("source");
    if (!JSON.stringify(source.now).includes("Japanese"))
      throw new Error(`かな did not switch: ${JSON.stringify(source.now)}`);
    steps.push(await snap("start"));
    for (const step of SCENES[scene]) {
      const sent = await hands.ask(`keys ${step}`);
      if (hands.alarm !== undefined || sent.alarmed !== false)
        throw new Error(`stopped: ${JSON.stringify(hands.alarm ?? sent)}`);
      await sleep(step === "esc" ? 600 : 400);
      steps.push(await snap(step));
    }
    return { steps };
  } catch (error) {
    return { steps, error: String(error) };
  } finally {
    await hands.ask("disarm");
    if (!hands.events.slice(from).some((event) => event.event === "restore"))
      await hands.ask("restore");
  }
}

// --- reading a run ----------------------------------------------------------------

export type Verdict = {
  /** Esc presses arriving while composing (isComposing or keyCode 229), or re-sent, in a step that closed the face. */
  closedWhileComposing: number;
  /** After the last composition ended, the field still held what Enter committed. */
  committedKept: boolean;
  /** The first Esc after the last composition ended closed the face. */
  firstEscAfterEndClosed: boolean;
  /** compositionend → the next keydown to arrive, in ms (negative when it carries an earlier time), with its shape. */
  afterEnd: { gapMs: number; key: string; kc: number; comp: boolean }[];
  /** Keydowns that are not 229, next to arrive after a compositionend and timed under 200ms after it (no press is that close). */
  resends: number;
  /** The key/keyCode of each Esc press while composing (Firefox: `Process`). */
  composingEsc: string[];
  red: string[];
};

export function judge(rows: Row[], steps: Snap[]): Verdict {
  // Order is the order events arrived in, never `timeStamp`: a key re-sent
  // after a composition ends can carry the press's earlier OS time (D-430).
  const indexed = rows.map((row, index) => ({ ...row, index }));
  const keydowns = indexed.filter((row) => row.type === "keydown");
  const composing = (row: Row) => row.comp === true || row.kc === 229;
  const escs = keydowns.filter((row) => row.code === "Escape");
  const ends = indexed.filter((row) => row.type === "compositionend");
  const resent = new Set<number>();
  const afterEnd = ends.flatMap((end) => {
    const next = keydowns.find((row) => row.index > end.index);
    if (next !== undefined && next.ts - end.ts < 200 && next.kc !== 229) resent.add(next.index);
    return next === undefined
      ? []
      : [
          {
            gapMs: Math.round((next.ts - end.ts) * 10) / 10,
            key: next.key ?? "",
            kc: next.kc ?? 0,
            comp: next.comp === true,
          },
        ];
  });
  const resends = resent.size;
  // The face closes after the keydown's listeners return (the app navigates),
  // so whether a press closed it is read from the snapshots on either side.
  const stepOf = (row: Row) =>
    steps.findIndex((step, i) => i > 0 && row.ts > (steps[i - 1]?.at ?? 0) && row.ts <= step.at);
  const closedBy = (row: Row) => {
    const i = stepOf(row);
    return i > 0 && steps[i - 1]?.open === true && steps[i]?.open === false;
  };
  const closedWhileComposing = escs.filter(
    (row) => (composing(row) || resent.has(row.index)) && closedBy(row),
  ).length;
  const lastEnd = ends.at(-1)?.index ?? Number.POSITIVE_INFINITY;
  // A re-sent key belongs to the press that ended the composition, not to a new press.
  const firstAfter = escs.find(
    (row) => row.index > lastEnd && !composing(row) && !resent.has(row.index),
  );
  const firstEscAfterEndClosed = firstAfter !== undefined && closedBy(firstAfter);
  // What Enter committed: the field after the last `ret` step; it must be what
  // the field holds just before the Esc that closed the face.
  const committed = steps.filter((step) => step.step === "ret").at(-1)?.value;
  const closing = steps.findIndex((step) => !step.open);
  const beforeClose = closing > 0 ? steps[closing - 1]?.value : undefined;
  const committedKept = committed != null && beforeClose === committed;
  const red = [
    ...(closedWhileComposing > 0 ? ["closed while composing"] : []),
    ...(committedKept ? [] : ["committed text not kept"]),
    ...(firstEscAfterEndClosed ? [] : ["first Esc after the end did not close"]),
  ];
  return {
    closedWhileComposing,
    committedKept,
    firstEscAfterEndClosed,
    afterEnd,
    resends,
    composingEsc: escs.filter(composing).map((row) => `${row.key}/${row.kc}`),
    red,
  };
}

/** One line per event from the first Enter on, for the record's tables. */
export function sequence(rows: Row[]): string[] {
  const start = rows.findIndex((row) => row.code === "Enter");
  return rows
    .slice(Math.max(start, 0))
    .map((row) =>
      [
        row.type,
        row.key ?? "",
        row.kc ?? "",
        row.comp ? "composing" : "",
        row.data != null ? JSON.stringify(row.data) : "",
        row.prevented ? "prevented" : "",
        `@${row.ts}`,
      ]
        .filter((part) => part !== "")
        .join(" "),
    );
}
