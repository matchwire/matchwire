import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  decidePublicationNotice,
  PUBLICATION_DELIVERY_MAX_ATTEMPTS,
  publicationDeliveryBackoffMs,
  publicationDeliveryGate,
  publicJobNoticeUrl,
  servedPageShows,
  settlePublicationDelivery,
} from "./publication-delivery-rules";

const PRODUCTION = { NODE_ENV: "production", MW_PUBLIC_WEB_URL: "https://jobs.example.com" };
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

describe("publicationDeliveryGate (AC7)", () => {
  it("opens only on a production deployment with a public https origin", () => {
    expect(publicationDeliveryGate(PRODUCTION)).toEqual({
      open: true,
      origin: "https://jobs.example.com",
    });
    // The origin alone is kept: a path or a trailing slash never reaches a URL.
    expect(
      publicationDeliveryGate({
        ...PRODUCTION,
        MW_PUBLIC_WEB_URL: " https://jobs.example.com/x/ ",
      }),
    ).toEqual({ open: true, origin: "https://jobs.example.com" });
  });

  it.each([
    [{ ...PRODUCTION, NODE_ENV: "development" }],
    [{ ...PRODUCTION, MW_DEPLOYMENT_ENV: "staging" }],
    [{ ...PRODUCTION, RAILWAY_ENVIRONMENT_NAME: "pr-123" }],
    [{ ...PRODUCTION, MW_DEPLOYMENT_ENV: "production", RAILWAY_ENVIRONMENT_NAME: "dev" }],
  ])("stays closed off production: %j", (env) => {
    expect(publicationDeliveryGate(env)).toEqual({ open: false, missing: "production deployment" });
  });

  it.each([
    [undefined],
    [""],
    ["   "],
    ["http://jobs.example.com"],
    ["https://localhost:5173"],
    ["https://127.0.0.1"],
    ["https://10.0.0.8"],
    ["https://[::1]"],
    ["https://user:secret@jobs.example.com"],
    ["jobs.example.com"],
  ])("stays closed without a public https origin: %s", (value) => {
    expect(publicationDeliveryGate({ ...PRODUCTION, MW_PUBLIC_WEB_URL: value })).toEqual({
      open: false,
      missing: "MW_PUBLIC_WEB_URL",
    });
  });
});

describe("publicJobNoticeUrl (AC10)", () => {
  const origin = "https://jobs.example.com";
  const SHAPE = /^https:\/\/jobs\.example\.com\/public\/jobs\/[0-9a-f-]{36}$/i;

  it("builds the public job page's URL for a job id", () => {
    const jobId = "12345678-1234-4234-8234-123456789abc";
    expect(publicJobNoticeUrl(origin, jobId)).toBe(`${origin}/public/jobs/${jobId}`);
  });

  it("returns that one shape or nothing, for any id and any origin setting", () => {
    const hostile = fc.oneof(
      fc.uuid(),
      fc.string(),
      fc.uuid().map((id) => `${id}?next=https://evil.example`),
      fc.uuid().map((id) => `../../${id}`),
      fc.uuid().map((id) => `${id}#x`),
      fc.constantFrom("", "..", "//evil.example/x", "%2e%2e", "\\\\evil.example"),
    );
    fc.assert(
      fc.property(hostile, (jobId) => {
        const url = publicJobNoticeUrl(origin, jobId);
        if (url !== null) expect(url).toMatch(SHAPE);
        if (url !== null) expect(url).toBe(`${origin}/public/jobs/${jobId}`);
      }),
    );
    const origins = fc.constantFrom(
      "https://jobs.example.com/",
      "https://jobs.example.com/app",
      "https://jobs.example.com?x=1",
      "not a url",
      "",
    );
    fc.assert(
      fc.property(origins, fc.uuid(), (bad, jobId) => {
        expect(publicJobNoticeUrl(bad, jobId)).toBeNull();
      }),
    );
  });
});

describe("decidePublicationNotice (AC8, AC11)", () => {
  it.each([
    ["public", null, "updated", true],
    ["public", "updated", "updated", true],
    ["public", "removed", "updated", true],
    ["closed", null, "removed", true],
    ["paused", "updated", "removed", true],
    ["absent", "updated", "removed", true],
    ["closed", "removed", "removed", false],
    ["paused", "removed", "removed", false],
    ["absent", "removed", "removed", false],
  ] as const)("face %s after %s → %s, needed=%s", (face, lastAccepted, notification, needed) => {
    expect(decidePublicationNotice(face, lastAccepted)).toEqual({ notification, needed });
  });
});

describe("servedPageShows (AC9)", () => {
  it.each([
    ["updated", { status: 200, noindex: false }, true],
    ["updated", { status: 200, noindex: true }, false],
    ["updated", { status: 404, noindex: false }, false],
    ["updated", { status: 410, noindex: true }, false],
    ["updated", { status: 301, noindex: false }, false],
    ["updated", { status: 401, noindex: true }, false],
    ["updated", { status: 503, noindex: false }, false],
    ["updated", null, false],
    ["removed", { status: 404, noindex: true }, true],
    ["removed", { status: 410, noindex: true }, true],
    ["removed", { status: 200, noindex: true }, true],
    ["removed", { status: 200, noindex: false }, false],
    ["removed", { status: 302, noindex: true }, false],
    ["removed", { status: 401, noindex: true }, false],
    ["removed", { status: 500, noindex: true }, false],
    ["removed", null, false],
  ] as const)("%s on %j → %s", (notification, page, shows) => {
    expect(servedPageShows(notification, page)).toBe(shows);
  });
});

describe("settlePublicationDelivery and its backoff (AC13)", () => {
  const attempts = fc.integer({ min: 0, max: 1_000 });
  const random = fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true });

  it("spreads the backoff to 50%–150% of five minutes doubled per attempt, never past six hours", () => {
    fc.assert(
      fc.property(attempts, random, (used, r) => {
        const base = Math.min(6 * HOUR, 5 * MINUTE * 2 ** Math.max(0, Math.min(used, 32) - 1));
        const wait = publicationDeliveryBackoffMs(used, r);
        expect(wait).toBeGreaterThanOrEqual(Math.floor(base / 2));
        expect(wait).toBeLessThanOrEqual(Math.min(6 * HOUR, Math.ceil(base * 1.5)));
      }),
    );
    expect(publicationDeliveryBackoffMs(1, 0.5)).toBe(5 * MINUTE);
    expect(publicationDeliveryBackoffMs(3, 0.5)).toBe(20 * MINUTE);
    expect(publicationDeliveryBackoffMs(40, 0.999)).toBe(6 * HOUR);
  });

  it("accepts on either accepted outcome", () => {
    for (const outcome of ["accepted", "accepted_key_pending"] as const) {
      expect(settlePublicationDelivery(2, { outcome }, 0)).toEqual({
        status: "accepted",
        attempts: 3,
      });
    }
  });

  it("uses an attempt on a server error or an unconfirmed page, and gives up on the eighth", () => {
    expect(PUBLICATION_DELIVERY_MAX_ATTEMPTS).toBe(8);
    for (const outcome of ["server_error", "page_unconfirmed"] as const) {
      for (let used = 0; used < 7; used += 1) {
        expect(settlePublicationDelivery(used, { outcome }, 0.5), `${outcome}/${used}`).toEqual({
          status: "pending",
          attempts: used + 1,
          retryAfterMs: publicationDeliveryBackoffMs(used + 1, 0.5),
        });
      }
      expect(settlePublicationDelivery(7, { outcome }, 0.5)).toEqual({
        status: "failed",
        attempts: 8,
      });
    }
  });

  it("gives up at once on a rejection, and on a refused URL without using an attempt", () => {
    expect(settlePublicationDelivery(0, { outcome: "rejected" }, 0)).toEqual({
      status: "failed",
      attempts: 1,
    });
    expect(settlePublicationDelivery(3, { outcome: "url_refused" }, 0)).toEqual({
      status: "failed",
      attempts: 3,
    });
  });

  it("uses no attempt when rate limited, and waits at least what was asked, at most a day", () => {
    fc.assert(
      fc.property(
        attempts,
        random,
        fc.option(fc.integer({ min: -HOUR, max: 72 * HOUR }), { nil: undefined }),
        (used, r, retryAfterMs) => {
          const settled = settlePublicationDelivery(
            used,
            { outcome: "rate_limited", retryAfterMs },
            r,
          );
          expect(settled.status).toBe("pending");
          expect(settled.attempts).toBe(used);
          const wait = settled.retryAfterMs ?? -1;
          expect(wait).toBeGreaterThanOrEqual(Math.min(24 * HOUR, Math.max(0, retryAfterMs ?? 0)));
          expect(wait).toBeGreaterThanOrEqual(Math.floor((5 * MINUTE) / 2));
          expect(wait).toBeLessThanOrEqual(24 * HOUR);
        },
      ),
    );
    expect(
      settlePublicationDelivery(0, { outcome: "rate_limited", retryAfterMs: HOUR }, 0.5),
    ).toEqual({
      status: "pending",
      attempts: 0,
      retryAfterMs: HOUR,
    });
  });

  it("uses no attempt and waits for nothing when unauthorized", () => {
    expect(settlePublicationDelivery(5, { outcome: "unauthorized" }, 0.9)).toEqual({
      status: "pending",
      attempts: 5,
      retryAfterMs: 0,
    });
  });
});
