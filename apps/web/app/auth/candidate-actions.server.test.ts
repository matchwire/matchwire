import { loadEdition } from "@matchwire/edition";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { APIError } from "better-auth/api";

const updateSession = vi.hoisted(() => vi.fn(async (): Promise<unknown> => ({})));
const api = vi.hoisted(() => ({
  changePassword: vi.fn(async () => ({ headers: new Headers() })),
  disableTwoFactor: vi.fn(),
  getSession: vi.fn(async (): Promise<unknown> => null),
  requestPasswordReset: vi.fn(async () => ({})),
  resetPassword: vi.fn(async () => ({})),
  sendVerificationEmail: vi.fn(async () => ({})),
}));
// The router's answer: a sign-up that waits for its mailed link, the fixed
// body of an endpoint that only counts, and 200 for every other request.
const routerAnswer = vi.hoisted(() => async (request: Request) => {
  if (request.url.endsWith("/sign-up/email")) {
    return Response.json({ token: null, user: { id: "u" } });
  }
  if (request.url.includes("/page-action/")) return Response.json({ counted: true });
  return new Response(null, { status: 200 });
});
const handler = vi.hoisted(() => vi.fn(routerAnswer));
const isEmailSuppressed = vi.hoisted(() => vi.fn(async () => false));

vi.mock("./candidate.server", () => ({
  CANDIDATE_AUTH_BASE_PATH: "/api/auth",
  // session.server derives its cookie names from this constant, and it now
  // sits on this file's import chain via the challenge-read module.
  CANDIDATE_COOKIE_PREFIX: "mw-cand",
  getCandidateAuth: () => ({
    api,
    handler,
    $context: Promise.resolve({
      internalAdapter: {
        updateSession,
        findAccounts: async () => [{ providerId: "credential", password: "hash" }],
      },
    }),
  }),
}));

// DB-free: the suppression pre-flight (ADR-0124) answers "not suppressed"
// without touching a database; everything else stays the real module.
vi.mock("@matchwire/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/db")>()),
  getDb: () => ({}) as never,
  isEmailSuppressed,
}));

import {
  changeCandidatePassword,
  completeCandidatePasswordReset,
  disableCandidateTwoFactor,
  requestCandidatePasswordReset,
  sendCandidateMagicLink,
  sendCandidateVerificationEmail,
  signInCandidate,
  signUpCandidate,
} from "./candidate-actions.server";

describe("candidate actions propagate the request", () => {
  beforeEach(() => vi.clearAllMocks());

  // A Request — URL and headers intact — reaches the mail-producing direct
  // API, because better-auth derives the mail locale and the request-trusted
  // origin from it. What it must NOT be is the caller's own Request: route
  // actions have already read that body, and better-auth clones ctx.request on
  // these very branches. So the contract is "same URL, same headers,
  // clonable", not "identical object". The requests handed to the router
  // carry the caller's headers and a body of their own.
  it("passes a clonable Request carrying the caller's URL and headers to the mail-producing direct API, and hands the router requests with the caller's headers", async () => {
    await loadEdition({ env: {} });
    const request = new Request("https://example.test/signin", {
      method: "POST",
      headers: {
        cookie: "mw_locale=fr",
        "Accept-Language": "ja",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "intent=signup",
    });
    await request.formData(); // what the /signin action does before delegating
    expect(request.bodyUsed).toBe(true);

    const reset = await requestCandidatePasswordReset(request, {
      email: "candidate@example.test",
    });
    const magic = await sendCandidateMagicLink(request, { email: "candidate@example.test" });
    const signUp = await signUpCandidate(request, {
      email: "candidate@example.test",
      password: "correct horse battery staple",
    });

    expect(api.requestPasswordReset).toHaveBeenCalledWith(
      expect.objectContaining({ headers: request.headers, asResponse: false }),
    );
    const passed = (
      api.requestPasswordReset as unknown as { mock: { calls: [{ request: Request }][] } }
    ).mock.calls[0]?.[0].request;
    expect(passed).toBeInstanceOf(Request);
    expect(passed?.url).toBe(request.url);
    expect(passed?.headers.get("accept-language")).toBe("ja");
    expect(passed?.bodyUsed).toBe(false);
    expect(() => passed?.clone()).not.toThrow(); // the production 500

    // The router saw three requests: the reset request's count, the sign-in
    // link and the sign-up.
    expect(handler.mock.calls.map(([handed]) => [handed.method, handed.url])).toEqual([
      ["POST", "https://example.test/api/auth/page-action/request-password-reset"],
      ["POST", "https://example.test/api/auth/sign-in/magic-link"],
      ["POST", "https://example.test/api/auth/sign-up/email"],
    ]);
    const countRequest = handler.mock.calls[0]?.[0];
    expect(countRequest?.headers.get("accept-language")).toBe("ja");
    expect(countRequest?.headers.get("cookie")).toBe("mw_locale=fr");
    expect(await countRequest?.json()).toEqual({});
    const signUpRequest = handler.mock.calls[2]?.[0];
    expect(signUpRequest?.headers.get("content-type")).toBe("application/json");
    expect(signUpRequest?.headers.get("accept-language")).toBe("ja");
    expect(signUpRequest?.headers.get("cookie")).toBe("mw_locale=fr");
    expect(signUpRequest?.bodyUsed).toBe(false);
    expect(() => signUpRequest?.clone()).not.toThrow();
    expect(await signUpRequest?.json()).toEqual({
      email: "candidate@example.test",
      password: "correct horse battery staple",
      name: "",
      callbackURL: "/signin?verified=1",
    });
    const magicRequest = handler.mock.calls[1]?.[0];
    expect(magicRequest).toBeInstanceOf(Request);
    expect(magicRequest?.url).toBe("https://example.test/api/auth/sign-in/magic-link");
    expect(magicRequest?.method).toBe("POST");
    expect(magicRequest?.headers.get("content-type")).toBe("application/json");
    expect(magicRequest?.headers.get("accept-language")).toBe("ja");
    expect(magicRequest?.headers.get("cookie")).toBe("mw_locale=fr");
    expect(await magicRequest?.json()).toEqual({
      email: "candidate@example.test",
      callbackURL: "/",
    });
    expect(reset).toEqual({ ok: true });
    expect(magic).toEqual({ ok: true });
    expect(signUp).toEqual({
      ok: true,
      headers: expect.any(Headers),
      pendingVerification: true,
      twoFactorPending: false,
    });
  });

  it("returns the password reset message and status for FORBIDDEN", async () => {
    api.requestPasswordReset.mockRejectedValueOnce(new APIError("FORBIDDEN"));
    const result = await requestCandidatePasswordReset(
      new Request("https://example.test/reset-password", {
        headers: { "accept-language": "en" },
      }),
      { email: "candidate@example.test" },
    );
    expect(result).toMatchObject({ ok: false, status: 403 });
    if (!result.ok) expect(result.error).toContain("The reset-link request was refused.");
  });

  it("returns the password reset message and status for TOO_MANY_REQUESTS, which the router answers before the library is called", async () => {
    handler.mockResolvedValueOnce(
      Response.json({ message: "Too many requests. Please try again later." }, { status: 429 }),
    );
    const result = await requestCandidatePasswordReset(
      new Request("https://example.test/reset-password", {
        headers: { "accept-language": "en" },
      }),
      { email: "candidate@example.test" },
    );
    expect(result).toMatchObject({ ok: false, status: 429 });
    if (!result.ok) expect(result.error).toContain("Too many requests.");
    expect(api.requestPasswordReset).not.toHaveBeenCalled();
  });

  it.each([400, 404])(
    "returns sign-in failure copy and the matching status for magic link handler error %i",
    async (code) => {
      handler.mockResolvedValueOnce(new Response(null, { status: code }));
      const result = await sendCandidateMagicLink(
        new Request("https://example.test/signin", { headers: { "accept-language": "en" } }),
        { email: "candidate@example.test" },
      );
      expect(result).toMatchObject({ ok: false, status: code });
      if (!result.ok) expect(result.error).toContain("Log-in failed.");
    },
  );

  it("throws rather than returning a response for a magic link handler 500", async () => {
    handler.mockResolvedValueOnce(new Response(null, { status: 500 }));
    await expect(
      sendCandidateMagicLink(
        new Request("https://example.test/signin", { headers: { "accept-language": "en" } }),
        { email: "candidate@example.test" },
      ),
    ).rejects.toThrow("candidate magic-link handler failed with status 500");
  });
});

describe("signInCandidate hands the typed password to the auth router", () => {
  beforeEach(() => vi.clearAllMocks());

  const enRequest = () =>
    new Request("https://example.test/signin", {
      headers: { "accept-language": "en", "x-forwarded-for": "198.51.100.7" },
    });
  const input = { email: "candidate@example.test", password: "pw" };

  it("builds a JSON request for the realm's endpoint with the page's headers and keeps only the answer's cookies", async () => {
    handler.mockResolvedValueOnce(
      Response.json(
        { redirect: true, token: "t", url: "/signin?verified=1" },
        {
          headers: {
            location: "/signin?verified=1",
            "set-cookie": "mw-cand.session_token=new.sig; Path=/",
          },
        },
      ),
    );
    const result = await signInCandidate(enRequest(), input, {
      verificationCallbackURL: "/signin?verified=1&returnTo=%2Fjobs",
    });
    const handed = handler.mock.calls[0]?.[0];
    expect(handed?.url).toBe("https://example.test/api/auth/sign-in/email");
    expect(handed?.method).toBe("POST");
    expect(handed?.headers.get("x-forwarded-for")).toBe("198.51.100.7");
    expect(await handed?.json()).toEqual({
      ...input,
      callbackURL: "/signin?verified=1&returnTo=%2Fjobs",
    });
    expect(result.ok && [...result.headers]).toEqual([
      ["set-cookie", "mw-cand.session_token=new.sig; Path=/"],
    ]);
    expect(result).toMatchObject({ ok: true, pendingVerification: false, twoFactorPending: false });
  });

  it("answers 429 with the page's own sentence when the router refuses, never the library's", async () => {
    handler.mockResolvedValueOnce(
      Response.json({ message: "Too many requests. Please try again later." }, { status: 429 }),
    );
    expect(await signInCandidate(enRequest(), input)).toEqual({
      ok: false,
      status: 429,
      error: "Too many requests. Please wait a moment and try again.",
    });
  });

  it("finds the page's sentence for a refusal the router answered, at the refusal's status", async () => {
    handler.mockResolvedValueOnce(
      Response.json(
        { message: "Invalid email or password", code: "INVALID_EMAIL_OR_PASSWORD" },
        { status: 401 },
      ),
    );
    expect(await signInCandidate(enRequest(), input)).toEqual({
      ok: false,
      status: 401,
      error: "Incorrect email address or password.",
    });
    // An answer without a JSON body carries no code: the fallback sentence.
    handler.mockResolvedValueOnce(new Response(null, { status: 403 }));
    const bare = await signInCandidate(enRequest(), input);
    expect(bare).toMatchObject({ ok: false, status: 403 });
    if (!bare.ok) expect(bare.error).toContain("Log-in failed.");
  });

  it("rethrows what is not a refusal, so the page answers 500", async () => {
    handler.mockRejectedValueOnce(new Error("db down"));
    await expect(signInCandidate(enRequest(), input)).rejects.toThrow("db down");
  });
});

describe("signUpCandidate hands the sign-up to the auth router", () => {
  beforeEach(() => vi.clearAllMocks());

  const enRequest = () =>
    new Request("https://example.test/signin", {
      headers: { "accept-language": "en", "x-forwarded-for": "198.51.100.7" },
    });
  const input = { email: "candidate@example.test", password: "correct horse battery staple" };

  it("keeps only the answer's cookies, and a sign-up that got a session waits for no mailed link", async () => {
    handler.mockResolvedValueOnce(
      Response.json(
        { token: "t", user: { id: "u" } },
        { headers: { "set-cookie": "mw-cand.session_token=new.sig; Path=/", "x-other": "1" } },
      ),
    );
    const result = await signUpCandidate(enRequest(), input, {
      verificationCallbackURL: "/signin?verified=1&returnTo=%2Fjobs",
    });
    const handed = handler.mock.calls[0]?.[0];
    expect(handed?.url).toBe("https://example.test/api/auth/sign-up/email");
    expect(handed?.headers.get("x-forwarded-for")).toBe("198.51.100.7");
    expect(await handed?.json()).toEqual({
      ...input,
      name: "",
      callbackURL: "/signin?verified=1&returnTo=%2Fjobs",
    });
    expect(result.ok && [...result.headers]).toEqual([
      ["set-cookie", "mw-cand.session_token=new.sig; Path=/"],
    ]);
    expect(result).toMatchObject({ ok: true, pendingVerification: false, twoFactorPending: false });
  });

  it("answers 429 with the page's own sentence when the router refuses, never the library's", async () => {
    handler.mockResolvedValueOnce(
      Response.json({ message: "Too many requests. Please try again later." }, { status: 429 }),
    );
    expect(await signUpCandidate(enRequest(), input)).toEqual({
      ok: false,
      status: 429,
      error: "Too many requests. Please wait a moment and try again.",
    });
  });

  it("finds the page's sentence for a refusal the router answered, at the refusal's status", async () => {
    handler.mockResolvedValueOnce(
      Response.json({ message: "Password too short", code: "PASSWORD_TOO_SHORT" }, { status: 400 }),
    );
    const refused = await signUpCandidate(enRequest(), input);
    expect(refused).toMatchObject({ ok: false, status: 400 });
    if (!refused.ok) expect(refused.error).toContain("at least 8 characters");
  });

  it("rethrows what is not a refusal, so the page answers 500", async () => {
    handler.mockRejectedValueOnce(new Error("db down"));
    await expect(signUpCandidate(enRequest(), input)).rejects.toThrow("db down");
  });
});

describe("the page actions that call the library directly are counted by the router first", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // An answer a failed case left unused must not reach the next case.
    handler.mockReset();
    handler.mockImplementation(routerAnswer);
  });

  const request = (path: string) =>
    new Request(`https://example.test${path}`, {
      headers: { "accept-language": "en", "x-forwarded-for": "198.51.100.7" },
    });
  const REFUSED = {
    ok: false,
    status: 429,
    error: "Too many requests. Please wait a moment and try again.",
  };
  const ACTIONS = [
    {
      name: "the verification mail",
      path: "/api/auth/page-action/send-verification-email",
      library: api.sendVerificationEmail,
      run: () => sendCandidateVerificationEmail(request("/signin"), { email: "a@example.test" }),
      refused: REFUSED,
      notTrusted: { ok: false, status: 403, error: "Log-in failed. Please try again later." },
    },
    {
      name: "the reset request",
      path: "/api/auth/page-action/request-password-reset",
      library: api.requestPasswordReset,
      run: () =>
        requestCandidatePasswordReset(request("/reset-password"), { email: "a@example.test" }),
      refused: REFUSED,
      notTrusted: {
        ok: false,
        status: 403,
        error: "The reset-link request was refused. Check the address or wait and try again.",
      },
    },
    {
      name: "the reset",
      path: "/api/auth/page-action/reset-password",
      library: api.resetPassword,
      run: () =>
        completeCandidatePasswordReset(request("/reset-password"), {
          newPassword: "a new long password",
          token: "token",
        }),
      // The password form stays: the token was not judged.
      refused: { ...REFUSED, invalidToken: false },
      notTrusted: {
        ok: false,
        status: 403,
        error: "Could not change the password. Please try again later.",
        invalidToken: false,
      },
    },
    {
      name: "the password change",
      path: "/api/auth/page-action/change-password",
      library: api.changePassword,
      // Empty fields: the count comes before the fields are checked.
      run: () =>
        changeCandidatePassword(request("/api/settings-security"), {
          currentPassword: "",
          newPassword: "",
        }),
      refused: REFUSED,
      notTrusted: {
        ok: false,
        status: 403,
        error: "Could not change the password. Please try again later.",
      },
    },
  ];

  it.each(ACTIONS)(
    "$name: a 429 of the router is answered with the page's own sentence and the library is not called",
    async ({ path, library, run, refused }) => {
      handler.mockResolvedValueOnce(
        Response.json({ message: "Too many requests. Please try again later." }, { status: 429 }),
      );
      expect(await run()).toEqual(refused);
      expect(handler).toHaveBeenCalledTimes(1);
      const handed = handler.mock.calls[0]?.[0];
      expect([handed?.method, handed?.url]).toEqual(["POST", `https://example.test${path}`]);
      expect(handed?.headers.get("x-forwarded-for")).toBe("198.51.100.7");
      expect(library).not.toHaveBeenCalled();
      // Nor was the mail address looked up among those that mail cannot reach.
      expect(isEmailSuppressed).not.toHaveBeenCalled();
    },
  );

  it.each(ACTIONS)(
    "$name: a request the router refuses itself is answered 403 with the page's own sentence, never the library's, and the library is not called",
    async ({ library, run, notTrusted }) => {
      handler.mockResolvedValueOnce(
        Response.json({ code: "A_CODE", message: "the library's own message" }, { status: 403 }),
      );
      expect(await run()).toEqual(notTrusted);
      expect(handler).toHaveBeenCalledTimes(1);
      expect(library).not.toHaveBeenCalled();
      expect(isEmailSuppressed).not.toHaveBeenCalled();
    },
  );

  it.each(ACTIONS)(
    "$name: a fault of the counting endpoint is thrown, so the page answers 500",
    async ({ path, library, run }) => {
      handler.mockResolvedValueOnce(new Response(null, { status: 500 }));
      await expect(run()).rejects.toThrow(
        `auth router answered 500 for /api/auth${path.slice("/api/auth".length)}`,
      );
      // A success that is not the endpoint's fixed body is a fault too.
      handler.mockResolvedValueOnce(Response.json({ ok: true }));
      await expect(run()).rejects.toThrow(
        `auth router answered 200 for /api/auth${path.slice("/api/auth".length)}`,
      );
      expect(library).not.toHaveBeenCalled();
    },
  );
});

describe("turning two-factor off and the session's last-verified time", () => {
  beforeEach(() => vi.clearAllMocks());

  const request = () =>
    new Request("https://example.test/api/settings-security", {
      method: "POST",
      headers: { cookie: "mw-cand.session_token=old.sig" },
    });

  it("a failed write of the time does not fail the turning off: the answer is ok and carries the cookie", async () => {
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    const headers = new Headers({ "set-cookie": "mw-cand.session_token=new.sig; Path=/" });
    api.disableTwoFactor.mockResolvedValueOnce({ headers, response: {} });
    api.getSession.mockResolvedValueOnce({ user: { id: "u" }, session: { token: "token-1" } });
    updateSession.mockRejectedValueOnce(new Error("db down"));
    const result = await disableCandidateTwoFactor(request(), { password: "pw" });
    expect(result).toEqual({ ok: true, headers });
    expect(result.ok && result.headers.getSetCookie()).toEqual([
      "mw-cand.session_token=new.sig; Path=/",
    ]);
    expect(stderr).toHaveBeenCalledTimes(1);
    stderr.mockRestore();
  });
});
