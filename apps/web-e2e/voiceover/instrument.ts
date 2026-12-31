import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseSpeechLine, type SpeechMark } from "./timeline.ts";

const here = dirname(fileURLToPath(import.meta.url));

/** Per-run records, the compiled helper and the on-time ledger. Untracked. */
export const RUNS_DIR = join(here, ".runs");

export const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

export type HandEvent = { event: string; t: number; [field: string]: unknown };

/** The Swift helper (vo.swift): window watch, keys, clipboard, notifications. */
export class Hands {
  readonly events: HandEvent[] = [];
  private readonly waiters: { event: string; resolve: (event: HandEvent) => void }[] = [];
  private constructor(private readonly proc: ChildProcess) {}

  static async start(): Promise<Hands> {
    mkdirSync(RUNS_DIR, { recursive: true });
    const source = join(here, "vo.swift");
    const binary = join(RUNS_DIR, "vo");
    if (!existsSync(binary) || statSync(binary).mtimeMs < statSync(source).mtimeMs) {
      execFileSync("swiftc", ["-O", "-o", binary, source]);
    }
    const proc = spawn(binary, [], { stdio: ["pipe", "pipe", "inherit"] });
    const hands = new Hands(proc);
    if (proc.stdout === null) throw new Error("the helper has no stdout");
    createInterface({ input: proc.stdout }).on("line", (line) => hands.take(JSON.parse(line)));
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
    const answer = this.next(command.split(" ")[0] ?? command);
    this.proc.stdin?.write(`${command}\n`);
    return answer;
  }

  /**
   * A consent window was seen or the window list could not be read, another
   * app took the keys, or the pointer moved once the helper was armed.
   */
  get alarm(): HandEvent | undefined {
    return this.events.find((event) => event.event === "alarm");
  }

  /** Seconds since anyone last touched the keyboard, the pointer or the trackpad. */
  async idleSeconds(): Promise<number> {
    return Number((await this.ask("idle")).any);
  }

  quit(): void {
    this.proc.stdin?.write("quit\n");
  }
}

/**
 * VoiceOver's own speech log: when each utterance began and ended. The text
 * is `<private>` there, so a line carries timing only.
 */
export class Speech {
  readonly marks: SpeechMark[] = [];
  private proc: ChildProcess | undefined;

  start(rawPath: string): void {
    const raw = createWriteStream(rawPath, { flags: "a" });
    this.proc = spawn(
      "log",
      [
        "stream",
        "--style",
        "ndjson",
        "--level",
        "debug",
        "--predicate",
        'process == "VoiceOver" AND subsystem == "com.apple.Accessibility"',
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    if (this.proc.stdout === null) throw new Error("log stream has no stdout");
    createInterface({ input: this.proc.stdout }).on("line", (line) => {
      raw.write(`${line}\n`);
      const mark = parseSpeechLine(line);
      if (mark !== null) this.marks.push(mark);
    });
  }

  stop(): void {
    this.proc?.kill("SIGTERM");
  }

  /** Whether an utterance is being spoken, and when the last one ended. */
  state(): { speaking: boolean; lastEnd: number } {
    let speaking = false;
    let lastEnd = 0;
    for (const mark of this.marks) {
      if (mark.kind !== "start" && speaking) lastEnd = mark.t;
      speaking = mark.kind === "start";
    }
    return { speaking, lastEnd };
  }

  /** Resolve once nothing has been spoken for `quietMs`, or at the deadline. */
  async quiet(quietMs: number, deadlineMs: number): Promise<boolean> {
    const deadline = Date.now() + deadlineMs;
    const since = Date.now();
    while (Date.now() < deadline) {
      const { speaking, lastEnd } = this.state();
      if (!speaking && Date.now() - Math.max(lastEnd, since) >= quietMs) return true;
      await sleep(40);
    }
    return false;
  }
}

/** How long nobody may have touched the desk before VoiceOver is turned on. */
export const IDLE_BEFORE_ON_SECONDS = 60;

/** What stopped a walk, in words, from the helper's alarm. */
export function alarmReason(alarm: HandEvent): string {
  if (alarm.reason === "front") return "the front app changed";
  if (alarm.reason === "pointer") return "the pointer moved";
  return "a consent window appeared";
}

// --- VoiceOver on and off, and the time it has been on ------------------------

const LEDGER = join(RUNS_DIR, "on-time.json");
type Ledger = { seconds: number; onSince: number | null };

function readLedger(): Ledger {
  if (!existsSync(LEDGER)) return { seconds: 0, onSince: null };
  return JSON.parse(readFileSync(LEDGER, "utf8")) as Ledger;
}

function voiceOverPids(): number[] {
  try {
    return execFileSync("pgrep", ["-x", "VoiceOver"], { encoding: "utf8" })
      .split("\n")
      .filter((line) => line !== "")
      .map(Number);
  } catch {
    return [];
  }
}

export function voiceOverRunning(): boolean {
  return voiceOverPids().length > 0;
}

/** Seconds of VoiceOver on-time left in this checkout's budget. */
export function onTimeLeft(budgetSeconds: number): number {
  const ledger = readLedger();
  const open = ledger.onSince === null ? 0 : (Date.now() - ledger.onSince) / 1000;
  return budgetSeconds - ledger.seconds - open;
}

export async function voiceOverOn(): Promise<void> {
  mkdirSync(RUNS_DIR, { recursive: true });
  const ledger = readLedger();
  writeFileSync(LEDGER, JSON.stringify({ ...ledger, onSince: ledger.onSince ?? Date.now() }));
  execFileSync("open", ["-g", "/System/Library/CoreServices/VoiceOver.app"]);
  for (let tries = 0; tries < 50 && voiceOverPids().length === 0; tries += 1) await sleep(200);
  if (voiceOverPids().length === 0) throw new Error("VoiceOver did not start");
}

/** SIGTERM, again if the first does not take; throws if it is still on. */
export function voiceOverOff(): void {
  for (let tries = 0; tries < 10 && voiceOverPids().length > 0; tries += 1) {
    for (const pid of voiceOverPids()) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // gone between the listing and the signal
      }
    }
    execFileSync("sleep", ["0.5"]);
  }
  const ledger = readLedger();
  if (ledger.onSince !== null) {
    const seconds = ledger.seconds + (Date.now() - ledger.onSince) / 1000;
    writeFileSync(LEDGER, JSON.stringify({ seconds, onSince: null }));
  }
  if (voiceOverPids().length > 0) throw new Error("VoiceOver is still running");
}
