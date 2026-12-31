import { describe, expect, it } from "vitest";
import {
  isStatusCallbackAuthorized,
  parseTwilioStatusCallback,
  SMS_PROVIDER_STATUSES,
  smsProviderStatusRank,
} from "./status-callback";

/** A callback body as Twilio posts it — the fields the parser must NOT read included. */
function form(fields: Record<string, string>): URLSearchParams {
  return new URLSearchParams({
    AccountSid: "ACxxxxxxxx",
    From: "+15005550006",
    To: "+819012345678",
    SmsSid: "SM123",
    SmsStatus: "delivered",
    ...fields,
  });
}

const basic = (pair: string): string => `Basic ${Buffer.from(pair).toString("base64")}`;

describe("parseTwilioStatusCallback", () => {
  it("reads sid and status, and the integer error code beside a failure", () => {
    expect(
      parseTwilioStatusCallback(
        form({ MessageSid: "SM123", MessageStatus: "undelivered", ErrorCode: "30007" }),
      ),
    ).toEqual({ kind: "status", messageSid: "SM123", status: "undelivered", errorCode: 30007 });
  });

  it("carries no error code when Twilio sends none", () => {
    expect(
      parseTwilioStatusCallback(form({ MessageSid: "SM123", MessageStatus: "delivered" })),
    ).toEqual({ kind: "status", messageSid: "SM123", status: "delivered" });
  });

  it("drops a non-integer error code rather than storing it", () => {
    expect(
      parseTwilioStatusCallback(
        form({ MessageSid: "SM123", MessageStatus: "failed", ErrorCode: "thirty" }),
      ),
    ).toEqual({ kind: "status", messageSid: "SM123", status: "failed" });
    expect(
      parseTwilioStatusCallback(
        form({ MessageSid: "SM123", MessageStatus: "failed", ErrorCode: "30007.5" }),
      ),
    ).toEqual({ kind: "status", messageSid: "SM123", status: "failed" });
  });

  it("drops an error code that would not fit a Postgres integer (a forged eleven-digit code)", () => {
    expect(
      parseTwilioStatusCallback(
        form({ MessageSid: "SM123", MessageStatus: "failed", ErrorCode: "99999999999" }),
      ),
    ).toEqual({ kind: "status", messageSid: "SM123", status: "failed" });
    expect(
      parseTwilioStatusCallback(
        form({ MessageSid: "SM123", MessageStatus: "failed", ErrorCode: "999999999" }),
      ),
    ).toEqual({ kind: "status", messageSid: "SM123", status: "failed", errorCode: 999999999 });
  });

  it("answers null without a message sid or a status — SmsSid/SmsStatus are not read", () => {
    expect(parseTwilioStatusCallback(form({ MessageStatus: "delivered" }))).toBeNull();
    expect(parseTwilioStatusCallback(form({ MessageSid: "SM123" }))).toBeNull();
    expect(
      parseTwilioStatusCallback(form({ MessageSid: "", MessageStatus: "delivered" })),
    ).toBeNull();
    expect(parseTwilioStatusCallback(form({ MessageSid: "SM123", MessageStatus: "" }))).toBeNull();
  });

  it("bounds the sid at 64 characters and the status at 32 (ADR-0153)", () => {
    expect(
      parseTwilioStatusCallback(form({ MessageSid: "S".repeat(64), MessageStatus: "delivered" })),
    ).toMatchObject({ kind: "status" });
    expect(
      parseTwilioStatusCallback(form({ MessageSid: "S".repeat(65), MessageStatus: "delivered" })),
    ).toBeNull();
    expect(
      parseTwilioStatusCallback(form({ MessageSid: "SM123", MessageStatus: "x".repeat(33) })),
    ).toBeNull();
  });

  it.each([
    "accepted",
    "scheduled",
    "read",
    "canceled",
    "receiving",
    "received",
    "partially_delivered",
  ])("acknowledges %s as ignored — outside the recorded vocabulary", (status) => {
    expect(parseTwilioStatusCallback(form({ MessageSid: "SM123", MessageStatus: status }))).toEqual(
      { kind: "ignored", messageSid: "SM123", status },
    );
  });

  it("never surfaces To/From/Body — the result carries only sid, status and code", () => {
    const parsed = parseTwilioStatusCallback(
      form({ MessageSid: "SM123", MessageStatus: "delivered", Body: "secret text" }),
    );
    expect(JSON.stringify(parsed)).not.toMatch(/\+81|\+1500|secret text/);
    expect(Object.keys(parsed ?? {}).sort()).toEqual(["kind", "messageSid", "status"]);
  });
});

describe("isStatusCallbackAuthorized", () => {
  const SECRET = "callback-secret-48chars";

  it("accepts the matchwire:<secret> pair, whatever the scheme's case", () => {
    expect(isStatusCallbackAuthorized(basic(`matchwire:${SECRET}`), SECRET)).toBe(true);
    expect(
      isStatusCallbackAuthorized(
        `basic ${Buffer.from(`matchwire:${SECRET}`).toString("base64")}`,
        SECRET,
      ),
    ).toBe(true);
  });

  it.each([
    ["the wrong secret", basic("matchwire:other-secret")],
    ["the wrong username", basic(`twilio:${SECRET}`)],
    ["a Bearer scheme", `Bearer ${SECRET}`],
    ["a missing header", undefined],
    ["a null header", null],
    ["an empty header", ""],
    ["a payload with trailing tokens", `${basic(`matchwire:${SECRET}`)} extra`],
    ["a bare scheme", "Basic"],
    ["malformed base64", "Basic %%%not-base64%%%"],
  ])("refuses %s without throwing", (_label, header) => {
    expect(isStatusCallbackAuthorized(header, SECRET)).toBe(false);
  });

  it("authorizes nothing against an empty secret, even a matching empty password", () => {
    expect(isStatusCallbackAuthorized(basic("matchwire:"), "")).toBe(false);
  });

  it("compares lengths safely — a much longer presented credential is simply false", () => {
    expect(isStatusCallbackAuthorized(basic(`matchwire:${SECRET}${"x".repeat(500)}`), SECRET)).toBe(
      false,
    );
  });
});

describe("smsProviderStatusRank", () => {
  it("ranks the three terminal states equally so the first to arrive stays", () => {
    const terminal = SMS_PROVIDER_STATUSES.filter((s) => smsProviderStatusRank(s) === 4);
    expect(terminal).toEqual(["delivered", "undelivered", "failed"]);
  });

  it("is strictly increasing along the non-terminal lifecycle", () => {
    expect(smsProviderStatusRank("queued")).toBeLessThan(smsProviderStatusRank("sending"));
    expect(smsProviderStatusRank("sending")).toBeLessThan(smsProviderStatusRank("sent"));
    expect(smsProviderStatusRank("sent")).toBeLessThan(smsProviderStatusRank("delivered"));
  });
});
