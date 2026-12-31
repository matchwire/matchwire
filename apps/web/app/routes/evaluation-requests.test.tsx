import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import type { Route } from "./+types/evaluation-requests";
import EvaluationRequestsPage from "./evaluation-requests";

/**
 * Evaluation request timestamps use the loader-supplied saved zone and fall
 * back to the device zone. The server process zone must not affect rendering;
 * loader and action behavior is covered by the integration suite.
 */

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

// 2026-08-01T10:00:00Z = 8/1 19:00 JST.
const INSTANT = new Date("2026-08-01T10:00:00.000Z").toISOString();

const entry = {
  id: uuid(1),
  jobId: uuid(2) as string | null,
  agreementId: null as string | null,
  jobTitle: "Backend Engineer" as string | null,
  requesterPersonId: uuid(3) as string | null,
  requesterName: "Minato Mashiba" as string | null,
  evaluatorPersonId: uuid(4),
  evaluatorName: "Ao Hoshino",
  origin: "manual" as "manual" | "interview",
  status: "open",
  createdAt: INSTANT,
  evaluatedCount: 0,
  itemCount: 2,
};

function renderList(timeZone: string | null): string {
  return renderListWith(entry, timeZone);
}

function renderListWith(
  row: typeof entry,
  timeZone: string | null = "Asia/Tokyo",
  overrides: Record<string, unknown> = {},
  search = "",
): string {
  const loaderData = {
    metaTitle: "Evaluation requests — matchwire",
    entries: [row],
    page: 1,
    total: 1,
    pageSize: 20,
    timeZone,
    tab: "received" as const,
    requested: false,
    canceled: false,
    ...overrides,
  };
  const Stub = createRoutesStub([
    {
      path: "/evaluation-requests",
      Component: () => (
        <EvaluationRequestsPage {...({ loaderData } as unknown as Route.ComponentProps)} />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={[`/evaluation-requests${search}`]} />
    </I18nextProvider>,
  );
}

describe("request list createdAt in the effective zone", () => {
  it("shows 19:00 in saved Asia/Tokyo instead of 10:00 UTC", () => {
    const markup = renderList("Asia/Tokyo");
    expect(markup).toContain("2026/08/01 19:00");
    expect(markup).not.toContain("2026/08/01 10:00");
  });

  it("uses 10:00 UTC for server rendering without a saved zone", () => {
    const markup = renderList(null);
    expect(markup).toContain("2026/08/01 10:00");
    expect(markup).not.toContain("19:00");
  });
});

describe("inbox counterpart column", () => {
  it("names the requester for manual rows and labels interviews without a requester", () => {
    const manual = renderList("Asia/Tokyo");
    expect(manual).toContain("依頼者: Minato Mashiba");
    const interview = renderListWith({
      ...entry,
      origin: "interview" as const,
      requesterPersonId: null,
      requesterName: null,
    });
    expect(interview).toContain("面接の評価");
    expect(interview).not.toContain("依頼者:");
    expect(interview).not.toContain("元メンバー");
  });
});

describe("inbox row title by context", () => {
  it("labels agreement requests as agreed terms instead of missing jobs", () => {
    const markup = renderListWith({ ...entry, jobId: null, agreementId: uuid(7), jobTitle: null });
    expect(markup).toContain(`data-testid="request-job-${uuid(1)}">合意した条件</span>`);
    expect(markup).not.toContain("（求人なし）");
  });

  it("retains missing-job text for deleted job rows", () => {
    const markup = renderListWith({ ...entry, jobTitle: null });
    expect(markup).toContain(`data-testid="request-job-${uuid(1)}">（求人なし）</span>`);
    expect(markup).not.toContain("合意した条件");
  });
});

describe("received and sent pills", () => {
  it("applies coarse-hit-target directly to both pills", () => {
    const markup = renderListWith(entry, "Asia/Tokyo", { tab: "sent" });
    for (const tab of ["received", "sent"]) {
      const tag = (markup.match(/<a [^>]*>/g) ?? []).find((a) =>
        a.includes(`data-testid="tab-${tab}"`),
      );
      expect(tag, tab).toMatch(/class="[^"]*\bcoarse-hit-target\b/);
      for (const token of ["rounded-full", "px-3", "py-1"])
        expect(tag, `${tab} ${token}`).toContain(` ${token} `);
    }
  });
});

describe("numbered evaluation request pagination", () => {
  const render = (overrides: Record<string, unknown>) =>
    renderListWith(entry, "Asia/Tokyo", overrides);
  /** The pager's `<a>` for one page number, or undefined when that number is not a link. */
  const pageLink = (markup: string, label: string): string | undefined =>
    markup
      .slice(markup.indexOf('aria-label="ページ送り"'))
      .match(new RegExp(`<a[^>]*>${label}</a>`))?.[0];

  it("groups the range, list and navigation in that order", () => {
    const markup = render({ total: 45, page: 2, tab: "sent" });
    expect(markup).toContain("45件中21〜21件");
    const range = markup.indexOf('data-testid="pagination-range"');
    const list = markup.indexOf('data-testid="requests-list"');
    const pager = markup.indexOf('aria-label="ページ送り"');
    expect(range).toBeGreaterThan(-1);
    expect(range).toBeLessThan(list);
    expect(list).toBeLessThan(pager);
    expect(markup).toMatch(
      /<div><p class="[^"]*\bmb-3\b[^"]*" data-testid="pagination-range">[^<]*<\/p><ul [^>]*data-testid="requests-list"/,
    );
    expect(markup).toMatch(/<\/ul><nav aria-label="ページ送り" class="[^"]*\bmt-4\b[^"]*">/);
  });

  it("marks the current sent page and omits page only for the first link", () => {
    const markup = render({ total: 45, page: 2, tab: "sent" });
    expect(pageLink(markup, "2")).toContain('aria-current="page"');
    expect(pageLink(markup, "3")).toContain('href="/evaluation-requests?tab=sent&amp;page=3"');
    expect(pageLink(markup, "1")).toContain('href="/evaluation-requests?tab=sent"');
    expect(pageLink(markup, "4")).toBeUndefined();
  });

  it("omits tab and notice parameters from received links", () => {
    // The URL carries both notices: a pager that copied the search would carry them on.
    const markup = renderListWith(
      entry,
      "Asia/Tokyo",
      { total: 45, page: 2, requested: true, canceled: true },
      "?page=2&requested=1&canceled=1",
    );
    expect(markup).toContain('data-testid="request-created-notice"');
    expect(pageLink(markup, "3")).toContain('href="/evaluation-requests?page=3"');
    expect(pageLink(markup, "1")).toContain('href="/evaluation-requests"');
    const pager = markup.slice(markup.indexOf('aria-label="ページ送り"'));
    expect(pager).not.toContain("requested=");
    expect(pager).not.toContain("canceled=");
  });

  it("shows only the range for a single page", () => {
    const markup = render({ total: 2 });
    expect(markup).toContain("2件中1〜1件");
    expect(markup).not.toContain('aria-label="ページ送り"');
  });

  it("shows only the empty state for zero or newly depleted pages", () => {
    for (const total of [0, 21]) {
      const markup = render({ entries: [], total, page: total === 0 ? 1 : 2 });
      expect(markup).toContain('data-testid="requests-empty"');
      expect(markup).not.toContain('data-testid="pagination-range"');
      expect(markup).not.toContain('aria-label="ページ送り"');
    }
  });
});

describe("list container for in-page navigation", () => {
  /** The opening tag around a testid, whatever order its attributes come in. */
  const tagOf = (markup: string, testId: string): string => {
    const at = markup.indexOf(`data-testid="${testId}"`);
    return at < 0 ? "" : markup.slice(markup.lastIndexOf("<", at), markup.indexOf(">", at) + 1);
  };

  it("starts with an idle non-positioned container, no pending indicator and active links without busy attributes", () => {
    const markup = renderListWith(entry, "Asia/Tokyo", { total: 45, page: 2, tab: "sent" });
    expect(tagOf(markup, "requests-lens")).toContain('aria-busy="false"');
    expect(tagOf(markup, "requests-lens")).not.toMatch(/\brelative\b/);
    expect(markup.match(/data-testid="requests-lens"/g)).toHaveLength(1);
    expect(markup).not.toContain('data-testid="tab-pending"');
    // The lens sits below the pills and holds range line, list and pager.
    const railAt = markup.indexOf('data-testid="request-tabs"');
    const lensAt = markup.indexOf('data-testid="requests-lens"');
    expect(lensAt).toBeGreaterThan(railAt);
    expect(markup.indexOf('data-testid="pagination-range"')).toBeGreaterThan(lensAt);
    expect(markup.indexOf('data-testid="requests-list"')).toBeGreaterThan(lensAt);
    expect(markup.indexOf('aria-label="ページ送り"')).toBeGreaterThan(lensAt);
    for (const tab of ["received", "sent"]) {
      expect(tagOf(markup, `tab-${tab}`)).not.toContain("aria-busy");
      expect(tagOf(markup, `tab-${tab}`)).not.toContain("disabled");
    }
    // The pressed pill's tint and `aria-current` still read from the lens the URL names.
    expect(tagOf(markup, "tab-sent")).toContain('aria-current="page"');
    expect(tagOf(markup, "tab-received")).not.toContain("aria-current");
    for (const link of markup
      .slice(markup.indexOf('aria-label="ページ送り"'))
      .match(/<a [^>]*>/g) ?? []) {
      expect(link).not.toContain("aria-busy");
      expect(link).not.toContain("disabled");
    }
  });

  it("wraps the empty state in the same container", () => {
    const markup = renderListWith(entry, "Asia/Tokyo", { entries: [], total: 0 });
    expect(tagOf(markup, "requests-lens")).toContain('aria-busy="false"');
    const lensAt = markup.indexOf('data-testid="requests-lens"');
    expect(markup.indexOf('data-testid="requests-empty"')).toBeGreaterThan(lensAt);
    expect(markup).not.toContain('data-testid="tab-pending"');
  });
});
