import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@sentry/react-router", () => ({ captureMessage: vi.fn() }));

import * as Sentry from "@sentry/react-router";
import { handleSearchQuery } from "./interpret-query-action.server";
import {
  checkInterpretRateLimit,
  clearSearchInterpretationNoticeHeaders,
  INTERPRET_QUERY_MAX,
  interpretQueryForSearch,
  interpretedNoticeCookieHeader,
  interpretationUnavailableNoticeCookieHeader,
  readSearchInterpretationNotice,
} from "./interpret-query.server";

// Mock the key-dependent LLM seams and Redis-backed limiter while keeping the
// cookie helpers real for their round-trip test.
vi.mock("./interpret-query.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./interpret-query.server")>();
  return {
    ...actual,
    interpretQueryForSearch: vi.fn(),
    checkInterpretRateLimit: vi.fn(),
  };
});
const interpretMock = vi.mocked(interpretQueryForSearch);
const rateLimitMock = vi.mocked(checkInterpretRateLimit);

/**
 * `_action=search` expands a successful interpretation into a 303 URL on
 * `/search`. Ordinary keywords fall back silently; unavailable interpretation
 * falls back to the same URL with a one-shot recovery notice.
 */

const ARGS = { rateLimitKey: "organization:person", locale: "ja" };

const form = (entries: Record<string, string | string[]>): FormData => {
  const data = new FormData();
  data.append("_action", "search");
  for (const [key, value] of Object.entries(entries)) {
    for (const item of Array.isArray(value) ? value : [value]) data.append(key, item);
  }
  return data;
};

beforeEach(() => {
  vi.clearAllMocks();
  rateLimitMock.mockResolvedValue(true);
});

describe("handleSearchQuery", () => {
  it("expands a Tokyo engineering query with a minimum annual salary of 20 million yen into occupation URIs, location and salary without residual q", async () => {
    const engineerUris = [
      "http://data.europa.eu/esco/occupation/00000000-0000-0000-0000-0000000000e1",
      "http://data.europa.eu/esco/occupation/00000000-0000-0000-0000-0000000000e2",
    ];
    interpretMock.mockResolvedValue({
      kind: "interpreted",
      value: {
        families: {
          occupations: engineerUris,
          locations: ["JP-13"],
          salaries: [{ currency: "JPY", min: 20_000_000 }],
        },
        residual: "",
      },
    });
    const query = "Engineering jobs in Tokyo paying at least JPY 20 million a year";
    const response = await handleSearchQuery(form({ q: query, tab: "browse" }), ARGS);
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get("location") ?? "", "http://localhost");
    expect(location.pathname).toBe("/search");
    expect(location.searchParams.getAll("occ")).toEqual(engineerUris);
    expect(location.searchParams.getAll("loc")).toEqual(["JP-13"]);
    expect(location.searchParams.getAll("sal")).toEqual(["JPY:20000000"]);
    expect(location.searchParams.get("q")).toBeNull();
    expect(location.searchParams.get("tab")).toBe("browse");
    const cookie = response.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("HttpOnly");
    expect(readSearchInterpretationNotice(cookie)).toEqual({
      kind: "interpreted",
      source: query,
    });
    // The original text never appears in the URL.
    expect(response.headers.get("location")).not.toContain(encodeURIComponent(query));
  });

  it("AC1: expands a Go jobs query into skl alone with vocabulary spelling, preserving the carried layer without residual q", async () => {
    interpretMock.mockResolvedValue({
      kind: "interpreted",
      value: {
        families: { skills: ["Go"] },
        residual: "",
      },
    });
    const query = "Jobs using Go";
    const response = await handleSearchQuery(form({ q: query, loc: "JP-13" }), ARGS);
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get("location") ?? "", "http://localhost");
    expect(location.pathname).toBe("/search");
    expect(location.searchParams.getAll("skl")).toEqual(["Go"]);
    expect(location.searchParams.getAll("loc")).toEqual(["JP-13"]);
    expect(location.searchParams.get("q")).toBeNull();
    expect(readSearchInterpretationNotice(response.headers.get("set-cookie"))).toEqual({
      kind: "interpreted",
      source: query,
    });
  });

  it("keeps un-interpreted families' carried overrides and drops any cursor", async () => {
    interpretMock.mockResolvedValue({
      kind: "interpreted",
      value: {
        families: { locations: ["US"] },
        residual: "Payments",
      },
    });
    const response = await handleSearchQuery(
      form({
        q: "Payments in the US",
        occ: ["http://example.com/old"],
        emp: "FULL_TIME",
        cursor: "c1",
      }),
      ARGS,
    );
    const location = new URL(response.headers.get("location") ?? "", "http://localhost");
    expect(location.searchParams.getAll("occ")).toEqual(["http://example.com/old"]);
    expect(location.searchParams.getAll("emp")).toEqual(["FULL_TIME"]);
    expect(location.searchParams.getAll("loc")).toEqual(["US"]);
    expect(location.searchParams.get("q")).toBe("Payments");
    expect(location.searchParams.getAll("cursor")).toEqual([]);
  });

  it("redirects ordinary keywords to their keyword URL without a cookie", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    interpretMock.mockResolvedValue({ kind: "keyword" });
    const response = await handleSearchQuery(form({ q: "SRE", loc: "JP-13" }), ARGS);
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get("location") ?? "", "http://localhost");
    expect(location.searchParams.get("q")).toBe("SRE");
    expect(location.searchParams.getAll("loc")).toEqual(["JP-13"]);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(warn).not.toHaveBeenCalled();
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("falls back with a failure notice and skips the LLM when rate limited", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const query = "Jobs in Osaka paying 6 million yen";
    rateLimitMock.mockResolvedValue(false);
    const response = await handleSearchQuery(form({ q: query }), ARGS);
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get("location") ?? "", "http://localhost");
    expect(location.searchParams.get("q")).toBe("Jobs in Osaka paying 6 million yen");
    expect(interpretMock).not.toHaveBeenCalled();
    expect(readSearchInterpretationNotice(response.headers.get("set-cookie"))).toEqual({
      kind: "unavailable",
    });
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith("search_interpretation_unavailable", {
      reason: "rate_limited",
    });
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain(query);
    warn.mockRestore();
  });

  it("returns the original keyword URL and failure cookie for unavailable interpretations", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const query = "Jobs in Osaka paying 6 million yen";
    interpretMock.mockResolvedValue({ kind: "unavailable", reason: "timeout" });
    const response = await handleSearchQuery(form({ q: query }), ARGS);
    const location = new URL(response.headers.get("location") ?? "", "http://localhost");
    expect(location.searchParams.get("q")).toBe("Jobs in Osaka paying 6 million yen");
    expect(readSearchInterpretationNotice(response.headers.get("set-cookie"))).toEqual({
      kind: "unavailable",
    });
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith("search_interpretation_unavailable", {
      reason: "timeout",
      durationMs: expect.any(Number),
    });
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain(query);
    warn.mockRestore();
  });

  it("reports only application failures to Sentry", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const query = "Jobs in Osaka paying 6 million yen";
    interpretMock.mockResolvedValue({
      kind: "unavailable",
      reason: "occupation_resolution_error",
    });
    await handleSearchQuery(form({ q: query }), ARGS);
    expect(Sentry.captureMessage).toHaveBeenCalledExactlyOnceWith(
      "search interpretation application failure",
      {
        level: "error",
        tags: { search_interpretation_reason: "occupation_resolution_error" },
        contexts: {
          search_interpretation: {
            reason: "occupation_resolution_error",
            duration_ms: expect.any(Number),
          },
        },
      },
    );
    expect(JSON.stringify(vi.mocked(Sentry.captureMessage).mock.calls)).not.toContain(query);
    warn.mockRestore();
  });

  it("AC9: the skill choke's failure is an application failure too — Sentry, tagged by reason", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const query = "Jobs using Go";
    interpretMock.mockResolvedValue({ kind: "unavailable", reason: "skill_resolution_error" });
    const response = await handleSearchQuery(form({ q: query }), ARGS);
    const location = new URL(response.headers.get("location") ?? "", "http://localhost");
    expect(location.searchParams.get("q")).toBe(query);
    expect(readSearchInterpretationNotice(response.headers.get("set-cookie"))).toEqual({
      kind: "unavailable",
    });
    expect(Sentry.captureMessage).toHaveBeenCalledExactlyOnceWith(
      "search interpretation application failure",
      {
        level: "error",
        tags: { search_interpretation_reason: "skill_resolution_error" },
        contexts: {
          search_interpretation: {
            reason: "skill_resolution_error",
            duration_ms: expect.any(Number),
          },
        },
      },
    );
    expect(JSON.stringify(vi.mocked(Sentry.captureMessage).mock.calls)).not.toContain(query);
    warn.mockRestore();
  });

  it("empty and oversized queries skip interpretation entirely", async () => {
    const empty = await handleSearchQuery(form({ q: "   ", tab: "interests" }), ARGS);
    const emptyLocation = new URL(empty.headers.get("location") ?? "", "http://localhost");
    expect(emptyLocation.searchParams.get("q")).toBeNull();
    expect(emptyLocation.searchParams.get("tab")).toBe("interests");
    const oversized = await handleSearchQuery(
      form({ q: "a".repeat(INTERPRET_QUERY_MAX + 1) }),
      ARGS,
    );
    expect(oversized.status).toBe(303);
    expect(interpretMock).not.toHaveBeenCalled();
    expect(rateLimitMock).not.toHaveBeenCalled();
    expect(empty.headers.get("set-cookie")).toBeNull();
    expect(oversized.headers.get("set-cookie")).toBeNull();
  });
});

describe("one-shot notice cookie", () => {
  it("round-trips the original text and clears it with Max-Age=0", () => {
    const original = "Backend roles in Osaka paying at least ¥6 million";
    const header = interpretedNoticeCookieHeader(original);
    expect(header.startsWith("mw_search_notice_v1=")).toBe(true);
    expect(header).not.toContain("mw_search_read=");
    expect(header).toContain("Max-Age=60");
    expect(header).toContain("HttpOnly");
    const cookieValue = header.split(";")[0];
    expect(readSearchInterpretationNotice(cookieValue ?? "")).toEqual({
      kind: "interpreted",
      source: original,
    });
    expect(readSearchInterpretationNotice(interpretationUnavailableNoticeCookieHeader())).toEqual({
      kind: "unavailable",
    });
    const clearHeaders = clearSearchInterpretationNoticeHeaders();
    const clearCookie = clearHeaders.get("set-cookie") ?? "";
    expect(clearCookie).toContain("mw_search_notice_v1=");
    expect(clearCookie).toContain("mw_search_read=");
    expect(clearCookie.match(/Max-Age=0/g)).toHaveLength(2);
    expect(readSearchInterpretationNotice(null)).toBeNull();
    expect(readSearchInterpretationNotice("mw_search_notice_v1=")).toBeNull();
    expect(readSearchInterpretationNotice("mw_search_notice_v1=%E0%A4%A")).toBeNull();
    expect(readSearchInterpretationNotice("mw_search_read=")).toBeNull();
    expect(readSearchInterpretationNotice("mw_search_read=%E0%A4%A")).toBeNull(); // garbled → silent
    for (const forged of [
      { kind: "interpreted", source: "" },
      { kind: "interpreted", source: "x".repeat(INTERPRET_QUERY_MAX + 1) },
      { kind: "unavailable", source: "unexpected" },
      { kind: "unknown" },
    ]) {
      expect(
        readSearchInterpretationNotice(
          `mw_search_notice_v1=${encodeURIComponent(`v1:${JSON.stringify(forged)}`)}`,
        ),
      ).toBeNull();
    }
    // Rolling-deploy compatibility is safe in both directions: new readers
    // accept the old raw-source name, while old readers ignore the new name.
    expect(
      readSearchInterpretationNotice(`mw_search_read=${encodeURIComponent(original)}`),
    ).toEqual({ kind: "interpreted", source: original });
    const jsonShapedOriginal = '{"kind":"unavailable"}';
    expect(
      readSearchInterpretationNotice(`mw_search_read=${encodeURIComponent(jsonShapedOriginal)}`),
    ).toEqual({ kind: "interpreted", source: jsonShapedOriginal });
    expect(
      readSearchInterpretationNotice(
        `${interpretationUnavailableNoticeCookieHeader().split(";")[0]}; mw_search_read=${encodeURIComponent(original)}`,
      ),
    ).toEqual({ kind: "unavailable" });
  });
});

describe("write isolation (source guard)", () => {
  it("the interpretation modules never touch the profile/subscription/pool/watchlist write surfaces", () => {
    // The whole interpretation import graph — the seam, the shared core,
    // the web wiring, and the handler — carries NO write choke of the four
    // families. The URL is the only thing an interpretation ever shapes.
    const appDir = dirname(fileURLToPath(import.meta.url));
    const sources = [
      join(appDir, "interpret-query.server.ts"),
      join(appDir, "interpret-query-action.server.ts"),
      join(appDir, "../../../packages/agent/src/interpret-search-query.ts"),
      join(appDir, "../../../packages/agent/src/interpret-query-core.ts"),
    ].map((path) => readFileSync(path, "utf8"));
    for (const source of sources) {
      expect(source).not.toMatch(/saveCandidateProfile|saveProfile|profile\.server/);
      expect(source).not.toMatch(/subscription|saveSearch|searches\.server/i);
      expect(source).not.toMatch(
        /pools\.server|addMember|toggleWatchlist|watchlist|talent[-_]?pool/i,
      );
    }
  });
});
