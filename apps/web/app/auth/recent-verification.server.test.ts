import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  CANDIDATE_RECENT_VERIFICATION_SECONDS,
  isRecentlyVerified,
  markPasswordVerifiedSession,
  markSessionVerified,
  type RecentVerificationAuth,
  STAFF_RECENT_VERIFICATION_SECONDS,
  verificationTimeForNewSession,
} from "./recent-verification.server";

describe("the lengths", () => {
  it("are fifteen minutes in both realms", () => {
    expect(CANDIDATE_RECENT_VERIFICATION_SECONDS).toBe(900);
    expect(STAFF_RECENT_VERIFICATION_SECONDS).toBe(900);
  });
});

describe("isRecentlyVerified", () => {
  const instant = fc.integer({ min: 1_000_000_000_000, max: 4_000_000_000_000 });
  const windowSeconds = fc.integer({ min: 1, max: 86_400 });

  it("is true exactly while less than the length has passed", () => {
    fc.assert(
      fc.property(
        instant,
        windowSeconds,
        fc.integer({ min: 0, max: 200_000_000 }),
        (at, seconds, elapsed) => {
          const session = { lastVerifiedAt: new Date(at) };
          expect(isRecentlyVerified(session, seconds, at + elapsed)).toBe(elapsed < seconds * 1000);
        },
      ),
    );
  });

  it("turns false at the length itself, and is true one millisecond before", () => {
    fc.assert(
      fc.property(instant, windowSeconds, (at, seconds) => {
        const session = { lastVerifiedAt: new Date(at) };
        expect(isRecentlyVerified(session, seconds, at + seconds * 1000 - 1)).toBe(true);
        expect(isRecentlyVerified(session, seconds, at + seconds * 1000)).toBe(false);
      }),
    );
  });

  it("reads the time a serialized session carries the same way", () => {
    fc.assert(
      fc.property(instant, windowSeconds, fc.integer({ min: 0, max: 200_000_000 }), (at, s, e) => {
        const iso = new Date(at).toISOString();
        expect(isRecentlyVerified({ lastVerifiedAt: iso }, s, at + e)).toBe(e < s * 1000);
      }),
    );
  });

  it("is false for a session with no time, or one that cannot be read", () => {
    const now = Date.now();
    for (const lastVerifiedAt of [
      null,
      undefined,
      "",
      "not a time",
      new Date(Number.NaN),
      0,
      now,
      {},
      true,
    ]) {
      expect(isRecentlyVerified({ lastVerifiedAt }, 900, now)).toBe(false);
    }
    expect(isRecentlyVerified({}, 900, now)).toBe(false);
    expect(isRecentlyVerified(null, 900, now)).toBe(false);
    expect(isRecentlyVerified(undefined, 900, now)).toBe(false);
  });
});

describe("verificationTimeForNewSession", () => {
  const now = new Date();

  it("starts a session that carries nothing over at now", () => {
    expect(verificationTimeForNewSession({ userId: "u" }, now)).toEqual({ lastVerifiedAt: now });
  });

  it("keeps the time a replacement carries over", () => {
    const carried = new Date(now.getTime() - 3_600_000);
    expect(verificationTimeForNewSession({ lastVerifiedAt: carried }, now)).toEqual({
      lastVerifiedAt: carried,
    });
  });

  it("keeps an empty carried time empty, never now", () => {
    for (const lastVerifiedAt of [null, undefined, "not a date object"]) {
      expect(verificationTimeForNewSession({ lastVerifiedAt }, now)).toEqual({
        lastVerifiedAt: null,
      });
    }
  });
});

describe("the writers never throw", () => {
  const silenced = () => vi.spyOn(console, "error").mockImplementation(() => {});

  function authWith(updateSession: (token: string, data: unknown) => Promise<unknown>) {
    const findAccounts = async () => [{ providerId: "credential", password: "hash" }];
    const getSession = vi.fn(async (_input: { headers: Headers }) => ({
      user: { id: "user-1" },
      session: { token: "token-1" },
    }));
    const auth = {
      api: { getSession },
      $context: Promise.resolve({ internalAdapter: { updateSession, findAccounts } }),
    } as unknown as RecentVerificationAuth;
    return { auth, getSession };
  }

  it("a failed write is written to stderr as a record and swallowed", async () => {
    const error = silenced();
    const updateSession = vi.fn(async () => {
      throw new Error("db down");
    });
    await expect(
      markSessionVerified(authWith(updateSession).auth, "token-9"),
    ).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });

  it("markPasswordVerifiedSession swallows a failed session read", async () => {
    const error = silenced();
    const { auth, getSession } = authWith(vi.fn(async () => ({})));
    getSession.mockRejectedValueOnce(new Error("db down"));
    await expect(
      markPasswordVerifiedSession(auth, { request: new Headers({ cookie: "a=b" }) }),
    ).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });
});
