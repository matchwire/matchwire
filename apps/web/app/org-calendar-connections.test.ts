import { describe, expect, it } from "vitest";
import {
  CALENDAR_STATE_COOKIE,
  calendarStateCookieHeader,
  readCalendarState,
  STAFF_CALENDAR_STATE_COOKIE,
} from "./calendar-connections.server";
import { loader as startLoader } from "./routes/org-settings-connections-google-calendar-start";

/**
 * The staff calendar connection's answers that need no session and no
 * database: the start resource's method refusal and the realm-split state
 * cookie. The gated flows are in `org-calendar-connections.integration.test.ts`.
 */

describe("the full-staff gate", () => {
  it("answers GET on the start resource with 405 (POST-only wire)", async () => {
    const response = (await startLoader()) as Response;
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST");
  });
});

describe("connect start", () => {
  it("uses a state cookie distinct from the candidate flow's — concurrent flows never trip each other", async () => {
    expect(STAFF_CALENDAR_STATE_COOKIE).not.toBe(CALENDAR_STATE_COOKIE);
    // Both realms' cookies in ONE header: each realm reads only its own nonce.
    const both = `${calendarStateCookieHeader("cand-nonce").split(";")[0]}; ${calendarStateCookieHeader("staff-nonce", "staff").split(";")[0]}`;
    expect(readCalendarState(both)).toEqual({ nonce: "cand-nonce" });
    expect(readCalendarState(both, "staff")).toEqual({ nonce: "staff-nonce" });
  });
});
