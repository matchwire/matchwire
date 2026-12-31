import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { textsAroundList } from "../testing/markup-tree";
import type { Route } from "./+types/jobs";
import JobsPage from "./jobs";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const JOB_ID = uuid(1);

type LoaderData = Route.ComponentProps["loaderData"];
type LedgerRow = LoaderData["rows"][number];

/** Base published open row; tests override only relevant differences. */
function row(overrides: Partial<LedgerRow> = {}): LedgerRow {
  return {
    jobId: JOB_ID,
    title: "SRE",
    published: true,
    displayState: "open",
    stages: [
      { stage: "applied", count: 3 },
      { stage: "screening_passed", count: 1 },
      { stage: "interviewing", count: 2 },
      { stage: "offered", count: 0 },
    ],
    lastActivityAt: "2026-07-10T00:00:00Z",
    owners: [{ name: "Hajime Hoshino", avatarUrl: null }],
    convertedCount: 0,
    latestHireStartDate: null,
    hasPendingDecisions: false,
    assigneeOnly: false,
    viewerIsAssignee: false,
    week: { considered: null, interested: 0, replied: 0 },
    ...overrides,
  } as LedgerRow;
}

function render(rows: LedgerRow[], overrides: Partial<LoaderData> = {}): string {
  const total = overrides.summary?.total ?? rows.length;
  const loaderData: LoaderData = {
    metaTitle: "Jobs — matchwire",
    missingNotice: false,
    tab: "open",
    owner: null,
    facet: [],
    counts: { open: rows.length, draft: 0, closed: 0 },
    totalCount: rows.length,
    page: 1,
    pageCount: 1,
    summary: { total, from: 1, to: total },
    rows,
    ...overrides,
  };
  const Stub = createRoutesStub([
    {
      path: "/jobs",
      Component: () => (
        <JobsPage {...({ loaderData, params: {} } as unknown as Route.ComponentProps)} />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/jobs"]} />
    </I18nextProvider>,
  );
}

/** The rendered opening tag around a testid, for attribute assertions. */
function tagOf(markup: string, testId: string): string {
  const at = markup.indexOf(`data-testid="${testId}"`);
  if (at < 0) return "";
  return markup.slice(markup.lastIndexOf("<", at), markup.indexOf(">", at) + 1);
}

/** The element's class list, split — exact-token pins, no trailing-space tricks. */
function classesOf(markup: string, testId: string): string[] {
  const match = tagOf(markup, testId).match(/class="([^"]*)"/);
  return match?.[1]?.split(/\s+/).filter(Boolean) ?? [];
}

describe("heading", () => {
  it("keeps only the jobs label in h1 and counts in a sibling span", () => {
    const markup = render([row()], { totalCount: 16 });
    expect(markup).toMatch(/<h1 [^>]*>求人<\/h1>/);
    expect(markup.indexOf("</h1>")).toBeLessThan(markup.indexOf('data-testid="jobs-count"'));
    expect(tagOf(markup, "jobs-count")).not.toContain("ml-2");
    const countAt = markup.indexOf('data-testid="jobs-count"');
    expect(markup.slice(countAt, markup.indexOf("</span>", countAt))).toContain("16");
  });
});

describe("missing job banner", () => {
  it("shows one banner below the heading only for missingNotice without distinguishing access", () => {
    const shown = render([row()], { missingNotice: true });
    expect(shown).toContain('data-testid="jobs-missing-notice"');
    expect(shown).toContain("その求人は見つかりませんでした。リンクが古いか、担当外の求人です。");
    expect(shown.indexOf("</h1>")).toBeLessThan(shown.indexOf('data-testid="jobs-missing-notice"'));
    expect(shown.match(/data-testid="jobs-missing-notice"/g)).toHaveLength(1);
    expect(render([row()])).not.toContain('data-testid="jobs-missing-notice"');
  });
});

describe("status tabs (R1)", () => {
  it("links three owner-filtered counts with aria-current only on the active page without tablist semantics", () => {
    const markup = render([row()], { tab: "open", counts: { open: 3, draft: 2, closed: 1 } });
    expect(tagOf(markup, "jobs-tab-open")).toContain('aria-current="page"');
    expect(tagOf(markup, "jobs-tab-open")).toContain('href="/jobs"');
    expect(tagOf(markup, "jobs-tab-draft")).not.toContain("aria-current");
    expect(tagOf(markup, "jobs-tab-draft")).toContain('href="/jobs?tab=draft"');
    expect(tagOf(markup, "jobs-tab-closed")).not.toContain("aria-current");
    expect(tagOf(markup, "jobs-tab-closed")).toContain('href="/jobs?tab=closed"');
    expect(markup).not.toContain('role="tablist"');
    expect(markup).not.toContain("aria-controls");
    expect(markup).not.toContain("aria-selected");
    for (const label of ["公開中", "下書き", "終了"]) expect(markup).toContain(label);
    for (const count of [">3</span>", ">2</span>", ">1</span>"]) expect(markup).toContain(count);
  });
});

describe("custom button targets", () => {
  it("expands both new job and own jobs targets while preserving fine pointer styling", () => {
    const markup = render([row()]);
    const create = tagOf(markup, "job-create-link");
    expect(create).toMatch(/class="[^"]*\bcoarse-hit-target\b/);
    for (const token of ["px-4", "py-1.5", "text-body"])
      expect(create, token).toContain(` ${token} `);
    expect(tagOf(markup, "jobs-owner-mine")).toMatch(/class="[^"]*\bcoarse-hit-target\b/);
  });
});

describe("owner filter controls (R2/R3)", () => {
  it("reflects owner=me with aria-pressed and wire-tint", () => {
    const plain = tagOf(render([row()], { owner: null }), "jobs-owner-mine");
    expect(plain).toContain('aria-pressed="false"');
    expect(plain).not.toContain("bg-wire-tint");
    const pressed = tagOf(render([row()], { owner: "me" }), "jobs-owner-mine");
    expect(pressed).toContain('aria-pressed="true"');
    expect(pressed).toContain("bg-wire-tint");
  });

  it("lists all owners first and each facet member using me for the viewer", () => {
    const markup = render([row()], {
      facet: [
        { value: "me", name: "Minoru Sato" },
        { value: uuid(7), name: "Hajime Hoshino" },
      ],
    });
    expect(tagOf(markup, "jobs-owner-select")).toContain('aria-label="担当で絞り込む"');
    expect(markup).toContain("すべての担当");
    expect(markup).toContain('value="me"');
    expect(markup).toContain(`value="${uuid(7)}"`);
  });
});

describe("current matches in column two (R7/AC6)", () => {
  it("uses three columns without the note when no published row has a match, a proposal or a reply this week", () => {
    const markup = render([row(), row({ jobId: uuid(2), title: "PM" })]);
    expect(markup).not.toContain("job-match-");
    expect(markup).not.toContain("jobs-week-note");
    expect(markup).not.toContain("検討を始めました");
    expect(markup).not.toContain("数字はこれから");
    const link = classesOf(markup, `job-link-${JOB_ID}`);
    expect(link).toContain("lg:grid-cols-jobs-ledger-3");
    expect(link).not.toContain("lg:grid-cols-jobs-ledger");
    // The row's children are the three remaining cells, in order.
    const rowMarkup = markup.slice(
      markup.indexOf(`job-link-${JOB_ID}`),
      markup.indexOf(`job-link-${uuid(2)}`),
    );
    const cells = [...rowMarkup.matchAll(/data-testid="job-(owners|pipeline|last-move)-/g)].map(
      (match) => match[1],
    );
    expect(cells).toEqual(["owners", "pipeline", "last-move"]);
    // Without the match cell the selection sentence takes the whole second
    // tier at 768–1023 and flows back to one column from 1024.
    expect(tagOf(markup, `job-pipeline-${JOB_ID}`)).toContain("md:col-span-2 lg:col-span-1");
  });

  it("keeps four columns for any number, shows a dash for a job without a match and explains the numbers once", () => {
    const markup = render([
      row({ week: { considered: 5, interested: 0, replied: 0 } }),
      row({ jobId: uuid(2), title: "PM" }),
    ]);
    expect(classesOf(markup, `job-link-${JOB_ID}`)).toContain("lg:grid-cols-jobs-ledger");
    expect(classesOf(markup, `job-link-${uuid(2)}`)).toContain("lg:grid-cols-jobs-ledger");
    expect(markup).toContain(`data-testid="job-match-${JOB_ID}"`);
    expect(markup).toContain(`data-testid="job-match-${uuid(2)}"`);
    const absent = markup.slice(
      markup.indexOf(`data-testid="job-match-${uuid(2)}"`),
      markup.indexOf(`data-testid="job-pipeline-${uuid(2)}"`),
    );
    expect(absent.match(/>—<\/b>/g)).toHaveLength(1);
    expect(absent.match(/>0<\/b>/g)).toHaveLength(2);
    expect(markup.split("今週の検討の横線は、まだマッチがないことを示します。")).toHaveLength(2);
    expect(markup.indexOf('data-testid="jobs-week-note"')).toBeGreaterThan(markup.indexOf("</ul>"));
    expect(markup).not.toContain("検討を始めました");
    expect(markup).not.toContain("job-match-pending-");
    expect(tagOf(markup, `job-pipeline-${uuid(2)}`)).not.toContain("md:col-span-2");
  });

  it("shows the numbers when a reply is all that happened this week", () => {
    const markup = render([row({ week: { considered: null, interested: 0, replied: 1 } })]);
    expect(markup).toContain(`data-testid="job-match-${JOB_ID}"`);
    expect(markup).toContain('data-testid="jobs-week-note"');
  });

  it("stacks below 768px, uses two rows through 1023px and ledger columns from 1024px", () => {
    const link = tagOf(render([row()]), `job-link-${JOB_ID}`);
    for (const token of ["flex-col", "md:grid", "md:grid-cols-jobs-ledger-md", "md:gap-x-5"])
      expect(link, token).toContain(token);
    // The last move is pinned to the first tier's right end at md and flows
    // back to the last column at lg (explicit placement, one DOM).
    const lastMove = tagOf(render([row()]), `job-last-move-${JOB_ID}`);
    for (const token of [
      "md:col-start-2",
      "md:row-start-1",
      "md:text-right",
      "lg:col-start-auto",
      "lg:row-start-auto",
    ])
      expect(lastMove, token).toContain(token);
  });

  it("shows three tabular numeric cells, also before the first match when a proposal went out", () => {
    const markup = render([row({ week: { considered: null, interested: 2, replied: 1 } })]);
    expect(markup).toContain(`data-testid="job-match-${JOB_ID}"`);
    const reviewed = markup.slice(markup.indexOf(`job-match-reviewed-${JOB_ID}`));
    expect(reviewed.slice(0, 200)).toContain(">—</b>");
    const interested = markup.slice(markup.indexOf(`job-match-interested-${JOB_ID}`));
    expect(interested.slice(0, 200)).toContain(">2</b>");
    const replies = markup.slice(markup.indexOf(`job-match-replies-${JOB_ID}`));
    expect(replies.slice(0, 200)).toContain(">1</b>");
    expect(tagOf(markup, `job-match-reviewed-${JOB_ID}`)).toContain("tabular-nums");
    for (const label of ["今週の検討", "興味あり", "返事"]) expect(markup).toContain(label);
    expect(markup).not.toContain("検討を始めました");
  });

  it("displays measured zero distinctly from missing values", () => {
    const markup = render([row({ week: { considered: 0, interested: 0, replied: 0 } })]);
    const reviewed = markup.slice(markup.indexOf(`job-match-reviewed-${JOB_ID}`));
    expect(reviewed.slice(0, 200)).toContain(">0</b>");
    expect(markup).not.toContain("検討を始めました");
  });

  it("shows hire history for filled rows and dashes for drafts or closures without hires", () => {
    const closed = render(
      [
        row({
          displayState: "filled",
          published: false,
          convertedCount: 2,
          latestHireStartDate: "2026-08-01",
        }),
        row({ jobId: uuid(2), displayState: "closed", published: false }),
      ],
      { tab: "closed", counts: { open: 0, draft: 0, closed: 2 } },
    );
    expect(closed).toContain("成約2名(2026/8/1入社)");
    expect(closed).toContain(`data-testid="job-match-none-${uuid(2)}"`);

    const draft = render([row({ published: false })], {
      tab: "draft",
      counts: { open: 0, draft: 1, closed: 0 },
    });
    expect(draft).toContain(`data-testid="job-match-none-${JOB_ID}"`);
    expect(draft).not.toContain("検討を始めました");
  });

  it("omits missing start dates on filled rows", () => {
    const markup = render([row({ displayState: "filled", published: false, convertedCount: 1 })], {
      tab: "closed",
      counts: { open: 0, draft: 0, closed: 1 },
    });
    expect(markup).toContain("成約1名");
    expect(markup).not.toContain("入社");
  });
});

describe("selection activity in column three (R8/AC7)", () => {
  it("summarizes only populated published stages in JOB_LEDGER_STAGES order", () => {
    const markup = render([row()]);
    expect(markup).toContain("選考中: 選考開始3・書類通過1・面接中2");
    expect(markup).not.toContain("内定0");
    // The retired tile strip is gone from the route.
    expect(markup).not.toContain("job-stages-");
    expect(markup).not.toContain("いま選考中");
  });

  it("reports no active selection when every stage is empty", () => {
    const markup = render([
      row({
        stages: [
          { stage: "applied", count: 0 },
          { stage: "screening_passed", count: 0 },
          { stage: "interviewing", count: 0 },
          { stage: "offered", count: 0 },
        ],
      }),
    ]);
    expect(markup).toContain("選考中はいません");
  });

  it("omits selection text on drafts and ended jobs", () => {
    const draft = render([row({ published: false })], { tab: "draft" });
    expect(draft).not.toContain(`data-testid="job-pipeline-${JOB_ID}"`);
    const closed = render([row({ displayState: "closed", published: false })], { tab: "closed" });
    expect(closed).not.toContain(`data-testid="job-pipeline-${JOB_ID}"`);
  });
});

function expectPublishedSeatWithoutPublicationWord() {
  const published = render([row({ displayState: "filled", convertedCount: 1 })], {
    tab: "closed",
  });
  expect(published).not.toContain("掲載終了");
  expect(published).not.toContain(`data-testid="job-status-${JOB_ID}"`);
}

describe("column one chips (R6/AC8)", () => {
  it("shows only a pause chip for on_hold jobs on the published tab", () => {
    const markup = render([row(), row({ jobId: uuid(2), displayState: "on_hold" })]);
    expect(markup).not.toContain(`data-testid="job-requisition-${JOB_ID}"`);
    expect(markup).not.toContain(`data-testid="job-status-${JOB_ID}"`);
    expect(markup).not.toContain("公開中</span>"); // the tab label carries the word; no chip repeats it
    expect(tagOf(markup, `job-requisition-${uuid(2)}`)).not.toBe("");
    expect(markup).toContain("一時停止");
  });

  it("labels drafts on the draft tab", () => {
    const markup = render([row({ published: false })], { tab: "draft" });
    expect(tagOf(markup, `job-status-${JOB_ID}`)).not.toBe("");
    expect(markup).toContain("下書き");
  });

  it("labels ended jobs by displayState and preserves a muted publication-ended chip for unpublished fills", () => {
    const markup = render(
      [
        row({ displayState: "filled", published: false, convertedCount: 1 }),
        row({ jobId: uuid(2), displayState: "closed", published: false }),
      ],
      { tab: "closed" },
    );
    expect(markup).toContain("充足");
    expect(markup).toContain("クローズ");
    expect(markup).toContain("掲載終了");
    expectPublishedSeatWithoutPublicationWord();
  });

  it("retains pending and restricted chips on every tab", () => {
    for (const [tab, overrides] of [
      ["open", {}],
      ["draft", { published: false }],
      ["closed", { displayState: "closed", published: false }],
    ] as const) {
      const markup = render(
        [
          row({
            ...overrides,
            hasPendingDecisions: true,
            assigneeOnly: true,
            viewerIsAssignee: true,
          }),
        ],
        { tab },
      );
      expect(markup).toContain(`data-testid="job-decision-pending-${JOB_ID}"`);
      expect(markup).toContain("判断待ち");
      expect(markup).toContain(`data-testid="job-assignee-only-${JOB_ID}"`);
    }
  });

  it("omits missing owners and shows two chips without honorifics using only registered images", () => {
    const markup = render([
      row({ owners: null }),
      row({
        jobId: uuid(2),
        owners: [
          { name: "Hajime Hoshino", avatarUrl: "https://cdn.example/hoshino.webp" },
          { name: "Minoru Sato", avatarUrl: null },
        ],
      }),
    ]);
    expect(markup).not.toContain(`data-testid="job-owners-${JOB_ID}"`);
    // The owner cell's whole markup: from its testid to the next job-* seat.
    const at = markup.indexOf(`data-testid="job-owners-${uuid(2)}"`);
    const next = markup.indexOf('data-testid="job-', at + 1);
    const cell = markup.slice(at, next < 0 ? undefined : next);
    expect(cell).toContain("担当:");
    expect(cell.match(/data-testid="person-chip"/g)).toHaveLength(2);
    expect(cell).toContain("Hajime Hoshino");
    expect(cell).toContain("Minoru Sato");
    expect(cell).not.toContain("さん");
    // The retired joined sentence is gone with its separator key.
    expect(markup).not.toContain("担当: Hajime Hoshino、Minoru Sato");
    expect(cell.match(/data-testid="person-chip-image"/g)).toHaveLength(1);
    expect(cell.match(/data-testid="person-chip-initial"/g)).toHaveLength(1);
    expect(cell).toContain(">M<");
  });
});

describe("three empty states (R9/AC9)", () => {
  it("links creation for organizations without jobs", () => {
    const markup = render([], {
      totalCount: 0,
      counts: { open: 0, draft: 0, closed: 0 },
      summary: { total: 0, from: 1, to: 0 },
    });
    expect(markup).toContain('data-testid="jobs-empty"');
    expect(markup).toContain("求人はまだありません。");
    expect(tagOf(markup, "jobs-empty-create-link")).toContain('href="/jobs/new"');
  });

  it("offers to clear the owner filter when it removes every result", () => {
    const markup = render([], {
      tab: "draft",
      owner: "me",
      totalCount: 3,
      counts: { open: 2, draft: 0, closed: 1 },
      summary: { total: 0, from: 1, to: 0 },
    });
    expect(markup).toContain('data-testid="jobs-owner-empty"');
    expect(markup).toContain("この担当の求人はありません。");
    expect(tagOf(markup, "jobs-owner-show-all")).toContain('href="/jobs?tab=draft"');
    expect(markup).not.toContain('data-testid="jobs-empty"');
  });

  it("expands both standalone empty-state links for coarse pointers (D-212)", () => {
    const empty = render([], {
      totalCount: 0,
      counts: { open: 0, draft: 0, closed: 0 },
      summary: { total: 0, from: 1, to: 0 },
    });
    const owner = render([], {
      tab: "draft",
      owner: "me",
      totalCount: 3,
      counts: { open: 2, draft: 0, closed: 1 },
      summary: { total: 0, from: 1, to: 0 },
    });
    for (const tag of [
      tagOf(empty, "jobs-empty-create-link"),
      tagOf(owner, "jobs-owner-show-all"),
    ]) {
      expect(tag).toMatch(/class="[^"]*\binline-link\b/);
      expect(tag).toMatch(/class="[^"]*\bcoarse-hit-target\b/);
      expect(tag).toMatch(/class="[^"]*\binline-flex\b/);
    }
  });

  it("distinguishes empty published, draft and ended tabs", () => {
    for (const [tab, text] of [
      ["open", "公開中の求人はありません。"],
      ["draft", "下書きはありません。"],
      ["closed", "終了した求人はありません。"],
    ] as const) {
      const markup = render([], {
        tab,
        totalCount: 2,
        counts: { open: 0, draft: 0, closed: 0 },
        summary: { total: 0, from: 1, to: 0 },
      });
      expect(markup).toContain('data-testid="jobs-tab-empty"');
      expect(markup).toContain(text);
    }
  });
});

describe("pagination (R4)", () => {
  it("shows the range before and numbered links after rows, preserving tab and owner when changing pages", () => {
    const markup = render(
      Array.from({ length: 20 }, (_, index) =>
        row({ jobId: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}` }),
      ),
      {
        tab: "draft",
        owner: "me",
        page: 2,
        pageCount: 3,
        summary: { total: 45, from: 21, to: 40 },
      },
    );
    expect(markup).toContain('data-testid="pagination-range">45件中21〜40件</p>');
    expect(markup).not.toContain("を表示");
    expect(markup).not.toContain('data-testid="jobs-page-summary"');
    expect(markup.indexOf('data-testid="pagination-range"')).toBeLessThan(
      markup.indexOf('data-testid="jobs-list"'),
    );
    expect(markup.indexOf('data-testid="jobs-list"')).toBeLessThan(
      markup.indexOf('aria-label="ページ送り"'),
    );
    expect(markup).toMatch(/aria-current="page"[^>]*>2</);
    expect(markup).toContain('href="/jobs?tab=draft&amp;owner=me"'); // page 1 drops the parameter
    expect(markup).toContain('href="/jobs?tab=draft&amp;owner=me&amp;page=3"');
    // Goes in the pull request that supersedes D-180.
    expect(
      textsAroundList(markup, "jobs-lens", "jobs-list"),
      "another line that says the range of the list is retired (D-180)",
    ).toEqual(["45件中21〜40件", "前へ", "1", "2", "3", "次へ"]);
  });

  it("keeps only the range for one page and neither control for zero rows", () => {
    const markup = render([row()], { summary: { total: 1, from: 1, to: 1 } });
    expect(markup).toContain('data-testid="pagination-range">1件中1〜1件</p>');
    expect(markup).not.toContain('aria-label="ページ送り"');
    const empty = render([], {
      totalCount: 0,
      counts: { open: 0, draft: 0, closed: 0 },
      summary: { total: 0, from: 1, to: 0 },
    });
    expect(empty).not.toContain('data-testid="pagination-range"');
    expect(empty).not.toContain('aria-label="ページ送り"');
  });
});

describe("job links and navigation", () => {
  it("links entire rows to /jobs/:jobId and new jobs to /jobs/new without nested actions", () => {
    const markup = render([row()]);
    expect(markup).toContain(`href="/jobs/${JOB_ID}"`);
    expect(markup).toContain("新しい求人");
    expect(markup).toContain(`href="/jobs/new"`);
    expect(markup).not.toContain(`/jobs/${JOB_ID}/interest`);
    expect(markup).not.toContain(`/jobs/${JOB_ID}/pipeline`);
  });

  it("shows organization totals and formats last activity as M/D or a dash", () => {
    const markup = render([row(), row({ jobId: uuid(2), lastActivityAt: null })], {
      totalCount: 5,
    });
    expect(markup).toContain("5本");
    expect(markup).toContain("最終の動き: 7/10");
    expect(tagOf(markup, `job-last-move-${uuid(2)}`)).not.toBe("");
    expect(markup).toContain("—");
  });
  it("uses fg-muted instead of fg-faint for secondary text on ink-tint hover (D-200)", () => {
    const open = render([
      row({ week: { considered: 5, interested: 2, replied: 0 } }),
      row({ jobId: uuid(2), lastActivityAt: null }),
    ]);
    expect(tagOf(open, `job-last-move-${JOB_ID}`)).toContain("text-fg-muted");
    expect(tagOf(open, `job-last-move-${uuid(2)}`)).toContain("text-fg-muted");
    expect(open).toMatch(
      /<span class="wrap-break-word text-fg-muted text-legend">今週の検討<\/span>/,
    );
    const closed = render([row({ displayState: "closed", published: false })], { tab: "closed" });
    expect(tagOf(closed, `job-match-none-${JOB_ID}`)).toContain("text-fg-muted");
    for (const markup of [open, closed]) {
      const start = markup.indexOf('data-testid="jobs-list"');
      const list = markup.slice(start, markup.indexOf("</ul>", start));
      expect(list).toContain("hover:bg-ink-tint");
      expect(list).not.toContain("text-fg-faint");
    }
  });
});

describe("list container for in-page navigation", () => {
  /** The opening tag of the lens, whatever order its attributes come in. */
  const lensTag = (markup: string) => tagOf(markup, "jobs-lens");

  it("starts the list idle without relative positioning or pending indicators and keeps links available", () => {
    const markup = render([row()], {
      page: 2,
      pageCount: 3,
      summary: { total: 60, from: 21, to: 21 },
    });
    expect(lensTag(markup)).toContain('aria-busy="false"');
    expect(classesOf(markup, "jobs-lens")).not.toContain("relative");
    expect(markup.match(/data-testid="jobs-lens"/g)).toHaveLength(1);
    expect(markup).not.toContain('data-testid="tab-pending"');
    // The lens holds the bundle: range line, list and pager, in that order, inside it.
    const lensAt = markup.indexOf('data-testid="jobs-lens"');
    expect(markup.indexOf('data-testid="pagination-range"')).toBeGreaterThan(lensAt);
    expect(markup.indexOf('data-testid="jobs-list"')).toBeGreaterThan(lensAt);
    expect(markup.indexOf('aria-label="ページ送り"')).toBeGreaterThan(lensAt);
    for (const tab of ["open", "draft", "closed"]) {
      expect(tagOf(markup, `jobs-tab-${tab}`)).not.toContain("aria-busy");
      expect(tagOf(markup, `jobs-tab-${tab}`)).not.toContain("disabled");
    }
    for (const link of markup
      .slice(markup.indexOf('aria-label="ページ送り"'))
      .match(/<a [^>]*>/g) ?? []) {
      expect(link).not.toContain("aria-busy");
      expect(link).not.toContain("disabled");
    }
    expect(tagOf(markup, "jobs-owner-mine")).not.toContain("aria-busy");
    expect(tagOf(markup, "jobs-owner-select")).not.toContain("aria-busy");
  });

  it("wraps the empty state in the same container", () => {
    const markup = render([], {
      tab: "draft",
      totalCount: 1,
      counts: { open: 1, draft: 0, closed: 0 },
      summary: { total: 0, from: 1, to: 0 },
    });
    expect(lensTag(markup)).toContain('aria-busy="false"');
    const lensAt = markup.indexOf('data-testid="jobs-lens"');
    expect(markup.indexOf('data-testid="jobs-tab-empty"')).toBeGreaterThan(lensAt);
    expect(markup).not.toContain('data-testid="tab-pending"');
  });
});
