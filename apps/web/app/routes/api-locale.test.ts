import { getDb, setPersonLocale } from "@matchwire/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getCandidateSession } from "../session.server";
import { getStaffSession } from "../staff-session.server";
import { action, loader } from "./api-locale";

vi.mock("@matchwire/db", () => ({
  getDb: vi.fn(() => ({})),
  setPersonLocale: vi.fn(async () => undefined),
}));
vi.mock("../session.server", () => ({
  CANDIDATE_SESSION_COOKIE_NAME: "mw-cand.session_token",
  getCandidateSession: vi.fn(async () => null),
}));
vi.mock("../staff-session.server", () => ({ getStaffSession: vi.fn(async () => null) }));

/** Locale changes set a cookie and redirect only for validated input. */

function post(body: Record<string, string>, cookie?: string): Request {
  const form = new URLSearchParams(body);
  return new Request("http://localhost/api/locale", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...(cookie === undefined ? {} : { cookie }),
    },
    body: form,
  });
}

const STAFF_SESSION = {
  organizationId: "11111111-1111-4111-8111-111111111111",
  personId: "33333333-3333-4333-8333-333333333333",
  authUserId: "staff-user",
  email: "staff@example.com",
  twoFactorEnabled: true,
  ssoAuthenticated: false,
  requirePasswordChange: false,
};

const callAction = (request: Request) =>
  action({ request, params: {}, context: undefined } as unknown as Parameters<typeof action>[0]);

describe("POST /api/locale", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getStaffSession).mockResolvedValue(null);
    vi.mocked(getCandidateSession).mockResolvedValue(null);
    vi.mocked(setPersonLocale).mockResolvedValue(undefined);
  });

  it("valid locale → mw_locale cookie + redirect back to returnTo", async () => {
    const response = (await callAction(
      post({ locale: "en", returnTo: "/signin?mode=signup" }),
    )) as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/signin?mode=signup");
    const cookie = response.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("mw_locale=en");
    expect(cookie).toContain("SameSite=Lax");
  });

  it("zh-Hant is a valid cookie value", async () => {
    const response = (await callAction(post({ locale: "zh-Hant", returnTo: "/" }))) as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("set-cookie")).toContain("mw_locale=zh-Hant");
  });

  it.each(["fr", "es"])("retired locale %s → 400 with no writes or cookie", async (locale) => {
    const result = await callAction(post({ locale, returnTo: "/" }));
    const status =
      result instanceof Response
        ? result.status
        : (result as { init?: { status?: number } }).init?.status;
    expect(status).toBe(400);
    expect(setPersonLocale).not.toHaveBeenCalled();
    if (result instanceof Response) expect(result.headers.get("set-cookie")).toBeNull();
  });

  it("invalid locale → 400 and NO cookie", async () => {
    const result = await callAction(post({ locale: "xx", returnTo: "/" }));
    // React Router's data response exposes status through `init`.
    const status =
      result instanceof Response
        ? result.status
        : (result as { init?: { status?: number } }).init?.status;
    expect(status).toBe(400);
    if (result instanceof Response) {
      expect(result.headers.get("set-cookie")).toBeNull();
    }
  });

  it("missing locale → 400", async () => {
    const result = await callAction(post({ returnTo: "/" }));
    const status =
      result instanceof Response
        ? result.status
        : (result as { init?: { status?: number } }).init?.status;
    expect(status).toBe(400);
  });

  it("candidate session persists its own person before emitting the cookie", async () => {
    vi.mocked(getCandidateSession).mockResolvedValue({
      personId: "22222222-2222-4222-8222-222222222222",
      email: "candidate@example.com",
    });
    const response = (await callAction(post({ locale: "zh-Hant", returnTo: "/" }))) as Response;
    expect(setPersonLocale).toHaveBeenCalledWith(getDb(), {
      personId: "22222222-2222-4222-8222-222222222222",
      locale: "zh-Hant",
    });
    expect(response.headers.get("set-cookie")).toContain("mw_locale=zh-Hant");
  });

  it("a switch that names no face persists the STAFF person when a staff session exists, candidate session or not", async () => {
    vi.mocked(getStaffSession).mockResolvedValue(STAFF_SESSION);
    vi.mocked(getCandidateSession).mockResolvedValue({
      personId: "22222222-2222-4222-8222-222222222222",
      email: "candidate@example.com",
    });
    const response = (await callAction(post({ locale: "zh-Hans", returnTo: "/org" }))) as Response;
    // Staff first: the candidate session is never consulted, and exactly one
    // row — the staff session's person — is written.
    expect(getCandidateSession).not.toHaveBeenCalled();
    expect(setPersonLocale).toHaveBeenCalledTimes(1);
    expect(setPersonLocale).toHaveBeenCalledWith(getDb(), {
      personId: STAFF_SESSION.personId,
      locale: "zh-Hans",
    });
    expect(response.status).toBe(302);
    expect(response.headers.get("set-cookie")).toContain("mw_locale=zh-Hans");
  });

  it("a staff-face switch persists the staff person before emitting the cookie", async () => {
    vi.mocked(getStaffSession).mockResolvedValue(STAFF_SESSION);
    const response = (await callAction(
      post({ locale: "ja", returnTo: "/org", realm: "staff" }),
    )) as Response;
    expect(setPersonLocale).toHaveBeenCalledTimes(1);
    expect(setPersonLocale).toHaveBeenCalledWith(getDb(), {
      personId: STAFF_SESSION.personId,
      locale: "ja",
    });
    expect(response.status).toBe(302);
    expect(response.headers.get("set-cookie")).toContain("mw_locale=ja");
  });

  it("staff DB failure returns 500 with no success cookie", async () => {
    vi.mocked(getStaffSession).mockResolvedValue(STAFF_SESSION);
    vi.mocked(setPersonLocale).mockRejectedValue(new Error("db unavailable"));
    const result = await callAction(post({ locale: "ja", returnTo: "/org", realm: "staff" }));
    const init = result instanceof Response ? result : (result as { init?: ResponseInit }).init;
    expect(init?.status).toBe(500);
    expect(new Headers(init?.headers).get("set-cookie")).toBeNull();
  });

  it("an anonymous switch stays cookie-only: no session, no DB write", async () => {
    const response = (await callAction(post({ locale: "ja", returnTo: "/" }))) as Response;
    expect(setPersonLocale).not.toHaveBeenCalled();
    expect(response.status).toBe(302);
    expect(response.headers.get("set-cookie")).toContain("mw_locale=ja");
  });

  it("a candidate-face switch persists the candidate even when a staff session also exists", async () => {
    vi.mocked(getStaffSession).mockResolvedValue(STAFF_SESSION);
    vi.mocked(getCandidateSession).mockResolvedValue({
      personId: "22222222-2222-4222-8222-222222222222",
      email: "candidate@example.com",
    });
    const response = (await callAction(
      post({ locale: "zh-Hans", returnTo: "/", realm: "candidate" }),
    )) as Response;
    // The person comes from the candidate SESSION; the form only named the face.
    expect(setPersonLocale).toHaveBeenCalledTimes(1);
    expect(setPersonLocale).toHaveBeenCalledWith(getDb(), {
      personId: "22222222-2222-4222-8222-222222222222",
      locale: "zh-Hans",
    });
    expect(response.status).toBe(302);
    expect(response.headers.get("set-cookie")).toContain("mw_locale=zh-Hans");
  });

  it("a staff-face switch with both sessions writes only the staff person, never the candidate's", async () => {
    vi.mocked(getStaffSession).mockResolvedValue(STAFF_SESSION);
    vi.mocked(getCandidateSession).mockResolvedValue({
      personId: "22222222-2222-4222-8222-222222222222",
      email: "candidate@example.com",
    });
    const response = (await callAction(
      post({ locale: "zh-Hans", returnTo: "/org", realm: "staff" }),
    )) as Response;
    expect(getCandidateSession).not.toHaveBeenCalled();
    expect(setPersonLocale).toHaveBeenCalledTimes(1);
    expect(setPersonLocale).toHaveBeenCalledWith(getDb(), {
      personId: STAFF_SESSION.personId,
      locale: "zh-Hans",
    });
    expect(response.headers.get("set-cookie")).toContain("mw_locale=zh-Hans");
  });

  it("a candidate-face switch with only a staff session fails closed: 401, no DB write, no cookie", async () => {
    vi.mocked(getStaffSession).mockResolvedValue(STAFF_SESSION);
    const result = await callAction(post({ locale: "ja", returnTo: "/", realm: "candidate" }));
    // React Router's `data()` carries status and headers on `init`; read whichever shape came back,
    // so the no-cookie assertion runs either way.
    const init = result instanceof Response ? result : (result as { init?: ResponseInit }).init;
    expect(init?.status).toBe(401);
    expect(setPersonLocale).not.toHaveBeenCalled();
    expect(new Headers(init?.headers).get("set-cookie")).toBeNull();
  });

  it.each([
    [{ realm: "staff" }, "/org"],
    [{ realm: "candidate" }, "/"],
    [{}, "/"],
  ] as const)("a POST without returnTo (%o) lands on that face's home %s", async (extra, home) => {
    // The candidate-face row needs a session to get past the fail-closed arm.
    vi.mocked(getCandidateSession).mockResolvedValue({
      personId: "22222222-2222-4222-8222-222222222222",
      email: "candidate@example.com",
    });
    const response = (await callAction(post({ locale: "en", ...extra }))) as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(home);
  });

  it("an unsafe returnTo from the staff face lands on staff home, never the candidate root", async () => {
    const response = (await callAction(
      post({ locale: "ja", returnTo: "//evil.example", realm: "staff" }),
    )) as Response;
    expect(response.headers.get("location")).toBe("/org");
  });

  it("candidate DB failure returns 500 with no success cookie", async () => {
    vi.mocked(getCandidateSession).mockResolvedValue({
      personId: "22222222-2222-4222-8222-222222222222",
      email: "candidate@example.com",
    });
    vi.mocked(setPersonLocale).mockRejectedValue(new Error("db unavailable"));
    const result = await callAction(post({ locale: "ja", returnTo: "/" }));
    const status =
      result instanceof Response
        ? result.status
        : (result as { init?: { status?: number } }).init?.status;
    expect(status).toBe(500);
    if (result instanceof Response) expect(result.headers.get("set-cookie")).toBeNull();
  });

  it("an unresolved candidate submission fails without changing DB or cookie", async () => {
    const result = await callAction(
      post({ locale: "zh-Hant", returnTo: "/", realm: "candidate" }, "mw-cand.session_token=stale"),
    );
    const status =
      result instanceof Response
        ? result.status
        : (result as { init?: { status?: number } }).init?.status;
    expect(status).toBe(401);
    expect(setPersonLocale).not.toHaveBeenCalled();
    if (result instanceof Response) expect(result.headers.get("set-cookie")).toBeNull();
  });

  it("a stale candidate cookie fails closed even without a realm form hint", async () => {
    const result = await callAction(
      post({ locale: "zh-Hant", returnTo: "/" }, "__Secure-mw-cand.session_token=stale"),
    );
    const status =
      result instanceof Response
        ? result.status
        : (result as { init?: { status?: number } }).init?.status;
    expect(status).toBe(401);
    expect(setPersonLocale).not.toHaveBeenCalled();
    if (result instanceof Response) expect(result.headers.get("set-cookie")).toBeNull();
  });

  it("an external returnTo is refused — redirect lands on / (open redirect test)", async () => {
    const external = (await callAction(
      post({ locale: "ja", returnTo: "https://evil.example/phish" }),
    )) as Response;
    expect(external.headers.get("location")).toBe("/");
    const protocolRelative = (await callAction(
      post({ locale: "ja", returnTo: "//evil.example" }),
    )) as Response;
    expect(protocolRelative.headers.get("location")).toBe("/");
    // Browsers strip C0 controls during URL parsing, so reject the resulting
    // protocol-relative path at the action boundary too.
    const tabbed = (await callAction(
      post({ locale: "ja", returnTo: "/\t/evil.example" }),
    )) as Response;
    expect(tabbed.headers.get("location")).toBe("/");
  });

  it("GET is refused with 405 (POST-only resource route)", async () => {
    const response = await loader();
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST");
  });
});
