import { orgSigninRefusalTextPoint } from "@matchwire/edition";
import { APIError } from "better-auth/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthMailDeliveryError } from "./mailer.server";
import {
  changeStaffPassword,
  countStaffBackupCodes,
  disableStaffTwoFactor,
  reissueStaffBackupCodes,
  signInStaff,
  signInStaffWithPasswordJustSet,
  throttleAcceptanceAttempt,
  verifyStaffBackupCode,
} from "./staff-actions.server";

const {
  handlerMock,
  signInEmailMock,
  verifyBackupCodeMock,
  viewBackupCodesMock,
  generateBackupCodesMock,
  disableTwoFactorMock,
  getSessionMock,
  updateSessionMock,
} = vi.hoisted(() => ({
  handlerMock: vi.fn(),
  signInEmailMock: vi.fn(),
  verifyBackupCodeMock: vi.fn(),
  viewBackupCodesMock: vi.fn(),
  generateBackupCodesMock: vi.fn(),
  disableTwoFactorMock: vi.fn(),
  // No session by default: the last-verified write has nothing to name.
  getSessionMock: vi.fn(async (): Promise<unknown> => null),
  updateSessionMock: vi.fn(async (): Promise<unknown> => ({})),
}));

vi.mock("./staff.server", () => ({
  STAFF_AUTH_BASE_PATH: "/api/org-auth",
  getStaffAuth: () => ({
    handler: handlerMock,
    api: {
      signInEmail: signInEmailMock,
      verifyBackupCode: verifyBackupCodeMock,
      viewBackupCodes: viewBackupCodesMock,
      generateBackupCodes: generateBackupCodesMock,
      disableTwoFactor: disableTwoFactorMock,
      getSession: getSessionMock,
    },
    $context: Promise.resolve({
      internalAdapter: {
        updateSession: updateSessionMock,
        findAccounts: async () => [{ providerId: "credential", password: "hash" }],
      },
    }),
  }),
}));

// The function table of the web fragments, standing in for the two builds:
// empty, as the file itself is in a build without a module, and holding a
// function at the text point `org-signin.refusal` where a case puts one.
const fragments = vi.hoisted(() => ({ texts: {} as Record<string, unknown> }));
vi.mock("../edition-web-fragment-functions.server", () => ({
  get editionWebFragmentLoads() {
    return {};
  },
  get editionWebFragmentTexts() {
    return fragments.texts;
  },
}));

beforeEach(() => {
  fragments.texts = {};
});

function expectBodylessTwin(request: Request) {
  const passed = signInEmailMock.mock.calls[0]?.[0].request as Request;
  expect(passed).toBeInstanceOf(Request);
  expect(passed.url).toBe(request.url);
  expect(() => passed.clone()).not.toThrow();
}

describe("signInStaff hands the typed password to the auth router", () => {
  it("builds a JSON request for the realm's endpoint on the public origin, with the page's headers", async () => {
    handlerMock.mockResolvedValueOnce(
      Response.json(
        { redirect: false, token: "t" },
        { headers: { "set-cookie": "mw-staff.session_token=new.sig; Path=/" } },
      ),
    );
    const request = new Request("http://internal.example.test/org/signin", {
      method: "POST",
      headers: {
        "accept-language": "ja",
        "content-length": "999",
        "content-type": "application/x-www-form-urlencoded",
        cookie: "mw_locale=fr",
        host: "internal.example.test",
        origin: "https://jobs.example.test",
        "x-forwarded-for": "198.51.100.7",
        "x-forwarded-host": "jobs.example.test",
        "x-forwarded-proto": "https",
      },
      body: "email=staff%40example.com&password=pw",
    });
    await request.formData(); // what the /org/signin action does before delegating
    const result = await signInStaff(request, { email: "staff@example.com", password: "pw" });

    const handed = handlerMock.mock.calls[0]?.[0] as Request;
    expect(handed.url).toBe("https://jobs.example.test/api/org-auth/sign-in/email");
    expect(handed.method).toBe("POST");
    expect(handed.headers.get("content-type")).toBe("application/json");
    expect(handed.headers.get("content-length")).toBeNull();
    expect(handed.headers.get("x-forwarded-for")).toBe("198.51.100.7");
    expect(handed.headers.get("origin")).toBe("https://jobs.example.test");
    expect(handed.headers.get("cookie")).toBe("mw_locale=fr");
    expect(handed.headers.get("accept-language")).toBe("ja");
    expect(await handed.json()).toEqual({ email: "staff@example.com", password: "pw" });
    expect(signInEmailMock).not.toHaveBeenCalled();
    // Only the cookies of the answer travel on: the page writes its own
    // redirect or data answer.
    expect(result.ok && [...result.headers]).toEqual([
      ["set-cookie", "mw-staff.session_token=new.sig; Path=/"],
    ]);
    expect(result).toMatchObject({ ok: true, twoFactorPending: false });
  });

  it("answers the TOTP step when the router's answer asks for the second factor", async () => {
    handlerMock.mockResolvedValueOnce(Response.json({ twoFactorRedirect: true }));
    const result = await signInStaff(new Request("http://localhost/org/signin"), {
      email: "staff@example.com",
      password: "pw",
    });
    expect(result).toMatchObject({ ok: true, twoFactorPending: true });
  });

  it("answers 429 with the page's own sentence when the router refuses, never the library's", async () => {
    handlerMock.mockResolvedValueOnce(
      Response.json({ message: "Too many requests. Please try again later." }, { status: 429 }),
    );
    const result = await signInStaff(
      new Request("http://localhost/org/signin", { headers: { "accept-language": "en" } }),
      { email: "staff@example.com", password: "pw" },
    );
    expect(result).toEqual({
      ok: false,
      status: 429,
      error: "Too many requests. Please wait a moment and try again.",
    });
  });

  it("rethrows what is not a refusal, so the page answers 500", async () => {
    handlerMock.mockRejectedValueOnce(new Error("db down"));
    await expect(
      signInStaff(new Request("http://localhost/org/signin"), {
        email: "staff@example.com",
        password: "pw",
      }),
    ).rejects.toThrow("db down");
  });
});

describe("signInStaffWithPasswordJustSet forwards the request into better-auth", () => {
  it("passes a Request so the form CSRF origin check actually runs", async () => {
    // Without a `request` the middleware early-returns and the direct call
    // has NO origin validation at all. Vitest cannot exercise the check
    // (NODE_ENV=test skips it) — so pin the call shape here.
    signInEmailMock.mockResolvedValueOnce({ headers: new Headers(), response: {} });
    const request = new Request("http://localhost/org/invite", { method: "POST" });
    await signInStaffWithPasswordJustSet(request, { email: "staff@example.com", password: "pw" });
    // asResponse must stay explicitly false: a present `request` flips
    // better-auth's asResponse DEFAULT to true, which swallows APIError
    // refusals into a Response (a wrong password would read as ok:true)
    // and ignores returnHeaders.
    expect(signInEmailMock).toHaveBeenCalledWith(
      expect.objectContaining({ headers: request.headers, asResponse: false }),
    );
    // What travels is a bodyless twin, never the caller's own Request: the
    // action has already read that body and better-auth clones ctx.request on
    // its mail branches. The origin check only reads URL + headers.
    expectBodylessTwin(request);
  });
});

describe("throttleAcceptanceAttempt limits pre-auth probes", () => {
  it("allows a legit invitee's handful of attempts, cuts off a prober, and resets after the window", () => {
    const token = `probe-token-${Math.random()}`;
    const start = 1_000_000;
    for (let i = 0; i < 10; i += 1) {
      expect(throttleAcceptanceAttempt(token, start + i)).toBe(false);
    }
    // Attempt 11 inside the window is over the limit — and stays over.
    expect(throttleAcceptanceAttempt(token, start + 10)).toBe(true);
    expect(throttleAcceptanceAttempt(token, start + 11)).toBe(true);

    // Another token is unaffected (per-token window).
    expect(throttleAcceptanceAttempt(`other-${Math.random()}`, start)).toBe(false);

    // After the 10-minute window the counter resets.
    const resetAt = start + 10 * 60 * 1000 + 1;
    expect(throttleAcceptanceAttempt(token, resetAt)).toBe(false);
  });
});

describe("verifyStaffBackupCode returns one generic refusal without an existence oracle", () => {
  it("collapses invalid / consumed / not-enrolled / missing-cookie refusals into one identical shape", async () => {
    // better-auth distinguishes these by status (400/401) and code — the
    // helper must flatten all of them: same fixed 400, same single string.
    const refusals = [
      new APIError("UNAUTHORIZED", { message: "invalid backup code", code: "INVALID_BACKUP_CODE" }),
      new APIError("BAD_REQUEST", {
        message: "backup codes aren't enabled",
        code: "BACKUP_CODES_NOT_ENABLED",
      }),
      new APIError("UNAUTHORIZED", {
        message: "invalid two factor cookie",
        code: "INVALID_TWO_FACTOR_COOKIE",
      }),
    ];
    const results = [];
    for (const refusal of refusals) {
      verifyBackupCodeMock.mockRejectedValueOnce(refusal);
      results.push(
        await verifyStaffBackupCode(
          new Request("http://localhost/org/signin", { headers: { "accept-language": "en" } }),
          { code: "any-code" },
        ),
      );
    }
    for (const result of results) {
      expect(result).toEqual({
        ok: false,
        status: 400,
        error: "This backup code cannot be used. Try another unused code.",
      });
    }
  });

  it("passes the session headers through on success", async () => {
    const headers = new Headers({ "set-cookie": "staff-session=token" });
    verifyBackupCodeMock.mockResolvedValueOnce({ headers, response: {} });
    const result = await verifyStaffBackupCode(new Request("http://localhost/org/signin"), {
      code: "a-real-code",
    });
    expect(result).toEqual({ ok: true, headers });
  });

  it("rethrows non-APIError failures instead of masking them as refusals", async () => {
    verifyBackupCodeMock.mockRejectedValueOnce(new Error("db down"));
    await expect(
      verifyStaffBackupCode(new Request("http://localhost/org/signin"), { code: "a-code" }),
    ).rejects.toThrow("db down");
  });
});

describe("staff refusal maps an auth-mail transport failure to the retryable 502", () => {
  it("detects AuthMailDeliveryError on the cause chain, even re-wrapped", async () => {
    handlerMock.mockRejectedValueOnce(
      new Error("framework wrapper", {
        cause: new AuthMailDeliveryError(new Error("connect ETIMEDOUT")),
      }),
    );
    const result = await signInStaff(
      new Request("http://localhost/org/signin", { headers: { "accept-language": "en" } }),
      { email: "staff@example.com", password: "pw" },
    );
    expect(result).toEqual({
      ok: false,
      status: 502,
      error: "The email could not be sent. Please try again later.",
    });
  });
});

describe("staff refusal of a code the session-issuance choke relayed from the edition module", () => {
  const enRequest = () =>
    new Request("http://localhost/org/signin", { headers: { "accept-language": "en" } });
  // The router's answer for the refusal the choke threw: the same status and body.
  const relayed = () =>
    Response.json(
      { message: "refused", code: "test_ee_gate_refused", relayed: true },
      { status: 403 },
    );

  it("asks the text point with the code and the request's translator, and answers its sentence at the refusal's own status", async () => {
    const text = vi.fn(({ code, t }: { code: string; t: (key: string) => string }) =>
      code === "test_ee_gate_refused" ? `test-ee: ${t("auth:errors.signInFailed")}` : null,
    );
    fragments.texts = { [orgSigninRefusalTextPoint.id]: text };
    handlerMock.mockResolvedValueOnce(relayed());
    const result = await signInStaff(enRequest(), { email: "staff@example.com", password: "pw" });
    expect(result).toEqual({
      ok: false,
      status: 403,
      error: "test-ee: Log-in failed. Please try again later.",
    });
    expect(text).toHaveBeenCalledTimes(1);
    expect(Object.keys(text.mock.calls[0]?.[0] ?? {}).sort()).toEqual(["code", "t"]);
  });

  it("falls to the table and the fallback when no function stands at the point, or the function has no words for the code", async () => {
    handlerMock.mockResolvedValueOnce(relayed());
    await expect(
      signInStaff(enRequest(), { email: "staff@example.com", password: "pw" }),
    ).resolves.toEqual({
      ok: false,
      status: 403,
      error: "Log-in failed. Please try again later.",
    });
    fragments.texts = { [orgSigninRefusalTextPoint.id]: () => null };
    handlerMock.mockResolvedValueOnce(relayed());
    await expect(
      signInStaff(enRequest(), { email: "staff@example.com", password: "pw" }),
    ).resolves.toEqual({
      ok: false,
      status: 403,
      error: "Log-in failed. Please try again later.",
    });
  });

  it("never asks the point for the core's own refusal, a function there or not", async () => {
    const text = vi.fn(() => "test-ee: a module must not reword the core");
    fragments.texts = { [orgSigninRefusalTextPoint.id]: text };
    handlerMock.mockResolvedValueOnce(
      Response.json(
        { message: "Invalid email or password", code: "INVALID_EMAIL_OR_PASSWORD" },
        { status: 401 },
      ),
    );
    const result = await signInStaff(enRequest(), { email: "staff@example.com", password: "pw" });
    expect(result).toMatchObject({ ok: false, status: 401 });
    expect(text).not.toHaveBeenCalled();
  });
});

describe("countStaffBackupCodes reads a number, never the codes", () => {
  const TEN = Array.from({ length: 10 }, (_, i) => `code-${i}`);

  beforeEach(() => {
    viewBackupCodesMock.mockReset();
  });

  it.each([
    ["10 codes", TEN, 10],
    ["0 codes", [], 0],
  ])("%s returns the length of the decrypted array", async (_label, codes, expected) => {
    viewBackupCodesMock.mockResolvedValueOnce({ status: true, backupCodes: codes });
    const count = await countStaffBackupCodes("auth-user-1");
    expect(count).toBe(expected);
    expect(viewBackupCodesMock).toHaveBeenCalledWith({ body: { userId: "auth-user-1" } });
  });

  it("returns null on endpoint errors without logging code values", async () => {
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      viewBackupCodesMock.mockRejectedValueOnce(
        new APIError("BAD_REQUEST", { message: "Backup codes aren't enabled" }),
      );
      expect(await countStaffBackupCodes("auth-user-1")).toBeNull();
      expect(stderr).toHaveBeenCalledTimes(1);
      const record = String(stderr.mock.calls[0]?.[0]);
      expect(record).toContain("Backup codes aren't enabled");
      for (const code of TEN) expect(record).not.toContain(code);
    } finally {
      stderr.mockRestore();
    }
  });

  it("keeps codes out of every console method even on success (B8)", async () => {
    const spies = (["error", "warn", "log", "info", "debug"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => {}),
    );
    try {
      viewBackupCodesMock.mockResolvedValueOnce({ status: true, backupCodes: TEN });
      expect(await countStaffBackupCodes("auth-user-1")).toBe(10);
      const written = spies.flatMap((spy) =>
        spy.mock.calls.map((call) => call.map(String).join(" ")),
      );
      for (const line of written) for (const code of TEN) expect(line).not.toContain(code);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it("returns null for a non-array response", async () => {
    viewBackupCodesMock.mockResolvedValueOnce({ status: true, backupCodes: "not-an-array" });
    expect(await countStaffBackupCodes("auth-user-1")).toBeNull();
  });
});

describe("reissueStaffBackupCodes hands the fresh set back once", () => {
  beforeEach(() => {
    generateBackupCodesMock.mockReset();
  });

  it("returns a fresh set for the correct password without requiring headers", async () => {
    const codes = ["a1", "a2"];
    generateBackupCodesMock.mockResolvedValueOnce({ status: true, backupCodes: codes });
    const request = new Request("http://localhost/api/org-settings-security", {
      method: "POST",
      headers: { cookie: "staff=1" },
    });
    const result = await reissueStaffBackupCodes(request, { password: "pw" });
    expect(result).toEqual({ ok: true, backupCodes: codes });
    expect(generateBackupCodesMock).toHaveBeenCalledWith({
      body: { password: "pw" },
      headers: request.headers,
    });
  });

  it("reports an incorrect current password without mentioning email", async () => {
    generateBackupCodesMock.mockRejectedValueOnce(
      new APIError("BAD_REQUEST", { message: "Invalid password", code: "INVALID_PASSWORD" }),
    );
    const request = new Request("http://localhost/api/org-settings-security", {
      method: "POST",
      headers: { "accept-language": "en" },
    });
    const result = await reissueStaffBackupCodes(request, { password: "wrong" });
    expect(result).toMatchObject({ ok: false, status: 400 });
    expect((result as { error: string }).error).toBe("The current password is incorrect.");
  });

  it("shows the 4xx regeneration error for TWO_FACTOR_NOT_ENABLED", async () => {
    generateBackupCodesMock.mockRejectedValueOnce(
      new APIError("BAD_REQUEST", {
        message: "Two factor isn't enabled",
        code: "TWO_FACTOR_NOT_ENABLED",
      }),
    );
    const request = new Request("http://localhost/api/org-settings-security", {
      method: "POST",
      headers: { "accept-language": "en" },
    });
    const result = await reissueStaffBackupCodes(request, { password: "pw" });
    expect(result).toEqual({
      ok: false,
      status: 400,
      error: "Backup codes could not be re-issued.",
    });
  });
});

describe("an accepted password and the session's last-verified time", () => {
  const session = { user: { id: "user-1" }, session: { token: "token-1" } };
  const request = () =>
    new Request("http://localhost/api/org-settings-security", {
      method: "POST",
      headers: { cookie: "mw-staff.session_token=old.sig" },
    });

  beforeEach(() => {
    disableTwoFactorMock.mockReset();
    updateSessionMock.mockReset();
    getSessionMock.mockReset();
    getSessionMock.mockImplementation(async () => null);
  });

  it("a failed write of the time does not fail the turning off: the answer is ok and carries the cookie", async () => {
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    const headers = new Headers({ "set-cookie": "mw-staff.session_token=new.sig; Path=/" });
    disableTwoFactorMock.mockResolvedValueOnce({ headers, response: {} });
    getSessionMock.mockResolvedValueOnce(session);
    updateSessionMock.mockRejectedValueOnce(new Error("db down"));
    const result = await disableStaffTwoFactor(request(), { password: "pw" });
    expect(result).toEqual({ ok: true, headers });
    expect(result.ok && result.headers.getSetCookie()).toEqual([
      "mw-staff.session_token=new.sig; Path=/",
    ]);
    expect(stderr).toHaveBeenCalledTimes(1);
    stderr.mockRestore();
  });
});

describe("staff password change", () => {
  const enRequest = (url: string) =>
    new Request(url, { headers: { "accept-language": "en", "x-forwarded-for": "198.51.100.7" } });

  beforeEach(() => {
    vi.clearAllMocks();
    // The router lets the count request pass unless a case says otherwise.
    handlerMock.mockImplementation(async () => Response.json({ counted: true }));
  });
  afterEach(() => {
    handlerMock.mockReset();
  });

  /** The router saw the count request and nothing else, and no session was read. */
  function expectOnlyCounted() {
    const handed = handlerMock.mock.calls.map(([request]) => [
      (request as Request).method,
      (request as Request).url,
      (request as Request).headers.get("x-forwarded-for"),
    ]);
    expect(handed).toEqual([
      ["POST", "http://localhost/api/org-auth/page-action/change-password", "198.51.100.7"],
    ]);
    expect(getSessionMock).not.toHaveBeenCalled();
  }

  it("answers 429 with the page's own sentence when the router refuses, before any field is checked", async () => {
    handlerMock.mockResolvedValueOnce(
      Response.json({ message: "Too many requests. Please try again later." }, { status: 429 }),
    );
    // Empty fields: the count comes first.
    const refused = await changeStaffPassword(enRequest("http://localhost/org/onboarding"), {
      currentPassword: "",
      newPassword: "",
      confirmPassword: "",
    });
    expect(refused).toEqual({
      ok: false,
      status: 429,
      error: "Too many requests. Please wait a moment and try again.",
    });
    expectOnlyCounted();
  });

  it("answers 403 with the page's own sentence when the router refuses the request itself, before any field is checked", async () => {
    handlerMock.mockResolvedValueOnce(
      Response.json({ code: "A_CODE", message: "the library's own message" }, { status: 403 }),
    );
    const refused = await changeStaffPassword(enRequest("http://localhost/org/security"), {
      currentPassword: "",
      newPassword: "",
    });
    expect(refused).toEqual({
      ok: false,
      status: 403,
      error: "Could not change the password. Please try again later.",
    });
    expectOnlyCounted();
  });

  it.each([
    ["a server error", () => new Response(null, { status: 500 }), 500],
    ["a success that is not the endpoint's fixed body", () => Response.json({ ok: true }), 200],
  ])(
    "throws %s of the counting endpoint, so the page answers 500",
    async (_name, answer, status) => {
      handlerMock.mockResolvedValueOnce(answer());
      await expect(
        changeStaffPassword(enRequest("http://localhost/org/security"), {
          currentPassword: "whatever pass 1",
          newPassword: "new pass one 2",
        }),
      ).rejects.toThrow(
        `auth router answered ${status} for /api/org-auth/page-action/change-password`,
      );
      expectOnlyCounted();
    },
  );

  it("a confirm mismatch is refused BEFORE any server call (a sessionless request still gets the mismatch, never an auth error)", async () => {
    const refused = await changeStaffPassword(enRequest("http://localhost/org/security"), {
      currentPassword: "whatever pass 1",
      newPassword: "new pass one 2",
      confirmPassword: "new pass two 3",
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok)
      expect(refused.error).toBe("The new password and its confirmation do not match.");
    expectOnlyCounted();
  });

  it("refuses the current password as the new password before any server call so the forced-change gate remains active", async () => {
    const refused = await changeStaffPassword(enRequest("http://localhost/org/security"), {
      currentPassword: "the same password 5",
      newPassword: "the same password 5",
      confirmPassword: "the same password 5",
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.error).toBe(
        "The new password is the same as the current one. Choose a different password.",
      );
    }
    expectOnlyCounted();
  });
});
