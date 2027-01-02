import { readdirSync, readFileSync } from "node:fs";
import { candidateDetailPausedPoint } from "@matchwire/edition";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseFragment } from "parse5";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { RequestEvaluationHand } from "../components/evaluation-request-hand";
import {
  candidateProfileSchema,
  CANDIDATE_PROFILE_VERSION,
  listVerifiableClaims,
} from "@matchwire/schema";
import { jaTestInstance, localeTestInstance } from "../i18n/test-instance";
import { attr, byTestId, childElements, classes, texts } from "../testing/markup-tree";
import { classesByTestId, STANDALONE_LINK_BOX } from "../testing/tag-classes";
import CandidateDetailPage from "./candidate-detail";
import type { Route } from "./+types/candidate-detail";

const table = vi.hoisted(() => ({ components: {} as Record<string, unknown> }));
vi.mock("../edition-web-fragment-table", () => ({
  get editionWebFragmentComponents() {
    return table.components;
  },
}));

/** The props the fake fragment was handed, one entry per render. */
const handed: object[] = [];

/** A fake fragment at the paused point: records what the page handed it and stands as a paragraph. */
function PausedFragment(props: object) {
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

const PERSON_ID = "33333333-3333-4333-8333-333333333333";
const JOB_ID = "44444444-4444-4444-8444-444444444444";
const EVALUATOR_ID = "66666666-6666-4666-8666-666666666666";

const requestForm = {
  members: [{ personId: EVALUATOR_ID, name: "Eva Reviewer" }],
  jobs: [{ jobId: JOB_ID, title: "SRE Lead" }],
};

const openPreferences = {
  desiredOccupations: ["Software Developer"],
  desiredLocations: ["JP-13"],
  desiredSalaryRows: [{ currency: "JPY", min: 9_000_000, max: 12_000_000, unit: "YEAR" as const }],
  desiredOfficeFrequency: { min: "office_1_2_days" as const, max: "office_3_4_days" as const },
  desiredEmploymentTypes: ["FULL_TIME" as const, "CONTRACTOR" as const],
};

const jobContext = {
  jobId: JOB_ID,
  title: "SRE Lead",
  assessment: {
    occupation: "match" as const,
    location: "inside" as const,
    salary: "no_row_for_currency" as const,
    workstyle: "inside" as const,
    employment: "match" as const,
  },
  conditions: {
    occupations: ["Software Developer"],
    anywhere: false,
    jobLocation: "JP-13",
    remote: "hybrid" as const,
    baseSalary: { currency: "USD", unit: "YEAR" as const, min: 100_000, max: 150_000 },
    employmentType: "FULL_TIME" as const,
  },
  fit: { kind: "pending" as const },
};

const baseLoaderData = {
  personId: PERSON_ID,
  kind: "identified",
  name: "Taro Candidate",
  // The loader always supplies the seat (ADR-0158); null = the initials chip.
  avatarUrl: null,
  work: [],
  skills: [],
  intent: {
    mobility: "actively_looking",
    sideJobDesire: "open" as const,
    availability: { earliestStartDate: "2026-10-01", weeklyHours: 20 },
  },
  preferences: openPreferences,
  poolContext: { watchlist: [], pools: [] },
  evaluation: null,
  itemEvaluations: [],
  verification: { canVerify: false, claims: [], badges: {} },
  isStaff: false,
  isSelf: false,
  job: null,
  jobOptions: [{ jobId: JOB_ID, title: "SRE Lead" }],
  proposal: [],
  proposalTerms: null,
  requestForm,
  openRequest: null,
  declines: [],
  requested: false,
  materials: [],
};

const REQUEST_ID = "77777777-7777-4777-8777-777777777777";

const openRequest = {
  requestId: REQUEST_ID,
  evaluatorPersonId: EVALUATOR_ID,
  createdAt: "2026-07-16T03:00:00.000Z",
};

function renderPage(view: Record<string, unknown> | null, i18n = jaTestInstance()): string {
  const loaderData = { metaTitle: "Taro Candidate — matchwire", view };
  const props = { loaderData, params: { personId: PERSON_ID } };
  const Stub = createRoutesStub([
    {
      path: "/candidates/:personId",
      Component: () => <CandidateDetailPage {...(props as unknown as Route.ComponentProps)} />,
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <Stub initialEntries={[`/candidates/${PERSON_ID}`]} />
    </I18nextProvider>,
  );
}

describe("inline not-found state for a null view", () => {
  it("shows not found inside the room instead of triggering the shell ErrorBoundary", () => {
    const markup = renderPage(null);
    expect(markup).toContain('data-testid="candidate-room-not-found"');
    expect(markup).toContain("リンクが古いか、候補者が手元から外れています。");
    // The room's own chrome is absent — no name header, no decision grid.
    expect(markup).not.toContain('data-testid="candidate-name"');
    expect(markup).not.toContain('data-testid="match-card"');
  });
});

describe("paused view without slots", () => {
  it("returns to the corresponding job room with job context", () => {
    const markup = renderPage({ kind: "paused", job: { jobId: JOB_ID, title: "SRE" } });
    expect(markup).toContain(`href="/jobs/${JOB_ID}"`);
    expect(markup).not.toContain('href="/pools"');
  });
});

describe("identity chip (ADR-0158)", () => {
  it("uses initials without avatarUrl and keeps only the name in candidate-name", () => {
    const markup = renderPage(baseLoaderData);
    expect(markup).toContain('data-testid="candidate-avatar"');
    expect(markup).toContain('data-testid="candidate-avatar-initial"');
    expect(markup).not.toContain('data-testid="candidate-avatar-image"');
    // The name span carries exactly the name — the chip is a decorated sibling.
    expect(markup).toMatch(/data-testid="candidate-name"[^>]*>Taro Candidate</);
  });

  it("renders a decorative header image with empty alt when avatarUrl exists", () => {
    const markup = renderPage({
      ...baseLoaderData,
      avatarUrl: "https://signed.example/avatars/p/display-2b3c4d5e.jpg",
    });
    expect(markup).toContain('data-testid="candidate-avatar-image"');
    expect(markup).toContain('alt=""');
    expect(markup).not.toContain('data-testid="candidate-avatar-initial"');
  });
});

function expectClosedRequestEvaluationToggle(markup: string) {
  expect(markup).not.toContain('data-testid="request-evaluation-link"');
  expect(markup).not.toContain(`/candidates/${PERSON_ID}/request-evaluation`);
  expect(markup).toContain('data-testid="request-evaluation-toggle"');
  expect(markup).toContain('aria-expanded="false"');
  expect(markup).not.toContain('data-testid="request-evaluation-form"');
}

describe("decision layout with content and rail", () => {
  it("uses two columns, puts the rail first through 940px, omits header navigation and collapses evaluation without an open request", () => {
    const markup = renderPage(baseLoaderData);
    expect(markup).toContain("--decision-cols:minmax(0,2fr) minmax(300px,1fr)");
    expect(markup).toContain("min-[941px]:grid-cols-(--decision-cols)");
    expect(markup).toContain("order-first");
    expect(markup).toContain("min-[941px]:order-last");
    // The old PageHeader action doors are gone — the hands live on the rail.
    expect(markup).not.toContain('data-testid="conversation-link"');
    expectClosedRequestEvaluationToggle(markup);
    expect(markup).not.toContain('data-testid="pending-request-state"');
    // The evaluation panel moved into the body flow; still one form.
    expect(markup).toContain('data-testid="evaluation-panel"');
  });
});

/** The text of one verdict cell in the room's match list (`match-verdict-<key>`). */
function verdictTextOf(markup: string, key: string): string {
  const at = markup.indexOf(`data-testid="match-verdict-${key}"`);
  expect(at).toBeGreaterThan(-1);
  return /^[^>]*>([^<]*)</.exec(markup.slice(at))?.[1] ?? "";
}

function renderHand(props: Partial<Parameters<typeof RequestEvaluationHand>[0]> = {}): string {
  const Stub = createRoutesStub([
    {
      path: "/candidates/:personId",
      Component: () => (
        <RequestEvaluationHand
          open
          onToggle={() => {}}
          form={requestForm}
          requested={false}
          {...props}
        />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={[`/candidates/${PERSON_ID}`]} />
    </I18nextProvider>,
  );
}

describe("inline evaluation requests in the rail", () => {
  it("expands shared fields, hidden action and request and cancel controls with unchanged test ids", () => {
    const markup = renderHand();
    expect(markup).toContain('data-testid="request-evaluation-form"');
    expect(markup).toContain('name="_action"');
    expect(markup).toContain('value="request-evaluation"');
    expect(markup).toContain('data-testid="request-evaluator-select"');
    expect(markup).toContain('data-testid="request-job-select"');
    expect(markup).toContain('data-testid="request-submit"');
    expect(markup).toContain('data-testid="request-cancel"');
    expect(markup).toContain("キャンセル");
    // Contextless: the placeholder stays the default — the job option
    // itself is NOT preselected.
    expect(markup).toContain('<option value="" selected="">求人を選択</option>');
    expect(markup).toContain(`<option value="${JOB_ID}">SRE Lead</option>`);
  });

  it("omits the closed form and sets aria-expanded=false", () => {
    const markup = renderHand({ open: false });
    expect(markup).toContain('aria-expanded="false"');
    expect(markup).not.toContain('data-testid="request-evaluation-form"');
  });

  it("preselects the job from the query", () => {
    const markup = renderHand({ defaultJobId: JOB_ID });
    expect(markup).toContain(`<option value="${JOB_ID}" selected="">SRE Lead</option>`);
  });

  it("replaces the form with form.noJobs without jobs", () => {
    const markup = renderHand({ form: { ...requestForm, jobs: [] } });
    expect(markup).toContain('data-testid="request-no-jobs"');
    expect(markup).not.toContain('data-testid="request-evaluation-form"');
  });

  it("replaces the form with form.noMembers without members", () => {
    const markup = renderHand({ form: { ...requestForm, members: [] } });
    expect(markup).toContain('data-testid="request-no-members"');
    expect(markup).not.toContain('data-testid="request-evaluation-form"');
  });

  it("shows only the submission confirmation for requested=1 (D4)", () => {
    const markup = renderHand({ open: false, requested: true });
    expect(markup).toContain('data-testid="request-sent-note"');
    expect(markup).toContain("評価依頼を送信しました。");
  });
});

describe("replaces the action with pending request details", () => {
  it("shows a chip, reviewer, date and ledger link instead of the request toggle for an open request", () => {
    // A date outside the current year is shown with its year.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-07-17T03:00:00.000Z") });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const markup = renderPage({ ...baseLoaderData, openRequest });
    expect(markup).toContain('data-testid="pending-request-state"');
    expect(markup).toContain('data-testid="pending-request-chip"');
    expect(markup).toContain("評価を依頼中");
    // SSR renders the UTC fallback zone — 2026-07-16T03:00Z is 7/16 there.
    expect(markup).toContain('data-testid="pending-request-note"');
    expect(markup).toContain("Eva Reviewerさんの番・7/16");
    expect(markup).toContain('data-testid="pending-request-ledger-link"');
    // The ledger's door stands alone under the note: the standalone box (D-212).
    expect(classesByTestId(markup, "pending-request-ledger-link")).toEqual(
      expect.arrayContaining([...STANDALONE_LINK_BOX, "text-meta"]),
    );
    expect(markup).toContain("/evaluation-requests?tab=sent");
    // The hand is REPLACED (no side-by-side) — no toggle, no inline form.
    expect(markup).not.toContain('data-testid="request-evaluation-toggle"');
    expect(markup).not.toContain('data-testid="request-evaluation-form"');
  });

  it("allows simultaneous pending and confirmation messages immediately after submission", () => {
    const markup = renderPage({ ...baseLoaderData, openRequest, requested: true });
    expect(markup).toContain('data-testid="pending-request-chip"');
    expect(markup).toContain('data-testid="request-sent-note"');
    expect(markup).toContain("評価依頼を送信しました。");
  });

  it("AC6: falls back to unknownMember when the reviewer leaves the roster", () => {
    const markup = renderPage({
      ...baseLoaderData,
      openRequest: { ...openRequest, evaluatorPersonId: "99999999-9999-4999-8999-999999999999" },
    });
    expect(markup).toContain('data-testid="pending-request-note"');
    expect(markup).toContain("（元メンバー）");
  });
});

describe("intent and preferences only while openToWork (EE18)", () => {
  it("formats minimum and maximum preferences by currency", () => {
    const markup = renderPage(baseLoaderData);
    expect(markup).toContain('data-testid="candidate-intent"');
    expect(markup).toContain("意欲と希望条件");
    // salaryRangeLabel renders a range of 9 to 12 million yen in units of 10,000 yen.
    expect(markup).toContain("900万円〜1,200万円");
    expect(markup).toContain("受け入れ:");
    // Legacy availability stays suppressed (stale values must not imply freshness).
    expect(markup).toContain("副業に前向き");
    expect(markup).not.toContain("稼働可能");
    expect(markup).not.toContain("2026-10-01");
  });

  it("shows separate job-change and side-work preferences without suggesting exclusive interest", () => {
    const markup = renderPage({
      ...baseLoaderData,
      intent: { ...baseLoaderData.intent, mobility: "not_looking", sideJobDesire: "open" },
    });
    expect(markup).toContain('data-testid="candidate-intent"');
    expect(markup).toContain("転職意欲なし");
    expect(markup).toContain("副業に前向き");
    expect(markup).not.toContain("副業のみ前向き");
  });

  it("joins preferred employment types using profile labels and list separators", () => {
    const markup = renderPage(baseLoaderData);
    expect(markup).toContain('data-testid="candidate-employment-types"');
    expect(markup).toContain("希望する雇用形態");
    expect(markup).toContain("正社員・業務委託");
  });

  it("omits the employment type row without preferences", () => {
    const { desiredEmploymentTypes: _types, ...withoutTypes } = openPreferences;
    const markup = renderPage({ ...baseLoaderData, preferences: withoutTypes });
    expect(markup).not.toContain('data-testid="candidate-employment-types"');
    expect(markup).not.toContain("希望する雇用形態");
  });

  it("uses two columns with headings up to half the container width and stacks values in narrower containers", () => {
    const section = byTestId(parseFragment(renderPage(baseLoaderData)), "candidate-intent");
    const [heading, box, ...rest] = childElements(section);
    expect(heading?.tagName).toBe("h2");
    expect(rest).toEqual([]);
    // The box whose width decides, and the list directly inside it.
    expect(classes(box)).toEqual(["@container"]);
    const [list, ...others] = childElements(box);
    expect(others).toEqual([]);
    expect(list?.tagName).toBe("dl");
    expect(classes(list)).toEqual(
      expect.arrayContaining([
        "grid",
        "grid-cols-1",
        "gap-y-1",
        "@3xs:grid-cols-(--pref-cols)",
        "@3xs:gap-x-4",
        "@3xs:gap-y-1.5",
      ]),
    );
    // The label column stops at half the box; it never takes its content's width.
    expect(attr(list, "style")).toBe("--pref-cols:fit-content(50%) minmax(0,1fr)");
    expect(attr(list, "style")).not.toContain("max-content");
    // Pairs in today's order, label then value, nothing between.
    const cells = childElements(list);
    expect(cells.map((cell) => cell.tagName)).toEqual([
      "dt",
      "dd",
      "dt",
      "dd",
      "dt",
      "dd",
      "dt",
      "dd",
      "dt",
      "dd",
      "dt",
      "dd",
    ]);
    expect(
      cells.filter((cell) => cell.tagName === "dd").map((cell) => attr(cell, "data-testid")),
    ).toEqual([
      undefined,
      "candidate-occupations",
      "candidate-locations",
      "candidate-salary",
      "candidate-office-frequency",
      "candidate-employment-types",
    ]);
    for (const label of cells.filter((cell) => cell.tagName === "dt")) {
      // Wraps inside its own box, and stands apart from the pair above when stacked.
      expect(classes(label)).toEqual(
        expect.arrayContaining(["min-w-0", "wrap-break-word", "@max-3xs:not-first:mt-2"]),
      );
    }
    for (const value of cells.filter((cell) => cell.tagName === "dd")) {
      expect(classes(value)).toEqual(expect.arrayContaining(["min-w-0", "break-words"]));
    }
  });

  it("hides intent and preferences outside openToWork", () => {
    const { intent: _intent, preferences: _preferences, ...closed } = baseLoaderData;
    const markup = renderPage(closed);
    expect(markup).not.toContain('data-testid="candidate-intent"');
    expect(markup).not.toContain("900万円");
    expect(markup).not.toContain('data-testid="candidate-employment-types"');
  });
});

function expectEmploymentRow(markup: string) {
  expect(markup).toContain("雇用形態");
  expect(markup).toContain("正社員");
  expect(markup).toContain("業務委託");
  expect(markup.indexOf('data-testid="match-row-employment"')).toBeGreaterThan(
    markup.indexOf('data-testid="match-row-workstyle"'),
  );
}

function expectStackFitsRail(markup: string) {
  const cardAt = markup.indexOf('data-testid="match-card"');
  const card = markup.slice(cardAt, markup.indexOf("</section>", cardAt));
  expect(card).not.toContain("overflow-x-auto");
  expect(card).not.toContain("<table");
}

describe("job comparison in the first rail section", () => {
  it("shows five stacked rows with loader verdicts for an open candidate with job context", () => {
    const markup = renderPage({ ...baseLoaderData, job: jobContext, jobOptions: [] });
    expect(markup).toContain('data-testid="room-match-list"');
    for (const key of ["occupation", "location", "salary", "workstyle", "employment"]) {
      expect(markup).toContain(`data-testid="match-row-${key}"`);
    }
    // Verdict words (never color alone) rendered from the loader's fold.
    expect(markup).toContain("一致");
    // The occupation cell already says “Match”, so check the location verdict
    // on its own cell: the text of `match-verdict-location` is the whole word.
    expect(verdictTextOf(markup, "location")).toBe("一致");
    expect(markup).toContain("通貨が違うため照合なし");
    expect(markup).toContain("重なります");
    expectEmploymentRow(markup);
    // Each row leads with item + verdict: the verdict node precedes the
    // labelled value lines, so both are readable without any scroll.
    for (const key of ["occupation", "location", "salary", "workstyle", "employment"]) {
      const rowAt = markup.indexOf(`data-testid="match-row-${key}"`);
      const verdictAt = markup.indexOf(`data-testid="match-verdict-${key}"`);
      const valueAt = markup.indexOf("求人の条件", rowAt);
      expect(verdictAt).toBeGreaterThan(rowAt);
      expect(valueAt).toBeGreaterThan(-1);
      expect(verdictAt).toBeLessThan(valueAt);
    }
    // The stack fits the rail: no sideways scroller, no <table> inside the
    // match card (scoped to its section — other faces may scroll their own).
    expectStackFitsRail(markup);
  });

  it("labels undeclared dimensions distinctly from outside", () => {
    const markup = renderPage({
      ...baseLoaderData,
      job: {
        ...jobContext,
        assessment: {
          occupation: "not_declared" as const,
          location: "not_declared" as const,
          salary: "not_declared" as const,
          workstyle: "not_declared" as const,
          employment: "not_declared" as const,
        },
      },
      jobOptions: [],
    });
    expect(markup).toContain('data-testid="room-match-list"');
    expect(markup).toContain("未宣言");
    // An unknown never wears the mismatch words.
    expect(markup).not.toContain("不一致");
    expect(markup).not.toContain("重なりません");
  });

  it("replaces the table with the EE18 notice for closed candidates", () => {
    const { intent: _intent, preferences: _preferences, ...closed } = baseLoaderData;
    const markup = renderPage({
      ...closed,
      job: { ...jobContext, assessment: null },
      jobOptions: [],
    });
    expect(markup).not.toContain('data-testid="room-match-list"');
    expect(markup).toContain('data-testid="match-closed-note"');
    expect(markup).toContain(
      "転職意欲を公開している候補者にだけ、意欲と働き方の条件が表示されます。",
    );
  });

  it("prompts for a job and offers formed pairs without job context", () => {
    const markup = renderPage(baseLoaderData);
    expect(markup).toContain('data-testid="job-prompt"');
    expect(markup).toContain("どの求人として見ますか");
    expect(markup).toContain("SRE Lead");
    expect(markup).not.toContain('data-testid="room-match-list"');
  });

  it("explains prerequisites instead of showing an empty job picker (ADR-0143)", () => {
    const markup = renderPage({ ...baseLoaderData, jobOptions: [] });
    expect(markup).toContain('data-testid="job-prompt"');
    expect(markup).toContain('data-testid="job-prompt-empty"');
    expect(markup).toContain("選べる求人はまだありません。");
    expect(markup).not.toContain('data-testid="job-prompt-select"');
  });
});

describe("registered conditions in the first rail section", () => {
  const jobConditions = [
    { id: "c1", text: "Can work in Hokkaido", state: "does_not_apply" as const },
    {
      id: "c2",
      text: "At least three years of professional Go experience",
      state: "not_automated" as const,
    },
    { id: "c3", text: "Fully remote work is unavailable", state: "applies" as const },
  ];

  it("shows original text and status after room-match-list when jobConditions are supplied", () => {
    const markup = renderPage({
      ...baseLoaderData,
      job: { ...jobContext, jobConditions },
      jobOptions: [],
    });
    const listAt = markup.indexOf('data-testid="room-condition-list"');
    expect(listAt).toBeGreaterThan(markup.indexOf('data-testid="room-match-list"'));
    expect(markup).toContain("登録した条件");
    for (const row of jobConditions) {
      expect(markup).toContain(row.text);
      expect(markup).toContain(`data-testid="match-row-condition-${row.id}"`);
    }
    const verdictOf = (id: string) => {
      const at = markup.indexOf(`data-testid="match-verdict-condition-${id}"`);
      return markup.slice(at, markup.indexOf("</dd>", at));
    };
    expect(verdictOf("c1")).toContain("該当せず");
    expect(verdictOf("c2")).toContain("自動処理の対象外");
    expect(verdictOf("c3")).toContain("該当");
    // The five-axis stack is untouched: same keys, same order, still five.
    for (const key of ["occupation", "location", "salary", "workstyle", "employment"]) {
      expect(markup).toContain(`data-testid="match-row-${key}"`);
    }
  });

  it("omits the entire conditions section without rows", () => {
    const without = renderPage({ ...baseLoaderData, job: jobContext, jobOptions: [] });
    const empty = renderPage({
      ...baseLoaderData,
      job: { ...jobContext, jobConditions: [] },
      jobOptions: [],
    });
    expect(empty).toBe(without);
    expect(without).not.toContain('data-testid="room-condition-list"');
    expect(without).not.toContain("登録した条件");
  });

  it("hides conditions outside openToWork like the comparison", () => {
    const { intent: _intent, preferences: _preferences, ...closed } = baseLoaderData;
    const markup = renderPage({
      ...closed,
      job: { ...jobContext, assessment: null },
      jobOptions: [],
    });
    expect(markup).not.toContain('data-testid="room-condition-list"');
    expect(markup).toContain('data-testid="match-closed-note"');
  });
});

describe("concurrent candidacies in the first rail section", () => {
  it("names the concurrent job without linking it", () => {
    const markup = renderPage({
      ...baseLoaderData,
      job: { ...jobContext, concurrent: { otherJobTitle: "Backend development" } },
      jobOptions: [],
    });
    expect(markup).toContain('data-testid="room-concurrent-note"');
    expect(markup).toContain("Backend developmentで選考進行中");
    expect(markup).not.toContain("本人応募");
    // One line of text — no link, no chip, no cross-job history panel.
    expect(markup).not.toContain('data-testid="room-concurrent-history"');
  });

  it("omits the concurrent note without changing the comparison", () => {
    const markup = renderPage({ ...baseLoaderData, job: jobContext, jobOptions: [] });
    expect(markup).toContain('data-testid="room-match-list"');
    expect(markup).not.toContain('data-testid="room-concurrent-note"');
  });

  it("shows concurrent candidacies alongside the EE18 notice even outside openToWork", () => {
    const { intent: _intent, preferences: _preferences, ...closed } = baseLoaderData;
    const markup = renderPage({
      ...closed,
      job: {
        ...jobContext,
        assessment: null,
        concurrent: { otherJobTitle: "Backend development" },
      },
      jobOptions: [],
    });
    expect(markup).toContain('data-testid="match-closed-note"');
    expect(markup).toContain('data-testid="room-concurrent-note"');
  });
});

describe("decline context and status", () => {
  it("names the other declined job in a text-only note", () => {
    const markup = renderPage({
      ...baseLoaderData,
      job: { ...jobContext, declinedElsewhere: { otherJobTitle: "Another PM" } },
      jobOptions: [],
    });
    expect(markup).toContain('data-testid="room-decline-elsewhere-note"');
    expect(markup).toContain("Another PMで見送り歴あり");
  });

  it("omits the note without declinedElsewhere", () => {
    const markup = renderPage({ ...baseLoaderData, job: jobContext, jobOptions: [] });
    expect(markup).not.toContain('data-testid="room-decline-elsewhere-note"');
  });

  it("lists active declines with kind, title, note and author and only the release trigger during SSR", () => {
    const markup = renderPage({
      ...baseLoaderData,
      declines: [
        {
          id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
          jobId: JOB_ID,
          agreementId: null,
          jobTitle: "SRE Lead",
          kind: "company_unfit",
          note: "Decision note",
          resumeAt: null,
          createdAt: new Date("2026-07-01T00:00:00Z"),
          decidedByName: "Smith Recruiter",
        },
      ],
    });
    expect(markup).toContain('data-testid="room-declines"');
    expect(markup).toContain("会社として合わない");
    expect(markup).toContain("SRE Lead");
    expect(markup).toContain("Decision note");
    expect(markup).toContain("Smith Recruiter");
    expect(markup).toContain(
      'data-testid="room-decline-release-dddddddd-dddd-4ddd-8ddd-dddddddddddd"',
    );
    // Two-step: the confirm form does not exist in initial SSR markup.
    expect(markup).not.toContain('value="release-decline"');
  });

  it("labels agreement declines after the kind and reuses job test ids and release controls", () => {
    const markup = renderPage({
      ...baseLoaderData,
      declines: [
        {
          id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
          jobId: null,
          agreementId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          jobTitle: null,
          kind: "company_unfit",
          note: "Cannot proceed on the agreed terms",
          resumeAt: null,
          createdAt: new Date("2026-07-01T00:00:00Z"),
          decidedByName: "Smith Recruiter",
        },
      ],
    });
    expect(markup).toContain('data-testid="room-decline-eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"');
    const row = markup.slice(markup.indexOf('data-testid="room-decline-eeeeeeee'));
    expect(row).toContain("会社として合わない");
    expect(row.indexOf(" — 合意した条件")).toBeGreaterThan(row.indexOf("会社として合わない"));
    expect(row).toContain("Cannot proceed on the agreed terms");
    expect(markup).toContain(
      'data-testid="room-decline-release-eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"',
    );
    // Whether the seat raises the context line is the loader's call — pinned in
    // the integration suite, where the loader runs.
  });

  it("omits the status section entirely without declines", () => {
    const markup = renderPage(baseLoaderData);
    expect(markup).not.toContain('data-testid="room-declines"');
  });
});

function expectTermsRowAlone() {
  const alone = renderPage({ ...baseLoaderData, proposalTerms: { current: null } });
  expect(alone).toContain('data-testid="room-propose-row-terms"');
  expect(alone).not.toContain('data-testid="room-propose-none"');
}

describe("proposals as the only employer match action in the third rail section (D-058)", () => {
  /** The proposal card's own markup — the page's other forms stay out of the assertion. */
  const proposeSection = (markup: string): string => {
    const start = markup.indexOf('data-testid="room-propose"');
    const end = markup.indexOf('data-testid="room-propose-consequence"', start);
    return markup.slice(start, end === -1 ? undefined : end);
  };
  /** The row's checkbox tag, attribute order aside. */
  const checkboxTag = (markup: string, jobId: string): string =>
    markup.match(new RegExp(`<input[^>]*data-testid="room-propose-check-${jobId}"[^>]*>`))?.[0] ??
    "";
  const JOB_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const JOB_C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const facts = {
    title: "SRE Lead",
    summary: null,
    baseSalary: { currency: "JPY", unit: "YEAR" as const, min: 9_000_000, max: 12_000_000 },
    published: true,
  };
  const assessment = {
    occupation: "match" as const,
    location: "inside" as const,
    salary: "inside" as const,
    workstyle: "inside" as const,
    employment: "match" as const,
  };
  const proposable = {
    jobId: JOB_ID,
    title: "SRE Lead",
    proposable: true,
    origin: { kind: "matched" as const, at: "2026-07-10T03:00:00.000Z" },
    current: null,
    facts,
    assessment,
  };

  it("keeps only hidden initials and the name in h1 and renders staff, origin and notes as siblings", () => {
    const markup = renderPage({
      ...baseLoaderData,
      isStaff: true,
      proposal: [
        {
          ...proposable,
          origin: { kind: "expressed_interest" as const, at: "2026-07-10T03:00:00.000Z" },
          note: "I would like to hear more",
        },
      ],
    });
    const h1Start = markup.indexOf("<h1");
    const h1End = markup.indexOf("</h1>", h1Start);
    expect(h1Start).toBeGreaterThan(-1);
    const h1 = markup.slice(h1Start, h1End);
    expect(h1).toContain('data-testid="candidate-name"');
    expect(h1).toContain('aria-hidden="true"'); // the avatar seat, decoration only
    expect(h1).not.toContain('data-testid="staff-badge"');
    expect(h1).not.toContain(`data-testid="room-origin-${JOB_ID}"`);
    expect(h1).not.toContain(`data-testid="room-note-${JOB_ID}"`);
    // ...and they still render, after the h1, on the same header row.
    const after = markup.slice(h1End);
    expect(after.indexOf('data-testid="staff-badge"')).toBeGreaterThan(-1);
    expect(after.indexOf(`data-testid="room-origin-${JOB_ID}"`)).toBeGreaterThan(-1);
    expect(after.indexOf(`data-testid="room-note-${JOB_ID}"`)).toBeGreaterThan(-1);
    expect(after.indexOf('data-testid="staff-badge"')).toBeLessThan(after.indexOf("</header>"));
  });

  it("shows title, public range, origin, comparison and checkbox per row without a message field", () => {
    const markup = renderPage({ ...baseLoaderData, proposal: [proposable] });
    expect(markup).toContain('data-testid="room-propose"');
    expect(markup).toContain(`data-testid="room-propose-check-${JOB_ID}"`);
    expect(markup).toContain(`data-testid="room-propose-origin-${JOB_ID}"`);
    expect(markup).toContain("マッチング・");
    expect(markup).toContain(`data-testid="room-propose-fit-${JOB_ID}"`);
    expect(markup).toContain("照合: 希望に一致");
    expect(markup).toContain('data-testid="room-propose-submit"');
    expect(markup).toContain("求人を選んで提案する");
    expect(markup).toContain('name="_action" value="propose"');
    expect(markup).toContain('data-testid="room-propose-consequence"');
    expect(markup).toContain("一言は添えられません。");
    // No message field, no retired interest verb.
    expect(proposeSection(markup)).not.toContain("<textarea");
    expect(markup).not.toContain("room-interest");
    // The headline carries the same origin (ADR-0143's arm), dated.
    expect(markup).toContain(`data-testid="room-origin-${JOB_ID}"`);
    expect(markup).toContain("SRE Leadにマッチング・");
    // No note sent: no quote.
    expect(markup).not.toContain(`data-testid="room-note-${JOB_ID}"`);
  });

  it("quotes supplied candidate interest messages under the origin chip with attribution", () => {
    const markup = renderPage({
      ...baseLoaderData,
      proposal: [
        {
          ...proposable,
          origin: { kind: "expressed_interest" as const, at: "2026-07-10T03:00:00.000Z" },
          note: "I am interested in your infrastructure renewal.",
        },
        { ...proposable, jobId: JOB_B, title: "Data Platform" },
      ],
    });
    expect(markup).toContain(`data-testid="room-note-${JOB_ID}"`);
    expect(markup).toContain("候補者から: I am interested in your infrastructure renewal.");
    expect(markup).not.toContain(`data-testid="room-note-${JOB_B}"`);
    expect(markup.indexOf(`data-testid="room-origin-${JOB_ID}"`)).toBeLessThan(
      markup.indexOf(`data-testid="room-note-${JOB_ID}"`),
    );
  });

  it("names mismatched dimensions and indicates that the others match", () => {
    const markup = renderPage({
      ...baseLoaderData,
      proposal: [{ ...proposable, assessment: { ...assessment, salary: "outside" as const } }],
    });
    expect(markup).toContain("照合: 年収は不一致、ほかは一致");
  });

  it("disables ineligible rows without revealing reasons or comparisons", () => {
    const markup = renderPage({
      ...baseLoaderData,
      proposal: [{ ...proposable, jobId: JOB_B, proposable: false }],
    });
    expect(markup).toContain(`data-testid="room-propose-cannot-${JOB_B}"`);
    expect(markup).toContain("提案できません");
    expect(markup).not.toContain(`data-testid="room-propose-fit-${JOB_B}"`);
    expect(checkboxTag(markup, JOB_B)).toMatch(/\bdisabled\b/);
  });

  it("disables pending and mutual chips but allows resubmission for declined rows", () => {
    const markup = renderPage({
      ...baseLoaderData,
      proposal: [
        { ...proposable, current: { state: "waiting", at: "2026-07-12T03:00:00.000Z" } },
        {
          ...proposable,
          jobId: JOB_B,
          current: {
            state: "mutual",
            at: "2026-07-13T03:00:00.000Z",
            threadId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
          },
        },
        {
          ...proposable,
          jobId: JOB_C,
          current: { state: "passed", at: "2026-07-14T03:00:00.000Z" },
        },
      ],
    });
    expect(markup).toContain(`data-testid="room-propose-waiting-${JOB_ID}"`);
    expect(markup).toContain("答え待ち");
    expect(checkboxTag(markup, JOB_ID)).toMatch(/\bdisabled\b/);
    expect(markup).toContain(`data-testid="room-propose-mutual-${JOB_B}"`);
    expect(markup).toContain("両想い");
    expect(markup).toContain('href="/messages/dddddddd-dddd-4ddd-8ddd-dddddddddddd"');
    expect(checkboxTag(markup, JOB_B)).toMatch(/\bdisabled\b/);
    expect(markup).toContain(`data-testid="room-propose-passed-${JOB_C}"`);
    expect(markup).toContain("もう一度提案できます");
    expect(checkboxTag(markup, JOB_C)).not.toBe("");
    expect(checkboxTag(markup, JOB_C)).not.toMatch(/\bdisabled\b/);
  });

  it("offers independent terms last and reports a pass without promising another proposal (D-062)", () => {
    const fresh = renderPage({
      ...baseLoaderData,
      proposal: [proposable],
      proposalTerms: { current: null },
    });
    expect(fresh).toContain('data-testid="room-propose-row-terms"');
    expect(fresh).toContain("求人によらない条件で");
    expect(fresh).toContain('data-testid="room-propose-terms-brief"');
    expect(fresh).not.toContain('data-testid="room-propose-fit-terms"');
    expect(fresh).not.toContain('data-testid="room-propose-cannot-terms"');
    expect(checkboxTag(fresh, "terms")).not.toBe("");
    expect(checkboxTag(fresh, "terms")).not.toMatch(/\bdisabled\b/);
    expect(checkboxTag(fresh, "terms")).toContain('name="terms"');
    // The terms row sits after the job rows.
    expect(fresh.indexOf('data-testid="room-propose-row-terms"')).toBeGreaterThan(
      fresh.indexOf(`data-testid="room-propose-row-${JOB_ID}"`),
    );

    const waiting = renderPage({
      ...baseLoaderData,
      proposal: [proposable],
      proposalTerms: { current: { state: "waiting", at: "2026-07-12T03:00:00.000Z" } },
    });
    expect(waiting).toContain('data-testid="room-propose-waiting-terms"');
    expect(checkboxTag(waiting, "terms")).toMatch(/\bdisabled\b/);

    const mutual = renderPage({
      ...baseLoaderData,
      proposal: [proposable],
      proposalTerms: {
        current: {
          state: "mutual",
          at: "2026-07-13T03:00:00.000Z",
          threadId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
        },
      },
    });
    expect(mutual).toContain('data-testid="room-propose-mutual-terms"');
    expect(mutual).toContain('data-testid="room-propose-chat-terms"');
    expect(classesByTestId(mutual, "room-propose-chat-terms")).toEqual(
      expect.arrayContaining([...STANDALONE_LINK_BOX, "text-meta"]),
    );
    expect(mutual).toContain('href="/messages/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"');
    expect(checkboxTag(mutual, "terms")).toMatch(/\bdisabled\b/);

    const passed = renderPage({
      ...baseLoaderData,
      proposal: [proposable],
      proposalTerms: { current: { state: "passed", at: "2026-07-14T03:00:00.000Z" } },
    });
    expect(passed).toContain('data-testid="room-propose-passed-terms"');
    expect(passed).toContain("見送り2026/07/14");
    expect(passed).not.toContain("もう一度提案できます");
    expect(checkboxTag(passed, "terms")).not.toMatch(/\bdisabled\b/);

    // Terms alone (no visible published job rows): the row still stands, no "none" line.
    expectTermsRowAlone();
  });

  it("explains why proposals are unavailable without formed pairs instead of showing rows", () => {
    const markup = renderPage(baseLoaderData);
    expect(markup).toContain('data-testid="room-propose-none"');
    expect(markup).toContain("いま提案できる求人はありません。");
    expect(markup).not.toContain('data-testid="room-propose-submit"');
  });

  it("omits proposals on the viewer's own page", () => {
    const markup = renderPage({ ...baseLoaderData, isSelf: true, proposal: [proposable] });
    expect(markup).not.toContain('data-testid="room-propose"');
  });
});

describe("renamed watchlist action", () => {
  it("shows the save action and its effect without the old label or star", () => {
    const markup = renderPage(baseLoaderData);
    expect(markup).toContain("手元に置く");
    expect(markup).toContain("自社の記録にだけ残ります。相手には伝わりません。");
    expect(markup).toContain(`data-testid="watchlist-toggle-${PERSON_ID}"`);
    expect(markup).toContain('aria-pressed="false"');
    expect(markup).not.toContain("気になる");
    expect(markup).not.toContain("★");
    expect(markup).not.toContain("☆");
  });

  it("shows removal with aria-pressed=true after saving", () => {
    const markup = renderPage({
      ...baseLoaderData,
      poolContext: { watchlist: [PERSON_ID], pools: [] },
    });
    expect(markup).toContain("手元から外す");
    expect(markup).toContain('aria-pressed="true"');
  });
});

describe("uses a single add-to-pool button", () => {
  const POOL_ID = "88888888-8888-4888-8888-888888888888";
  const buttonTag = (markup: string): string | undefined =>
    markup.match(/<button\b[^>]*>/g)?.find((tag) => tag.includes(`pool-add-${PERSON_ID}`));

  it("shows a menu button instead of a select for one pool", () => {
    const markup = renderPage({
      ...baseLoaderData,
      poolContext: { watchlist: [], pools: [{ id: POOL_ID, name: "Infrastructure candidate" }] },
    });
    const tag = buttonTag(markup);
    expect(tag).toBeDefined();
    expect(tag).toContain('aria-haspopup="menu"');
    // The button's name is its visible words; no second name stands beside it.
    expect(tag).not.toContain("aria-label");
    expect(markup).toContain("プールに追加");
    expect(markup).not.toMatch(/<select\b[^>]*name="poolId"/);
    // The closed face names no pool: the names are read in the opened list.
    expect(markup).not.toContain("Infrastructure candidate");
  });

  it("renders nothing without pools", () => {
    const markup = renderPage(baseLoaderData);
    expect(buttonTag(markup)).toBeUndefined();
    expect(markup).not.toContain("プールに追加");
  });
});

describe("shared assessment imports prevent duplicate web logic", () => {
  const ROUTES_DIR = dirname(fileURLToPath(import.meta.url));
  // No second matching implementation in the web path: neither the full
  // fold nor any per-axis mirror is called anywhere verdicts travel —
  // display code formats columns only. The list grows with every new
  // verdict-carrying module.
  const BANNED = [
    "matchesCandidateSearchFacets",
    "desiredOccupationsWithinFacet",
    "officeFrequencyWithinFacet",
    "desiredSalariesWithinFacetRow",
    "candidateSearchFacetsForPosting",
  ];

  it("imports assessCandidateAgainstPosting without calling predicate mirrors", () => {
    const source = readFileSync(join(ROUTES_DIR, "candidate-detail.tsx"), "utf-8");
    // The ONE verdict source: the schema fold, imported by name.
    expect(source).toContain("assessCandidateAgainstPosting");
    expect(source).toContain('from "@matchwire/schema"');
    for (const banned of BANNED) {
      expect(source, `web route must not call ${banned}`).not.toContain(banned);
    }
  });

  it("keeps room components presentational without folds or predicates", () => {
    const roomDir = join(ROUTES_DIR, "..", "components", "candidate-room");
    for (const file of readdirSync(roomDir)) {
      const source = readFileSync(join(roomDir, file), "utf-8");
      for (const banned of [...BANNED, "assessCandidateAgainstPosting(", "assessmentReading("]) {
        expect(source, `candidate-room/${file} must not call ${banned}`).not.toContain(banned);
      }
    }
  });

  it("keeps shared labels presentational without predicates or verdict folds", () => {
    const source = readFileSync(
      join(ROUTES_DIR, "..", "components", "assessment-labels.ts"),
      "utf-8",
    );
    for (const banned of [...BANNED, "assessCandidateAgainstPosting", "assessmentReading"]) {
      expect(source, `assessment-labels must not call ${banned}`).not.toContain(banned);
    }
  });

  it("loads verdicts through assessCandidateAgainstPosting and assessmentReading without internal predicates", () => {
    const source = readFileSync(join(ROUTES_DIR, "..", "employer-decisions.server.ts"), "utf-8");
    // The ONE fold pair the web may call — same oracle as the room's table.
    expect(source).toContain("assessCandidateAgainstPosting");
    expect(source).toContain("assessmentReading");
    for (const banned of BANNED) {
      expect(source, `employer-decisions.server must not call ${banned}`).not.toContain(banned);
    }
  });

  it("keeps advance cards presentational and sources labels from shared code", () => {
    const source = readFileSync(
      join(ROUTES_DIR, "..", "components", "employer-decision-card.tsx"),
      "utf-8",
    );
    for (const banned of [...BANNED, "assessCandidateAgainstPosting(", "assessmentReading("]) {
      expect(source, `employer-decision-card must not call ${banned}`).not.toContain(banned);
    }
  });
});

function expectVerdictWithEvidence(markup: string) {
  expect(markup).toContain("合う");
  expect(markup).toContain('data-testid="match-evidence-meet-1"');
  expect(markup).toContain("Profile cites infrastructure design leadership.");
}

function expectPinnedCriteriaBasis(markup: string) {
  const basisAt = markup.indexOf('data-testid="criteria-basis"');
  expect(basisAt).toBeGreaterThan(-1);
  const basis = markup.slice(basisAt, markup.indexOf("</p>", basisAt));
  expect(basis).toContain("ブリーフv2");
  expect(basis).toContain("v5");
}

describe("fit table and both banners in the first rail section", () => {
  const readyFit = {
    kind: "ready" as const,
    fit: {
      reading: "even" as const,
      supports: 1,
      unknown: 1,
      briefVersion: 2,
      profileVersion: 5,
      generatedAt: "2026-07-28T06:00:00.000Z",
      judgments: [
        {
          id: "meet-1",
          kind: "meet" as const,
          text: "Can explain design decisions",
          verdict: "supports" as const,
          evidence: "Profile cites infrastructure design leadership.",
        },
        {
          id: "decline-1",
          kind: "decline" as const,
          text: "Seeking management only",
          verdict: "unknown" as const,
          evidence: null,
        },
      ],
    },
  };

  const notes = {
    version: 4,
    salaryLatitude: "適任なら950万円まで",
    talkingPoints: [
      { kind: "talking", text: "研修制度" },
      { kind: "talking", text: "業務の裁量\n使わない表現: 記入例" },
      { kind: "avoid", text: "<b>昇進確約</b>" },
    ],
  };

  it("pairs the disclosed salary with current latitude without changing the report or public comparison", () => {
    const job = {
      ...jobContext,
      fit: readyFit,
      assessment: { ...jobContext.assessment, salary: "outside" },
      reading: "even",
      conditions: {
        ...jobContext.conditions,
        baseSalary: { currency: "JPY", unit: "YEAR", min: 6_000_000, max: 9_000_000 },
      },
    };
    const data = {
      ...baseLoaderData,
      preferences: {
        ...openPreferences,
        desiredSalaryRows: [{ currency: "JPY", min: 9_500_000, unit: "YEAR" }],
      },
    };
    const before = parseFragment(renderPage({ ...data, job }));
    const markup = renderPage({ ...data, job: { ...job, briefNotes: notes } });
    const after = parseFragment(markup);
    expect(texts(byTestId(after, "brief-notes"))).toEqual([
      "社内で確認すること・現在のブリーフv4",
      "希望年収",
      "950万円〜",
      "年収の裁量",
      notes.salaryLatitude,
      "話す内容と注意点",
      "研修制度\n\n業務の裁量\n使わない表現: 記入例",
      "使わない表現",
      "<b>昇進確約</b>",
    ]);
    expect(markup).not.toContain("<b>昇進確約</b>");
    expectPinnedCriteriaBasis(markup);
    expect(texts(byTestId(after, "match-verdict-salary"))).toContain("不一致");
    for (const id of [
      "match-band-fit",
      "criteria-list",
      "match-band-conditions",
      "room-match-list",
    ]) {
      expect(texts(byTestId(after, id))).toEqual(texts(byTestId(before, id)));
    }
  });

  it.each([
    ["en", "Expressions we never use"],
    ["zh-Hans", "不使用的表达"],
    ["zh-Hant", "不使用的表達"],
  ] as const)(
    "labels only the company warning in %s and leaves handwritten text intact",
    (locale, label) => {
      const page = parseFragment(
        renderPage(
          { ...baseLoaderData, job: { ...jobContext, briefNotes: notes } },
          localeTestInstance(locale),
        ),
      );
      expect(texts(byTestId(page, "brief-notes")).slice(-3)).toEqual([
        "研修制度\n\n業務の裁量\n使わない表現: 記入例",
        label,
        "<b>昇進確約</b>",
      ]);
    },
  );

  it("shows the available note while waiting or without criteria and never guesses a salary", () => {
    for (const preferences of [undefined, { ...openPreferences, desiredSalaryRows: [] }]) {
      const job = {
        ...jobContext,
        assessment: preferences ? jobContext.assessment : null,
        briefNotes: { ...notes, talkingPoints: [] },
      };
      const page = parseFragment(renderPage({ ...baseLoaderData, preferences, job }));
      expect(texts(byTestId(page, "brief-notes"))).toEqual([
        "社内で確認すること・現在のブリーフv4",
        "年収の裁量",
        notes.salaryLatitude,
      ]);
    }
    const page = parseFragment(
      renderPage({
        ...baseLoaderData,
        job: {
          ...jobContext,
          fit: { kind: "no_brief" },
          briefNotes: { ...notes, salaryLatitude: null },
        },
      }),
    );
    expect(texts(byTestId(page, "brief-notes"))).toEqual([
      "社内で確認すること・現在のブリーフv4",
      "話す内容と注意点",
      "研修制度\n\n業務の裁量\n使わない表現: 記入例",
      "使わない表現",
      "<b>昇進確約</b>",
    ]);
    expect(texts(byTestId(page, "criteria-no-brief"))).toContain(
      "会う基準も見送る条件も設定されていません。",
    );
    expect(renderPage({ ...baseLoaderData, job: jobContext })).not.toContain(
      'data-testid="brief-notes"',
    );
  });

  it("renders banner A, matches before questions, base rows and banner B as distinct nodes when ready", () => {
    const markup = renderPage({
      ...baseLoaderData,
      job: { ...jobContext, fit: readyFit },
      jobOptions: [],
    });
    expect(markup).toContain('data-testid="match-band-fit"');
    expect(markup).toContain("求人との適合");
    expect(markup).toContain("合う根拠1・確認1");
    expect(markup).toContain('data-testid="criteria-list"');
    expect(markup).toContain('data-testid="match-row-meet-1"');
    expect(markup).toContain('data-testid="match-row-decline-1"');
    // Order supports rows before unknown rows.
    expect(markup.indexOf('data-testid="match-row-meet-1"')).toBeLessThan(
      markup.indexOf('data-testid="match-row-decline-1"'),
    );
    // Verdict followed by one sentence of supporting evidence.
    expectVerdictWithEvidence(markup);
    // Base rows show the stored snapshot, independent of current loader values.
    expectPinnedCriteriaBasis(markup);
    // Without an explanation there is no search evidence slot.
    expect(markup).not.toContain('data-testid="criteria-counterfactual"');
    // Band B.
    expect(markup).toContain('data-testid="match-band-conditions"');
    expect(markup).toContain("候補者側条件との整合");
  });

  it("shows a pending message or a missing brief notice and link", () => {
    const pending = renderPage({ ...baseLoaderData, job: jobContext, jobOptions: [] });
    expect(pending).toContain('data-testid="criteria-pending"');
    expect(pending).toContain("判定を準備しています");
    expect(pending).not.toContain('data-testid="criteria-list"');

    const noBrief = renderPage({
      ...baseLoaderData,
      job: { ...jobContext, fit: { kind: "no_brief" as const } },
      jobOptions: [],
    });
    expect(noBrief).toContain('data-testid="criteria-no-brief"');
    expect(noBrief).toContain('data-testid="criteria-brief-door"');
    expect(noBrief).toContain(`/jobs/${JOB_ID}/tell`);
  });

  it("retains banner A and the table outside openToWork but hides banner B and four dimensions", () => {
    const { intent: _intent, preferences: _preferences, ...closed } = baseLoaderData;
    const markup = renderPage({
      ...closed,
      job: { ...jobContext, assessment: null, fit: readyFit },
      jobOptions: [],
    });
    expect(markup).toContain('data-testid="match-band-fit"');
    expect(markup).toContain('data-testid="criteria-list"');
    expect(markup).not.toContain('data-testid="match-band-conditions"');
    expect(markup).toContain('data-testid="match-closed-note"');
  });
});

describe("team evaluation summary alongside quick ratings", () => {
  const REQUEST_A = "aaaaaaaa-1111-4111-8111-111111111111";
  const REQUEST_B = "bbbbbbbb-2222-4222-8222-222222222222";
  const rowA = {
    requestId: REQUEST_A,
    jobId: JOB_ID,
    agreementId: null,
    jobTitle: "SRE Lead",
    evaluatorName: "Eva Reviewer",
    evaluatorAvatarUrl: null,
    origin: "manual" as const,
    evaluatedAt: "2026-08-02T03:00:00.000Z",
    evaluation: {
      grade: "A" as const,
      aspectAnswers: [
        { aspect: "Design skills", type: "text" as const, answer: "Appropriate abstraction" },
        { aspect: "Strengths", type: "multi" as const, answer: ["Design", "Operations"] },
      ],
      note: "Clear explanation of design.",
      evaluatedAt: "2026-08-02T03:00:00.000Z",
    },
  };
  const rowB = {
    ...rowA,
    requestId: REQUEST_B,
    evaluatorName: "Hana Interview",
    origin: "interview" as const,
    evaluatedAt: "2026-08-01T03:00:00.000Z",
    evaluation: {
      grade: null,
      aspectAnswers: [],
      note: "",
      evaluatedAt: "2026-08-01T03:00:00.000Z",
    },
  };

  it("AC5: orders heading, note, two kickers, detailed evaluation rows and quick form with interview chips only on interview rows", () => {
    const markup = renderPage({ ...baseLoaderData, itemEvaluations: [rowA, rowB] });
    const panelStart = markup.indexOf('data-testid="evaluation-panel"');
    const panel = markup.slice(panelStart, markup.indexOf('data-testid="verification-panel"'));
    expect(panel).toContain("チームの評価");
    expect(panel).not.toContain("評価（社内のみ）");
    expect(panel).toContain('data-testid="evaluation-visibility-note"');
    expect(panel).toContain("候補者には見えません。");
    expect(panel).toContain("依頼で保存された評価");
    expect(panel).toContain("クイック評価");
    // Row A: evaluator (PersonChip, bare name), job, grade copy, aspects, comment.
    expect(panel).toContain(`data-testid="evaluation-rollup-row-${REQUEST_A}"`);
    expect(panel).toContain("Eva Reviewer");
    expect(panel).not.toContain("Eva Reviewerさん");
    expect(panel).toContain("SRE Lead");
    expect(panel).toContain("A（会いたい）");
    expect(panel).toContain(`data-testid="evaluation-rollup-aspects-${REQUEST_A}"`);
    // D-320: each pair is a wrapping row, and the aspect and its answer each fold
    // anywhere inside their own element.
    const pairs = [
      ...panel.matchAll(
        /<li class="([^"]*)"><span class="([^"]*)" data-testid="evaluation-rollup-aspect">[^<]*<\/span><span class="([^"]*)" data-testid="evaluation-rollup-answer">[^<]*<\/span><\/li>/g,
      ),
    ];
    expect(pairs.length).toBe(rowA.evaluation.aspectAnswers.length);
    expect(pairs.length).toBeGreaterThan(0);
    for (const pair of pairs) {
      expect(pair[1]).toBe("flex flex-wrap items-baseline gap-x-1");
      expect(pair[2]).toBe("wrap-anywhere text-fg-muted");
      expect(pair[3]).toBe("wrap-anywhere font-semibold text-fg");
    }
    expect(panel).toContain("Design skills");
    expect(panel).toContain("Appropriate abstraction");
    // The selected answers are separated by a Japanese middle dot.
    expect(panel).toContain("Design・Operations");
    expect(panel).toContain("Clear explanation of design.");
    // The date renders through the shared formatter (ja dateStyle=medium; SSR falls back to UTC).
    expect(panel).toContain("2026/08/02");
    // Row B: interview origin → the workflow chip; grade none; no aspects; no-comment copy.
    expect(panel).toContain(`data-testid="evaluation-rollup-row-${REQUEST_B}"`);
    expect(panel).toContain(`data-testid="evaluation-rollup-interview-${REQUEST_B}"`);
    expect(panel).not.toContain(`data-testid="evaluation-rollup-interview-${REQUEST_A}"`);
    expect(panel).toContain("面接の評価");
    expect(panel).toContain("Hana Interview");
    // Check “None” on the grade chip in row B. The quick form below also
    // has a “None” radio, so checking the whole panel could give a false positive.
    const gradeChip = (requestId: string) => {
      const rest = panel.slice(panel.indexOf(`data-testid="evaluation-rollup-grade-${requestId}"`));
      // Up to the next testid — the chip's own markup only (marker span included).
      return rest.slice(0, rest.indexOf("data-testid=", 1));
    };
    expect(gradeChip(REQUEST_B)).toContain("なし");
    expect(gradeChip(REQUEST_A)).toContain("A（会いたい）");
    expect(gradeChip(REQUEST_A)).not.toContain("なし");
    expect(panel).not.toContain(`data-testid="evaluation-rollup-aspects-${REQUEST_B}"`);
    expect(panel).toContain("コメントはありません。");
    // Order inside the section: heading → note → rollup kicker → rows → quick kicker → form.
    const order = [
      "チームの評価",
      'data-testid="evaluation-visibility-note"',
      'data-testid="evaluation-rollup-kicker"',
      `data-testid="evaluation-rollup-row-${REQUEST_A}"`,
      `data-testid="evaluation-rollup-row-${REQUEST_B}"`,
      'data-testid="evaluation-quick-kicker"',
      'data-testid="evaluation-form"',
      'data-testid="evaluation-grade-a"',
    ].map((needle) => panel.indexOf(needle));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // The rollup is link-free: no door to the request face.
    expect(panel).not.toContain(`/evaluation-requests/${REQUEST_A}`);
    expect(panel).not.toContain('data-testid="evaluation-rollup-empty"');
  });

  it("AC6: handles no rows, departed reviewers, missing criteria and blank comments", () => {
    const empty = renderPage({ ...baseLoaderData, itemEvaluations: [] });
    expect(empty).toContain('data-testid="evaluation-rollup-empty"');
    expect(empty).toContain("依頼で保存された評価はまだありません。");
    expect(empty).not.toContain('data-testid="evaluation-rollup"');
    expect(empty).not.toContain("evaluation-rollup-row-");
    // The quick form still renders beneath the empty record.
    expect(empty).toContain('data-testid="evaluation-form"');

    const gone = renderPage({
      ...baseLoaderData,
      itemEvaluations: [{ ...rowA, evaluatorName: null }],
    });
    expect(gone).toContain(`data-testid="evaluation-rollup-row-${REQUEST_A}"`);
    expect(gone).toContain("退会したメンバー");
    expect(gone).not.toContain("Eva Reviewer");
  });

  it("uses agreed terms instead of a job title only for agreement rows (ADR-0229, D-061)", () => {
    const REQUEST_C = "cccccccc-3333-4333-8333-333333333333";
    // The word is the shared messages key, read from the catalog — never a
    // second spelling in this test.
    const agreedTerms = (
      JSON.parse(
        readFileSync(
          join(dirname(fileURLToPath(import.meta.url)), "..", "locales", "ja", "messages.json"),
          "utf-8",
        ),
      ) as { thread: { topicAgreedTerms: string } }
    ).thread.topicAgreedTerms;
    expect(agreedTerms).not.toBe("");
    const rowC = {
      ...rowA,
      requestId: REQUEST_C,
      jobId: null,
      agreementId: "dddddddd-4444-4444-8444-444444444444",
      jobTitle: null,
      origin: "interview" as const,
    };
    const markup = renderPage({ ...baseLoaderData, itemEvaluations: [rowA, rowC] });
    // One row's markup: from its testid up to the next row's (or the end).
    const rowOf = (requestId: string) => {
      const start = markup.indexOf(`data-testid="evaluation-rollup-row-${requestId}"`);
      expect(start).toBeGreaterThanOrEqual(0);
      const rest = markup.slice(start);
      const next = rest.indexOf('data-testid="evaluation-rollup-row-', 1);
      return next === -1 ? rest : rest.slice(0, next);
    };
    expect(rowOf(REQUEST_C)).toContain(agreedTerms);
    expect(rowOf(REQUEST_C)).not.toContain("SRE Lead");
    expect(rowOf(REQUEST_A)).toContain("SRE Lead");
    expect(rowOf(REQUEST_A)).not.toContain(agreedTerms);
    // Link-free on the seat too: no door to the pair's chat or the request.
    expect(rowOf(REQUEST_C)).not.toContain("href=");
    expect(markup).not.toContain(`/evaluation-requests/${REQUEST_C}`);
  });
});

describe("candidate materials (ADR-0159)", () => {
  const fileMaterial = {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    kind: "file_document" as const,
    label: "Resume.pdf",
    createdAt: "2026-08-01T09:00:00.000Z",
    openHref: `/candidates/${PERSON_ID}/materials/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/open`,
    downloadHref: `/candidates/${PERSON_ID}/materials/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/open?download=1`,
  };

  it("lists only opened stored originals with view and download links but no thumbnails", () => {
    const second = {
      ...fileMaterial,
      id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      label: "Portfolio.pdf",
    };
    const markup = renderPage({ ...baseLoaderData, materials: [fileMaterial, second] });
    expect(markup).toContain('data-testid="room-materials"');
    expect(markup).toContain("本人の資料");
    expect(markup).toContain(`data-testid="room-material-${fileMaterial.id}"`);
    expect(markup).toContain(`data-testid="room-material-open-${fileMaterial.id}"`);
    expect(markup).toContain(`data-testid="room-material-download-${fileMaterial.id}"`);
    for (const verb of ["open", "download"]) {
      expect(classesByTestId(markup, `room-material-${verb}-${fileMaterial.id}`), verb).toEqual(
        expect.arrayContaining([...STANDALONE_LINK_BOX, "text-meta"]),
      );
    }
    expect(markup).toContain(`aria-label="開く: ${fileMaterial.label}"`);
    expect(markup).toContain(`aria-label="開く: ${second.label}"`);
    expect(markup).toContain(`aria-label="ダウンロード: ${fileMaterial.label}"`);
    expect(markup).toContain(`aria-label="ダウンロード: ${second.label}"`);
    expect(markup).not.toContain("room-material-live-note");
    // Never a thumbnail: content reaches eyes only through the recorded route.
    expect(markup).not.toContain("material-thumbnail");
    expect(markup).not.toContain("<img");
  });

  it("hides the empty section to keep missing and unopened materials indistinguishable", () => {
    const markup = renderPage({ ...baseLoaderData, materials: [] });
    expect(markup).not.toContain('data-testid="room-materials"');
    expect(markup).not.toContain("本人の資料");
  });

  it("shows file cards without view or download actions when storage is unavailable", () => {
    const markup = renderPage({
      ...baseLoaderData,
      materials: [{ ...fileMaterial, openHref: null, downloadHref: null }],
    });
    expect(markup).toContain(`data-testid="room-material-${fileMaterial.id}"`);
    expect(markup).not.toContain(`room-material-open-${fileMaterial.id}`);
    expect(markup).not.toContain(`room-material-download-${fileMaterial.id}`);
  });
});

describe("material requests", () => {
  const askBase = {
    id: "88888888-8888-4888-8888-888888888888",
    kind: "resume" as const,
    detail: null,
    note: null,
    origin: "adhoc" as const,
    status: "open" as const,
    resolution: null,
    resolvedMaterialId: null,
    resolvedMaterialLabel: null,
    createdAt: "2026-08-01T09:00:00.000Z",
    resolvedAt: null,
  };

  it("shows only the collapsed request toggle for a related job", () => {
    const markup = renderPage({
      ...baseLoaderData,
      job: jobContext,
      materialRequests: [],
      materialAsked: null,
    });
    expect(markup).toContain('data-testid="room-material-requests"');
    expect(markup).toContain('data-testid="material-request-toggle"');
    expect(markup).toContain("共有リクエストを送る");
  });

  it("omits the section without a relationship or job context", () => {
    const noRelation = renderPage({
      ...baseLoaderData,
      job: jobContext,
      materialRequests: null,
      materialAsked: null,
    });
    expect(noRelation).not.toContain('data-testid="room-material-requests"');
    const noJob = renderPage({
      ...baseLoaderData,
      job: null,
      materialRequests: [askBase],
      materialAsked: null,
    });
    expect(noJob).not.toContain('data-testid="room-material-requests"');
  });

  it("distinguishes pending, dated declines and automatically answered delegations", () => {
    const markup = renderPage({
      ...baseLoaderData,
      job: jobContext,
      materialRequests: [
        askBase,
        {
          ...askBase,
          id: "88888888-8888-4888-8888-888888888801",
          kind: "portfolio" as const,
          status: "declined" as const,
          resolvedAt: "2026-08-02T09:00:00.000Z",
        },
        {
          ...askBase,
          id: "88888888-8888-4888-8888-888888888802",
          kind: "other" as const,
          detail: "Reference letter",
          status: "fulfilled" as const,
          resolution: "delegation" as const,
          resolvedAt: "2026-08-03T09:00:00.000Z",
        },
      ],
      materialAsked: null,
    });
    expect(markup).toContain("候補者の確認待ちです");
    expect(markup).toContain("辞退");
    expect(markup).toContain("その他 — Reference letter");
    expect(markup).toContain("候補者の設定により、既に共有されています");
  });

  it("shows shared material names or deleted status only on rows fulfilled by grants", () => {
    const markup = renderPage({
      ...baseLoaderData,
      job: jobContext,
      materialRequests: [
        askBase,
        {
          ...askBase,
          id: "88888888-8888-4888-8888-888888888821",
          status: "fulfilled" as const,
          resolution: "grant" as const,
          resolvedMaterialId: "99999999-9999-4999-8999-999999999901",
          resolvedMaterialLabel: "Resume.pdf",
          resolvedAt: "2026-08-02T09:00:00.000Z",
        },
        {
          ...askBase,
          id: "88888888-8888-4888-8888-888888888822",
          kind: "portfolio" as const,
          status: "fulfilled" as const,
          resolution: "grant" as const,
          resolvedMaterialId: "99999999-9999-4999-8999-999999999902",
          resolvedMaterialLabel: null,
          resolvedAt: "2026-08-03T09:00:00.000Z",
        },
        {
          ...askBase,
          id: "88888888-8888-4888-8888-888888888823",
          kind: "work_history" as const,
          status: "fulfilled" as const,
          resolution: "delegation" as const,
          resolvedAt: "2026-08-03T09:00:00.000Z",
        },
        {
          ...askBase,
          id: "88888888-8888-4888-8888-888888888824",
          status: "declined" as const,
          resolvedAt: "2026-08-04T09:00:00.000Z",
        },
      ],
      materialAsked: null,
    });
    expect(markup).toContain("共有された資料: Resume.pdf");
    expect(markup).toContain("共有された資料: 削除済み");
    // Exactly the two grant rows carry the sentence — delegation, declined and open rows do not.
    expect(markup.match(/data-testid="material-request-resolved-material"/g)).toHaveLength(2);
    // The name is a file name a person typed: it breaks inside the row.
    const sentences = [
      ...markup.matchAll(/<p class="([^"]*)" data-testid="material-request-resolved-material"/g),
    ];
    expect(sentences).toHaveLength(2);
    for (const sentence of sentences) expect(sentence[1]?.split(" ")).toContain("wrap-anywhere");
  });

  it("includes decline notes and declaration stages inline", () => {
    const markup = renderPage({
      ...baseLoaderData,
      job: jobContext,
      materialRequests: [
        {
          ...askBase,
          id: "88888888-8888-4888-8888-888888888811",
          origin: "declaration" as const,
          stage: "scheduling" as const,
        },
        {
          ...askBase,
          id: "88888888-8888-4888-8888-888888888812",
          kind: "portfolio" as const,
          status: "declined" as const,
          declinedNote: "We will pass this time",
          resolvedAt: "2026-08-02T09:00:00.000Z",
        },
      ],
      materialAsked: null,
    });
    expect(markup).toContain('data-testid="material-request-stage"');
    expect(markup).toContain("日程調整開始後に提出を求める書類");
    expect(markup).toContain('data-testid="material-request-declined-note"');
    expect(markup).toContain("候補者からの一言: We will pass this time");
    // The adhoc row (stage null) carries no stage line — one per declaration row.
    expect(markup.match(/data-testid="material-request-stage"/g)).toHaveLength(1);
  });

  it("labels a request that the organization's stage filed, and no other row", () => {
    const markup = renderPage({
      ...baseLoaderData,
      job: jobContext,
      materialRequests: [
        askBase,
        {
          ...askBase,
          id: "88888888-8888-4888-8888-888888888831",
          origin: "company_stage" as const,
          kind: "identity" as const,
        },
      ],
      materialAsked: null,
    });
    expect(markup.match(/data-testid="material-request-company-stage-origin"/g)).toHaveLength(1);
    expect(markup).toContain("組織で設定した段階で送られた共有リクエストです");
    expect(markup).not.toContain('data-testid="material-request-offer-origin"');
    expect(markup).not.toContain('data-testid="material-request-interview-origin"');
  });

  it("shows scheduled chips with autoOpenNote only on eligible future declarations", () => {
    const markup = renderPage({
      ...baseLoaderData,
      job: jobContext,
      materialRequests: [],
      materialDeclarations: [
        {
          kind: "portfolio" as const,
          detail: null,
          stage: "interview_passed" as const,
          autoOpen: true,
        },
        {
          kind: "other" as const,
          detail: "Reference letter",
          stage: "match" as const,
          autoOpen: false,
        },
      ],
      materialAsked: null,
    });
    expect(markup).toContain('data-testid="room-material-declaration-rows"');
    expect(markup).toContain('data-testid="room-material-declaration-interview_passed-portfolio"');
    expect(markup).toContain("面接通過後にリクエスト予定");
    expect(markup).toContain("その他 — Reference letter");
    expect(markup).toContain("両想い後にリクエスト予定");
    expect(markup.match(/data-testid="material-declaration-auto-open"/g)).toHaveLength(1);
    expect(markup).toContain("候補者の設定により、面接通過後までに自動で開放される見込みです");
    expect(markup).not.toContain("両想い後までに自動で開放される見込みです");
  });

  it("omits future declaration markup for empty or legacy payloads", () => {
    const empty = renderPage({
      ...baseLoaderData,
      job: jobContext,
      materialRequests: [askBase],
      materialDeclarations: [],
      materialAsked: null,
    });
    expect(empty).not.toContain('data-testid="room-material-declaration-rows"');
    const legacy = renderPage({
      ...baseLoaderData,
      job: jobContext,
      materialRequests: [askBase],
      materialAsked: null,
    });
    expect(legacy).not.toContain('data-testid="room-material-declaration-rows"');
  });

  it("distinguishes sent requests from already open materials on landing", () => {
    const sent = renderPage({
      ...baseLoaderData,
      job: jobContext,
      materialRequests: [],
      materialAsked: "sent",
    });
    expect(sent).toContain('data-testid="material-request-sent-note"');
    expect(sent).toContain("共有リクエストを送りました。");
    const auto = renderPage({
      ...baseLoaderData,
      job: jobContext,
      materialRequests: [],
      materialAsked: "auto",
    });
    expect(auto).toContain("候補者の設定により、既に共有されています");
  });
});

/** The `<ul data-testid="candidate-skills">` of one rendering, or "" when the section is empty. */
function skillsListOf(markup: string): string {
  return markup.match(/<ul[^>]*data-testid="candidate-skills"[^>]*>.*?<\/ul>/s)?.[0] ?? "";
}

describe("skill proficiency levels (D-140)", () => {
  const tieredSkills = [
    { name: "TypeScript", keywords: ["React"], proficiency: { scale: "mw7" as const, level: 6 } },
    { name: "Go", proficiency: { scale: "mw7" as const, level: 2 } },
  ];

  it("AC1: orders name, keywords and exact Japanese schema level within a skill chip", () => {
    const list = skillsListOf(renderPage({ ...baseLoaderData, skills: tieredSkills }));
    expect(list).toMatch(
      /<span class="text-fg-muted" data-testid="candidate-skill-tier-0">4 — 主導・助言<\/span>/,
    );
    expect(list).toMatch(
      /<span class="text-fg-muted" data-testid="candidate-skill-tier-1">2 — 指示のもとで遂行<\/span>/,
    );
    // Each chip's own text, in order: name, keywords, tier — one chip per <li>.
    const chips = [...list.matchAll(/<li[^>]*>(.*?)<\/li>/gs)].map((m) =>
      (m[1] ?? "").replace(/<[^>]+>/g, ""),
    );
    expect(chips).toEqual(["TypeScript（React）4 — 主導・助言", "Go2 — 指示のもとで遂行"]);
    // The tier belongs to the claim's own Tier2 chip (D-135), which wraps.
    expect(list).toContain("bg-ink-tint");
    expect(list).toContain("whitespace-normal");
  });

  it("AC2: wraps ungraded skill names without a level span or separator (D-310)", () => {
    const list = skillsListOf(renderPage({ ...baseLoaderData, skills: [{ name: "PostgreSQL" }] }));
    expect(list).toBe(
      '<ul class="m-0 flex list-none flex-wrap gap-1.5 p-0" data-testid="candidate-skills">' +
        '<li class="flex flex-wrap items-center gap-x-1.5 gap-y-1">' +
        '<span class="inline-flex items-center gap-chip rounded-full px-2.5 py-px text-meta max-w-full whitespace-normal bg-ink-tint text-fg"><span class="wrap-anywhere">PostgreSQL</span></span>' +
        "</li></ul>",
    );
  });

  it("AC4: keeps verification badges outside chips without adding level text", () => {
    const list = skillsListOf(
      renderPage({
        ...baseLoaderData,
        skills: tieredSkills,
        verification: {
          canVerify: false,
          claims: [],
          badges: { "/skills/0": { label: "self_reported" } },
        },
      }),
    );
    const badge = list.match(/<span[^>]*data-testid="detail-trust-skills-0"[^>]*>(.*?)<\/span>/s);
    expect(badge?.[1]).toBe("自己申告");
    // The badge is a sibling AFTER the chip inside the same <li>, never its ancestor.
    const chipAt = list.indexOf('data-testid="candidate-skill-tier-0"');
    const badgeAt = list.indexOf('data-testid="detail-trust-skills-0"');
    expect(chipAt).toBeGreaterThan(-1);
    expect(badgeAt).toBeGreaterThan(chipAt);
    const firstItem = list.match(/<li[^>]*>(.*?)<\/li>/s)?.[1] ?? "";
    expect(firstItem).toMatch(
      /^<span class="inline-flex[^"]*"><span class="wrap-anywhere">TypeScript（React）<\/span><span class="text-fg-muted" data-testid="candidate-skill-tier-0">4 — 主導・助言<\/span><\/span><span data-testid="detail-trust-skills-0"[^>]*>自己申告<\/span>$/,
    );
    // D-320: the row wraps, so the chip has its one shape beside a badge too —
    // the name folds inside its own element, with or without a badge, and every
    // row of the list is the same wrapping row.
    const items = [...list.matchAll(/<li[^>]*>(.*?)<\/li>/gs)].map((m) => m[1] ?? "");
    expect(items[0]).toMatch(/^<span class="[^"]*"><span class="wrap-anywhere">TypeScript/);
    expect(items[1]).toMatch(/^<span class="[^"]*"><span class="wrap-anywhere">Go<\/span>/);
    expect([...list.matchAll(/<li class="([^"]*)"/g)].map((m) => m[1])).toEqual([
      "flex flex-wrap items-center gap-x-1.5 gap-y-1",
      "flex flex-wrap items-center gap-x-1.5 gap-y-1",
    ]);
    // The badge keeps the shared part's own classes: nothing added to hold it on one line.
    expect(list).not.toContain("shrink-0");
  });

  it.each([
    [
      "en",
      "Work history: Development Lead at Acme Tokyo",
      "Education: University of Tokyo",
      "Skill: C++",
      "Certification: AWS certification",
      "Language: ja",
      "Award: Newcomer Award",
      "Current salary",
    ],
    [
      "ja",
      "職歴: Development Lead @ Acme Tokyo",
      "学歴: University of Tokyo",
      "スキル: C++",
      "資格: AWS certification",
      "語学: ja",
      "受賞歴: Newcomer Award",
      "現年収",
    ],
    [
      "zh-Hans",
      "工作经历：Acme Tokyo，Development Lead",
      "教育经历：University of Tokyo",
      "技能：C++",
      "证书：AWS certification",
      "语言：ja",
      "奖项：Newcomer Award",
      "当前薪资",
    ],
    [
      "zh-Hant",
      "工作經歷：Acme Tokyo，Development Lead",
      "學歷：University of Tokyo",
      "技能：C++",
      "證照：AWS certification",
      "語言：ja",
      "獎項：Newcomer Award",
      "目前年薪",
    ],
  ] as const)(
    "shows the original values under each claim's heading in %s",
    (locale, work, education, skill, certificate, language, award, salary) => {
      const profile = candidateProfileSchema.parse({
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: { name: "Ann" },
        work: [{ position: "Development Lead", name: "Acme Tokyo" }],
        education: [{ institution: "University of Tokyo" }],
        skills: [{ name: "C++" }],
        certificates: [{ name: "AWS certification" }],
        languages: [{ language: "ja", fluency: "fluent" }],
        awards: [{ title: "Newcomer Award" }],
        currentSalary: { currency: "JPY", amount: 8_000_000 },
      });
      const claims = listVerifiableClaims(profile).map((claim) => ({
        ...claim,
        badge: { label: "self_reported" },
      }));
      const root = parseFragment(
        renderPage(
          {
            ...baseLoaderData,
            verification: { canVerify: true, claims, badges: {} },
          },
          localeTestInstance(locale),
        ),
      );
      const label = (path: string) => texts(byTestId(root, `claim-label-${path}`)).join("");
      expect(label("/work/0")).toBe(work);
      expect(label("/education/0")).toBe(education);
      expect(label("/skills/0")).toBe(skill);
      expect(label("/certificates/0")).toBe(certificate);
      expect(label("/languages/0")).toBe(language);
      expect(label("/awards/0")).toBe(award);
      expect(label("/currentSalary")).toBe(salary);
    },
  );

  it("wraps verification claim names inside claim-label-<path> spans on wrapping rows (D-320)", () => {
    const markup = renderPage({
      ...baseLoaderData,
      verification: {
        canVerify: true,
        claims: [
          {
            claimPath: "/work/0",
            section: "work",
            position: "Engineer",
            employer: "ACME",
            badge: { label: "self_reported" },
          },
          {
            claimPath: "/skills/0",
            section: "skills",
            value: "TypeScript",
            badge: { label: "verified" },
          },
        ],
        badges: {},
      },
    });
    const claims =
      markup.match(/<ul[^>]*data-testid="verification-claims"[^>]*>.*?<\/ul>/s)?.[0] ?? "";
    expect(claims).toContain(
      '<div class="flex flex-wrap items-center gap-2"><span class="wrap-anywhere" data-testid="claim-label-/work/0">職歴: Engineer @ ACME</span>',
    );
    expect(claims).toContain(
      '<span class="wrap-anywhere" data-testid="claim-label-/skills/0">スキル: TypeScript</span>',
    );
    expect(claims.match(/data-testid="claim-label-/g)).toHaveLength(2);
  });
});

describe("candidate-detail.paused extension for paused rooms without slots", () => {
  afterEach(() => {
    table.components = {};
    handed.length = 0;
  });

  it("renders the registered component last under the paused heading with only candidate-room-paused as testId", () => {
    table.components = { [candidateDetailPausedPoint.id]: PausedFragment };
    const markup = renderPage({ kind: "paused", job: null });
    expect(markup).toContain('<p data-testid="test-ee-fragment"></p></div></main>');
    expect(markup.indexOf("プロフィール")).toBeLessThan(
      markup.indexOf('data-testid="test-ee-fragment"'),
    );
    expect(handed).toStrictEqual([{ testId: "candidate-room-paused" }]);
    expect(markup).not.toContain('data-testid="candidate-name"');
  });

  it("leaves the collapsed paused section unchanged without a registered component", async () => {
    await communityTable();
    const markup = renderPage({ kind: "paused", job: null });
    expect(markup).not.toContain("test-ee-fragment");
    expect(markup).toContain("プロフィール");
    expect(markup).not.toContain('data-testid="candidate-name"');
    expect(markup).not.toContain('data-testid="staff-badge"');
    expect(markup).not.toContain('data-testid="match-card"');
    expect(markup).not.toContain('data-testid="room-propose"');
    expect(markup).not.toContain('data-testid="candidate-room-not-found"');
    expect(markup).toContain('href="/pools"');
    expect(handed).toStrictEqual([]);
  });

  it("omits the extension for active rooms even when registered", () => {
    table.components = { [candidateDetailPausedPoint.id]: PausedFragment };
    const markup = renderPage(baseLoaderData);
    expect(markup).not.toContain("test-ee-fragment");
    expect(markup).toContain('data-testid="candidate-name"');
    expect(handed).toStrictEqual([]);
  });
});
