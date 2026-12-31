import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  interpretationUnavailableNoticeCookieHeader,
  interpretedNoticeCookieHeader,
  interpretQueryForSearch,
} from "../interpret-query.server";
import { loadDiscovery } from "../search.server";
import { action, loader } from "./search";

/**
 * The loader treats deep-linked GET queries as plain keyword reads and only
 * consumes the one-shot interpretation notice. The search action alone invokes
 * interpretation with the session-scoped rate-limit key.
 */

vi.mock("../session.server", () => ({
  requireCandidateSession: vi.fn(async () => ({
    personId: "person-1",
    organizationId: "organization-1",
    email: "candidate@example.com",
  })),
  signOutCandidateHeaders: vi.fn(async () => ({})),
}));
vi.mock("../i18n/i18next.server", () => ({
  getInstance: () => ({ t: (key: string) => key }),
}));
vi.mock("../profile.server", () => ({
  loadProfile: vi.fn(async () => ({ resume: { basics: { name: "Candidate" } } })),
}));
vi.mock("../search.server", () => ({
  loadDiscovery: vi.fn(async () => ({
    employmentOptions: [],
    count: { total: 0, newLast7Days: 0, byCurrency: [] },
    interests: [],
    browse: { total: 0, rows: [], nextCursor: null },
  })),
  resolveBandOccupations: vi.fn(async () => []),
}));
vi.mock("../intent.server", () => ({ expressInterest: vi.fn() }));
vi.mock("../interpret-query.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../interpret-query.server")>();
  return {
    ...actual,
    interpretQueryForSearch: vi.fn(),
    checkInterpretRateLimit: vi.fn(async () => true),
  };
});

const interpretMock = vi.mocked(interpretQueryForSearch);

interface DataResult {
  data: Record<string, unknown>;
  init?: { headers?: HeadersInit } | null;
}

const callLoader = (request: Request) =>
  loader({ request, params: {}, context: undefined } as unknown as Parameters<typeof loader>[0]);
const callAction = (request: Request) =>
  action({ request, params: {}, context: undefined } as unknown as Parameters<typeof action>[0]);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(loadDiscovery).mockResolvedValue({
    employmentOptions: [],
    count: { total: 0, newLast7Days: 0, byCurrency: [] },
    interests: [],
    browse: { total: 0, rows: [], nextCursor: null },
  } as unknown as Awaited<ReturnType<typeof loadDiscovery>>);
});

describe("loader — GET leaves the search query uninterpreted", () => {
  it("a deep-linked ?q= keyword GET never calls the interpretation seam", async () => {
    const result = (await callLoader(
      new Request("http://localhost/search?q=SRE"),
    )) as unknown as DataResult;
    expect(interpretMock).not.toHaveBeenCalled();
    expect(result.data.q).toBe("SRE");
    expect(result.data.interpretedFrom).toBeUndefined();
    expect(result.data.interpretationUnavailable).toBe(false);
  });

  it("consumes the one-shot cookie into a notice and clearing Set-Cookie", async () => {
    const original = "Backend roles in Osaka paying at least JPY 6 million";
    const result = (await callLoader(
      new Request("http://localhost/search?loc=JP-27", {
        headers: { cookie: interpretedNoticeCookieHeader(original) },
      }),
    )) as unknown as DataResult;
    expect(result.data.interpretedFrom).toBe(original);
    expect(result.data.interpretationUnavailable).toBe(false);
    const clearCookie = new Headers(result.init?.headers).get("set-cookie") ?? "";
    expect(clearCookie).toContain("mw_search_notice_v1=;");
    expect(clearCookie).toContain("mw_search_read=;");
    expect(clearCookie.match(/Max-Age=0/g)).toHaveLength(2);
    expect(interpretMock).not.toHaveBeenCalled();
  });

  it("consumes an unavailable notice and clears it after one render", async () => {
    const result = (await callLoader(
      new Request("http://localhost/search?q=SRE", {
        headers: { cookie: interpretationUnavailableNoticeCookieHeader() },
      }),
    )) as unknown as DataResult;
    expect(result.data.interpretedFrom).toBeUndefined();
    expect(result.data.interpretationUnavailable).toBe(true);
    const clearCookie = new Headers(result.init?.headers).get("set-cookie") ?? "";
    expect(clearCookie).toContain("mw_search_notice_v1=;");
    expect(clearCookie).toContain("mw_search_read=;");
    expect(clearCookie.match(/Max-Age=0/g)).toHaveLength(2);
    expect(interpretMock).not.toHaveBeenCalled();
  });

  it("without the cookie the payload carries no notice and no Set-Cookie", async () => {
    const result = (await callLoader(
      new Request("http://localhost/search"),
    )) as unknown as DataResult;
    expect(result.data.interpretedFrom).toBeUndefined();
    expect(result.data.interpretationUnavailable).toBe(false);
    expect(result.init?.headers).toBeUndefined();
  });
});

describe("action _action=search dispatch", () => {
  it("POST Enter dispatches to the interpretation handler and 303s", async () => {
    interpretMock.mockResolvedValue({ kind: "keyword" });
    const body = new URLSearchParams({ _action: "search", q: "Café" });
    const response = (await callAction(
      new Request("http://localhost/search", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body,
      }),
    )) as Response;
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/search?q=Caf%C3%A9");
    expect(interpretMock).toHaveBeenCalledWith({ query: "Café", locale: "en" });
  });
});
