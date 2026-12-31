import { loadEdition } from "@matchwire/edition";
import { RateLimitStoreError } from "@matchwire/cache";
import { createOrgSignupRequest, peekOrgSignupRequest } from "@matchwire/db";
import { afterEach, expect, it, vi } from "vitest";
import { sendAuthMail } from "./mailer.server";
import { applyOrgSignup, completeOrgSignupSubmission } from "./org-signup.server";

/**
 * Org signup counts every application and completion, and a store that does
 * not answer in time is not a count: both steps refuse with the error a store
 * failure gives, before anything is written, read or sent (ADR-0268). The
 * error is thrown, not recorded here — the server's error handler writes it.
 */

const tracker = vi.hoisted(() => ({ captureException: vi.fn() }));
vi.mock("@sentry/react-router", () => tracker);

vi.mock("@matchwire/cache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/cache")>()),
  isCacheEnabled: () => true,
  // What the shared limiter answers when it stopped waiting for its store.
  createRateLimiter: () => ({
    limit: async () => ({
      success: true,
      limit: 0,
      remaining: 0,
      reset: 0,
      pending: Promise.resolve(),
      reason: "timeout" as const,
    }),
  }),
}));
vi.mock("@matchwire/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/db")>()),
  getDb: () => ({}),
  createOrgSignupRequest: vi.fn(),
  peekOrgSignupRequest: vi.fn(),
}));
vi.mock("./mailer.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./mailer.server")>()),
  sendAuthMail: vi.fn(),
}));
vi.mock("../i18n/i18next.server", () => ({
  getFixedTForRequest: () => (key: string) => key,
}));

afterEach(() => {
  vi.restoreAllMocks();
});

const request = () => new Request("http://app.test/org/signup", { method: "POST" });

it("an application and a completion are refused when the limiter stopped waiting for its store", async () => {
  await loadEdition({ env: {} });
  const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
  const refusal = new RateLimitStoreError("rate limit store failed: timeout");

  await expect(
    applyOrgSignup(request(), {
      companyName: "Acme",
      founderName: "Founder",
      email: "founder@example.com",
      locale: "en",
      persistentLocale: "en",
    }),
  ).rejects.toEqual(refusal);
  expect(createOrgSignupRequest).not.toHaveBeenCalled();
  expect(sendAuthMail).not.toHaveBeenCalled();

  await expect(
    completeOrgSignupSubmission(request(), {
      token: "token",
      password: "long-enough-password",
      passwordConfirm: "long-enough-password",
    }),
  ).rejects.toEqual(refusal);
  expect(peekOrgSignupRequest).not.toHaveBeenCalled();

  expect(stderr).not.toHaveBeenCalled();
  expect(tracker.captureException).not.toHaveBeenCalled();
});
