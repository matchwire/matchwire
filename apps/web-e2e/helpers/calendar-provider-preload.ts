// Google's two calendar endpoints, answered inside the calendar lane's web
// server (docs/decisions/0125, docs/decisions/0169). `playwright.config.ts`
// loads this file into that one server process with `--import`; nothing in
// the product imports it, and the product's pinned Google endpoints are left
// as they are — the server dials them through the global `fetch`, and this
// file stands in front of it.
//
// What Google answers is the stored access token's, so a walk scripts the
// provider by the row it seeds (helpers/calendar-connector.ts holds the
// tokens):
//
// - `e2e-google-events`: free/busy answers two hours on every day of the
//   asked window;
// - `e2e-google-unavailable`: free/busy answers 503;
// - `e2e-google-refused`: free/busy answers 401.
//
// A token refresh is always refused as revoked (`invalid_grant`). Loopback
// passes through untouched. Any other host is refused at once and written to
// the record whose path the lane hands in, which the walk reads: a walk that
// reached for a host nobody stands in for is red, not silently answered.
import { mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { dirname } from "node:path";

const RECORD = process.env.MW_E2E_CALENDAR_PROVIDER_RECORD ?? "";
if (RECORD === "") {
  throw new Error("calendar-provider-preload: MW_E2E_CALENDAR_PROVIDER_RECORD is not set");
}
// The first process of the lane's server starts the record empty; the Node
// processes it starts inherit the mark and append, so a late child never
// wipes a refusal already written.
if (process.env.MW_E2E_CALENDAR_PROVIDER_RECORD_STARTED !== "1") {
  mkdirSync(dirname(RECORD), { recursive: true });
  writeFileSync(RECORD, "");
  process.env.MW_E2E_CALENDAR_PROVIDER_RECORD_STARTED = "1";
}

const FREEBUSY = "https://www.googleapis.com/calendar/v3/freeBusy";
const TOKEN = "https://oauth2.googleapis.com/token";
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const through = globalThis.fetch;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Two hours, 10:00–12:00 UTC, on every day the asked window touches. */
function busyIn(window: { timeMin: string; timeMax: string }): { start: string; end: string }[] {
  const from = Date.parse(window.timeMin);
  const to = Date.parse(window.timeMax);
  const busy: { start: string; end: string }[] = [];
  const day = new Date(from);
  day.setUTCHours(0, 0, 0, 0);
  for (let at = day.getTime(); at < to; at += 86_400_000) {
    const start = at + 10 * 3_600_000;
    const end = start + 2 * 3_600_000;
    if (end <= from || start >= to) continue;
    busy.push({ start: new Date(start).toISOString(), end: new Date(end).toISOString() });
  }
  return busy;
}

async function freeBusy(request: Request): Promise<Response> {
  const token = (request.headers.get("authorization") ?? "").replace(/^Bearer /, "");
  if (token === "e2e-google-unavailable") return json(503, { error: { code: 503 } });
  if (token !== "e2e-google-events") {
    return json(401, { error: { code: 401, status: "UNAUTHENTICATED" } });
  }
  const window = (await request.json()) as { timeMin: string; timeMax: string };
  return json(200, { calendars: { primary: { busy: busyIn(window) } } });
}

globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (LOOPBACK.has(url.hostname)) return await through(input, init);
  const at = `${url.origin}${url.pathname}`;
  if (at === FREEBUSY) return await freeBusy(new Request(input, init));
  if (at === TOKEN) return json(400, { error: "invalid_grant" });
  appendFileSync(RECORD, `${url.origin}\n`);
  throw new TypeError("fetch failed");
};
