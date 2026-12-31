import { describe, expect, it } from "vitest";
import {
  clearMissingJobNoticeHeaders,
  hasMissingJobNotice,
  missingJobRedirect,
} from "./jobs-notice.server";

describe("missing-job one-shot notice", () => {
  it("the redirect goes to /jobs and arms a Path=/ HttpOnly cookie that lives a minute", () => {
    const response = missingJobRedirect();
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/jobs");
    const cookie = response.headers.get("set-cookie") ?? "";
    expect(cookie).toMatch(/^mw_jobs_missing=1; /);
    expect(cookie).toContain("Path=/;");
    expect(cookie).toContain("Max-Age=60");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
  });

  it("reads the armed notice among other cookies, and nothing else", () => {
    expect(hasMissingJobNotice("mw_locale=ja; mw_jobs_missing=1; other=x")).toBe(true);
    expect(hasMissingJobNotice("mw_jobs_missing=1")).toBe(true);
    expect(hasMissingJobNotice(null)).toBe(false);
    expect(hasMissingJobNotice("mw_locale=ja")).toBe(false);
    expect(hasMissingJobNotice("mw_jobs_missing=")).toBe(false);
    expect(hasMissingJobNotice("mw_jobs_missing=2")).toBe(false);
    expect(hasMissingJobNotice("xmw_jobs_missing=1")).toBe(false);
  });

  it("clearing expires the same cookie name on the same path", () => {
    const cookie = clearMissingJobNoticeHeaders().get("set-cookie") ?? "";
    expect(cookie).toMatch(/^mw_jobs_missing=; /);
    expect(cookie).toContain("Path=/;");
    expect(cookie).toContain("Max-Age=0");
  });
});
