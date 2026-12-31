import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { parseFragment } from "parse5";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { byTestId, childTags } from "../testing/markup-tree";
import { JobPipelineSection, type JobPipelineSectionData } from "./job-pipeline-section";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const JOB_ID = uuid(77);
const BASE_PATH = `/jobs/${JOB_ID}/pipeline`;

const entry = (n: number, state: string, name: string) => ({
  candidacyId: uuid(800 + n),
  personId: uuid(850 + n),
  personName: name,
  state,
});

function renderSection(
  overrides: Partial<Record<keyof JobPipelineSectionData, unknown>>,
  search = "",
): string {
  const data = {
    entries: [],
    pipelineMaterialStatuses: {},
    mutualBand: [],
    readings: { decisionNotes: {}, evalAnswers: {} },
    ended: { entries: [], total: 0, page: 1, pageSize: 20 },
    ...overrides,
  } as JobPipelineSectionData;
  const Stub = createRoutesStub([
    {
      path: "/jobs/:jobId/pipeline",
      Component: () => <JobPipelineSection data={data} jobId={JOB_ID} basePath={BASE_PATH} />,
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={[`${BASE_PATH}${search}`]} />
    </I18nextProvider>,
  );
}

describe("current hiring pipeline", () => {
  it("preserves the heading and shows EmptyState with test ID, title and description for an empty pipeline", () => {
    const markup = renderSection({});
    expect(markup).toContain('data-testid="room-pipeline-empty"');
    expect(markup).toContain("選考中の候補者はいません。");
    expect(markup).toContain("両想いや応募が成立すると、ここに並びます。");
    expect(markup).toContain("選考の現在");
  });

  it("groups eight active stages, omits terminal states and links rows to their rooms", () => {
    const markup = renderSection({
      entries: [
        entry(1, "applied", "Taro Candidate"),
        entry(2, "interviewing", "Hana Candidate"),
        entry(3, "withdrawn", "Sumiko Deleted"),
      ],
    });
    expect(markup).toContain('data-testid="room-stage-applied"');
    expect(markup).toContain('data-testid="room-stage-interviewing"');
    expect(markup).toContain("選考開始 1件");
    expect(markup).not.toContain("Sumiko Deleted");
    // Each ACTIVE row doors to its candidacy room (the ended-lens grammar).
    expect(markup).toContain(`data-testid="room-stage-row-${uuid(801)}"`);
    expect(markup).toContain(`href="/jobs/${JOB_ID}/pipeline/${uuid(801)}"`);
    expect(markup).toContain(`href="/jobs/${JOB_ID}/pipeline/${uuid(802)}"`);
  });
});

describe("pipeline material status chips", () => {
  const summary = (overrides: Record<string, unknown> = {}) => ({
    open: false,
    declined: false,
    disclosed: false,
    scheduledStage: null,
    ...overrides,
  });

  it("shows at most one chip per row in priority order: open, disclosed, declined, scheduled", () => {
    const markup = renderSection({
      entries: [entry(1, "applied", "Taro Candidate")],
      pipelineMaterialStatuses: {
        [uuid(851)]: summary({
          open: true,
          declined: true,
          disclosed: true,
          scheduledStage: "scheduling",
        }),
      },
    });
    expect(
      markup.match(new RegExp(`data-testid="material-status-${uuid(851)}"`, "g")),
    ).toHaveLength(1);
    expect(markup).toContain("リクエスト中");
    expect(markup).not.toContain("設定により");
  });

  it("labels disclosed and declined states and includes the declared stage for scheduled items", () => {
    const shared = renderSection({
      entries: [entry(1, "applied", "Taro Candidate")],
      pipelineMaterialStatuses: {
        [uuid(851)]: summary({ declined: true, disclosed: true, scheduledStage: "match" }),
      },
    });
    expect(shared).toContain(`data-testid="material-status-${uuid(851)}"`);
    expect(shared).toContain("共有中");
    expect(shared).not.toContain("設定により");
    const declined = renderSection({
      entries: [entry(1, "applied", "Taro Candidate")],
      pipelineMaterialStatuses: { [uuid(851)]: summary({ declined: true }) },
    });
    expect(declined).toContain(`data-testid="material-status-${uuid(851)}"`);
    expect(declined).toContain("辞退");
    const scheduled = renderSection({
      entries: [entry(1, "applied", "Taro Candidate")],
      pipelineMaterialStatuses: { [uuid(851)]: summary({ scheduledStage: "scheduling" }) },
    });
    expect(scheduled).toContain("設定により日程調整開始後開放予定");
  });

  it("renders no chip for an absent or all-false request summary", () => {
    const markup = renderSection({
      entries: [entry(1, "applied", "Taro Candidate"), entry(2, "interviewing", "Hana Candidate")],
      pipelineMaterialStatuses: { [uuid(851)]: summary() },
    });
    expect(markup).not.toContain('data-testid="material-status-');
  });
});

describe("mutual interest banner", () => {
  const bandThreadId = uuid(61);
  const band = [
    {
      personToken: "tok-mutual-1",
      person: { kind: "identified" as const, personId: uuid(60), name: "Minori Candidate" },
      mutualAt: "2026-07-10T00:00:00Z",
      // The auto-opened, still-voiceless conversation (ADR-0142).
      threadId: bandThreadId,
      origin: { kind: "matched" as const, at: "2026-07-01T00:00:00Z" },
    },
    {
      personToken: "tok-mutual-2",
      person: { kind: "anonymous" as const, personId: uuid(62), handle: "K7F2" },
      mutualAt: "2026-07-12T00:00:00Z",
      // A pre-ruling threadless mutual: label + date only, no conversation door.
      threadId: null,
      origin: { kind: "expressed_interest" as const, at: "2026-07-03T00:00:00Z" },
    },
  ];

  it("shows names and dates with panel links even for anonymous handles and chat links only for threads", () => {
    const markup = renderSection({ mutualBand: band });
    expect(markup).toContain('data-testid="room-mutual-band"');
    expect(markup).toContain("声を待つ両想い2件");
    expect(markup).toContain('data-testid="room-mutual-door-tok-mutual-1"');
    expect(markup).toContain(`href="/jobs/${JOB_ID}/pipeline?panel=${uuid(60)}"`);
    expect(markup).toContain("Minori Candidateさん");
    // Anonymous: the pseudonymous handle, WITH a door to the anonymous card
    // (ADR-0200/0143 — the employer judges the card in the room).
    expect(markup).toContain("匿名の候補者K7F2");
    expect(markup).toContain('data-testid="room-mutual-door-tok-mutual-2"');
    expect(markup).toContain(`href="/jobs/${JOB_ID}/pipeline?panel=${uuid(62)}"`);
    // The mutual date renders per row (SSR pass = the UTC fallback zone).
    expect(markup).toContain("成立: 2026/07/10");
    expect(markup).toContain("成立: 2026/07/12");
    expect(markup).toContain('data-testid="room-mutual-thread-tok-mutual-1"');
    expect(markup).toContain(`href="/messages/${bandThreadId}"`);
    expect(markup).toContain("チャットへ");
    expect(markup).not.toContain('data-testid="room-mutual-thread-tok-mutual-2"');
  });

  it("places active matching or in-progress search origin chips after names without current-stage chips and omits unknown origins (D-066)", () => {
    const markup = renderSection({ mutualBand: band });
    const chipOf = (token: string) =>
      markup.match(
        new RegExp(`<span[^>]*data-testid="room-mutual-origin-${token}"[^>]*>[^<]*</span>`),
      )?.[0];
    const matched = chipOf("tok-mutual-1");
    expect(matched).toContain("マッチング・2026/07/01");
    expect(matched).toContain("bg-wire-tint");
    const interested = chipOf("tok-mutual-2");
    expect(interested).toContain("検索から興味あり・2026/07/03");
    expect(interested).toContain("bg-ink-tint");
    // The chip sits between the door and the date.
    const door = markup.indexOf('data-testid="room-mutual-door-tok-mutual-1"');
    const chip = markup.indexOf('data-testid="room-mutual-origin-tok-mutual-1"');
    const date = markup.indexOf("成立: 2026/07/10");
    expect(door).toBeLessThan(chip);
    expect(chip).toBeLessThan(date);
    // The band's name says mutual interest: no second chip repeats the current state (D-053).
    expect(markup).not.toContain("— 両想い");
    expect(markup).not.toContain("room-people-proposal");
    const historical = renderSection({
      mutualBand: [{ ...band[1], origin: undefined }],
    });
    expect(historical).not.toContain('data-testid="room-mutual-origin-tok-mutual-2"');
  });

  it("keeps stage rows flex and mutual links inline-flex with coarse targets on both (D-212)", () => {
    const markup = renderSection({
      entries: [entry(1, "applied", "Taro Candidate")],
      mutualBand: band,
    });
    const row =
      new RegExp(`<a[^>]*data-testid="room-stage-row-${uuid(801)}"[^>]*>`).exec(markup)?.[0] ?? "";
    expect(row).toMatch(/class="[^"]*\bcoarse-hit-target\b/);
    expect(row).toMatch(/class="[^"]*\bflex\b/);
    expect(row).not.toMatch(/class="[^"]*\binline-flex\b/);
    const door = /<a[^>]*data-testid="room-mutual-door-tok-mutual-1"[^>]*>/.exec(markup)?.[0] ?? "";
    expect(door).toMatch(/class="[^"]*\bcoarse-hit-target\b/);
    expect(door).toMatch(/class="[^"]*\binline-flex\b/);
  });

  it("omits the entire banner when empty", () => {
    const markup = renderSection({});
    expect(markup).not.toContain('data-testid="room-mutual-band"');
    expect(markup).not.toContain("声を待つ両想い");
  });
});

describe("two summary lines per row", () => {
  it("shows decision reasons and submitted interview assessments on active and ended rows (AC2)", () => {
    const twoEnded = {
      entries: [
        {
          candidacyId: uuid(901),
          personId: uuid(951),
          personName: "Hana Declined",
          endState: "declined",
          endedAt: "2026-07-01T00:00:00Z",
        },
      ],
      nextCursor: null,
      total: 1,
      pageSize: 20,
    };
    const markup = renderSection({
      entries: [entry(1, "screening_passed", "Taro Candidate")],
      ended: twoEnded,
      readings: {
        decisionNotes: {
          [uuid(801)]: "Implementation and communication",
          [uuid(901)]: "On-call shifts may be difficult",
        },
        evalAnswers: {
          [uuid(951)]: { aspect: "Can you join the on-call rotation?", answer: "Seems difficult" },
        },
      },
    });
    // Active rows that already advanced still show the deciding factor (OQ3 default).
    expect(markup).toContain(`data-testid="room-stage-note-${uuid(801)}"`);
    expect(markup).toContain("決め手: Implementation and communication");
    // The closed view shows two lines for declines, the deciding factor and interview evaluation.
    expect(markup).toContain(`data-testid="room-ended-note-${uuid(901)}"`);
    expect(markup).toContain("決め手: On-call shifts may be difficult");
    expect(markup).toContain(`data-testid="room-ended-eval-${uuid(901)}"`);
    expect(markup).toContain("面談の評価「Can you join the on-call rotation?」: Seems difficult");
  });

  it("omits summaries for missing records, unsubmitted evaluations and exclusively split answers (AC2)", () => {
    // The fold omits disputed criteria, so they produce neither readings nor rows.
    const markup = renderSection({
      entries: [entry(1, "applied", "Taro Candidate")],
      readings: { decisionNotes: {}, evalAnswers: {} },
    });
    expect(markup).not.toContain('data-testid="room-stage-note-');
    expect(markup).not.toContain('data-testid="room-stage-eval-');
  });
});

describe("ended cases", () => {
  const endedEntry = (n: number, endState: string, name: string, endedAt: string) => ({
    candidacyId: uuid(900 + n),
    personId: uuid(950 + n),
    personName: name,
    endState,
    endedAt,
  });
  const twoEnded = {
    entries: [
      endedEntry(1, "converted", "Taro Hired", "2026-07-03T00:00:00Z"),
      endedEntry(2, "declined", "Hana Declined", "2026-07-01T00:00:00Z"),
    ],
    total: 2,
    page: 1,
    pageSize: 20,
  };

  /** The opening tag of the lens root (data-state precedes the testid). */
  const endedRootTag = (markup: string): string => {
    const at = markup.indexOf('data-testid="room-ended"');
    expect(at).toBeGreaterThan(-1);
    return markup.slice(markup.lastIndexOf("<div", at), markup.indexOf(">", at));
  };

  it("starts collapsed with two linked terminal rows showing names, StateChip and end dates", () => {
    const markup = renderSection({ ended: twoEnded });
    expect(markup).toContain('data-testid="room-ended"');
    expect(endedRootTag(markup)).toContain('data-state="closed"');
    expect(markup).toContain("終わった件(2)");
    expect(markup).toContain(`data-testid="room-ended-row-${uuid(901)}"`);
    expect(markup).toContain(`href="/jobs/${JOB_ID}/pipeline/${uuid(901)}"`);
    expect(markup).toContain(`href="/jobs/${JOB_ID}/pipeline/${uuid(902)}"`);
    expect(markup).toContain("Taro Hiredさん");
    expect(markup).toContain("Hana Declinedさん");
    // Terminal-state chips reuse the existing candidacy vocabulary.
    expect(markup).toContain("成約");
    expect(markup).toContain("見送り");
    // The ended date renders per row (SSR pass = the UTC fallback zone).
    expect(markup).toContain("終了: 2026/07/03");
    expect(markup).toContain("終了: 2026/07/01");
  });

  it("omits the section including its heading without terminal cases", () => {
    const markup = renderSection({});
    expect(markup).not.toContain('data-testid="room-ended"');
    expect(markup).not.toContain("終わった件");
  });

  it("opens ?endedPage=2 with the range before the list and numbered navigation after it (AC11)", () => {
    const markup = renderSection(
      {
        ended: {
          entries: [endedEntry(3, "withdrawn", "Sumiko Secondpage", "2026-06-20T00:00:00Z")],
          total: 21,
          page: 2,
          pageSize: 20,
        },
      },
      "?panel=person%3Ax&endedPage=2",
    );
    expect(endedRootTag(markup)).toContain('data-state="open"');
    expect(markup).toContain("Sumiko Secondpageさん");
    expect(markup).toContain("21件中21〜21件");
    // Goes in the pull request that supersedes D-181.
    expect(
      childTags(byTestId(parseFragment(markup), "room-ended-lens")),
      "another pager around the ended list is retired (D-181)",
    ).toEqual(["p", "ul", "nav"]);
    const range = markup.indexOf('data-testid="pagination-range"');
    const row = markup.indexOf(`data-testid="room-ended-row-${uuid(903)}"`);
    const nav = markup.indexOf('aria-label="ページ送り"');
    expect(range).toBeGreaterThan(-1);
    expect(range).toBeLessThan(row);
    expect(row).toBeLessThan(nav);
    expect(markup).toMatch(/<a[^>]*aria-current="page"[^>]*>2<\/a>/);
    // Page 1 is the parameter's absence, and every other parameter stays.
    expect(markup).toContain(`href="${BASE_PATH}?panel=person%3Ax"`);
  });

  it("adds only endedPage for the first page link", () => {
    const markup = renderSection({
      ended: { ...twoEnded, total: 21 },
    });
    expect(markup).toContain(`href="${BASE_PATH}?endedPage=2"`);
    expect(markup).toContain(`href="${BASE_PATH}"`);
  });

  it("shows the range without navigation on a single page (AC11)", () => {
    const markup = renderSection({ ended: { ...twoEnded, total: 3 } });
    expect(markup).toContain("3件中1〜2件");
    expect(markup).not.toContain('aria-label="ページ送り"');
  });

  it("ignores the old endedCursor parameter when opening sections", () => {
    const markup = renderSection({ ended: twoEnded }, "?endedCursor=abc");
    expect(endedRootTag(markup)).toContain('data-state="closed"');
  });

  it("excludes terminal cases from active headings and counts", () => {
    const markup = renderSection({
      entries: [entry(1, "applied", "Taro Candidate")],
      ended: twoEnded,
    });
    expect(markup).toContain('data-testid="room-stage-applied"');
    expect(markup).toContain("選考開始 1件");
    // The lens count stays the aggregate, never inflating the current stages.
    expect(markup).toContain("終わった件(2)");
    expect(markup).not.toContain('data-testid="room-pipeline-empty"');
  });
});

describe("wrapping summary lines (AC10, D-223 (c))", () => {
  it("wraps full decision reasons and answers with break-words without truncation or extra actions", () => {
    const markup = renderSection({
      entries: [entry(1, "screening_passed", "Taro Candidate")],
      readings: {
        decisionNotes: {
          [uuid(801)]: "The new application describes work history and PMO experience clearly.",
        },
        evalAnswers: {
          [uuid(851)]: { aspect: "Can you join the on-call rotation?", answer: "Include" },
        },
      },
    });
    for (const testId of [`room-stage-note-${uuid(801)}`, `room-stage-eval-${uuid(801)}`]) {
      const at = markup.indexOf(`data-testid="${testId}"`);
      expect(at, testId).toBeGreaterThan(-1);
      const tag = markup.slice(markup.lastIndexOf("<", at), markup.indexOf(">", at) + 1);
      expect(tag).toContain("break-words");
      expect(tag).not.toContain("truncate");
      expect(tag).not.toContain("line-clamp");
    }
    expect(markup).toContain(
      "決め手: The new application describes work history and PMO experience clearly.",
    );
    // No control to open the full text: the line is a fact line.
    expect(markup).not.toContain("全文");
  });
});

describe("inline progress container for ended cases (D-242)", () => {
  const endedEntry = (n: number, endState: string, name: string, endedAt: string) => ({
    ...entry(n, endState, name),
    endState,
    endedAt,
  });
  const paged = {
    entries: [
      endedEntry(1, "converted", "Taro Hired", "2026-07-03T00:00:00Z"),
      endedEntry(2, "declined", "Hana Declined", "2026-07-01T00:00:00Z"),
    ],
    total: 21,
    page: 1,
    pageSize: 20,
  };
  const openingTagOf = (markup: string, testid: string): string => {
    const at = markup.indexOf(`data-testid="${testid}"`);
    expect(at, testid).toBeGreaterThan(-1);
    return markup.slice(markup.lastIndexOf("<", at), markup.indexOf(">", at) + 1);
  };

  it("wraps range, rows and pager inside DisclosureContent with aria-busy=false, excluding board and mutual banner without relative or idle tab-pending", () => {
    const markup = renderSection(
      {
        entries: [entry(1, "applied", "Ichiro Applicant")],
        mutualBand: [
          {
            personToken: "tok-mutual-lens",
            person: { kind: "identified" as const, personId: uuid(60), name: "Minori Candidate" },
            mutualAt: "2026-07-10T00:00:00Z",
            threadId: null,
            origin: { kind: "matched" as const, at: "2026-07-01T00:00:00Z" },
          },
        ],
        ended: paged,
      },
      "?endedPage=1",
    );
    expect(markup.match(/data-testid="room-ended-lens"/g)).toHaveLength(1);
    const lensTag = openingTagOf(markup, "room-ended-lens");
    expect(lensTag).toContain('aria-busy="false"');
    expect(lensTag).not.toMatch(/\brelative\b/);
    expect(lensTag).toMatch(/class="[^"]*\bmt-2\b/);
    const toggle = markup.indexOf('data-testid="room-ended-toggle"');
    const lens = markup.indexOf('data-testid="room-ended-lens"');
    expect(toggle).toBeLessThan(lens);
    const inside = markup.slice(lens);
    const range = inside.indexOf('data-testid="pagination-range"');
    const row = inside.indexOf(`data-testid="room-ended-row-${uuid(801)}"`);
    const nav = inside.indexOf('aria-label="ページ送り"');
    expect(range).toBeGreaterThan(-1);
    expect(range).toBeLessThan(row);
    expect(row).toBeLessThan(nav);
    // The band and the active pipeline are not part of the wait.
    expect(markup.indexOf('data-testid="room-mutual-band"')).toBeLessThan(lens);
    expect(markup.indexOf('data-testid="room-pipeline"')).toBeLessThan(lens);
    expect(openingTagOf(markup, "room-mutual-band")).not.toContain("aria-busy");
    expect(openingTagOf(markup, "room-pipeline")).not.toContain("aria-busy");
    expect(markup).not.toContain('data-testid="tab-pending"');
    const navMarkup = inside.slice(inside.indexOf("<nav"), inside.indexOf("</nav>"));
    for (const anchor of navMarkup.match(/<a [^>]*>/g) ?? []) {
      expect(anchor).not.toContain("aria-busy");
      expect(anchor).not.toContain("disabled");
    }
    expect(navMarkup).toContain(`href="${BASE_PATH}?endedPage=2"`);
  });

  it("omits the container with the section when there are no terminal cases", () => {
    const markup = renderSection({ entries: [entry(1, "applied", "Ichiro Applicant")] });
    expect(markup).not.toContain('data-testid="room-ended-lens"');
  });
});
