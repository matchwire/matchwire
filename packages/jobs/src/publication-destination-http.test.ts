import { describe, expect, it } from "vitest";
import type { PublicationFetch } from "./publication-delivery-page";
import {
  DESTINATION_TIMEOUT_MS,
  parseRetryAfterMs,
  postToDestination,
} from "./publication-destination-http";

describe("parseRetryAfterMs", () => {
  const now = Date.UTC(2000, 0, 1);
  it.each([
    ["120", 120_000],
    [" 0 ", 0],
    [new Date(now + 90_000).toUTCString(), 90_000],
    [new Date(now - 90_000).toUTCString(), 0],
    ["", null],
    [null, null],
    ["soon", null],
    ["-5", null],
    ["1.5", null],
    ["2000-01-01T00:02:00Z", null],
    ["Sat, 01 Jan 2000 00:02:00 +0900", null],
  ])("reads %j as %s", (value, expected) => {
    expect(parseRetryAfterMs(value, now)).toBe(expected);
  });
});

describe("postToDestination", () => {
  const request = { headers: { "content-type": "application/json" }, body: "{}" };

  it("posts once without following a redirect and reports only the status and the wait", async () => {
    const calls: Parameters<PublicationFetch>[] = [];
    const fetchImpl: PublicationFetch = async (...call) => {
      calls.push(call);
      return new Response("a body nobody reads", { status: 429, headers: { "Retry-After": "7" } });
    };
    expect(await postToDestination(fetchImpl, "https://destination.example/x", request)).toEqual({
      status: 429,
      retryAfterMs: 7_000,
    });
    expect(calls).toHaveLength(1);
    const [url, init] = calls[0] as Parameters<PublicationFetch>;
    expect(url).toBe("https://destination.example/x");
    expect(init).toMatchObject({ method: "POST", redirect: "error", ...request });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(DESTINATION_TIMEOUT_MS).toBe(10_000);
  });

  it("reports nothing when no answer comes", async () => {
    const failing: PublicationFetch = async () => {
      throw new TypeError("fetch failed");
    };
    expect(await postToDestination(failing, "https://destination.example/x", request)).toBeNull();
  });
});
