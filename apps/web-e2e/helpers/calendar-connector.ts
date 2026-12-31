// The calendar connector on the Playwright E2E lanes (docs/decisions/0125,
// docs/decisions/0169).
//
// Whether a person's availability calendar has a status seat, and whether the
// settings' connections tab offers a calendar to connect, is decided by the
// connector's client pair in the server's environment. The repo-root .env is
// maintainer-owned, so the posture belongs to the CONFIG, never to the
// machine — one definition per posture:
//
// - E2E_CALENDAR_CONNECTOR_UNSET: the pair pinned EMPTY, which reads exactly
//   like unset. The pinned lane spreads it: its specs assert the faces of a
//   deployment with no calendar integration (the connections tab's
//   unavailable face).
// - E2E_CALENDAR_CONNECTOR_MADE_UP: a pair of made-up strings, spread by the
//   calendar lane alone — the one server where a connected person's calendar
//   reads its external events (tests/calendar-connected.spec.ts). Nothing
//   here can reach the calendar provider: the values are no client anybody
//   registered, the walk on that lane never opens the connect flow, and that
//   server answers Google's two endpoints itself
//   (helpers/calendar-provider-preload.ts, loaded by `calendarLaneCommand`).
//   What it answers is the seeded row's access token's
//   (`E2E_GOOGLE_ANSWERS`).
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { E2E_CALENDAR_PORT } from "./db";

export const E2E_CALENDAR_CONNECTOR_UNSET = {
  MW_CONNECTOR_GOOGLE_CALENDAR_CLIENT_ID: "",
  MW_CONNECTOR_GOOGLE_CALENDAR_CLIENT_SECRET: "",
} as const;

export const E2E_CALENDAR_CONNECTOR_MADE_UP = {
  MW_CONNECTOR_GOOGLE_CALENDAR_CLIENT_ID: "e2e-made-up-client",
  MW_CONNECTOR_GOOGLE_CALENDAR_CLIENT_SECRET: "e2e-made-up",
} as const;

/** The access tokens a seeded connection row carries, by what Google answers for them. */
export const E2E_GOOGLE_ANSWERS = {
  /** Two hours on every day of the asked window. */
  events: "e2e-google-events",
  /** A 503: the week goes unread. */
  unavailable: "e2e-google-unavailable",
  /** A 401, and the refresh refused: the read marks the connection expired. */
  refused: "e2e-google-refused",
} as const;

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * Where the calendar lane's server writes every host it refused to dial — one
 * file per checkout's port, under the lane's git-ignored `.playwright/`,
 * emptied when the server boots.
 */
export const E2E_CALENDAR_PROVIDER_RECORD = resolve(
  HERE,
  `../.playwright/calendar-provider-${E2E_CALENDAR_PORT}.log`,
);

/** The hosts the calendar lane's server refused so far. */
export function refusedByCalendarProvider(): string[] {
  return readFileSync(E2E_CALENDAR_PROVIDER_RECORD, "utf8").split("\n").filter(Boolean);
}

const PRELOAD = pathToFileURL(resolve(HERE, "calendar-provider-preload.ts")).href;
/** What the server needs to load the stand-in: type stripping, then the file. */
const PRELOAD_OPTIONS = `--experimental-strip-types --import ${PRELOAD}`;
const START_OPTIONS = "NODE_OPTIONS='--import ./instrument.server.mjs'";

/**
 * The calendar lane's server command: the web app's own `start` (or `dev`)
 * with the stand-in loaded. `start` assigns `NODE_OPTIONS` itself, so the
 * stand-in joins that assignment — read from the package's script, so the
 * lane runs exactly what production runs and refuses a script it cannot read.
 */
export function calendarLaneCommand(production: boolean): {
  command: string;
  env: Record<string, string>;
} {
  if (!production) {
    return {
      command: `pnpm --filter @matchwire/web dev --port ${E2E_CALENDAR_PORT}`,
      env: { NODE_OPTIONS: PRELOAD_OPTIONS },
    };
  }
  const pkg = JSON.parse(readFileSync(resolve(HERE, "../../web/package.json"), "utf8")) as {
    scripts: { start: string };
  };
  const start = pkg.scripts.start;
  if (start.split(START_OPTIONS).length !== 2) {
    throw new Error(`calendarLaneCommand: the web start script no longer reads ${START_OPTIONS}`);
  }
  return {
    command: `cd ../web && ${start.replace(
      START_OPTIONS,
      `NODE_OPTIONS='--import ./instrument.server.mjs ${PRELOAD_OPTIONS}'`,
    )}`,
    env: {},
  };
}
