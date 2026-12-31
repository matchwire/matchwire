import { describe, expect, it } from "vitest";
import {
  observeServedPage,
  type PublicationFetch,
  SERVED_PAGE_TIMEOUT_MS,
} from "./publication-delivery-page";

const URL = "https://jobs.example.com/public/jobs/12345678-1234-4234-8234-123456789abc";

function served(status: number, robots?: string) {
  const calls: Parameters<PublicationFetch>[] = [];
  const fetchPage: PublicationFetch = async (...call) => {
    calls.push(call);
    return new Response(status === 204 ? null : "<html>body</html>", {
      status,
      headers: robots === undefined ? {} : { "X-Robots-Tag": robots },
    });
  };
  return { calls, fetchPage };
}

describe("observeServedPage (AC9)", () => {
  it("makes one anonymous GET that follows no redirect", async () => {
    const { calls, fetchPage } = served(200);
    expect(await observeServedPage(fetchPage, URL)).toEqual({ status: 200, noindex: false });
    expect(calls).toHaveLength(1);
    const [url, init] = calls[0] as Parameters<PublicationFetch>;
    expect(url).toBe(URL);
    expect(init.method).toBe("GET");
    expect(init.redirect).toBe("manual");
    expect(init.headers).toBeUndefined();
    expect(init.body).toBeUndefined();
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(SERVED_PAGE_TIMEOUT_MS).toBe(10_000);
  });

  it.each([
    ["noindex", true],
    ["NOINDEX", true],
    ["noindex, nofollow", true],
    ["nofollow,noindex", true],
    ["googlebot: noindex", true],
    ["none", true],
    ["nofollow", false],
    ["max-snippet:-1, index", false],
    ["noindexing-is-not-a-directive", false],
  ])("reads X-Robots-Tag %j as noindex=%s", async (robots, noindex) => {
    expect(await observeServedPage(served(200, robots).fetchPage, URL)).toEqual({
      status: 200,
      noindex,
    });
  });

  it.each([301, 302, 401, 404, 410, 503])("reports a %i as itself", async (status) => {
    expect((await observeServedPage(served(status).fetchPage, URL))?.status).toBe(status);
  });

  it("reports nothing when the request fails or times out", async () => {
    const failing: PublicationFetch = async () => {
      throw new TypeError("fetch failed");
    };
    expect(await observeServedPage(failing, URL)).toBeNull();
    const aborted: PublicationFetch = async () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    };
    expect(await observeServedPage(aborted, URL)).toBeNull();
  });
});
