import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type CandidateReport, SUPPORTED_LOCALES } from "@matchwire/schema";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { parseFragment } from "parse5";
import { createRoutesStub } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { CANDIDATE_HOME_HREF } from "../lib/candidate-home";
import { anchorHrefByTestId } from "../testing/anchor-href";
import {
  attr,
  byTestId,
  childElements,
  classes,
  elements,
  parentOfTestId,
} from "../testing/markup-tree";
import { classesByTestId, STANDALONE_LINK_BOX } from "../testing/tag-classes";
import type { ReportPageData } from "../report.server";
import { resolveReportWindow } from "../report.server";
import type { Route } from "./+types/reports";
import ReportsPage from "./reports";

/**
 * The fragment table of the build under test: empty, as the file is in a
 * build without a module, or holding a fake fragment at the market section's
 * point, as a build pointed at a module answers it.
 */
const table = vi.hoisted(() => ({ components: {} as Record<string, unknown> }));
vi.mock("../edition-web-fragment-table", () => ({
  get editionWebFragmentComponents() {
    return table.components;
  },
}));

/** The props the fake fragment was handed, one entry per render. */
const handed: object[] = [];

/** A fake fragment at the market section's point: records what the page handed it and stands as a paragraph. */
function MarketAsideFragment(props: object) {
  handed.push(props);
  return <p data-testid="test-ee-fragment" />;
}

/** The table of a build made without a module: the file as it is. */
async function communityTable(): Promise<void> {
  const actual = await vi.importActual<typeof import("../edition-web-fragment-table")>(
    "../edition-web-fragment-table",
  );
  table.components = actual.editionWebFragmentComponents;
}

/** The table of a build whose module put the fake fragment at the market section's point. */
function fakeTable(): void {
  table.components = { "reports.market-aside": MarketAsideFragment };
}

/**
 * The candidate report covers three display states, renders its window label
 * once, and excludes misleading vocabulary from every locale.
 */

/**
 * The outer HTML of each direct child of the first element whose open tag
 * carries `marker`. React's static markup closes every void element with
 * `/>`, so a depth walk over the tags is exact.
 */
function directChildrenOf(markup: string, marker: string): string[] {
  const open = markup.indexOf(marker);
  if (open < 0) throw new Error(`no element carries ${marker}`);
  const from = markup.indexOf(">", open) + 1;
  const children: string[] = [];
  let depth = 0;
  let childStart = from;
  for (const tag of markup.slice(from).matchAll(/<(\/?)[a-zA-Z][^>]*?(\/?)>/g)) {
    const at = from + tag.index;
    if (tag[1] === "/") {
      if (depth === 0) break;
      depth -= 1;
      if (depth === 0) children.push(markup.slice(childStart, at + tag[0].length));
    } else {
      if (depth === 0) childStart = at;
      if (tag[2] === "/") {
        if (depth === 0) children.push(tag[0]);
      } else depth += 1;
    }
  }
  return children;
}

const NOW = new Date("2026-07-14T12:00:00Z");
const WINDOW_START = new Date("2026-06-15T00:00:00Z");

function baseReport(overrides: Partial<CandidateReport> = {}): CandidateReport {
  return {
    window: "m1",
    windowStart: WINDOW_START,
    generatedAt: NOW,
    events: {
      items: [
        {
          kind: "candidacy_transition",
          occurredAt: new Date("2026-07-01T09:00:00Z"),
          jobId: "11111111-1111-4111-8111-111111111111",
          candidacyId: "22222222-2222-4222-8222-222222222222",
          toState: "applied",
        },
      ],
      totalCount: 1,
    },
    highlight: {
      jobId: "11111111-1111-4111-8111-111111111111",
      candidacyId: "22222222-2222-4222-8222-222222222222",
      stage: "applied",
      entries: [{ stage: "applied", occurredAt: new Date("2026-07-01T09:00:00Z") }],
    },
    status: "normal",
    quietBreakdown: null,
    ...overrides,
  };
}

function baseData(overrides: Partial<ReportPageData> = {}): ReportPageData & { metaTitle: string } {
  return {
    metaTitle: "Reports",
    hasProfileMaterial: false,
    window: "m1",
    timeZone: "UTC",
    market: {
      count: {
        total: 12,
        byCurrency: [{ currency: "JPY", count: 9, applied: "matched", bandSatisfied: 4 }],
        newLast7Days: 3,
      },
      salaryMinByCurrency: { JPY: 8_000_000 },
      loweredCurrencies: [],
    },
    report: baseReport(),
    jobTitles: { "11111111-1111-4111-8111-111111111111": "Founding Engineer" },
    ...overrides,
  };
}

function renderReports(overrides: Partial<ReportPageData> = {}): string {
  const loaderData = baseData(overrides);
  const Stub = createRoutesStub([
    {
      path: "/reports",
      Component: () => <ReportsPage {...({ loaderData } as unknown as Route.ComponentProps)} />,
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/reports"]} />
    </I18nextProvider>,
  );
}

describe("resolveReportWindow", () => {
  it("allowlists m1/m3/m6 and falls back to m1", () => {
    expect(resolveReportWindow("m3")).toBe("m3");
    expect(resolveReportWindow("m6")).toBe("m6");
    expect(resolveReportWindow("weekly")).toBe("m1");
    expect(resolveReportWindow(null)).toBe("m1");
  });
});

function expectMarketFootnote(markup: string) {
  expect(markup).toContain("件数は希望条件で絞った集計です。");
  expect(markup).not.toContain("スナップショット");
  expect(markup).not.toContain("職種・勤務地");
}

describe("/reports dashboard", () => {
  it("shows current market totals, band and seven-day tiles without a fixed-window note", () => {
    const markup = renderReports();
    expect(markup).toContain("市場の様子 — いま");
    // The footnote stays on /reports (ADR-0241 decision 6); the /search rail
    // note is its own one sentence now. The "as of today" half lives in the
    // heading and the frame's arms are not named.
    expectMarketFootnote(markup);
    expect(markup).toContain('data-testid="reports-market-total"');
    expect(markup).toContain(">12<");
    expect(markup).toContain("+3");
    expect(markup).not.toContain("下の期間選択とは独立");
    // The matched currency receives its own salary-band tile and fit note.
    expect(markup).toContain("希望年収帯の求人(JPY建て)");
    expect(markup).toMatch(/data-testid="reports-market-band-JPY"[^>]*>4</);
    expect(markup).toContain("で照合");
  });

  it("shows currency breakdown only for multiple currencies and omits no-row band tiles", () => {
    // Single currency: the sub is the total's restatement — hidden.
    const single = renderReports();
    expect(single).not.toContain("JPY 9件");
    // Multiple currencies: the sub returns; no_row USD carries no band tile.
    const multi = renderReports({
      market: {
        count: {
          total: 12,
          byCurrency: [
            { currency: "JPY", count: 9, applied: "matched", bandSatisfied: 4 },
            { currency: "USD", count: 3, applied: "no_row", bandSatisfied: 0 },
          ],
          newLast7Days: 3,
        },
        salaryMinByCurrency: { JPY: 8_000_000 },
        loweredCurrencies: [],
      },
    });
    expect(multi).toContain("JPY 9件");
    expect(multi).toContain("USD 3件(年収条件なし)");
    expect(multi).toContain('data-testid="reports-market-band-JPY"');
    expect(multi).not.toContain('data-testid="reports-market-band-USD"');
  });

  it("names no amount in the currency line for a currency that a private condition lowers", () => {
    const markup = renderReports({
      market: {
        count: {
          total: 12,
          byCurrency: [
            { currency: "JPY", count: 9, applied: "matched", bandSatisfied: 4 },
            { currency: "USD", count: 3, applied: "matched", bandSatisfied: 2 },
          ],
          newLast7Days: 3,
        },
        salaryMinByCurrency: { JPY: 8_000_000, USD: 90_000 },
        loweredCurrencies: ["JPY"],
      },
    });
    expect(markup).toMatch(/JPY 9件(?!\()/);
    expect(markup).toMatch(/USD 3件\([^)]*90,000[^)]*照合/);
    // The band tile still names the registered amount, which bounds its count.
    expect(markup).toContain("8,000,000");
  });

  it("speaks the window label in exactly one place, the picker", () => {
    const markup = renderReports();
    expect(markup.split("直近1ヶ月").length - 1).toBe(1);
    expect(markup.split("直近3ヶ月").length - 1).toBe(1);
    // The current window carries aria-current.
    expect(markup).toMatch(/aria-current="page"[^>]*data-testid="reports-window-m1"/);
  });

  it("all three period segments carry coarse-hit-target directly and center their labels vertically (D-277)", () => {
    const markup = renderReports();
    for (const window of ["m1", "m3", "m6"]) {
      expect(classesByTestId(markup, `reports-window-${window}`)).toEqual(
        expect.arrayContaining(["coarse-hit-target", "inline-flex", "items-center"]),
      );
    }
  });

  it("formats event dates in the saved zone, not the SSR device fallback", () => {
    // 2026-07-01T03:00Z is still 6/30 in Los Angeles; the UTC fallback would say 7/1.
    const report = baseReport({
      events: {
        items: [
          {
            kind: "candidacy_transition",
            occurredAt: new Date("2026-07-01T03:00:00Z"),
            jobId: "11111111-1111-4111-8111-111111111111",
            candidacyId: "22222222-2222-4222-8222-222222222222",
            toState: "applied",
          },
        ],
        totalCount: 1,
      },
      highlight: null,
    });
    const eventsOf = (markup: string) =>
      markup.match(/<ul[^>]*data-testid="reports-events"[^>]*>.*?<\/ul>/s)?.[0] ?? "";
    const saved = eventsOf(renderReports({ report, timeZone: "America/Los_Angeles" }));
    expect(saved).toContain("6/30");
    expect(saved).not.toContain("7/1");
    expect(eventsOf(renderReports({ report, timeZone: "UTC" }))).toContain("7/1");
  });

  it("renders quiet state without the events block while retaining market data", () => {
    // Quiet carries zero in-window events and no highlight.
    const markup = renderReports({
      report: baseReport({
        status: "quiet",
        events: { items: [], totalCount: 0 },
        highlight: null,
      }),
    });
    expect(markup).toContain('data-testid="reports-quiet"');
    // The quiet face's way home reads the candidate home constant (ADR-0240).
    expect(anchorHrefByTestId(markup, "reports-quiet-home-link")).toBe(CANDIDATE_HOME_HREF);
    expect(markup).toContain("この期間、新しく検討に入った件はありませんでした");
    expect(markup).toContain('data-testid="reports-market"');
    expect(markup).not.toContain('data-testid="reports-events"');
  });

  it("a decline-only normal period shows the decline and job link on a full-width event card without quiet styling", () => {
    const markup = renderReports({
      report: baseReport({
        status: "normal",
        highlight: null,
        events: {
          items: [
            {
              kind: "candidacy_transition",
              occurredAt: new Date("2026-06-28T09:00:00Z"),
              jobId: "11111111-1111-4111-8111-111111111111",
              candidacyId: "22222222-2222-4222-8222-222222222222",
              toState: "declined",
            },
          ],
          totalCount: 1,
        },
      }),
    });
    const events = markup.match(/<ul[^>]*data-testid="reports-events"[^>]*>.*?<\/ul>/s)?.[0] ?? "";
    expect(events).toContain("見送り");
    expect(events).toContain('href="/engagements/11111111-1111-4111-8111-111111111111"');
    expect(events).toContain("Founding Engineer");
    expect(markup).not.toContain('data-testid="reports-highlight"');
    expect(markup).not.toContain('data-testid="reports-quiet"');
    // No highlight → no rail reserved: the events card is full-width.
    expect(markup).not.toContain("grid-cols-events");
  });

  it("renders paused state with an intent-settings link and hides market and movement", () => {
    const markup = renderReports({ report: baseReport({ status: "paused" }) });
    expect(markup).toContain('data-testid="reports-paused"');
    expect(markup).toContain("レポートは休止中です");
    expect(markup).toContain('data-testid="reports-paused-settings"');
    expect(markup).not.toContain('data-testid="reports-market"');
    expect(markup).not.toContain('data-testid="reports-move"');
  });

  it("caps events with an overflow count and links the highlight to engagement history", () => {
    const markup = renderReports({
      report: baseReport({
        events: {
          items: [
            {
              kind: "mutual",
              occurredAt: new Date("2026-07-02T09:00:00Z"),
              jobId: "11111111-1111-4111-8111-111111111111",
              candidacyId: null,
              toState: null,
            },
          ],
          totalCount: 6,
        },
      }),
    });
    expect(markup).toContain('data-testid="reports-events-more"');
    expect(markup).toContain("ほか5件");
    expect(markup).toContain("両想いが成立しました");
    // Link directly to the ledger rather than through a redirect route.
    expect(markup).toContain('href="/engagements/11111111-1111-4111-8111-111111111111"');
  });

  it("normal and quiet reports omit only the requests section", () => {
    const normal = renderReports();
    const quiet = renderReports({
      report: baseReport({
        status: "quiet",
        events: { items: [], totalCount: 0 },
        highlight: null,
        quietBreakdown: { active: 0 },
      }),
    });
    for (const markup of [normal, quiet]) {
      expect(markup).not.toContain("reports-ask");
      expect(markup).not.toContain("自分への依頼");
      expect(markup).toContain('data-testid="reports-market"');
      expect(markup).toContain('data-testid="reports-move"');
      // Nor under another heading or id. Goes in the pull request that supersedes D-092.
      const page = elements(parseFragment(markup)).find(({ tagName }) => tagName === "main");
      expect(
        childElements(childElements(page)[0]).map(
          (child) => attr(child, "data-testid") ?? child.tagName,
        ),
        "the requests section of the report page is retired (D-092)",
      ).toEqual(["header", "reports-market", "reports-move"]);
    }
    expect(normal).toContain('data-testid="reports-events"');
    expect(normal).toContain('data-testid="reports-highlight"');
  });

  it("the route is read-only: it exports no action, so a POST is React Router's 405", async () => {
    const module = await import("./reports");
    expect("action" in module).toBe(false);
    expect("loader" in module).toBe(true);
  });
});

function expectEventsBlockChildren(children: string[]) {
  const block = directChildrenOf(children[1] ?? "", "<div");
  expect(block).toHaveLength(2);
  expect(block[0]).toContain('data-testid="reports-events"');
  expect(block[1]).toContain('data-testid="reports-highlight"');
  const alone = directChildrenOf(
    renderReports({ report: baseReport({ highlight: null }) }),
    'data-testid="reports-move"',
  );
  expect(directChildrenOf(alone[1] ?? "", "<div")).toHaveLength(1);
}

describe("report layout and event group", () => {
  it("uses the candidate-wide canvas", () => {
    const markup = renderReports();
    expect(markup).toContain("max-w-shell");
    expect(markup).not.toContain("max-w-7xl");
    expect(markup).not.toContain("max-w-5xl");
  });

  it("personal activity shows only the heading row and events", () => {
    const markup = renderReports();
    for (const kept of ["reports-window-picker", "reports-events", "reports-highlight"]) {
      expect(markup).toContain(`data-testid="${kept}"`);
    }
    // The section's direct children: the heading row and the events block.
    const children = directChildrenOf(markup, 'data-testid="reports-move"');
    expect(children).toHaveLength(2);
    expect(children[0]).toContain("<h2");
    expect(children[0]).toContain("自分の動き");
    expect(children[0]).toContain('data-testid="reports-window-picker"');
    expect(children[1]).toContain('data-testid="reports-events"');
    // One level down: the events card and the one case of the period — nothing else.
    expectEventsBlockChildren(children);
  });

  it("events fill the width without an empty right rail when no highlight exists", () => {
    // With a highlight, the shared events token reserves the rail.
    expect(renderReports()).toMatch(/class="[^"]*min-\[901px\]:grid-cols-events[^"]*"/);
    const markup = renderReports({ report: baseReport({ highlight: null }) });
    expect(markup).not.toContain("grid-cols-events");
    expect(markup).not.toContain('data-testid="reports-highlight"');
  });

  it("the period switcher uses its heading row as container and tightens link padding only when narrow", () => {
    const root = parseFragment(renderReports());
    const [row] = childElements(byTestId(root, "reports-move"));
    expect(classes(row)).toContain("@container");
    const picker = elements(row).find((el) => attr(el, "data-testid") === "reports-window-picker");
    expect(classes(picker)).toContain("max-w-full");
    const links = childElements(picker);
    expect(links.map((link) => attr(link, "data-testid"))).toEqual([
      "reports-window-m1",
      "reports-window-m3",
      "reports-window-m6",
    ]);
    for (const link of links) {
      expect(classes(link)).toEqual(
        expect.arrayContaining(["coarse-hit-target", "px-3.5", "@max-xs:px-2.5"]),
      );
    }
  });

  it("wide event cards split into two columns based on card width", () => {
    const markup = renderReports();
    // The card is the query container, so the list splits by the card's own width.
    expect(classes(parentOfTestId(parseFragment(markup), "reports-events"))).toContain(
      "@container",
    );
    expect(markup).toMatch(/class="[^"]*@2xl:columns-2[^"]*"[^>]*data-testid="reports-events"/);
    expect(markup).toMatch(/class="[^"]*@2xl:gap-x-7[^"]*"[^>]*data-testid="reports-events"/);
    // Each event stays whole across the column break.
    expect(markup).toContain("break-inside-avoid");
  });
});

describe("highlights and quiet activity breakdown", () => {
  const HIGHLIGHT_JOB = "11111111-1111-4111-8111-111111111111";

  it("the highlight card carries no connector line and keeps its timeline link", () => {
    const markup = renderReports();
    expect(markup).toContain('data-testid="reports-highlight"');
    expect(markup).not.toContain("reports-highlight-connector");
    expect(markup).toContain('data-testid="reports-highlight-link"');
  });

  it("the highlight timeline includes the pair's decline transition", () => {
    const markup = renderReports({
      report: baseReport({
        events: {
          items: [
            {
              kind: "candidacy_transition",
              occurredAt: new Date("2026-07-06T09:00:00Z"),
              jobId: HIGHLIGHT_JOB,
              candidacyId: "22222222-2222-4222-8222-222222222222",
              toState: "declined",
            },
          ],
          totalCount: 1,
        },
      }),
    });
    const highlightAside = markup.split('data-testid="reports-highlight"')[1] ?? "";
    expect(highlightAside).toContain("見送り");
  });

  it("quiet state shows the ongoing count only when active work exists", () => {
    const withBreakdown = renderReports({
      hasProfileMaterial: true,
      report: baseReport({
        status: "quiet",
        quietBreakdown: { active: 3 },
      }),
    });
    expect(withBreakdown).toContain("進行中は3件です。");
    const without = renderReports({
      hasProfileMaterial: true,
      report: baseReport({
        status: "quiet",
        quietBreakdown: { active: 0 },
      }),
    });
    expect(without).not.toContain("進行中は0件");
    expect(without).toContain("進行中のやり取りはホームで確認できます。");
  });

  it("quiet state with no assessable profile information names the next step", () => {
    const markup = renderReports({
      report: baseReport({
        status: "quiet",
        quietBreakdown: { active: 3 },
      }),
    });
    expect(markup).toContain("マッチングには職歴または学歴が1件以上必要です。");
    // The material note outranks the ongoing-count breakdown.
    expect(markup).not.toContain("進行中は3件");
  });
});

/** The route data with what a module's `load` answered for the point — JSON the page does not read. */
function withAside(overrides: Partial<ReportPageData> = {}, aside: unknown = { marker: "x" }) {
  return { ...overrides, "reports.market-aside": aside } as Partial<ReportPageData>;
}

describe("/reports market extension at reports.market-aside", () => {
  it("without a key both community and mock EE show only market tiles and a note", async () => {
    for (const build of [communityTable, fakeTable]) {
      await build();
      handed.length = 0;
      const markup = renderReports();
      expect(markup).toContain('data-testid="reports-market"');
      expect(markup).toContain('data-testid="reports-market-total"');
      expectMarketFootnote(markup);
      expect(markup).not.toContain("test-ee-fragment");
      expect(markup).not.toContain("reports-market-rate");
      expect(handed).toEqual([]);
    }
  });

  it("community renders no extension even with a key", async () => {
    await communityTable();
    const markup = renderReports(withAside());
    expect(markup).toContain('data-testid="reports-market"');
    expect(markup).not.toContain("test-ee-fragment");
    expect(markup).not.toContain("reports-market-rate");
  });

  it("a registered extension follows the market figures and note and receives data and timeZone", async () => {
    fakeTable();
    handed.length = 0;
    const markup = renderReports(withAside({ timeZone: "Asia/Tokyo" }));
    const section = markup.indexOf('data-testid="reports-market"');
    const total = markup.indexOf('data-testid="reports-market-total"');
    const fragment = markup.indexOf('data-testid="test-ee-fragment"');
    const sectionEnd = markup.indexOf("</section>", section);
    expect(section).toBeGreaterThanOrEqual(0);
    expect(total).toBeGreaterThan(section);
    expect(fragment).toBeGreaterThan(total);
    expect(fragment).toBeLessThan(sectionEnd);
    // The fragment is the section's own child, right after the tiles and their
    // footnote: nothing of the page's wraps it or stands between their close and it.
    const lead = "</div><p ";
    expect(markup.slice(fragment - lead.length, fragment)).toBe(lead);
    expect(directChildrenOf(markup, 'data-testid="reports-market"')).toHaveLength(3);
    expect(handed).toHaveLength(1);
    const props = handed[0] as Record<string, unknown>;
    expect(Object.keys(props).sort()).toEqual(["data", "timeZone"]);
    expect(props.data).toEqual({ marker: "x" });
    expect(props.timeZone).toBe("Asia/Tokyo");
  });

  it("a null market still shows the heading and extension with a key and hides the section without one", async () => {
    fakeTable();
    handed.length = 0;
    const withFragment = renderReports(withAside({ market: null }));
    expect(withFragment).toContain('data-testid="reports-market"');
    expect(withFragment).toContain("市場の様子 — いま");
    expect(withFragment).not.toContain('data-testid="reports-market-total"');
    expect(withFragment).toContain('data-testid="test-ee-fragment"');
    expect(directChildrenOf(withFragment, 'data-testid="reports-market"')).toHaveLength(2);
    expect(handed).toHaveLength(1);
    handed.length = 0;
    const without = renderReports({ market: null });
    expect(without).not.toContain('data-testid="reports-market"');
    expect(without).not.toContain("市場の様子 — いま");
    expect(without).not.toContain("test-ee-fragment");
    expect(handed).toEqual([]);
  });

  it("paused reports show only recovery guidance even with an extension key", () => {
    fakeTable();
    handed.length = 0;
    const markup = renderReports(withAside({ report: baseReport({ status: "paused" }) }));
    expect(markup).toContain('data-testid="reports-paused"');
    expect(markup).not.toContain('data-testid="reports-market"');
    expect(markup).not.toContain("test-ee-fragment");
    expect(handed).toEqual([]);
  });
});

describe("prohibited terms in the reports catalog", () => {
  it("market.footnote is one sentence in every locale and names no frame arm", () => {
    const localesDir = join(dirname(fileURLToPath(import.meta.url)), "..", "locales");
    for (const locale of SUPPORTED_LOCALES) {
      const catalog = JSON.parse(readFileSync(join(localesDir, locale, "reports.json"), "utf8"));
      const footnote: string = catalog.market.footnote;
      // One terminal full stop: the "as of today" sentence is gone.
      expect(footnote.match(/[。.]/gu), `${locale} sentence count`).toHaveLength(1);
      expect(footnote).not.toMatch(/職種|role|职位|職位|スナップショット|snapshot|快照/u);
    }
  });

  it("avoids week numbers, cumulative totals, all-time labels, opening terminology and conversions in every locale", () => {
    const localesDir = join(dirname(fileURLToPath(import.meta.url)), "..", "locales");
    for (const locale of SUPPORTED_LOCALES) {
      const catalog = readFileSync(join(localesDir, locale, "reports.json"), "utf8");
      expect(catalog, `${locale}/reports.json`).not.toMatch(/第\d+週|累計|全期間|開通|換算/u);
    }
  });

  it("request copy never turns into unsolicited completion-rate or score advice", () => {
    // A suggestion asks for a missing fact. It never tells the person to raise
    // a completion rate or a score.
    const localesDir = join(dirname(fileURLToPath(import.meta.url)), "..", "locales");
    for (const locale of SUPPORTED_LOCALES) {
      for (const ns of ["reports.json", "home.json", "decisions.json"]) {
        const catalog = readFileSync(join(localesDir, locale, ns), "utf8");
        expect(catalog, `${locale}/${ns}`).not.toMatch(
          /率を上げ|完成度|充実度を上げ|スコア|completion rate|score|profile strength/iu,
        );
      }
    }
  });
});

describe("standalone report link targets (D-212)", () => {
  it("history, home and pause settings links use 44px targets", () => {
    const normal = renderReports();
    const quiet = renderReports({
      report: baseReport({
        status: "quiet",
        events: { items: [], totalCount: 0 },
        highlight: null,
      }),
    });
    const paused = renderReports({ report: baseReport({ status: "paused" }) });
    for (const [markup, testId] of [
      [normal, "reports-highlight-link"],
      [quiet, "reports-quiet-home-link"],
      [paused, "reports-paused-settings"],
    ] as const) {
      expect(classesByTestId(markup, testId), testId).toEqual(
        expect.arrayContaining([...STANDALONE_LINK_BOX]),
      );
    }
  });

  it("job links in event rows use the same target size", () => {
    const markup = renderReports({
      report: baseReport({
        status: "normal",
        highlight: null,
        events: {
          items: [
            {
              kind: "candidacy_transition",
              occurredAt: new Date("2026-06-28T09:00:00Z"),
              jobId: "11111111-1111-4111-8111-111111111111",
              candidacyId: "22222222-2222-4222-8222-222222222222",
              toState: "declined",
            },
          ],
          totalCount: 1,
        },
      }),
    });
    const events = markup.match(/<ul[^>]*data-testid="reports-events"[^>]*>.*?<\/ul>/s)?.[0] ?? "";
    const links = events.match(/<a [^>]*>/g) ?? [];
    expect(links).toHaveLength(1);
    for (const cls of STANDALONE_LINK_BOX)
      expect(links[0], cls).toMatch(new RegExp(`class="[^"]*\\b${cls}\\b`));
  });
});
