import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { chromium, expect, type Page, type Route, test } from "@playwright/test";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";
import { seedApplicationGrant, withDb } from "../helpers/db.ts";
import { expectHydrated } from "../helpers/hydration.ts";
import {
  E2E_STAFF_PASSWORD,
  E2E_STAFF_PASSWORD_HASH,
  seedStaffAccount,
} from "../helpers/session.ts";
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
import { ENTRANCE_SMTP_PORT } from "./playwright.voiceover.config.ts";
import { installRecorder } from "./recorder.ts";
import { type TimelineEntry, timeline, utterances } from "./timeline.ts";

// The entrance landing walk (README.md): where an entrance's next face puts
// the person who pressed its hand from the keyboard, what VoiceOver said
// there, and where the next Tab went. One run per scene; the words are
// VoiceOver's own last phrase, copied once the speech has settled. The same
// question is asked of two forms on the candidate's profile that open in
// place of the door pressed (`p1`, `p2`), of the staff shell's job
// switcher opened from its trigger (`j1`), and of the settings sections a
// hand there hands focus to when its answer replaces it (`n1`, `n2`, `t1`,
// `t2`, `t3`), each walked only when named.

const DRY = process.env.VO_DRY === "1";
/** No window: the config's `headless`, which holds only for a dry run. */
const HEADLESS = DRY && process.env.VO_HEADLESS === "1";
const BUDGET_SECONDS = Number(process.env.VO_BUDGET_SECONDS ?? 20 * 60);
const SCENES = (process.env.VO_SCENES ?? "e1,e1n,e2,e3,e4").split(",");
const LABEL = process.env.VO_LABEL ?? "entrance";
const KNOWN_SCENES = [
  "e1",
  "e1n",
  "e2",
  "e3",
  "e4",
  "p1",
  "p2",
  "j1",
  "n1",
  "n2",
  "t1",
  "t2",
  "t3",
];
const CHROME = "com.google.chrome.for.testing";
/** How long a refused sign-in's send is held at least, so its spinning hand can be heard. */
const HOLD_MS = 3000;
/** The most VO+Right presses `e1n` sends after its landing. */
const NEXT_LIMIT = 10;
/** How long a settings scene waits for focus to reach the section before it marks the step. */
const SETTLE_MS = 3000;
/** The SMS step's wait time: `e1n` stops once its last phrase holds it. */
const WAIT_TIME = /残り/;
/** The keys a scene sends to the page, and the modifiers VoiceOver's own commands leak. */
const SENT_KEYS = new Set(["Enter", "Tab"]);
const MODIFIERS = new Set(["Control", "Alt", "Shift", "Meta"]);

type PageEntry = { t: number; kind: string; key?: string; target?: string; text?: string };

/** Who holds the focus: the element, the nearest named holder, and its role and name. */
type Owner = { testid: string; within: string; tag: string; aria: string };

type Step = {
  step: string;
  /** From the press to the copy of the last phrase. */
  ms: number;
  lastPhrase: string;
  owner: Owner;
  /**
   * Whether the copy went in as an utterance begun after the press ended —
   * before VoiceOver's hint, which follows about half a second later and
   * would otherwise be the last phrase. False: the copy waited for quiet.
   */
  copiedAtEnd: boolean;
  /** Whether the pressed hand read as busy at this step, for a held send. */
  busy?: string | null;
  /**
   * The row the focused element's `aria-activedescendant` points at, as its
   * id and text; null when the focused element names none.
   */
  activeDescendant: { id: string; text: string } | null;
  /** Utterances from the press to the copy, as their lengths. */
  spoken: number[];
  /**
   * In a settings scene, who held the focus from the press to the copy, as
   * `+<ms> <holder>` each time it changed, read every 30ms: the holder at the
   * press first, and a fall to the body that lasts a tick or longer.
   */
  trail?: string[];
};

type SceneRecord = {
  scene: string;
  discarded: string | null;
  steps: Step[];
  keysOnPage: string[];
  /** The browser's focus notifications in the scene. */
  axFocus: number;
  /** The presses that reached the scene's door, for a scene that presses one. */
  doorClicks?: number;
  /** What a scene noted of the page it walked, such as `j1`'s first row. */
  notes?: Record<string, string>;
  holdMs: number[];
  timeline: string;
};

class Stop extends Error {}

const blankOwner: Owner = { testid: "", within: "", tag: "", aria: "" };

async function focusOwner(page: Page): Promise<Owner> {
  const owner = await page.evaluate(() => {
    const element = document.activeElement;
    if (element === null) return { testid: "", within: "", tag: "" };
    return {
      testid: element.getAttribute("data-testid") ?? "",
      within: element.closest("[data-testid]")?.getAttribute("data-testid") ?? "",
      tag: element.tagName.toLowerCase(),
    };
  });
  // The role and the name the browser computes, as the first line of the
  // focused element's own accessibility snapshot.
  let aria = "";
  try {
    aria = (await page.locator(":focus").ariaSnapshot({ timeout: 1000 })).split("\n")[0] ?? "";
  } catch {
    aria = "";
  }
  return { ...owner, aria };
}

async function activeDescendant(page: Page): Promise<Step["activeDescendant"]> {
  return await page.evaluate(() => {
    const id = document.activeElement?.getAttribute("aria-activedescendant");
    if (id === null || id === undefined || id === "") return null;
    return { id, text: document.getElementById(id)?.textContent ?? "" };
  });
}

/**
 * A mail server that takes every message and keeps none of it: the walk's
 * server has its mailer configured, so registration, the mail link and the
 * reset link reach their sent face. A message holds a live link; it is
 * dropped as it arrives.
 */
function startMailSink(port: number): Promise<{ server: Server; taken: () => number }> {
  let taken = 0;
  const server = createServer((socket) => {
    let inData = false;
    let buffer = "";
    socket.on("error", () => undefined);
    socket.write("220 walk ESMTP\r\n");
    socket.on("data", (chunk) => {
      buffer += chunk.toString("latin1");
      for (;;) {
        if (inData) {
          const end = buffer.indexOf("\r\n.\r\n");
          if (end < 0) {
            buffer = buffer.slice(-4);
            return;
          }
          buffer = buffer.slice(end + 5);
          inData = false;
          taken += 1;
          socket.write("250 taken\r\n");
          continue;
        }
        const lineEnd = buffer.indexOf("\r\n");
        if (lineEnd < 0) return;
        const verb = buffer.slice(0, 4).toUpperCase();
        buffer = buffer.slice(lineEnd + 2);
        if (verb === "EHLO") socket.write("250-walk\r\n250 8BITMIME\r\n");
        else if (verb === "DATA") {
          inData = true;
          socket.write("354 go on\r\n");
        } else if (verb === "QUIT") {
          socket.end("221 bye\r\n");
          return;
        } else socket.write("250 ok\r\n");
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve({ server, taken: () => taken }));
  });
}

class Walk {
  readonly records: SceneRecord[] = [];
  stopAt = Number.POSITIVE_INFINITY;
  osKeys = 0;
  private steps: Step[] = [];
  private holds: number[] = [];
  private notes: Record<string, string> = {};
  /** The scene's in-page record, kept page by page: a navigation starts a new one. */
  private pageEntries: PageEntry[] = [];

  /** Whether the scene's page runs the 30ms focus poll (`pollFocus`). */
  private polling = false;

  constructor(
    /** The scene's page; a push scene swaps in a page of its own browser. */
    public page: Page,
    readonly hands: Hands | null,
    readonly speech: Speech,
  ) {}

  /** A consent window, another app in front, or the spent budget ends the walk. */
  async check(): Promise<void> {
    const alarm = this.hands?.alarm;
    if (alarm !== undefined) throw new Stop(alarmReason(alarm));
    if (Date.now() > this.stopAt) throw new Stop("the on-time budget is spent");
    if (!DRY && (await this.hands?.ask("front"))?.bundle !== CHROME)
      throw new Stop("the front app changed");
  }

  /** Let VoiceOver finish what the last step made it say. */
  async quiet(): Promise<void> {
    if (DRY) return sleep(300);
    await this.speech.quiet(1500, 20_000);
  }

  /**
   * Wait for an utterance begun after the press to end, and return at once,
   * so the copy lands before the hint VoiceOver says some 500ms later. An
   * utterance that ended before this wait began cannot be caught any more:
   * then the wait falls back to quiet, and the hint is what is copied.
   */
  async heard(pressedAt: number): Promise<boolean> {
    if (DRY) {
      await sleep(300);
      return false;
    }
    const since = Date.now();
    const deadline = since + 20_000;
    while (Date.now() < deadline) {
      const { speaking, lastEnd } = this.speech.state();
      const last = utterances(this.speech.marks).at(-1);
      if (
        !speaking &&
        last !== undefined &&
        last.start >= pressedAt &&
        !last.cut &&
        last.ms > 300 &&
        lastEnd >= since &&
        Date.now() - lastEnd <= 200
      )
        return true;
      if (!speaking && lastEnd < since && Date.now() - since > 2500) break;
      await sleep(20);
    }
    await this.quiet();
    return false;
  }

  /** The last phrase VoiceOver spoke, through its own copy command. */
  private async lastPhrase(): Promise<string> {
    if (DRY || this.hands === null) return "";
    await this.check();
    await this.hands.ask("clip clear");
    const sent = (await this.hands.ask("key copy")).sent === true;
    if (!sent) return "";
    this.osKeys += 1;
    await sleep(2600);
    return String((await this.hands.ask("clip read")).text ?? "");
  }

  /** Settle, copy the last phrase, and note who holds the focus. */
  async mark(step: string, pressedAt: number, busy?: () => Promise<string | null>): Promise<void> {
    const copiedAtEnd = await this.heard(pressedAt);
    const copyAt = Date.now();
    const lastPhrase = await this.lastPhrase();
    const owner = await focusOwner(this.page).catch(() => blankOwner);
    const active = await activeDescendant(this.page).catch(() => null);
    const spoken = utterances(this.speech.marks)
      .filter((entry) => entry.start >= pressedAt && entry.start <= copyAt)
      .map((entry) => entry.ms);
    const record: Step = {
      step,
      ms: copyAt - pressedAt,
      lastPhrase,
      copiedAtEnd,
      owner,
      activeDescendant: active,
      spoken,
    };
    if (busy !== undefined) record.busy = await busy();
    if (this.polling) record.trail = await this.trail(pressedAt, copyAt);
    this.steps.push(record);
  }

  /**
   * Start the 30ms focus poll on the current page. The recorder's focus
   * entries miss a fall to the body, which raises no event; the poll sees one
   * that lasts a tick or longer, and misses a shorter one.
   * A settings scene starts it once it has arrived, and its page does not
   * navigate after that.
   */
  async pollFocus(): Promise<void> {
    await this.page.evaluate(() => {
      const holder = window as unknown as { __walk?: unknown[]; __walkPoll?: boolean };
      const log = holder.__walk;
      if (log === undefined || holder.__walkPoll === true) return;
      holder.__walkPoll = true;
      let last = "";
      setInterval(() => {
        const element = document.activeElement;
        const role = element?.getAttribute("role") ?? null;
        const name =
          element === null
            ? "none"
            : element === document.body
              ? "body"
              : (element.getAttribute("data-testid") ??
                `${element.tagName.toLowerCase()}${role === null ? "" : `[${role}]`}`);
        if (name === last) return;
        last = name;
        log.push({ t: performance.timeOrigin + performance.now(), kind: "owner", target: name });
      }, 30);
    });
    this.polling = true;
  }

  /** The poll's holders from the press to the copy, the holder at the press first. */
  private async trail(pressedAt: number, until: number): Promise<string[]> {
    const log = await this.page.evaluate(() =>
      ((window as unknown as { __walk?: PageEntry[] }).__walk ?? []).filter(
        (entry) => entry.kind === "owner",
      ),
    );
    const before = log.filter((entry) => entry.t < pressedAt).at(-1);
    const after = log.filter((entry) => entry.t >= pressedAt && entry.t <= until);
    return [...(before === undefined ? [] : [{ ...before, t: pressedAt }]), ...after].map(
      (entry) => `+${Math.round(entry.t - pressedAt)} ${entry.target ?? ""}`,
    );
  }

  /** Wait, at most `SETTLE_MS`, for the focus to reach a section. */
  async settle(section: string): Promise<void> {
    await this.page
      .waitForFunction(
        (id) => document.activeElement?.getAttribute("data-testid") === id,
        section,
        { timeout: SETTLE_MS, polling: 30 },
      )
      .catch(() => undefined);
  }

  /** Keep the current page's record before it is lost to a navigation. */
  private async keepPageLog(): Promise<void> {
    // A record that cannot be read fails the walk: an empty one would pass the discard check.
    const log = await this.page.evaluate(
      () => (window as unknown as { __walk?: PageEntry[] }).__walk ?? [],
    );
    this.pageEntries.push(...log);
  }

  /**
   * Sign a seeded candidate in by password (the profile walker unless named)
   * and arrive on a path (`/profile` unless named) with the shell hydrated and
   * VoiceOver quiet. The fields are filled and the send clicked through
   * Playwright: no key reaches the page.
   */
  async arriveOnProfile(email = profileEmail, path = "/profile"): Promise<void> {
    await this.keepPageLog();
    await this.page.context().clearCookies();
    await this.page.goto("/signin");
    await expect(this.page.getByTestId("entrance-frame")).toHaveAttribute("data-hydrated", "true");
    await this.page.getByTestId("signin-email").fill(email);
    await this.page.getByTestId("signin-password").fill(PASSWORD);
    await this.page.getByTestId("signin-submit").click();
    await this.page.waitForURL((url) => !url.pathname.startsWith("/signin"), { timeout: 20_000 });
    await expectHydrated(this.page);
    await this.keepPageLog();
    await this.page.goto(path);
    await expectHydrated(this.page);
    if (!DRY) await this.speech.quiet(1200, 45_000);
  }

  /**
   * Sign a seeded staff member in at `/org/signin` (the job-switcher walker
   * unless named) and arrive on a path (`/report` unless named) with the staff
   * shell hydrated and VoiceOver quiet. The fields are filled and the sends
   * clicked through Playwright: no key reaches the page.
   */
  async arriveOnStaffShell(email = switcherEmail, path = "/report"): Promise<void> {
    await this.keepPageLog();
    await this.page.context().clearCookies();
    await this.page.goto("/org/signin");
    await expect(this.page.getByTestId("entrance-frame")).toHaveAttribute("data-hydrated", "true");
    await this.page.getByTestId("org-signin-email").fill(email);
    await this.page.getByTestId("org-signin-continue").click();
    await this.page.getByTestId("org-signin-password").fill(PASSWORD);
    await this.page.getByTestId("org-signin-submit").click();
    await this.page.waitForURL((url) => !url.pathname.startsWith("/org/signin"), {
      timeout: 20_000,
    });
    await expectHydrated(this.page);
    await this.keepPageLog();
    await this.page.goto(path);
    await expectHydrated(this.page);
    if (!DRY) await this.speech.quiet(1200, 45_000);
  }

  /** Keep a fact the scene read off the page in its record. */
  note(key: string, value: string): void {
    this.notes[key] = value;
  }

  /**
   * Put the focus on a door, let VoiceOver say it, then press it with
   * VoiceOver's own activate command (VO+Space). Without VoiceOver, Enter
   * stands in for it.
   */
  async activate(testId: string): Promise<number> {
    await this.page.getByTestId(testId).focus();
    await this.quiet();
    await this.check();
    const at = Date.now();
    if (DRY || this.hands === null) {
      await this.page.keyboard.press("Enter");
      return at;
    }
    if ((await this.hands.ask("key activate")).sent !== true)
      throw new Stop("the activate key was refused");
    this.osKeys += 1;
    return at;
  }

  /** Arrive on a path with the entrance hydrated and VoiceOver quiet. */
  async arrive(path: string): Promise<void> {
    await this.keepPageLog();
    await this.page.context().clearCookies();
    await this.page.goto(path);
    await expect(this.page.getByTestId("entrance-frame")).toHaveAttribute("data-hydrated", "true");
    if (!DRY) await this.speech.quiet(1200, 45_000);
  }

  /** Put the focus on a hand, let VoiceOver say it, then press Enter. */
  async press(testId: string): Promise<number> {
    await this.page.getByTestId(testId).focus();
    await this.quiet();
    await this.check();
    const at = Date.now();
    await this.page.keyboard.press("Enter");
    return at;
  }

  /** VoiceOver's own next-item command; false when the helper refused it. */
  async next(): Promise<boolean> {
    if (DRY || this.hands === null) return false;
    await this.check();
    const sent = (await this.hands.ask("key next")).sent === true;
    if (sent) this.osKeys += 1;
    return sent;
  }

  lastPhraseOfLastStep(): string {
    return this.steps.at(-1)?.lastPhrase ?? "";
  }

  async tab(step: string): Promise<void> {
    await this.key(step, "Tab");
  }

  /** Press one key on the page through Playwright and mark the step. */
  async key(step: string, key: string): Promise<void> {
    await this.check();
    const at = Date.now();
    await this.page.keyboard.press(key);
    await this.mark(step, at);
  }

  hold(ms: number): void {
    this.holds.push(ms);
  }

  /**
   * Run one scene and keep its record; a key the scene did not send discards
   * it, and so does a door that was not pressed exactly once.
   */
  async scene(
    scene: string,
    walk: () => Promise<void>,
    { sent = SENT_KEYS, door }: { sent?: ReadonlySet<string>; door?: string } = {},
  ): Promise<SceneRecord> {
    await this.check();
    this.steps = [];
    this.holds = [];
    this.notes = {};
    this.pageEntries = [];
    this.polling = false;
    const t0 = Date.now();
    await walk();
    const tEnd = Date.now();
    await this.keepPageLog();
    const log = this.pageEntries;
    const inScene = log.filter((entry) => entry.t >= t0 - 50 && entry.t <= tEnd);
    const keys = inScene
      .filter((entry) => entry.kind === "keydown")
      .map((entry) => entry.key ?? "");
    const doorClicks =
      door === undefined
        ? undefined
        : inScene.filter((entry) => entry.kind === "click" && entry.target === door).length;
    const discarded = keys.some((key) => !sent.has(key) && !MODIFIERS.has(key))
      ? "a key the scene did not send reached the page"
      : doorClicks !== undefined && doorClicks !== 1
        ? "the door was not pressed exactly once"
        : null;
    const ax = (this.hands?.events ?? []).filter(
      (event) => event.event === "ax" && event.t >= t0 && event.t <= tEnd,
    );
    const entries: TimelineEntry[] = [
      ...inScene.map((entry) => ({
        t: entry.t,
        what: `page ${entry.kind} ${entry.key ?? entry.target ?? ""}`.trim(),
      })),
      ...utterances(this.speech.marks)
        .filter((entry) => entry.start >= t0 && entry.start <= tEnd)
        .map((entry) => ({
          t: entry.start,
          what: `speech ${entry.ms}ms${entry.cut ? " cut" : ""}`,
        })),
      ...ax.map((event) => ({ t: event.t, what: `ax ${String(event.name)}` })),
    ];
    const record: SceneRecord = {
      scene,
      discarded,
      steps: this.steps,
      keysOnPage: keys,
      axFocus: ax.filter((event) => event.name === "AXFocusedUIElementChanged").length,
      holdMs: this.holds,
      timeline: timeline(t0, entries),
    };
    if (doorClicks !== undefined) record.doorClicks = doorClicks;
    if (Object.keys(this.notes).length > 0) record.notes = this.notes;
    this.records.push(record);
    console.log(
      JSON.stringify({
        scene,
        discarded,
        notes: record.notes,
        steps: this.steps.map((step) => ({
          step: step.step,
          owner: step.owner,
          activeDescendant: step.activeDescendant,
          busy: step.busy,
          trail: step.trail,
          phrase: step.lastPhrase !== "",
        })),
      }),
    );
    return record;
  }
}

// --- scenes -----------------------------------------------------------------

const stamp = Date.now().toString(36);
const candidateEmail = `walk-sms-${stamp}@example.test`;
const staffEmail = `walk-totp-${stamp}@example.test`;
const profileEmail = `walk-profile-${stamp}@example.test`;
const switcherEmail = `walk-jobs-${stamp}@example.test`;
/** One candidate per settings scene, so no scene starts from what another changed. */
const settingsEmail = (scene: string): string => `walk-${scene}-${stamp}@example.test`;
const pushStaffEmail = `walk-push-staff-${stamp}@example.test`;
/** The same password, and its stored hash, for both realms' walkers. */
const PASSWORD = E2E_STAFF_PASSWORD;

/**
 * A candidate whose own SMS second factor is on, and a staff member whose
 * own authenticator-app factor is on. The second-factor rows are opaque:
 * the walk reaches the code step and never enters a code.
 */
async function seedWalkers(): Promise<void> {
  await withDb(async (client) => {
    const person = (
      await client.query<{ id: string }>(
        `INSERT INTO persons (name, email, resume, phone, phone_contact_use, onboarded_at)
         VALUES ($1, $2, $3, '+819012345678', false, now()) RETURNING id`,
        [
          "Walk Candidate",
          candidateEmail,
          JSON.stringify({
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name: "Walk Candidate" },
          }),
        ],
      )
    ).rows[0];
    const user = (
      await client.query<{ id: string }>(
        `INSERT INTO candidate_auth_users (person_id, name, email, email_verified, two_factor_enabled)
         VALUES ($1, 'Walk Candidate', $2, true, true) RETURNING id`,
        [person?.id, candidateEmail],
      )
    ).rows[0];
    await client.query(
      `INSERT INTO candidate_auth_accounts (user_id, account_id, provider_id, password)
       VALUES ($1::uuid, $1::text, 'credential', $2)`,
      [user?.id, E2E_STAFF_PASSWORD_HASH],
    );
    await client.query(
      `INSERT INTO candidate_auth_two_factors (user_id, secret, backup_codes)
       VALUES ($1, 'walk-opaque-secret', 'walk-opaque-codes')`,
      [user?.id],
    );
    await seedStaffAccount(client, staffEmail, "Walk Staff");
    await client.query("UPDATE staff_auth_users SET two_factor_enabled = true WHERE email = $1", [
      staffEmail,
    ]);
    await client.query(
      `INSERT INTO staff_auth_two_factors (user_id, secret, backup_codes)
       SELECT id, 'walk-opaque-secret', 'walk-opaque-codes' FROM staff_auth_users WHERE email = $1`,
      [staffEmail],
    );
  });
}

/**
 * A candidate who signs in by password with no second factor and has
 * finished onboarding, holding the given profile.
 */
async function seedPasswordCandidate(
  email: string,
  name: string,
  resume: Record<string, unknown>,
): Promise<void> {
  await withDb(async (client) => {
    const person = (
      await client.query<{ id: string }>(
        `INSERT INTO persons (name, email, resume, onboarded_at)
         VALUES ($1, $2, $3, now()) RETURNING id`,
        [name, email, JSON.stringify(resume)],
      )
    ).rows[0];
    await client.query(
      "INSERT INTO profile_versions (person_id, version, resume) VALUES ($1, 1, $2)",
      [person?.id, JSON.stringify(resume)],
    );
    const user = (
      await client.query<{ id: string }>(
        `INSERT INTO candidate_auth_users (person_id, name, email, email_verified)
         VALUES ($1, $2, $3, true) RETURNING id`,
        [person?.id, name, email],
      )
    ).rows[0];
    await client.query(
      `INSERT INTO candidate_auth_accounts (user_id, account_id, provider_id, password)
       VALUES ($1::uuid, $1::text, 'credential', $2)`,
      [user?.id, E2E_STAFF_PASSWORD_HASH],
    );
  });
}

/**
 * The profile walker: signs in by password with no second factor, has
 * finished onboarding, and holds one education entry and no language.
 */
async function seedProfileWalker(): Promise<void> {
  await seedPasswordCandidate(profileEmail, "Walk Profile", {
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name: "Walk Profile" },
    education: [{ institution: "歩き大学", area: "情報工学", provenance: "provided" }],
  });
}

/**
 * The settings walkers: a candidate per named settings scene, each with a
 * password, no second factor and no passkey, and for `n2` a staff member on
 * the seeded organization's roster.
 */
async function seedSettingsWalkers(scenes: readonly string[]): Promise<void> {
  for (const scene of scenes.filter((entry) => ["n1", "t1", "t2", "t3"].includes(entry))) {
    const name = `Walk Settings ${scene}`;
    await seedPasswordCandidate(settingsEmail(scene), name, {
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name },
    });
  }
  if (scenes.includes("n2"))
    await withDb((client) => seedStaffAccount(client, pushStaffEmail, "Walk Push"));
}

/**
 * The job-switcher walker: a staff member with no second factor on the
 * seeded organization's roster, and two published jobs there that each hold
 * an applied candidacy, so the switcher's default face lists at least two
 * rows. Jobs earlier walks left behind can come first in the ledger's order;
 * `j1` notes the first row it was shown.
 */
async function seedSwitcherWalker(): Promise<void> {
  await withDb(async (client) => {
    await seedStaffAccount(client, switcherEmail, "Walk Jobs");
    const organization = (
      await client.query<{ id: string }>(
        "SELECT id FROM organizations ORDER BY created_at ASC LIMIT 1",
      )
    ).rows[0];
    if (organization === undefined) throw new Error("no organization seeded");
    for (const letter of ["A", "B"]) {
      const title = `歩きの求人${letter} ${stamp}`;
      const name = `歩きの候補${letter} ${stamp}`;
      const person = (
        await client.query<{ id: string }>(
          "INSERT INTO persons (name, resume) VALUES ($1, $2) RETURNING id",
          [
            name,
            JSON.stringify({
              schemaVersion: CANDIDATE_PROFILE_VERSION,
              basics: { name },
            }),
          ],
        )
      ).rows[0];
      const job = (
        await client.query<{ id: string }>(
          `INSERT INTO jobs (organization_id, title, posting, published_at)
           VALUES ($1, $2, $3, now()) RETURNING id`,
          [
            organization.id,
            title,
            JSON.stringify({
              schemaVersion: JOB_POSTING_VERSION,
              title,
              description: "読み上げの歩きの求人です。",
              hiringOrganization: { name: "歩き株式会社" },
            }),
          ],
        )
      ).rows[0];
      const requisition = (
        await client.query<{ id: string }>(
          "INSERT INTO requisitions (organization_id, job_id) VALUES ($1, $2) RETURNING id",
          [organization.id, job?.id],
        )
      ).rows[0];
      await client.query(
        `INSERT INTO candidacies
           (organization_id, requisition_id, person_id, state, applied_at, state_changed_at)
         VALUES ($1, $2, $3, 'applied', now(), now())`,
        [organization.id, requisition?.id, person?.id],
      );
      await seedApplicationGrant(client, organization.id, person?.id as string);
    }
  });
}

/** E1: the candidate's password, then the SMS check step on the same URL. */
async function e1(walk: Walk): Promise<void> {
  const { page } = walk;
  await walk.arrive("/signin");
  await page.getByTestId("signin-email").fill(candidateEmail);
  await page.getByTestId("signin-password").fill(PASSWORD);
  const at = await walk.press("signin-submit");
  await expect(page.getByTestId("signin-sms-code")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("navigation-progress")).toHaveCount(0);
  await walk.mark("landing", at);
  await walk.tab("next tab");
}

/**
 * E1n: E1's landing, then VoiceOver's next-item command one press at a time
 * — the number and the wait time sit outside the Tab order, so this is the
 * only way a keyboard user hears them. It stops at the wait time or after
 * `NEXT_LIMIT` presses. A dry run reaches the landing and sends nothing.
 */
async function e1n(walk: Walk): Promise<void> {
  const { page } = walk;
  await walk.arrive("/signin");
  await page.getByTestId("signin-email").fill(candidateEmail);
  await page.getByTestId("signin-password").fill(PASSWORD);
  const at = await walk.press("signin-submit");
  await expect(page.getByTestId("signin-sms-code")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("navigation-progress")).toHaveCount(0);
  await walk.mark("landing", at);
  for (let press = 1; press <= NEXT_LIMIT; press += 1) {
    const pressedAt = Date.now();
    if (!(await walk.next())) {
      if (DRY) return;
      throw new Stop("the next-item key was refused");
    }
    await walk.mark(`next item ${press}`, pressedAt);
    if (WAIT_TIME.test(walk.lastPhraseOfLastStep())) return;
  }
}

/** E2: the staff member's address, password, then the authenticator code step. */
async function e2(walk: Walk): Promise<void> {
  const { page } = walk;
  await walk.arrive("/org/signin");
  await page.getByTestId("org-signin-email").fill(staffEmail);
  const atContinue = await walk.press("org-signin-continue");
  await expect(page.getByTestId("org-signin-password")).toBeVisible({ timeout: 20_000 });
  await walk.mark("password step", atContinue);
  await page.getByTestId("org-signin-password").fill(PASSWORD);
  const at = await walk.press("org-signin-submit");
  await expect(page.getByTestId("org-signin-totp-code")).toBeVisible({ timeout: 20_000 });
  await walk.mark("landing", at);
  await walk.tab("next tab");
}

/** E3: registration, the mail link and the reset link, each to its sent face. */
async function e3(walk: Walk): Promise<void> {
  const { page } = walk;
  const sent = async (send: string, at: number): Promise<void> => {
    await expect(page.getByTestId("send-completion")).toBeVisible({ timeout: 20_000 });
    await walk.mark(`${send} landing`, at);
    await walk.tab(`${send} next tab`);
  };

  await walk.arrive("/signin?intent=register");
  await page.getByTestId("signup-email").fill(`walk-register-${stamp}@example.test`);
  await page.getByTestId("signup-password").fill(PASSWORD);
  await sent("register", await walk.press("signup-submit"));

  await walk.arrive("/signin");
  await walk.press("magic-link-toggle");
  await expect(page.getByTestId("magic-link-email")).toBeVisible();
  await page.getByTestId("magic-link-email").fill(`walk-link-${stamp}@example.test`);
  await sent("mail link", await walk.press("magic-link-submit"));

  await walk.arrive("/reset-password");
  await page.getByTestId("reset-email").fill(candidateEmail);
  await sent("reset link", await walk.press("reset-request-submit"));
}

/**
 * E4: a wrong password on each realm. The send is held until VoiceOver has
 * said what the spinning hand made it say and that phrase is copied, and at
 * least three seconds; then the refusal comes back on the same hand.
 */
async function e4(walk: Walk): Promise<void> {
  const { page } = walk;
  const refused = async (
    realm: string,
    hand: string,
    error: string,
    fill: () => Promise<void>,
  ): Promise<void> => {
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let posts = 0;
    const holdPost = async (route: Route): Promise<void> => {
      if (route.request().method() !== "POST") return route.fallback();
      posts += 1;
      // Longer than the slowest step can take (20 s for the speech, 20 s
      // for quiet, the copy): the held phrase is always copied while held.
      await Promise.race([released, sleep(90_000)]);
      return route.fallback();
    };
    await page.route(/signin\.data/, holdPost);
    try {
      await fill();
      const at = await walk.press(hand);
      await expect.poll(() => posts).toBe(1);
      const busy = (): Promise<string | null> =>
        page.getByTestId(hand).getAttribute("aria-busy", { timeout: 1000 });
      await walk.mark(`${realm} while held`, at, busy);
      const elapsed = Date.now() - at;
      if (elapsed < HOLD_MS) await sleep(HOLD_MS - elapsed);
      walk.hold(Date.now() - at);
      release();
      await expect(page.getByTestId(error)).toBeVisible({ timeout: 20_000 });
      await walk.mark(`${realm} refused`, at, busy);
    } finally {
      release();
      await page.unroute(/signin\.data/, holdPost);
    }
  };

  await walk.arrive("/signin");
  await refused("candidate", "signin-submit", "signin-error", async () => {
    await page.getByTestId("signin-email").fill(candidateEmail);
    await page.getByTestId("signin-password").fill(`${PASSWORD}-wrong`);
  });

  await walk.arrive("/org/signin");
  await page.getByTestId("org-signin-email").fill(staffEmail);
  const atContinue = await walk.press("org-signin-continue");
  await expect(page.getByTestId("org-signin-password")).toBeVisible({ timeout: 20_000 });
  await walk.mark("staff password step", atContinue);
  await refused("staff", "org-signin-submit", "org-signin-error", async () => {
    await page.getByTestId("org-signin-password").fill(`${PASSWORD}-wrong`);
  });
}

/**
 * The keys a profile scene sends to the page: Tab alone, and Enter too in a
 * dry run, where Enter stands in for VoiceOver's activate command.
 */
const PROFILE_SENT_KEYS: ReadonlySet<string> = DRY ? SENT_KEYS : new Set(["Tab"]);

/**
 * P1 and P2: a door on the profile pressed with VoiceOver's activate command,
 * the opened form's first field, then one Tab. `down` presses ↓ once between
 * the landing and the Tab (`p2`: where the suggestion list's first row is
 * reached), and lets ↓ reach the page. A discarded scene is walked once more.
 */
async function profileForm(
  walk: Walk,
  scene: string,
  door: string,
  field: string,
  { down = false }: { down?: boolean } = {},
): Promise<void> {
  const sent: ReadonlySet<string> = down
    ? new Set([...PROFILE_SENT_KEYS, "ArrowDown"])
    : PROFILE_SENT_KEYS;
  const once = async (): Promise<void> => {
    await walk.arriveOnProfile();
    const at = await walk.activate(door);
    await expect(walk.page.getByTestId(field)).toBeVisible({ timeout: 20_000 });
    await walk.mark("landing", at);
    if (down) await walk.key("down", "ArrowDown");
    await walk.tab("next tab");
  };
  const first = await walk.scene(scene, once, { sent, door });
  if (first.discarded !== null) await walk.scene(`${scene} again`, once, { sent, door });
}

/**
 * J1: the job switcher opened from its trigger with VoiceOver's activate
 * command (Enter in a dry run): the landing, then ↓ once, which selects the
 * first row. Only ↓ and the modifiers may reach the page (Enter too in a dry
 * run). The landing waits for the rows to arrive, so it is the face the
 * person hears; a discarded scene is walked once more.
 */
async function jobSwitcher(walk: Walk, scene: string): Promise<void> {
  const sent: ReadonlySet<string> = new Set(DRY ? ["Enter", "ArrowDown"] : ["ArrowDown"]);
  const door = "job-switcher-trigger";
  const once = async (): Promise<void> => {
    const { page } = walk;
    await walk.arriveOnStaffShell();
    const at = await walk.activate(door);
    await expect(page.getByTestId("job-switcher-input")).toBeFocused({
      timeout: 20_000,
    });
    const rows = page.getByTestId("job-switcher-listbox").getByRole("option");
    await expect(rows.nth(1)).toBeVisible({ timeout: 20_000 });
    walk.note(
      "firstRow",
      (await rows.first().locator("span").first().textContent({ timeout: 1000 })) ?? "",
    );
    await walk.mark("landing", at);
    await walk.key("down", "ArrowDown");
  };
  const first = await walk.scene(scene, once, { sent, door });
  if (first.discarded !== null) await walk.scene(`${scene} again`, once, { sent, door });
}

/**
 * N1 and N2, one turn: the push section's “Receive in this browser” pressed
 * with Enter, a real subscription made, the landing once the replacing hand is
 * drawn, one Tab; then “Stop receiving notifications” the same way. The browser's
 * permission was granted before the press, so no question is drawn. A
 * subscription the browser or the server refuses ends the turn with a note.
 */
async function pushTurn(walk: Walk, realm: "candidate" | "staff"): Promise<void> {
  const { page } = walk;
  if (realm === "candidate")
    await walk.arriveOnProfile(settingsEmail("n1"), "/?settings=notifications");
  else await walk.arriveOnStaffShell(pushStaffEmail, "/org?settings=notifications");
  await expect(page.getByTestId("push-subscribe")).toBeVisible({ timeout: 30_000 });
  await walk.pollFocus();
  const at = await walk.press("push-subscribe");
  const refused = page.getByTestId("browser-push-state");
  await expect(page.getByTestId("push-unsubscribe").or(refused)).toBeVisible({ timeout: 90_000 });
  if ((await page.getByTestId("push-unsubscribe").count()) === 0) {
    walk.note("subscribe", `refused: ${(await refused.textContent()) ?? ""}`);
    await walk.mark("subscribe refused", at);
    return;
  }
  walk.note("subscribedAfterMs", String(Date.now() - at));
  await walk.settle("push-section");
  await walk.mark("subscribe landing", at);
  walk.note("browserRows", String(await page.getByTestId("push-browsers").locator("li").count()));
  // Where the browser's push service put the subscription: a real one names its host.
  walk.note(
    "endpointHost",
    await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration("/");
      const subscription = await registration?.pushManager.getSubscription();
      return subscription === null || subscription === undefined
        ? ""
        : new URL(subscription.endpoint).host;
    }),
  );
  await walk.tab("subscribe next tab");
  const atOff = await walk.press("push-unsubscribe");
  await expect(page.getByTestId("push-subscribe")).toBeVisible({ timeout: 30_000 });
  await walk.settle("push-section");
  await walk.mark("unsubscribe landing", atOff);
  await walk.tab("unsubscribe next tab");
}

/**
 * A push scene runs in a browser of its own: Chrome for Testing with a
 * profile directory (`launchPersistentContext`). Chrome refuses a push
 * registration in the off-the-record context Playwright makes by default.
 * The `chromium` channel is Chrome for Testing itself, also without a window,
 * where the default headless build has no push service. The profile is made
 * under `.runs/` and removed when the scene ends.
 */
async function pushScene(
  walk: Walk,
  scene: string,
  realm: "candidate" | "staff",
  baseURL: string,
): Promise<void> {
  const profile = mkdtempSync(join(RUNS_DIR, "profile-"));
  const context = await chromium.launchPersistentContext(profile, {
    channel: "chromium",
    headless: HEADLESS,
    baseURL,
    locale: "ja-JP",
    viewport: { width: 1280, height: 720 },
  });
  const home = walk.page;
  try {
    await context.grantPermissions(["notifications"], { origin: baseURL });
    await context.addInitScript(installRecorder);
    const page = context.pages()[0] ?? (await context.newPage());
    walk.page = page;
    await page.bringToFront();
    await walk.scene(scene, async () => {
      walk.note("browser", context.browser()?.version() ?? "persistent");
      walk.note("window", HEADLESS ? "none" : "drawn");
      await pushTurn(walk, realm);
    });
  } finally {
    walk.page = home;
    await context.close();
    rmSync(profile, { recursive: true, force: true });
    await home.bringToFront();
  }
}

/**
 * T1: a candidate signed in a moment ago presses “Start registration” in the
 * security tab's two-factor section: no password is asked, the number step
 * replaces the hand, and the landing and one Tab are marked.
 */
async function twoFactorStart(walk: Walk): Promise<void> {
  const { page } = walk;
  await walk.arriveOnProfile(settingsEmail("t1"), "/?settings=security");
  await expect(page.getByTestId("security-2fa-start")).toBeVisible({ timeout: 20_000 });
  await walk.pollFocus();
  const at = await walk.press("security-2fa-start");
  await expect(page.getByTestId("security-2fa-input-stage")).toBeVisible({ timeout: 20_000 });
  await walk.settle("security-section-2fa");
  await walk.mark("start landing", at);
  await walk.tab("start next tab");
}

/** T2: the password section's change sent with the current and a new password. */
async function passwordChange(walk: Walk): Promise<void> {
  const { page } = walk;
  await walk.arriveOnProfile(settingsEmail("t2"), "/?settings=security");
  await page.getByTestId("security-password-current").fill(PASSWORD);
  await page.getByTestId("security-password-new").fill(`${PASSWORD}-next`);
  await walk.pollFocus();
  const at = await walk.press("security-password-change");
  await expect(page.getByTestId("security-password-changed")).toBeVisible({ timeout: 20_000 });
  await walk.settle("security-section-password");
  await walk.mark("change landing", at);
  await walk.tab("change next tab");
}

/**
 * T3: “Register a passkey” answered by Chromium's virtual authenticator, so
 * no system sheet is drawn; then the new row's “Delete”, its question, and
 * “Delete”, whose answer removes the row. Each landing and one Tab after
 * the registration and the deletion are marked. The authenticator is removed
 * when the scene ends.
 */
async function passkey(walk: Walk): Promise<void> {
  const { page } = walk;
  await walk.arriveOnProfile(settingsEmail("t3"), "/?settings=security");
  await expect(page.getByTestId("passkey-empty")).toBeVisible({ timeout: 20_000 });
  const cdp = await page.context().newCDPSession(page);
  let authenticatorId = "";
  try {
    await cdp.send("WebAuthn.enable");
    ({ authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: {
        protocol: "ctap2",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    }));
    await walk.pollFocus();
    // The registration keeps focus on its hand: no section to wait for.
    const at = await walk.press("passkey-add");
    await expect(page.getByTestId("passkey-add-message")).toBeVisible({ timeout: 30_000 });
    await walk.mark("add landing", at);
    await walk.tab("add next tab");
    const remove = page.locator('[data-testid^="passkey-delete-"]').first();
    const id = ((await remove.getAttribute("data-testid")) ?? "").slice("passkey-delete-".length);
    const atAsk = await walk.press(`passkey-delete-${id}`);
    await expect(page.getByTestId(`passkey-delete-confirm-${id}`)).toBeVisible({
      timeout: 20_000,
    });
    await walk.mark("delete question", atAsk);
    const atDelete = await walk.press(`passkey-delete-confirm-${id}`);
    await expect(page.getByTestId("security-passkey-deleted")).toBeVisible({ timeout: 20_000 });
    await walk.settle("security-section-passkeys");
    await walk.mark("delete landing", atDelete);
    await walk.tab("delete next tab");
  } finally {
    if (authenticatorId !== "")
      await cdp
        .send("WebAuthn.removeVirtualAuthenticator", { authenticatorId })
        .catch(() => undefined);
    await cdp.send("WebAuthn.disable").catch(() => undefined);
    await cdp.detach().catch(() => undefined);
  }
}

test("entrance landing walk", async ({ page, baseURL }) => {
  const unknown = SCENES.filter((scene) => !KNOWN_SCENES.includes(scene));
  expect(unknown, "unknown VO_SCENES entries").toEqual([]);
  const origin = baseURL ?? "";
  mkdirSync(RUNS_DIR, { recursive: true });
  // A dry run sends no key and turns nothing on: it needs no helper.
  const hands = DRY ? null : await Hands.start();
  const speech = new Speech();
  const walk = new Walk(page, hands, speech);
  const sink = await startMailSink(ENTRANCE_SMTP_PORT);
  let stopped = "";
  let hardStop: NodeJS.Timeout | undefined;
  let turnedOn = false;
  // This sitting's share of the on-time ledger, which is kept per checkout.
  const leftAtStart = onTimeLeft(BUDGET_SECONDS);
  try {
    if (hands !== null) {
      const preflight = await hands.ask("preflight");
      expect(preflight.axTrusted === true && preflight.postEvents === true).toBe(true);
    }
    await seedWalkers();
    if (SCENES.some((scene) => scene.startsWith("p"))) await seedProfileWalker();
    if (SCENES.includes("j1")) await seedSwitcherWalker();
    await seedSettingsWalkers(SCENES);
    await page.addInitScript(installRecorder);
    await page.goto("/signin");
    await page.bringToFront();
    if (hands !== null) {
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
      if (scene === "e1") await walk.scene(scene, () => e1(walk));
      if (scene === "e1n") await walk.scene(scene, () => e1n(walk));
      if (scene === "e2") await walk.scene(scene, () => e2(walk));
      if (scene === "e3") await walk.scene(scene, () => e3(walk));
      if (scene === "e4") await walk.scene(scene, () => e4(walk));
      if (scene === "p1")
        await profileForm(walk, scene, "education-edit-0", "education-form-institution");
      if (scene === "p2")
        await profileForm(walk, scene, "languages-add", "languages-form-language-input", {
          down: true,
        });
      if (scene === "j1") await jobSwitcher(walk, scene);
      if (scene === "n1") await pushScene(walk, scene, "candidate", origin);
      if (scene === "n2") await pushScene(walk, scene, "staff", origin);
      if (scene === "t1") await walk.scene(scene, () => twoFactorStart(walk));
      if (scene === "t2") await walk.scene(scene, () => passwordChange(walk));
      if (scene === "t3") await walk.scene(scene, () => passkey(walk));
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
      await new Promise((resolve) => sink.server.close(() => resolve(undefined)));
      const summary = {
        label: LABEL,
        dry: DRY,
        stopped,
        osKeys: walk.osKeys,
        onTimeSeconds: Math.round((leftAtStart - onTimeLeft(BUDGET_SECONDS)) * 10) / 10,
        mailsTaken: sink.taken(),
        voiceOverOnAtEnd: voiceOverRunning(),
        alarm: hands?.alarm ?? null,
        refusedKeys: (hands?.events ?? []).filter(
          (event) => event.event === "key" && event.sent !== true,
        ).length,
        handEvents: (hands?.events ?? []).filter((event) =>
          ["arm", "key", "alarm", "stood-down"].includes(event.event),
        ),
        records: walk.records,
      };
      writeFileSync(join(RUNS_DIR, `${LABEL}.json`), JSON.stringify(summary, null, 2));
      console.log(
        `STOPPED=${stopped} OSKEYS=${walk.osKeys} MAILS=${sink.taken()} ALARM=${hands?.alarm !== undefined}`,
      );
      // A helper that stood down has put the clipboard back already; a second
      // restore would overwrite what the person at the desk copied since.
      const stoodDown = (hands?.events ?? []).some((event) => event.event === "stood-down");
      if (hands !== null && turnedOn && !stoodDown) await hands.ask("clip restore");
      hands?.quit();
    }
  }
});
