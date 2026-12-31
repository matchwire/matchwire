import { DrizzleQueryError } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { authLogger, logAuthServerFailure } from "./auth-logger.server";

const MARK = "probe-token-mark-2b7d0f";

function queryError(): DrizzleQueryError {
  return new DrizzleQueryError(
    'select "id" from "staff_auth_verifications" where "identifier" = $1',
    [`reset-password:${MARK}`],
    new Error('relation "staff_auth_verifications" does not exist'),
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("authLogger.log", () => {
  it("writes an error with its level and message, the statement, and no parameter", () => {
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    authLogger.log?.("error", "INTERNAL_SERVER_ERROR", queryError());
    expect(stderr).toHaveBeenCalledOnce();
    const record = String(stderr.mock.calls[0]?.[0]);
    expect(record).toMatch(/^ERROR \[Better Auth\]: INTERNAL_SERVER_ERROR\n/);
    expect(record).toContain("Failed query:");
    expect(record).toContain('from "staff_auth_verifications"');
    expect(record).not.toContain(MARK);
  });

  it("writes a warning's string arguments as given and drops other objects", () => {
    const stderr = vi.spyOn(console, "warn").mockImplementation(() => {});
    authLogger.log?.("warn", "secret too short", "set BETTER_AUTH_SECRET", { token: MARK });
    expect(stderr).toHaveBeenCalledOnce();
    const record = String(stderr.mock.calls[0]?.[0]);
    expect(record).toBe("WARN [Better Auth]: secret too short\nset BETTER_AUTH_SECRET");
    expect(record).not.toContain(MARK);
  });

  it("keeps the default's stream per level: info goes to stdout", () => {
    const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
    authLogger.log?.("info", "ready");
    expect(stdout).toHaveBeenCalledWith("INFO [Better Auth]: ready");
  });

  it("drops the library's pinless base-URL warning — the posture, not a fault", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    authLogger.log?.(
      "warn",
      "[better-auth] Base URL is not set. Set the baseURL option or BETTER_AUTH_URL env.",
    );
    expect(warn).not.toHaveBeenCalled();
    authLogger.log?.("warn", "something else");
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe("logAuthServerFailure", () => {
  it("writes one folded record for a 5xx answer — realm, method, the path with its secret segment as the pattern, status — and returns the response", () => {
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    const request = new Request(`https://app.test/api/auth/reset-password/${MARK}?token=${MARK}`, {
      method: "POST",
    });
    const response = new Response("", { status: 500 });
    expect(logAuthServerFailure("candidate", request, response)).toBe(response);
    expect(stderr).toHaveBeenCalledOnce();
    const record = String(stderr.mock.calls[0]?.[0]);
    expect(record).toContain(
      "better-auth candidate POST /api/auth/reset-password/:token answered 500",
    );
    expect(record).not.toContain(MARK);
  });

  it("leaves a 4xx and a 2xx unwritten (expected traffic)", () => {
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    const request = new Request("https://app.test/api/org-auth/sign-in/email", { method: "POST" });
    for (const status of [200, 302, 400, 401, 404]) {
      const response = new Response("", { status });
      expect(logAuthServerFailure("staff", request, response)).toBe(response);
    }
    expect(stderr).not.toHaveBeenCalled();
  });
});
