import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  EmployerAsks,
  EmployerFlow,
  EmployerFlowStage,
  EmployerMarketSnapshot,
  EmployerReportEvents,
  EmployerTrend,
} from "@matchwire/schema";
import { SUPPORTED_LOCALES } from "@matchwire/schema";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { parseFragment } from "parse5";
import { createRoutesStub } from "react-router";
import { describe, expect, it, vi } from "vitest";
import type { EmployerReportPageData } from "../employer-report.server";
import { resolveJobSelection, resolveReportWindow } from "../employer-report.server";
import type { SupportedLocale } from "../i18n/config";
import { localeTestInstance } from "../i18n/test-instance";
import {
  attr,
  byTestId,
  childElements,
  classes,
  elements,
  parentOfTestId,
  texts,
} from "../testing/markup-tree";
import type { Route } from "./+types/report";
import ReportPage from "./report";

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
  table.components = { "report.market-aside": MarketAsideFragment };
}

/**
 * The employer report keeps one stable section structure while job filters
 * change only the data shown. It renders the window label once, hides
 * unmeasurable stages, and excludes misleading aggregate vocabulary from the
 * route, read seam, and catalogs.
 */

const NOW = new Date("2026-07-14T12:00:00Z");
const WINDOW_START = new Date("2026-06-15T00:00:00Z");
const JOB_A = "11111111-1111-4111-8111-111111111111";
const JOB_B = "33333333-3333-4333-8333-333333333333";

function stage(
  name: EmployerFlowStage["stage"],
  count: number | null,
  rate: number | null = null,
): EmployerFlowStage {
  return {
    stage: name,
    measurable: count !== null,
    count,
    rateFromPrevious: rate,
  };
}

function hasRateFromInterested(interested: number, replied: number) {
  return interested > 0 && replied <= interested;
}

function hasRateFromReplied(replied: number, applied: number) {
  return replied > 0 && applied <= replied;
}

function hasRateFromApplied(applied: number, interviewing: number) {
  return applied > 0 && interviewing <= applied;
}

function hasRateFromInterviewing(interviewing: number, offered: number) {
  return interviewing > 0 && offered <= interviewing;
}

function stages(counts: [number, number, number, number, number]): EmployerFlowStage[] {
  const [interested, replied, applied, interviewing, offered] = counts;
  return [
    stage("considered", null),
    stage("interested", interested),
    stage("replied", replied, hasRateFromInterested(interested, replied) ? 56 : null),
    stage("applied", applied, hasRateFromReplied(replied, applied) ? 80 : null),
    stage("interviewing", interviewing, hasRateFromApplied(applied, interviewing) ? 50 : null),
    stage("offered", offered, hasRateFromInterviewing(interviewing, offered) ? 0 : null),
  ];
}

function flowFor(jobIds: string[]): EmployerFlow {
  return {
    window: "m1",
    windowStart: WINDOW_START,
    generatedAt: NOW,
    jobs: jobIds.map((jobId) => ({
      jobId,
      cohortSize: 9,
      stages: stages([9, 5, 4, 2, 0]),
    })),
    total: {
      cohortSize: 9 * jobIds.length,
      stages: stages([9 * jobIds.length, 5, 4, 2, 0]),
    },
  };
}

function marketFor(jobIds: string[]): EmployerMarketSnapshot {
  return {
    jobs: jobIds.map((jobId) => ({
      jobId,
      fit: 34,
      new7d: 5,
      bands: { below: 9, within: 14, above: 11 },
    })),
    union: jobIds.length >= 2 ? { fit: 60, new7d: 7 } : null,
  };
}

const QUIET_TREND: EmployerTrend = { granularity: "week", measurable: false, points: [] };
const MATCHED_TREND: EmployerTrend = {
  granularity: "week",
  measurable: true,
  points: [
    { start: new Date("2026-06-29T00:00:00Z"), count: 4 },
    { start: new Date("2026-07-06T00:00:00Z"), count: 0 },
    { start: new Date("2026-07-13T00:00:00Z"), count: 1 },
  ],
};

/** The page after the first match: the stage of the selection and of each job has a count, and so has the trend. */
function matchedData(selected: string[]) {
  const data = baseData(selected);
  const flow = flowFor(selected);
  const matched = (list: EmployerFlowStage[], count: number) => [
    stage("considered", count),
    ...list.slice(1),
  ];
  return {
    ...data,
    flow: {
      ...flow,
      jobs: flow.jobs.map((job) => ({ ...job, stages: matched(job.stages, 5) })),
      total: { ...flow.total, stages: matched(flow.total.stages, 5 * selected.length) },
    },
    trend: MATCHED_TREND,
  };
}

const EVENTS: EmployerReportEvents = {
  items: [
    {
      kind: "transition",
      occurredAt: new Date("2026-07-06T00:00:00Z"),
      jobId: JOB_A,
      candidateName: "Mio Udo",
      deciderName: "Makoto Yuki",
      toState: "screening_passed",
      bad: false,
    },
    {
      kind: "transition",
      occurredAt: new Date("2026-06-30T00:00:00Z"),
      jobId: JOB_A,
      candidateName: null,
      deciderName: null,
      toState: "declined",
      bad: true,
    },
    {
      kind: "interested",
      occurredAt: new Date("2026-06-18T00:00:00Z"),
      jobId: JOB_A,
      candidateName: "Ibuki Tsukimori",
      deciderName: null,
      toState: null,
      bad: false,
    },
  ],
  totalCount: 15,
};

function baseData(jobIds: string[] = [JOB_A]): EmployerReportPageData & { metaTitle: string } {
  return {
    metaTitle: "Report",
    window: "m1",
    timeZone: "UTC",
    options: [
      { jobId: JOB_A, title: "Site Reliability Engineer" },
      { jobId: JOB_B, title: "Backend Engineer" },
    ],
    selectedJobIds: jobIds,
    market: marketFor(jobIds),
    flow: flowFor(jobIds),
    trend: QUIET_TREND,
    events: EVENTS,
    highlight: null,
    asks: { items: [] },
    dayOne: null,
  };
}

/** A declined pair used to verify that highlights include unfavorable facts. */
const HIGHLIGHT: NonNullable<EmployerReportPageData["highlight"]> = {
  jobId: JOB_A,
  candidateName: "Mei Muguruma",
  entries: [
    { stage: "interested", occurredAt: new Date("2026-06-18T00:00:00Z") },
    { stage: "replied", occurredAt: new Date("2026-06-20T00:00:00Z") },
    { stage: "applied", occurredAt: new Date("2026-06-28T00:00:00Z") },
  ],
  outcome: { toState: "declined", occurredAt: new Date("2026-07-02T00:00:00Z") },
};

const FACT_ASK: EmployerAsks = {
  items: [
    {
      rule: "tell_unwritten",
      kind: "fact",
      jobId: JOB_A,
      source: { type: "event", kind: "interested", occurredAt: new Date("2026-07-09T00:00:00Z") },
      input: { kind: "tell", jobId: JOB_A },
      refKey: "",
    },
    {
      rule: "interview_rate_slots",
      kind: "fact",
      jobId: JOB_A,
      source: { type: "flow", from: "applied", to: "interviewing", ratePct: 33 },
      input: { kind: "pipeline", jobId: JOB_A },
      refKey: "",
    },
  ],
};

const REWORK_ASK: EmployerAsks = {
  items: [
    {
      rule: "agent_draft",
      kind: "rework",
      jobId: JOB_A,
      source: { type: "event", kind: "replied", occurredAt: new Date("2026-07-08T00:00:00Z") },
      input: { kind: "thread", threadId: "22222222-2222-4222-8222-222222222222" },
      refKey: "draft:1",
    },
  ],
};

const DECLINE_ASK: EmployerAsks = {
  items: [
    {
      rule: "decline_pattern_tell",
      kind: "rework",
      jobId: JOB_A,
      source: {
        type: "records",
        aspect: "Can you join the on-call rotation?",
        answer: "Seems difficult",
        count: 3,
        from: new Date("2026-06-20T00:00:00Z"),
        to: new Date("2026-07-02T00:00:00Z"),
      },
      input: { kind: "tell", jobId: JOB_A },
      refKey: JSON.stringify(["Can you join the on-call rotation?", "Seems difficult"]),
    },
  ],
};

function renderReport(data = baseData(), locale: SupportedLocale = "ja"): string {
  const Stub = createRoutesStub([
    {
      path: "/report",
      Component: () => (
        <ReportPage {...({ loaderData: data } as unknown as Route.ComponentProps)} />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={localeTestInstance(locale)}>
      <Stub initialEntries={["/report"]} />
    </I18nextProvider>,
  );
}

describe("resolveReportWindow / resolveJobSelection", () => {
  it("allowlists m1/m3/m6 on ?w= and falls back to m1", () => {
    expect(resolveReportWindow("m3")).toBe("m3");
    expect(resolveReportWindow("all")).toBe("m1");
    expect(resolveReportWindow(null)).toBe("m1");
  });

  it("drops unknown ?job ids and falls back to ALL for empty or invalid input so zero-selection cannot exist", () => {
    const options = [JOB_A, JOB_B];
    expect(resolveJobSelection(JOB_A, options)).toEqual([JOB_A]);
    expect(resolveJobSelection(`${JOB_A},${JOB_B}`, options)).toEqual([JOB_A, JOB_B]);
    expect(resolveJobSelection(`${JOB_A},garbage`, options)).toEqual([JOB_A]);
    expect(resolveJobSelection("garbage", options)).toEqual(options);
    expect(resolveJobSelection("", options)).toEqual(options);
    expect(resolveJobSelection(null, options)).toEqual(options);
    expect(resolveJobSelection(`${JOB_A},${JOB_A}`, options)).toEqual([JOB_A]);
  });
});

describe("/report keeps sections across filters", () => {
  it("one selected job shows both sections without unique totals or per-job outcomes", () => {
    const markup = renderReport(baseData([JOB_A]));
    expect(markup).toContain('data-testid="report-market"');
    expect(markup).toContain('data-testid="report-move"');
    expect(markup).not.toContain('data-testid="report-market-union"');
    expect(markup).not.toContain('data-testid="report-byjob"');
    // A single-job caption needs no aggregate explanation.
    expect(markup).toContain("絞った集計です。");
    expect(markup).not.toContain("1人と数えます");
  });

  it("two selected jobs add only unique totals and per-job outcomes", () => {
    const markup = renderReport(baseData([JOB_A, JOB_B]));
    expect(markup).toContain('data-testid="report-market"');
    expect(markup).toContain('data-testid="report-move"');
    expect(markup).toContain('data-testid="report-market-union"');
    expect(markup).toContain("選んだ2求人の合計");
    expect(markup).toContain("1人と数えます");
    expect(markup).toContain('data-testid="report-byjob"');
    expect(markup).toContain("求人ごとの進み方");
    expect(markup).toContain("各段階から次の段階へ進んだ割合を示します。");
  });

  it("shows the window label only in the period picker", () => {
    const markup = renderReport();
    expect(markup.split("直近1ヶ月").length - 1).toBe(1);
    expect(markup.split("直近3ヶ月").length - 1).toBe(1);
    expect(markup.split('data-testid="report-window-range"').length - 1).toBe(1);
    expect(markup).toContain("(今日まで)");
  });

  it("reserves a right-aligned range with tabular digits to stabilize period tabs", () => {
    const markup = renderReport();
    const span = markup.match(/<span[^>]*data-testid="report-window-range"[^>]*>/)?.[0] ?? "";
    expect(span).toMatch(/[" ]inline-block[" ]/);
    expect(span).toMatch(/[" ]min-w-window-range-report[" ]/);
    expect(span).toMatch(/[" ]text-right[" ]/);
    expect(span).toMatch(/[" ]tabular-nums[" ]/);
  });

  it("formats report bucket dates in the saved zone, not the SSR device fallback", () => {
    const markup = renderReport({ ...baseData(), timeZone: "America/Los_Angeles" });
    expect(markup).toContain("6/14〜7/14");
    expect(markup).not.toContain("6/15〜7/14");
  });

  it("all three period segments and every job chip including links, spans and all jobs carry coarse-hit-target directly", () => {
    const markup = renderReport(baseData([JOB_A]));
    const tags =
      markup.match(/<(?:a|span)[^>]*data-testid="report-(?:window|job-chip)-[^"]*"[^>]*>/g) ?? [];
    const ids = tags.map((tag) => tag.match(/data-testid="([^"]*)"/)?.[1]);
    expect(ids).toEqual([
      `report-job-chip-${JOB_A}`,
      `report-job-chip-${JOB_B}`,
      "report-job-chip-all",
      "report-window-m1",
      "report-window-m3",
      "report-window-m6",
      "report-window-range",
    ]);
    for (const tag of tags) {
      if (tag.includes("report-window-range")) continue;
      expect(tag).toMatch(/class="[^"]*\bcoarse-hit-target\b/);
    }
  });

  it("the final selected chip has no link so selection cannot become empty", () => {
    const markup = renderReport(baseData([JOB_A]));
    // The selected single chip renders as a span (no href), the other as a link.
    expect(markup).toMatch(/<span[^>]*data-testid="report-job-chip-1{8}[^"]*"/);
    expect(markup).toMatch(/<a[^>]*data-testid="report-job-chip-3{8}[^"]*"/);
  });
});

describe("/report before consideration begins", () => {
  it("hides the considered stage and its notes, and says that no candidate is matched instead of drawing zeros", () => {
    const markup = renderReport();
    expect(markup).not.toContain(">検討<");
    expect(markup).toContain('data-testid="report-trend-quiet"');
    expect(markup).toContain("選んだ求人とマッチした候補者は、まだいません。");
    expect(markup).not.toContain("report-trend-rows");
    expect(markup).not.toContain("report-considered-note");
  });

  it("shows a dash when a stage has no meaningful rate", () => {
    const markup = renderReport(baseData([JOB_A]));
    expect(markup).toContain("前段から56%");
    const rates = [
      ...markup.matchAll(
        /data-testid="report-funnel-total-count-(\w+)"[^>]*>[^<]*<\/b><span[^>]*>([^<]*)<\/span>/g,
      ),
    ].map(([, stage, rate]) => [stage, rate]);
    expect(rates).toContainEqual(["interested", "—"]);
  });
});

describe("/report after the first match", () => {
  it("counts the considered stage in the total and per job, with no rate and a note on what it counts", () => {
    const markup = renderReport(matchedData([JOB_A, JOB_B]));
    const counted = [
      ...markup.matchAll(
        /data-testid="report-funnel-([^"]+)-count-considered"[^>]*>([^<]*)<\/b><span[^>]*>([^<]*)<\/span>/g,
      ),
    ].map(([, scope, count, rate]) => [scope, count, rate]);
    expect(counted).toEqual([
      ["total", "10", "—"],
      [JOB_A, "5", "—"],
      [JOB_B, "5", "—"],
    ]);
    expect(markup).toContain(
      "「検討」は、この期間にmatchwireが初めて求人とマッチさせた候補者の数です。求人ごとに1人と数えます。",
    );
  });

  it("lists each period of the trend as text with its start and count, and ends the last one today", () => {
    const markup = renderReport(matchedData([JOB_A]));
    const rows = childElements(byTestId(parseFragment(markup), "report-trend-rows"));
    expect(rows.map((row) => texts(row))).toEqual([
      ["6/29", "4"],
      ["7/6", "0"],
      ["7/13から今日まで", "1"],
    ]);
    // A screen reader gets the start and the count; the bar repeats the count.
    for (const row of rows) {
      const hidden = elements(row).filter((element) => attr(element, "aria-hidden") === "true");
      expect(hidden.length).toBeGreaterThan(0);
      expect(hidden.flatMap((element) => texts(element))).toEqual([]);
    }
    const widths = [...markup.matchAll(/--report-bar-width:(\d+%)/g)].map(([, width]) => width);
    expect(widths.slice(-3)).toEqual(["100%", "0%", "25%"]);
    expect(markup).toContain("選んだ求人と初めてマッチした候補者の数です。");
    expect(markup).not.toContain("report-trend-quiet");
  });

  it.each([
    ["en", "Considered", "until today", "as of when you opened", "No candidate has been matched"],
    ["ja", "検討", "から今日まで", "ページを開いた時点", "マッチした候補者は、まだいません。"],
    ["zh-Hans", "考虑中", "至今天", "以打开页面时为准", "尚无匹配的候选人。"],
    ["zh-Hant", "已評估", "至今天", "以開啟頁面時為準", "尚無配對的候選人。"],
  ] as const)("draws the trend and its notes in %s", (locale, stageName, ending, note, noMatch) => {
    const drawn = parseFragment(renderReport(matchedData([JOB_A]), locale));
    expect(texts(byTestId(drawn, "report-considered-note")).join("")).toContain(stageName);
    const trend = byTestId(drawn, "report-trend");
    const [start] = texts(childElements(byTestId(drawn, "report-trend-rows")).at(-1));
    expect(start).toContain(ending);
    expect(texts(trend).join("")).not.toContain(noMatch);
    expect(texts(trend).join("")).toContain(note);
    const before = parseFragment(renderReport(baseData(), locale));
    expect(byTestId(before, "report-considered-note")).toBeUndefined();
    expect(texts(byTestId(before, "report-trend")).join("")).toContain(noMatch);
  });

  it("is not quiet when a match is all that happened", () => {
    const data = matchedData([JOB_A]);
    const idle = [stage("considered", 5), ...stages([0, 0, 0, 0, 0]).slice(1)];
    const markup = renderReport({
      ...data,
      flow: {
        ...flowFor([JOB_A]),
        jobs: [{ jobId: JOB_A, cohortSize: 0, stages: idle }],
        total: { cohortSize: 0, stages: idle },
      },
      events: { items: [], totalCount: 0 },
    });
    expect(markup).not.toContain('data-testid="report-quiet"');
    expect(markup).toContain('data-testid="report-trend-rows"');
  });
});

describe("/report events", () => {
  it("prints a confirmed interview with the candidate's name, and without one after an erasure", () => {
    const confirmed = (candidateName: string | null): EmployerReportEvents["items"][number] => ({
      kind: "interview_confirmed",
      occurredAt: new Date("2026-07-05T00:00:00Z"),
      jobId: JOB_A,
      candidateName,
      deciderName: null,
      toState: null,
      bad: false,
    });
    const markup = renderReport({
      ...baseData(),
      events: { items: [confirmed("Mio Udo"), confirmed(null)], totalCount: 2 },
    });
    expect(markup).toContain("Mio Udoさんとの面接日程を確定");
    expect(markup).toContain("退会した候補者との面接日程を確定");
    expect(markup).not.toContain("text-error-text");
  });

  it("names people on decisions, omits erased names and styles adverse events as errors", () => {
    const markup = renderReport();
    expect(markup).toContain("Makoto YukiさんがMio Udoさんを「書類通過」に");
    expect(markup).toContain("退会した候補者");
    expect(markup).toContain("text-error-text");
    expect(markup).toContain("ほか12件。個々の経緯は各求人のページにあります。");
  });

  it("uses two columns based on wide card width and a shared token for the highlight rail", () => {
    const markup = renderReport({ ...baseData([JOB_A]), highlight: HIGHLIGHT });
    // The outer grid reuses the shared events token; the mismatched 3-col + lg span pair is gone.
    expect(markup).toMatch(/class="[^"]*min-\[901px\]:grid-cols-events[^"]*"/);
    expect(markup).not.toContain("grid-cols-3");
    expect(markup).not.toContain("col-span-2");
    // The card is the query container, so the list splits by the card's own width.
    expect(classes(parentOfTestId(parseFragment(markup), "report-events"))).toContain("@container");
    expect(markup).toMatch(/class="[^"]*@2xl:columns-2[^"]*"[^>]*data-testid="report-events"/);
    expect(markup).toMatch(/class="[^"]*@2xl:gap-x-7[^"]*"[^>]*data-testid="report-events"/);
    // Each event stays whole across the column break.
    expect(markup).toContain("break-inside-avoid");
  });
});

describe("/report period highlight", () => {
  it("shows the job title, dated stages and adverse outcome in the highlight", () => {
    const markup = renderReport({ ...baseData([JOB_A]), highlight: HIGHLIGHT });
    expect(markup).toContain('data-testid="report-highlight"');
    expect(markup).toContain("この期間の1件 — Site Reliability Engineer");
    // Fact rows contain candidate name and stage label without generated prose.
    expect(markup).toContain("Mei Mugurumaさん・興味あり");
    expect(markup).toContain("Mei Mugurumaさん・応募・両想い");
    // Terminal bad news remains a factual excerpt with error treatment.
    expect(markup).toContain("Mei Mugurumaさん・見送り");
    expect(markup).toMatch(/text-error-text[^<]*>Mei Mugurumaさん・見送り/);
  });

  it("renders neither an empty aside nor a misleading zero without a highlight", () => {
    const markup = renderReport(baseData([JOB_A]));
    expect(markup).not.toContain('data-testid="report-highlight"');
    expect(markup).not.toContain("この期間の1件");
  });

  it("describes erased candidates without a name", () => {
    const markup = renderReport({
      ...baseData([JOB_A]),
      highlight: { ...HIGHLIGHT, candidateName: null, outcome: null },
    });
    expect(markup).toContain("退会した候補者・興味あり");
    expect(markup).not.toContain("Mei Mugurumaさん・興味あり");
  });
});

describe("/report empty states", () => {
  it("shows first-day guidance and an action with no published jobs", () => {
    const markup = renderReport({
      ...baseData([]),
      options: [],
      selectedJobIds: [],
      market: null,
      flow: null,
      trend: null,
      events: null,
      dayOne: { href: "/company" },
    });
    expect(markup).toContain("公開中の求人がまだないため、レポートはありません。");
    expect(markup).toContain('data-testid="report-day1-link"');
    expect(markup).toContain("会社のことを教える");
  });

  it("published jobs without activity say what will appear and retain the market section", () => {
    const data = baseData([JOB_A]);
    const quietFlow = flowFor([JOB_A]);
    quietFlow.jobs = quietFlow.jobs.map((job) => ({
      ...job,
      cohortSize: 0,
      stages: stages([0, 0, 0, 0, 0]),
    }));
    quietFlow.total = { cohortSize: 0, stages: stages([0, 0, 0, 0, 0]) };
    const markup = renderReport({
      ...data,
      flow: quietFlow,
      events: { items: [], totalCount: 0 },
    });
    expect(markup).toContain(
      "この期間の動きはまだありません。マッチ、提案、返事、応募があると、すぐここに表示されます。",
    );
    expect(markup).toContain('data-testid="report-market"');
  });
});

describe("/report next actions", () => {
  it("retains the heading and shows one empty line without requests", () => {
    const markup = renderReport(baseData([JOB_A]));
    expect(markup).toContain('data-testid="report-next"');
    expect(markup).toContain("次の一手");
    expect(markup).toContain('data-testid="report-next-empty"');
    expect(markup).toContain("いま、依頼はありません。");
  });

  it("fact requests include the job chip, rule text, source line and three answer buttons", () => {
    const markup = renderReport({ ...baseData([JOB_A]), asks: FACT_ASK });
    expect(markup).toContain('data-testid="report-ask-tell_unwritten"');
    expect(markup).toContain("会う基準と語ることが、まだ書かれていません");
    // Every request card identifies its job with a quiet chip.
    expect(markup.split("Site Reliability Engineer").length - 1).toBeGreaterThanOrEqual(3);
    // Source line is date plus event, or a stage-to-stage rate.
    expect(markup).toContain("出所: 7/9 興味ありを伝えた");
    expect(markup).toContain("出所: 応募・両想いから面接への段間33%");
    // Each response form carries its own intent, rule, job, and source key.
    for (const response of ["have", "none", "later"]) {
      expect(markup).toContain(`data-testid="report-ask-${response}-tell_unwritten"`);
    }
    expect(markup).toContain('name="_action" value="ask-respond"');
    expect(markup).toContain('name="rule" value="tell_unwritten"');
    expect(markup).not.toContain('data-testid="report-ask-view-draft"');
  });

  it("names a confirmed interview as the source of the request for whom to meet", () => {
    const markup = renderReport({
      ...baseData([JOB_A]),
      asks: {
        items: [
          {
            rule: "interview_criteria_gap",
            kind: "fact",
            jobId: JOB_A,
            source: {
              type: "event",
              kind: "interview_confirmed",
              occurredAt: new Date("2026-07-09T00:00:00Z"),
            },
            input: { kind: "tell", jobId: JOB_A },
            refKey: "",
          },
        ],
      },
    });
    expect(markup).toContain("出所: 7/9 面接日程が確定した");
  });

  it("rework requests offer only draft preview without fact actions", () => {
    const markup = renderReport({ ...baseData([JOB_A]), asks: REWORK_ASK });
    expect(markup).toContain('data-testid="report-ask-agent_draft"');
    expect(markup).toContain("matchwireの下書きがあります");
    expect(markup).toContain('data-testid="report-ask-view-draft"');
    expect(markup).toContain("下書きを見る");
    expect(markup).toContain('name="refKey" value="draft:1"');
    expect(markup).not.toContain('data-testid="report-ask-have-agent_draft"');
  });

  it("record requests interpolate count, criterion and shared answer in the body and count and period in the source", () => {
    const markup = renderReport({ ...baseData([JOB_A]), asks: DECLINE_ASK });
    expect(markup).toContain('data-testid="report-ask-decline_pattern_tell"');
    expect(markup).toContain("「見送る条件」への書き足しの下書き");
    // The body and source row both show the basis for the count.
    expect(markup).toContain(
      "見送った3件の面談の評価で、「Can you join the on-call rotation?」が3件とも「Seems difficult」でした。",
    );
    expect(markup).toContain("出所: 6/20〜7/2の見送り3件の記録");
    // Rework offers only View draft by default and omits the three fact buttons.
    expect(markup).toContain('data-testid="report-ask-view-draft"');
    expect(markup).not.toContain('data-testid="report-ask-have-decline_pattern_tell"');
  });

  it("job filters preserve the third section and overall layout", () => {
    for (const jobIds of [[JOB_A], [JOB_A, JOB_B]]) {
      const markup = renderReport(baseData(jobIds));
      expect(markup).toContain('data-testid="report-next"');
    }
  });
});

/** The route data with what a module's `load` answered for the point — JSON the page does not read. */
function withAside(data: ReturnType<typeof baseData>, aside: unknown = { marker: "x" }) {
  return { ...data, "report.market-aside": aside };
}

describe("/report market extension at report.market-aside", () => {
  it("without a key both community and mock EE show only the market card and note", async () => {
    for (const build of [communityTable, fakeTable]) {
      await build();
      handed.length = 0;
      const markup = renderReport(baseData());
      expect(markup).toContain('data-testid="report-market"');
      expect(markup).toContain('data-testid="report-market-note"');
      expect(markup).not.toContain("test-ee-fragment");
      expect(markup).not.toContain("report-market-rate");
      expect(handed).toEqual([]);
    }
  });

  it("community renders no extension even with a key", async () => {
    await communityTable();
    const markup = renderReport(withAside(baseData()));
    expect(markup).not.toContain("test-ee-fragment");
    expect(markup).not.toContain("report-market-rate");
  });

  it("a registered extension follows the market card and receives data, busy, submit, saved and timeZone", async () => {
    fakeTable();
    handed.length = 0;
    const markup = renderReport(withAside(baseData()));
    const section = markup.indexOf('data-testid="report-market"');
    const note = markup.indexOf('data-testid="report-market-note"');
    const fragment = markup.indexOf('data-testid="test-ee-fragment"');
    const sectionEnd = markup.indexOf("</section>", section);
    expect(section).toBeGreaterThanOrEqual(0);
    expect(note).toBeGreaterThan(section);
    expect(fragment).toBeGreaterThan(note);
    expect(fragment).toBeLessThan(sectionEnd);
    // The fragment is the section's own child, right after the card: nothing
    // of the page's wraps it or stands between the card's close and it.
    const lead = "</div><p ";
    expect(markup.slice(fragment - lead.length, fragment)).toBe(lead);
    expect(handed).toHaveLength(1);
    const props = handed[0] as Record<string, unknown>;
    expect(Object.keys(props).sort()).toEqual(["busy", "data", "saved", "submit", "timeZone"]);
    expect(props.data).toEqual({ marker: "x" });
    expect(props.busy).toBe(false);
    expect(typeof props.submit).toBe("function");
    expect(props.saved).toBeUndefined();
    expect(props.timeZone).toBe("UTC");
  });

  it("null market hides the entire section even with an extension key", () => {
    fakeTable();
    handed.length = 0;
    const markup = renderReport(withAside({ ...baseData(), market: null }));
    expect(markup).not.toContain('data-testid="report-market"');
    expect(markup).not.toContain("test-ee-fragment");
    expect(handed).toEqual([]);
  });
});

describe("/report exclusions", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const face = readFileSync(join(here, "report.tsx"), "utf8");
  const seam = readFileSync(join(here, "..", "employer-report.server.ts"), "utf8");
  const catalogs = SUPPORTED_LOCALES.map((locale) =>
    readFileSync(join(here, "..", "locales", locale, "employerReport.json"), "utf8"),
  );
  const BANNED = ["全期間", "累計", "開設来", "経路別"];

  for (const [index, word] of BANNED.entries()) {
    it(`excluded term ${index + 1} is absent from the page, extension and catalog`, () => {
      expect(face).not.toContain(word);
      expect(seam).not.toContain(word);
      for (const catalog of catalogs) expect(catalog).not.toContain(word);
    });
  }

  it("omits tabs, KPI tiles and decision accent colors", () => {
    expect(face).not.toMatch(/role="tab"/);
    expect(face).not.toContain("StatCard");
  });
});

describe("/report in a 320px container (D-223d)", () => {
  it("funnel rows keep a 7.5em stage name and wrap count, rate and bar as a unit", () => {
    const root = parseFragment(renderReport(baseData([JOB_A, JOB_B])));
    const funnels = elements(root).filter((el) => attr(el, "role") === "img");
    // The total funnel and one funnel per selected job.
    expect(funnels.map((el) => attr(el, "data-testid"))).toEqual([
      "report-funnel-total",
      `report-funnel-${JOB_A}`,
      `report-funnel-${JOB_B}`,
    ]);
    for (const funnel of funnels) {
      const rows = childElements(funnel);
      const testId = attr(funnel, "data-testid");
      // One row per measurable stage, each count under the test id it has always had.
      expect(
        rows.map((row) =>
          attr(
            elements(row).find((el) => el.tagName === "b"),
            "data-testid",
          ),
        ),
      ).toEqual(
        ["interested", "replied", "applied", "interviewing", "offered"].map(
          (name) => `${testId}-count-${name}`,
        ),
      );
      for (const row of rows) {
        expect(classes(row)).toEqual(expect.arrayContaining(["flex", "flex-wrap", "gap-x-2"]));
        expect(classes(row)).not.toContain("grid");
        const style = attr(row, "style") ?? "";
        expect(style).toMatch(/--report-funnel-stage:\s*7\.5em(;|$)/);
        expect(style).toMatch(/--report-funnel-rest:\s*calc\(9\.5em \+ 1rem\)(;|$)/);
        expect(style).toMatch(/--report-funnel-cols:\s*3em 5em minmax\(1\.5em, 1fr\)(;|$)/);
        const [stage, rest, ...others] = childElements(row);
        expect(others).toEqual([]);
        // The name's box holds 7.5em, never shrinks and never passes the row.
        expect(classes(stage)).toEqual(
          expect.arrayContaining(["w-(--report-funnel-stage)", "max-w-full", "flex-none"]),
        );
        const [name, ...beside] = childElements(stage);
        expect(beside).toEqual([]);
        expect(classes(name)).toEqual(expect.arrayContaining(["min-w-0", "wrap-break-word"]));
        // The count, the rate and the bar travel together.
        expect(classes(rest)).toEqual(
          expect.arrayContaining([
            "grid",
            "min-w-0",
            "flex-1",
            "basis-(--report-funnel-rest)",
            "grid-cols-(--report-funnel-cols)",
          ]),
        );
        expect(childElements(rest).map((el) => el.tagName)).toEqual(["b", "span", "span"]);
      }
    }
  });

  it("market cells fit their column with number, break opportunity and name in order", () => {
    for (const selected of [[JOB_A, JOB_B], [JOB_A]]) {
      const root = parseFragment(renderReport(baseData(selected)));
      const market = byTestId(root, "report-market");
      expect(market).toBeDefined();
      const rows = elements(market).filter(
        (el) =>
          el.tagName === "div" && (attr(el, "data-testid") ?? "").startsWith("report-market-"),
      );
      // The total row exists only when more than one job is selected.
      expect(rows.map((row) => attr(row, "data-testid"))).toEqual([
        ...(selected.length > 1 ? ["report-market-union"] : []),
        ...selected.map((jobId) => `report-market-row-${jobId}`),
      ]);
      for (const row of rows) {
        // Second and third cells: matching candidates, new in seven days.
        for (const cell of childElements(row).slice(1, 3)) {
          expect(classes(cell)).toEqual(expect.arrayContaining(["min-w-0", "wrap-break-word"]));
          const [count, gap, name, ...others] = childElements(cell);
          expect(others).toEqual([]);
          expect(count?.tagName).toBe("b");
          expect(classes(count)).toContain("mr-1");
          expect(gap?.tagName).toBe("wbr");
          expect(name?.tagName).toBe("span");
          expect(classes(name)).not.toContain("ml-1");
        }
      }
    }
  });

  it("the period switcher uses its heading row as container and tightens link padding only when narrow", () => {
    const root = parseFragment(renderReport());
    const [row] = childElements(byTestId(root, "report-move"));
    expect(classes(row)).toContain("@container");
    const picker = elements(row).find((el) => attr(el, "data-testid") === "report-window-picker");
    expect(classes(picker)).toContain("max-w-full");
    const links = childElements(picker);
    expect(links.map((link) => attr(link, "data-testid"))).toEqual([
      "report-window-m1",
      "report-window-m3",
      "report-window-m6",
    ]);
    for (const link of links) {
      expect(classes(link)).toEqual(
        expect.arrayContaining(["coarse-hit-target", "px-3.5", "@max-xs:px-2.5"]),
      );
    }
  });

  it("event and action job chips wrap long titles inside 320px", () => {
    const markup = renderReport({ ...baseData([JOB_A, JOB_B]), asks: FACT_ASK });
    for (const testId of ["report-events", "report-ask-tell_unwritten"]) {
      const at = markup.indexOf(`data-testid="${testId}"`);
      expect(at, testId).toBeGreaterThan(-1);
      const section = markup.slice(at, markup.indexOf("</section>", at) + 1 || undefined);
      const chips = section.match(/<span class="[^"]*rounded-full[^"]*"/g) ?? [];
      expect(chips.length, testId).toBeGreaterThan(0);
      for (const chip of chips) {
        expect(chip, testId).toContain("whitespace-normal");
        expect(chip, testId).not.toContain("whitespace-nowrap");
      }
    }
  });

  it("funnel and action column tokens follow containers narrower than 300px in app.css", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const css = readFileSync(join(here, "..", "app.css"), "utf8");
    for (const token of ["funnel", "ask"]) {
      expect(css, token).toMatch(
        new RegExp(
          `--grid-template-columns-${token}: repeat\\(auto-fit, minmax\\(min\\(300px, 100%\\), 1fr\\)\\);`,
        ),
      );
    }
  });
});
