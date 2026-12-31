import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { parseFragment } from "parse5";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import jaJobs from "../locales/ja/jobs.json";
import jaSearch from "../locales/ja/search.json";
import { attr, byTestId, childElements, elements, texts } from "../testing/markup-tree";
import { classesByTestId, STANDALONE_LINK_BOX } from "../testing/tag-classes";
import type { Route } from "./+types/search";
import SearchPage from "./search";

/**
 * Static route tests cover the search rail count, active-condition chips,
 * keyset pagination, ranked-result wording, and the saved-interest lens.
 */

const baseData = {
  metaTitle: "Search — matchwire",
  q: "",
  tab: "browse" as const,
  page: 1,
  interpretationUnavailable: false,
  band: {
    occupations: [],
    locations: [],
    salaryRows: [],
    officeFrequency: null,
    employmentTypes: [],
    skills: [],
  },
  overridden: { occ: false, loc: false, sal: false, office: false, emp: false, skl: false },
  anyOverride: false,
  baselineTokens: { occ: [], loc: [], sal: [], office: [], emp: [], skl: [] },
  employmentOptions: [],
  count: { total: 0, newLast7Days: 0, byCurrency: [] },
  browse: { total: 0, rows: [], nextCursor: null },
  interests: [],
};

function renderSearch(loaderData: Record<string, unknown>, search = ""): string {
  const Stub = createRoutesStub([
    {
      path: "/search",
      Component: () => <SearchPage {...({ loaderData } as unknown as Route.ComponentProps)} />,
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={[`/search${search}`]} />
    </I18nextProvider>,
  );
}

describe("empty keyword results", () => {
  it("links back to the URL without q", () => {
    const markup = renderSearch({ ...baseData, q: "nohit", search: { hits: [] } }, "?q=nohit");
    expect(markup).toContain('data-testid="search-empty"');
    expect(markup).toContain("条件に合う求人が見つかりませんでした。");
    expect(markup).toContain("キーワードを消して一覧に戻る");
    // The door drops q (and the page position) and keeps nothing else here.
    expect(markup).toMatch(/<a[^>]*data-testid="search-empty-clear-keyword"[^>]*href="\/search"/);
  });
});

const JOB_ID = "22222222-2222-4222-8222-222222222222";

const rowOf = (jobId: string, title: string, facts: Record<string, unknown> = {}) => ({
  jobId,
  orgName: "ACME",
  publishedAt: new Date(),
  facts: { title, summary: null, published: true, ...facts },
});

/** The star button's opening tag on one card — the same markup the job page's `job-star` prints. */
const starTag = (markup: string, jobId: string) =>
  markup.match(new RegExp(`<button[^>]*data-testid="job-star-${jobId}"[^>]*>`))?.[0];
/** The whole star button — the figure and the word inside it (D-153). */
const starElement = (markup: string, jobId: string) =>
  markup.match(
    new RegExp(`<button[^>]*data-testid="job-star-${jobId}"[^>]*>[\\s\\S]*?</button>`),
  )?.[0];

function expectStarFigureInsideButton(markup: string) {
  const element = starElement(markup, JOB_ID) ?? "";
  expect(element).toContain('fill="none"');
  expect(element).toMatch(/<svg[^>]*text-fg-faint/);
  expect(element).toContain("</svg>気になる</button>");
  expect(element).not.toContain("text-star");
}

function expectPostingAgeBottomRight(markup: string) {
  expect(markup).toContain(`data-testid="browse-published-${JOB_ID}"`);
  expect(markup).toContain("今日掲載");
  expect(markup.indexOf(`data-testid="browse-published-${JOB_ID}"`)).toBeGreaterThan(
    markup.indexOf(`data-testid="job-star-${JOB_ID}"`),
  );
}

function expectBrowseCardConditionRow() {
  const withRemote = renderSearch({
    ...baseData,
    browse: {
      total: 1,
      rows: [
        rowOf(JOB_ID, "Backend Engineer", {
          remote: "full",
          summary: "Payment infrastructure design.",
        }),
      ],
      nextCursor: null,
    },
  });
  expect(withRemote).toContain(jaJobs.editor.remote.full);
  expect(withRemote.indexOf("Payment infrastructure design.")).toBeGreaterThan(
    withRemote.indexOf(jaJobs.editor.remote.full),
  );
  expect(withRemote.indexOf(`data-testid="browse-published-${JOB_ID}"`)).toBeGreaterThan(
    withRemote.indexOf("Payment infrastructure design."),
  );
}

describe("/search row star", () => {
  it("browse and hit rows show one job detail star at the right of the heading without a text button", () => {
    const hitId = "33333333-3333-4333-8333-333333333333";
    const markup = renderSearch({
      ...baseData,
      browse: { total: 1, rows: [rowOf(JOB_ID, "Backend Engineer")], nextCursor: null },
    });
    const star = starTag(markup, JOB_ID);
    // A button naming its next operation, not a toggle (D-153): no
    // `aria-pressed`; the state is the word, the fill and `data-saved`.
    expect(star).not.toContain("aria-pressed");
    expect(star).toContain('aria-label="気になる"');
    expect(star).toContain('title="自分だけの印。相手には伝わりません"');
    expect(star).toContain('data-saved="false"');
    expect(star).toContain("coarse-hit-height");
    expect(star).not.toContain("text-star");
    // The star and “Save” share one button. The
    // colour token paints the figure alone.
    expectStarFigureInsideButton(markup);
    expect(markup).toContain(`id="job-star-${JOB_ID}-note"`); // The sr-only line the star describes itself with.
    expect(markup).not.toContain("job-save-toggle-");
    expect(markup).not.toContain("気になるを外す");
    expect(markup.match(/data-saved="false"/g)).toHaveLength(1);
    expectPostingAgeBottomRight(markup);

    // The browse card's condition row carries the posting's remote classification too — the same
    // `lensFactsRow` the interest lens reads (D-151) — and the excerpt sits between it and the age.
    expectBrowseCardConditionRow();

    const searchMode = renderSearch({
      ...baseData,
      q: "sre",
      browse: undefined,
      search: {
        hits: [
          {
            jobId: hitId,
            job: { title: "SRE", hiringOrganization: { name: "ACME" } },
            score: 0.8,
            snippet: "…SRE…",
          },
        ],
      },
    });
    expect(starTag(searchMode, hitId)).toContain('data-saved="false"');
    expect(starElement(searchMode, hitId)).toContain("</svg>気になる</button>");
    expect(searchMode).not.toContain("browse-published-"); // A keyword hit carries no posting age.
    expect(searchMode).not.toContain("job-save-toggle-");
  });

  it("saved rows show a filled star labeled Undo with an accessible name for undoing a save (D-153)", () => {
    const markup = renderSearch({
      ...baseData,
      browse: { total: 1, rows: [rowOf(JOB_ID, "Backend Engineer")], nextCursor: null },
      interests: [lensEntry(JOB_ID, "saved")],
    });
    const star = starTag(markup, JOB_ID);
    expect(star).not.toContain("aria-pressed");
    expect(star).toContain('aria-label="気になるを取り消す"');
    expect(star).toContain('data-saved="true"');
    expect(star).not.toContain("text-star");
    const element = starElement(markup, JOB_ID) ?? "";
    expect(element).toMatch(/<svg[^>]*text-star/);
    expect(element).toContain('fill="currentColor"');
    expect(element).toContain("</svg>取り消す</button>");
    expect(markup).not.toContain("気になるを外す");
  });
});

describe("/search criteria chips", () => {
  it("an overridden family renders as a chip with an × control; others as quiet text", () => {
    const markup = renderSearch({
      ...baseData,
      band: { ...baseData.band, locations: ["US-CA"] },
      overridden: { ...baseData.overridden, loc: true },
      anyOverride: true,
    });
    expect(markup).toContain('data-testid="search-chip-loc"');
    // The pill's × is the chips' one `ChipRemoveButton`: the visible word
    // Remove ends it, the name says which override, and the box is a coarse
    // target (D-237).
    const remove =
      markup.match(/<button[^>]*data-testid="search-chip-remove-loc"[^>]*>.*?<\/button>/s)?.[0] ??
      "";
    expect(remove).toMatch(/外す<\/button>$/);
    expect(remove).toContain('aria-label="勤務地の上書きを外す"');
    expect(remove).toContain("coarse-hit-target");
    expect(markup).not.toContain('data-testid="search-chip-occ"');
    // Reset appears only while URL overrides differ from saved preferences.
    expect(markup).toContain('data-testid="search-reset-overrides"');
    expect(renderSearch(baseData)).not.toContain('data-testid="search-reset-overrides"');
  });

  it("the skl segment is drawn only while skills are chosen: a chip after the occupation segment, and nothing at all otherwise (D-133)", () => {
    const quiet = renderSearch(baseData);
    expect(quiet).not.toContain('data-testid="search-chip-skl"');
    expect(quiet).not.toContain("スキル:");
    const chosen = renderSearch({
      ...baseData,
      band: { ...baseData.band, skills: ["Go", "Kubernetes"] },
      overridden: { ...baseData.overridden, skl: true },
      anyOverride: true,
    });
    expect(chosen).toContain('data-testid="search-chip-skl"');
    expect(chosen).toContain('data-testid="search-chip-remove-skl"');
    expect(chosen).toContain("スキル: Go・Kubernetes");
    // Order in the row: the occupation segment first, then skills.
    expect(chosen.indexOf("職種:")).toBeLessThan(chosen.indexOf('data-testid="search-chip-skl"'));
    expect(chosen).toContain('data-testid="search-reset-overrides"');
  });

  it("the emp segment is always present: quiet text from the saved types, a chip only when overridden", () => {
    const inherited = renderSearch({
      ...baseData,
      band: { ...baseData.band, employmentTypes: ["FULL_TIME"] },
    });
    expect(inherited).not.toContain('data-testid="search-chip-emp"');
    expect(inherited).toContain("雇用形態: 正社員（フルタイム）");

    const overridden = renderSearch({
      ...baseData,
      band: { ...baseData.band, employmentTypes: ["FULL_TIME"] },
      overridden: { ...baseData.overridden, emp: true },
      anyOverride: true,
    });
    expect(overridden).toContain('data-testid="search-chip-emp"');
    expect(overridden).toContain('data-testid="search-chip-remove-emp"');
  });

  it("no saved types and every type both indicate unrestricted employment types", () => {
    expect(renderSearch(baseData)).toContain("雇用形態を限定しない");
    const all = renderSearch({
      ...baseData,
      band: {
        ...baseData.band,
        employmentTypes: ["FULL_TIME", "TEMPORARY", "CONTRACTOR", "PART_TIME", "INTERN"],
      },
      overridden: { ...baseData.overridden, emp: true },
      anyOverride: true,
    });
    expect(all).toContain("雇用形態を限定しない");
    expect(all).toContain('data-testid="search-chip-emp"');
  });
});

function expectBandFiguresInCurrencyOrder() {
  const two = renderSearch({
    ...baseData,
    band: {
      ...baseData.band,
      salaryRows: [
        { currency: "JPY", min: 6_000_000, unit: "YEAR" },
        { currency: "USD", min: 90_000, unit: "YEAR" },
      ],
    },
    count: {
      total: 9,
      newLast7Days: 0,
      byCurrency: [
        { currency: "USD", count: 4, applied: "matched", bandSatisfied: 3 },
        { currency: "JPY", count: 5, applied: "matched", bandSatisfied: 1 },
      ],
    },
  });
  const usdAt = two.indexOf('data-testid="search-count-band-USD"');
  const jpyAt = two.indexOf('data-testid="search-count-band-JPY"');
  expect(usdAt).toBeGreaterThan(-1);
  expect(jpyAt).toBeGreaterThan(usdAt);
  expect(two).toMatch(/data-testid="search-count-band-USD"[^>]*>3</);
  expect(two).toMatch(/data-testid="search-count-band-JPY"[^>]*>1</);
}

describe("/search count card in the rail", () => {
  it("renders the frame count and the note; breakdown only with 2+ currencies", () => {
    const markup = renderSearch({
      ...baseData,
      count: { total: 19, newLast7Days: 2, byCurrency: [] },
    });
    expect(markup).toContain('data-testid="search-frame-count"');
    expect(markup).toContain(">19</strong>");
    expect(markup).not.toContain('data-testid="search-count-breakdown"');

    const multi = renderSearch({
      ...baseData,
      band: {
        ...baseData.band,
        salaryRows: [{ currency: "JPY", min: 6_000_000, unit: "YEAR" }],
      },
      count: {
        total: 7,
        newLast7Days: 0,
        byCurrency: [
          { currency: "JPY", count: 5, applied: "matched", bandSatisfied: 2 },
          { currency: "USD", count: 2, applied: "no_row", bandSatisfied: 0 },
        ],
      },
    });
    expect(multi).toContain('data-testid="search-count-breakdown"');
  });

  it("renders only the ja catalog sentence for the scope note without the old preferences count explanation", () => {
    const markup = renderSearch(baseData);
    expect(markup).toContain(jaSearch.rail.countNote);
    expect(markup).not.toContain("件数は希望条件で絞った集計です。");
    // Written out, since the catalog would carry a second sentence back unseen.
    // Goes in the pull request that supersedes D-148.
    expect(
      texts(byTestId(parseFragment(markup), "search-count-card")),
      "the second sentence of the count note is retired (D-148)",
    ).toEqual(["いまの条件で", "0", "件", "いまの希望に合う公開求人。"]);
  });

  // Goes in the pull request that supersedes D-099.
  it("shows only the count card in the rail without a saved jobs list (D-099)", () => {
    const row = rowOf(JOB_ID, "Backend Engineer");
    for (const data of [
      {
        browse: { total: 1, rows: [row], nextCursor: null },
        interests: [lensEntry(JOB_ID, "saved")],
      },
      { tab: "interests", browse: undefined, interests: [lensEntry(JOB_ID, "saved")] },
    ]) {
      const tree = parseFragment(renderSearch({ ...baseData, ...data }));
      const rails = elements(tree).filter(({ tagName }) => tagName === "aside");
      expect(
        rails.flatMap(childElements).map((card) => attr(card, "data-testid")),
        "the recent-marks card on the search rail is retired (D-099)",
      ).toEqual(["search-count-card"]);
    }
  });

  it("shows exact band counts for each matched currency and omits the row without matches", () => {
    // No salary row / no matched currency: the card keeps its frame-only shape.
    const none = renderSearch({
      ...baseData,
      count: { total: 19, newLast7Days: 2, byCurrency: [] },
    });
    expect(none).not.toContain('data-testid="search-count-band"');
    const noRow = renderSearch({
      ...baseData,
      count: {
        total: 3,
        newLast7Days: 0,
        byCurrency: [{ currency: "USD", count: 3, applied: "no_row", bandSatisfied: 0 }],
      },
    });
    expect(noRow).not.toContain('data-testid="search-count-band"');

    // One matched currency beside a no-row one: only the matched currency gets a band figure.
    const multi = renderSearch({
      ...baseData,
      band: {
        ...baseData.band,
        salaryRows: [{ currency: "JPY", min: 6_000_000, unit: "YEAR" }],
      },
      count: {
        total: 7,
        newLast7Days: 0,
        byCurrency: [
          { currency: "JPY", count: 5, applied: "matched", bandSatisfied: 2 },
          { currency: "USD", count: 2, applied: "no_row", bandSatisfied: 0 },
        ],
      },
    });
    expect(multi).toContain('data-testid="search-count-band"');
    expect(multi).toContain(jaSearch.rail.bandKicker);
    expect(multi).toMatch(/data-testid="search-count-band-JPY"[^>]*>2</);
    expect(multi).not.toContain('data-testid="search-count-band-USD"');
    expect(multi).toContain("600万円");
    // The frame count and the band count are different numbers on the same card.
    expect(multi).toContain(">7</strong>");

    // Two matched currencies: one figure per currency, in byCurrency order.
    expectBandFiguresInCurrencyOrder();
  });

  it("browse counts include employment filters and omit further filtering claims while keyword mode describes the top K", () => {
    // A saved subset, an override, every type: the list equals the frame in all three, so no line.
    for (const employmentTypes of [
      ["FULL_TIME" as const],
      [
        "FULL_TIME" as const,
        "TEMPORARY" as const,
        "CONTRACTOR" as const,
        "PART_TIME" as const,
        "INTERN" as const,
      ],
      [],
    ]) {
      const browse = renderSearch({
        ...baseData,
        band: { ...baseData.band, employmentTypes },
        overridden: { ...baseData.overridden, emp: employmentTypes.length === 1 },
        anyOverride: employmentTypes.length === 1,
        count: { total: 4, newLast7Days: 0, byCurrency: [] },
        browse: { total: 4, rows: [rowOf(JOB_ID, "Backend Engineer")], nextCursor: null },
      });
      expect(browse).not.toContain('data-testid="search-count-narrowed"');
      expect(browse).not.toContain("さらに絞って");
      // Nor in other words. Goes in the pull request that supersedes D-120.
      expect(
        texts(byTestId(parseFragment(browse), "search-count-card")),
        "the sentence on a second job count is retired (D-120)",
      ).toEqual(["いまの条件で", "4", "件", "いまの希望に合う公開求人。"]);
    }

    const word = renderSearch({
      ...baseData,
      q: "backend",
      browse: undefined,
      search: {
        hits: [
          {
            jobId: JOB_ID,
            job: { title: "Backend Engineer", hiringOrganization: { name: "ACME" } },
            score: 0.8,
            snippet: "…backend…",
          },
        ],
      },
    });
    expect(word).toContain('data-testid="search-count-narrowed"');
    expect(word).toContain("上位1件");
  });
});

function expectPageLinkHrefs(paged: string) {
  expect(paged).toContain('href="/search?loc=JP-13&amp;q=&amp;page=3"');
  expect(paged).toContain('href="/search?loc=JP-13&amp;q="');
  expect(paged).not.toContain("page=1");
  // The lens tab link also says aria-current=page; the pager's current link
  // is the LAST one in document order (the nav sits below the list).
  const current = paged.match(/<a[^>]*aria-current="page"[^>]*>/g)?.at(-1) ?? "";
  expect(current).toContain("page=2");
}

describe("/search browse and pagination", () => {
  it("one page shows the range without navigation and larger totals show {x}–{y} of {total} above the list and numbered navigation below", () => {
    const onePage = renderSearch({
      ...baseData,
      browse: { total: 3, rows: [rowOf(JOB_ID, "Backend Engineer")], nextCursor: null },
    });
    expect(onePage).toContain('data-testid="pagination-range"');
    expect(onePage).toContain("3件中1〜1件");
    expect(onePage).not.toContain('aria-label="ページ送り"');

    const paged = renderSearch(
      {
        ...baseData,
        page: 2,
        browse: { total: 25, rows: [rowOf(JOB_ID, "Backend Engineer")], nextCursor: "abc" },
      },
      "?loc=JP-13&q=",
    );
    expect(paged).toContain("25件中11〜11件");
    expect(paged).toContain('aria-label="ページ送り"');
    expect(paged.indexOf('data-testid="pagination-range"')).toBeLessThan(
      paged.indexOf('data-testid="browse-list"'),
    );
    expect(paged.indexOf('data-testid="browse-list"')).toBeLessThan(
      paged.indexOf('aria-label="ページ送り"'),
    );
    // Page links keep the override layer and q; page 1 is spelled by absence.
    expectPageLinkHrefs(paged);
  });

  it("the keyword results and the interests lens carry no range line and no pager", () => {
    const searchMode = renderSearch({ ...baseData, q: "x", search: { hits: [] } }, "?q=x");
    expect(searchMode).not.toContain('data-testid="pagination-range"');
    expect(searchMode).not.toContain('aria-label="ページ送り"');
    const { browse: _browse, ...withoutBrowse } = baseData;
    const interests = renderSearch({ ...withoutBrowse, tab: "interests" }, "?tab=interests");
    expect(interests).not.toContain('data-testid="pagination-range"');
    expect(interests).not.toContain('aria-label="ページ送り"');
  });

  it("empty browse results show a concise EmptyState with a link to open the band", () => {
    const markup = renderSearch(baseData);
    expect(markup).toContain('data-testid="browse-empty"');
    expect(markup).toContain('data-testid="browse-empty-open-band"');
    expect(markup).toContain("条件を上書きして広げる");
  });

  it("three custom buttons use coarse-hit-target without visual changes (D-277)", () => {
    const overridden = renderSearch({
      ...baseData,
      band: { ...baseData.band, skills: ["Go"] },
      overridden: { ...baseData.overridden, skl: true },
      anyOverride: true,
    });
    // Each face keeps the one class that tells it apart: the bordered toggle,
    // the underlined text button, the body-sized bordered action.
    expect(classesByTestId(overridden, "search-band-toggle")).toEqual(
      expect.arrayContaining(["coarse-hit-target", "border-border"]),
    );
    expect(classesByTestId(overridden, "search-reset-overrides")).toEqual(
      expect.arrayContaining(["coarse-hit-target", "underline"]),
    );
    expect(classesByTestId(renderSearch(baseData), "browse-empty-open-band")).toEqual(
      expect.arrayContaining(["coarse-hit-target", "text-body"]),
    );
  });
});

describe("/search results header", () => {
  it("search mode reports the top N results using the hit count without claiming a total", () => {
    const markup = renderSearch({
      ...baseData,
      q: "backend",
      browse: undefined,
      search: {
        hits: [
          {
            jobId: JOB_ID,
            job: { title: "Backend Engineer", hiringOrganization: { name: "ACME" } },
            score: 0.8,
            snippet: "…backend…",
          },
        ],
      },
    });
    expect(markup).toContain('data-testid="search-topk"');
    expect(markup).toContain("上位1件を表示");
    expect(markup).toContain('data-testid="hit-snippet-22222222-2222-4222-8222-222222222222"');
  });

  it("search degradation: unavailable banner, no top-K line", () => {
    const markup = renderSearch({
      ...baseData,
      q: "backend",
      browse: undefined,
      search: { searchUnavailable: true },
    });
    expect(markup).toContain('data-testid="search-unavailable"');
    expect(markup).not.toContain('data-testid="search-topk"');
  });
});

describe("/search lens switching", () => {
  it("two tab links, aria-current=page on the URL-derived one; the interests link carries the count; no tablist", () => {
    const markup = renderSearch({ ...baseData, interests: [lensEntry(JOB_ID, "saved")] });
    const tagOf = (testId: string): string => {
      const at = markup.indexOf(`data-testid="${testId}"`);
      return markup.slice(markup.lastIndexOf("<a ", at), markup.indexOf(">", at));
    };
    expect(tagOf("search-tab-browse")).toContain('aria-current="page"');
    expect(tagOf("search-tab-browse")).toContain('href="/search"');
    expect(tagOf("search-tab-interests")).not.toContain("aria-current");
    expect(tagOf("search-tab-interests")).toContain('href="/search?tab=interests"');
    expect(markup).toContain('data-testid="search-tab-interests"');
    expect(markup).not.toContain('role="tablist"');
    expect(markup).not.toContain("aria-controls");
    expect(markup).not.toContain("aria-selected");
  });
});

const JOB_B = "33333333-3333-4333-8333-333333333333";

const lensEntry = (
  jobId: string,
  kind: "saved" | "interested",
  overrides: Record<string, unknown> = {},
) => ({
  jobId,
  kind,
  at: new Date("2026-07-01T00:00:00Z"),
  companyName: "ACME",
  jobTitle: "Backend Engineer",
  facts: { title: "Backend Engineer", summary: null, published: true },
  ...overrides,
});

function expectInterestRowOrder(bodied: string) {
  expect(bodied).toContain("Payment infrastructure design.");
  expect(bodied).toContain(jaJobs.editor.remote.hybrid);
  expect(bodied.indexOf(jaJobs.editor.remote.hybrid)).toBeGreaterThan(
    bodied.indexOf(`data-testid="job-star-${JOB_ID}"`),
  );
  expect(bodied.indexOf("Payment infrastructure design.")).toBeGreaterThan(
    bodied.indexOf(jaJobs.editor.remote.hybrid),
  );
  expect(bodied.indexOf(`data-testid="interest-verb-${JOB_ID}"`)).toBeGreaterThan(
    bodied.indexOf("Payment infrastructure design."),
  );
}

function expectVerbLastInCard(bodied: string) {
  const afterVerb = bodied.slice(bodied.indexOf(`data-testid="interest-verb-${JOB_ID}"`));
  expect(afterVerb.indexOf("</li>")).toBeGreaterThan(-1);
  expect(afterVerb.slice(0, afterVerb.indexOf("</li>"))).not.toContain("<p");
}

function expectEmptyStateBrowseLink(empty: string) {
  expect(empty).toContain('data-testid="interests-empty-browse-link"');
  expect(empty).toContain("公開求人を見る");
  expect(empty).toMatch(/<a[^>]*data-testid="interests-empty-browse-link"[^>]*href="\/search"/);
}

describe("/search saved jobs lens", () => {
  /** The fact line's text for one row. */
  const verbLine = (markup: string, jobId: string) =>
    markup.match(new RegExp(`data-testid="interest-verb-${jobId}"[^>]*>([^<]*)<`))?.[1];

  it("interests lens shows relative time and stars on both rows without text removal buttons, absolute dates or browse UI", () => {
    const markup = renderSearch({
      ...baseData,
      tab: "interests",
      browse: undefined,
      interests: [lensEntry(JOB_ID, "interested"), lensEntry(JOB_B, "saved")],
    });
    expect(markup).toContain('data-testid="interests-list"');
    // The interest row is the browse card's body (D-151): heading row → condition row (remote
    // classification included) → the excerpt → the verb at the bottom-right, after the star.
    const bodied = renderSearch({
      ...baseData,
      tab: "interests",
      browse: undefined,
      interests: [
        lensEntry(JOB_ID, "saved", {
          facts: {
            title: "Backend Engineer",
            summary: "Payment infrastructure design.",
            published: true,
            remote: "hybrid",
            employmentType: "FULL_TIME",
          },
        }),
      ],
    });
    expectInterestRowOrder(bodied);
    // The verb is the card's last element: no paragraph follows it before the row closes.
    expectVerbLastInCard(bodied);
    // SSR reads the live clock against the fixed `at`, so the assertion is the SENTENCE'S SHAPE.
    const sentence = /^(今日|\d+(日|週間|か月)前に)(気になった|興味ありを伝えました)$/;
    expect(verbLine(markup, JOB_ID)).toMatch(sentence);
    expect(verbLine(markup, JOB_ID)).toMatch(/興味ありを伝えました$/);
    expect(verbLine(markup, JOB_B)).toMatch(sentence);
    expect(verbLine(markup, JOB_B)).toMatch(/気になった$/);
    expect(markup).not.toContain("2026/07/01");
    // The star is the one hand: pressed on the saved row, unpressed on the interested row
    // (the strong verb stands without the weak mark).
    expect(starTag(markup, JOB_B)).toContain('data-saved="true"');
    expect(starTag(markup, JOB_ID)).toContain('data-saved="false"');
    expect(markup).not.toContain("interest-remove-");
    expect(markup).not.toContain("気になるを外す</button>");
    expect(markup).not.toContain('data-testid="interests-note"'); // The private-record fact lives on the star line, not here.
    expect(markup).not.toContain("気になるは相手に伝わりません。");
    expect(markup).not.toContain('data-testid="search-form"'); // Search controls belong to browse.
    expect(markup).not.toContain('data-testid="interests-rail-card"'); // The full lens needs no rail preview.
    expect(markup).toContain('data-testid="search-count-card"');
  });

  it("missing job rows show a placeholder without a link or star and the empty view uses its own copy", () => {
    const markup = renderSearch({
      ...baseData,
      tab: "interests",
      browse: undefined,
      interests: [lensEntry(JOB_ID, "saved", { jobTitle: null, facts: null })],
    });
    expect(markup).toContain(`data-testid="interest-gone-${JOB_ID}"`);
    expect(markup).toContain("掲載が終了した求人");
    // No hand on a gone posting: the write target refuses a job that no longer exists.
    expect(starTag(markup, JOB_ID)).toBeUndefined();
    expect(markup).not.toContain("interest-remove-");

    const empty = renderSearch({ ...baseData, tab: "interests", browse: undefined });
    expect(empty).toContain('data-testid="interests-empty"');
    expect(empty).toContain('<span class="sr-only">気になる求人</span>'); // The empty state's heading is the tab's own name.
    expect(empty).not.toContain("まだありません。求人票の「気になる」で、ここに残せます。");
    expectEmptyStateBrowseLink(empty);
  });

  // Goes in the pull request that supersedes D-100 or D-105.
  it("omits notes around the list and offers only a star on each row (D-100, D-105)", () => {
    const interests = [lensEntry(JOB_ID, "saved")];
    const section = byTestId(
      parseFragment(renderSearch({ ...baseData, tab: "interests", browse: undefined, interests })),
      "interests-section",
    );
    expect(
      childElements(section).map((child) => attr(child, "data-testid")),
      "the note over the interests list is retired (D-100)",
    ).toEqual(["interests-list"]);
    expect(
      elements(section)
        .filter(({ tagName }) => tagName === "button")
        .map((hand) => texts(hand)),
      "the text button that removes a mark is retired (D-105)",
    ).toEqual([["取り消す"]]);
  });
});

describe("/search result announcements", () => {
  it("renders the one-shot success notice only when the loader consumed its cookie", () => {
    const markup = renderSearch({
      ...baseData,
      interpretedFrom: "Backend roles in Osaka paying at least JPY 6 million",
    });
    expect(markup).toContain("search-interpreted-note");
    expect(markup).toContain(
      "「Backend roles in Osaka paying at least JPY 6 million」から読み取りました。",
    );
    expect(markup).not.toContain("search-interpretation-error");
  });

  it("renders an error banner when interpretation was unavailable", () => {
    const markup = renderSearch({ ...baseData, interpretationUnavailable: true, q: "SRE" });
    expect(markup).toContain('data-testid="search-interpretation-error"');
    expect(markup).toContain(
      "条件を読み取れなかったため、入力内容をキーワードとして検索しました。もう一度お試しください。",
    );
    expect(markup).not.toContain("search-interpreted-note");
  });

  it("no notice without interpretedFrom (the default render)", () => {
    const markup = renderSearch(baseData);
    expect(markup).not.toContain("search-interpreted-note");
    expect(markup).not.toContain("search-interpretation-error");
  });

  it("the free-text form POSTs the search action explicitly on Enter", () => {
    const markup = renderSearch(baseData);
    expect(markup).toMatch(/<form[^>]*data-testid="search-form"[^>]*method="post"/i);
    expect(markup).toContain('name="_action" value="search"');
  });
});

describe("/search company name annotations", () => {
  const OTHER_JOB_ID = "33333333-3333-4333-8333-333333333333";

  it("shows the matching alias beside the official name only for hits with matchedName", () => {
    const markup = renderSearch({
      ...baseData,
      q: "Ace",
      browse: undefined,
      search: {
        hits: [
          {
            jobId: JOB_ID,
            job: { title: "Crew", hiringOrganization: { name: "Summit Foods Inc." } },
            score: 1,
            snippet: "Ace",
            matchedName: "Ace",
          },
          {
            jobId: OTHER_JOB_ID,
            job: { title: "Backend Engineer", hiringOrganization: { name: "ACME" } },
            score: 0.8,
            snippet: "…Ace…",
          },
        ],
      },
    });
    expect(markup).toContain(`data-testid="hit-known-as-${JOB_ID}"`);
    expect(markup).toContain("Aceとして");
    expect(markup).not.toContain(`data-testid="hit-known-as-${OTHER_JOB_ID}"`);
    expect(markup.match(/として/g)).toHaveLength(1);
  });
});

describe("/search inline progress container (D-242)", () => {
  /** The opening tag of the element carrying `testid`, attributes included. */
  const openingTagOf = (markup: string, testid: string): string => {
    const at = markup.indexOf(`data-testid="${testid}"`);
    expect(at, testid).toBeGreaterThan(-1);
    return markup.slice(markup.lastIndexOf("<", at), markup.indexOf(">", at) + 1);
  };
  /** The lens's markup up to the rail (the `<aside>` that follows the column). */
  const lensMarkupOf = (markup: string): string => {
    const lens = markup.indexOf('data-testid="search-lens"');
    const rail = markup.indexOf("<aside", lens);
    expect(lens).toBeGreaterThan(-1);
    expect(rail).toBeGreaterThan(lens);
    return markup.slice(lens, rail);
  };

  it("browse search-lens wraps search, range, list and pager with aria-busy=false and no relative class, excludes search-count-card, leaves the rail, tabs and pager free of busy flags, keeps controls enabled and omits tab-pending at rest", () => {
    const markup = renderSearch(
      {
        ...baseData,
        page: 2,
        browse: { total: 25, rows: [rowOf(JOB_ID, "Backend Engineer")], nextCursor: "abc" },
      },
      "?loc=JP-13&q=",
    );
    expect(markup.match(/data-testid="search-lens"/g)).toHaveLength(1);
    const lensTag = openingTagOf(markup, "search-lens");
    expect(lensTag).toContain('aria-busy="false"');
    expect(lensTag).not.toMatch(/\brelative\b/);
    // The column's `space-y-3` sits on a child of the lens, never on its box.
    expect(lensTag).not.toContain("space-y");
    const inside = lensMarkupOf(markup);
    expect(inside).toContain('data-testid="search-box"');
    expect(inside).toContain('data-testid="browse-section"');
    expect(inside).toContain('data-testid="pagination-range"');
    expect(inside).toContain('data-testid="browse-list"');
    expect(inside).toContain("<nav");
    expect(inside).not.toContain('data-testid="search-count-card"');
    expect(openingTagOf(markup, "search-count-card")).not.toContain("aria-busy");
    expect(openingTagOf(markup, "search-count-card")).toContain('aria-live="polite"');
    // The tab rail stands above the lens, outside it.
    expect(markup.indexOf('data-testid="search-tab-browse"')).toBeLessThan(
      markup.indexOf('data-testid="search-lens"'),
    );
    for (const testid of ["search-tab-browse", "search-tab-interests"]) {
      const tag = markup.slice(
        markup.lastIndexOf("<a ", markup.indexOf(`data-testid="${testid}"`)),
        markup.indexOf(">", markup.indexOf(`data-testid="${testid}"`)),
      );
      expect(tag).not.toContain("aria-busy");
      expect(tag).not.toContain("disabled");
    }
    const nav = inside.slice(inside.indexOf("<nav"), inside.indexOf("</nav>"));
    for (const anchor of nav.match(/<a [^>]*>/g) ?? []) {
      expect(anchor).not.toContain("aria-busy");
      expect(anchor).not.toContain("disabled");
    }
    expect(nav.match(/<a [^>]*>/g)?.length).toBeGreaterThan(0);
    expect(markup).not.toContain('data-testid="tab-pending"');
  });

  it("results and saved jobs share the same container with aria-busy=false and no tab-pending", () => {
    const searchMode = renderSearch({ ...baseData, q: "x", search: { hits: [] } }, "?q=x");
    expect(searchMode.match(/data-testid="search-lens"/g)).toHaveLength(1);
    expect(openingTagOf(searchMode, "search-lens")).toContain('aria-busy="false"');
    expect(lensMarkupOf(searchMode)).toContain('data-testid="search-results-section"');
    expect(searchMode).not.toContain('data-testid="tab-pending"');

    const interests = renderSearch(
      { ...baseData, tab: "interests", interests: [lensEntry(JOB_ID, "saved")] },
      "?tab=interests",
    );
    expect(interests.match(/data-testid="search-lens"/g)).toHaveLength(1);
    expect(openingTagOf(interests, "search-lens")).toContain('aria-busy="false"');
    expect(lensMarkupOf(interests)).toContain('data-testid="interests-section"');
    expect(lensMarkupOf(interests)).not.toContain('data-testid="search-count-card"');
    expect(interests).not.toContain('data-testid="tab-pending"');
  });
});

describe("standalone search link targets (D-212)", () => {
  /** The classes of the one anchor whose href opens the job's page. */
  const titleLinkClasses = (markup: string, jobId: string): string[] | undefined => {
    const tag = (markup.match(/<a [^>]*>/g) ?? []).find((anchor) =>
      new RegExp(`href="/search/${jobId}(\\?[^"]*)?"`).test(anchor),
    );
    return tag === undefined ? undefined : /class="([^"]*)"/.exec(tag)?.[1]?.split(/\s+/);
  };

  it("job titles use 44px targets across browse, keyword results and saved jobs", () => {
    const browse = renderSearch({
      ...baseData,
      browse: { total: 1, rows: [rowOf(JOB_ID, "Backend Engineer")], nextCursor: null },
    });
    const hits = renderSearch(
      {
        ...baseData,
        q: "sre",
        browse: undefined,
        search: {
          hits: [
            {
              jobId: JOB_ID,
              job: { title: "SRE", hiringOrganization: { name: "ACME" } },
              score: 0.8,
              snippet: "…SRE…",
            },
          ],
        },
      },
      "?q=sre",
    );
    const interests = renderSearch(
      { ...baseData, tab: "interests", interests: [lensEntry(JOB_ID, "saved")] },
      "?tab=interests",
    );
    for (const [name, markup] of [
      ["browse", browse],
      ["hits", hits],
      ["interests", interests],
    ] as const) {
      expect(titleLinkClasses(markup, JOB_ID), name).toEqual(
        expect.arrayContaining([...STANDALONE_LINK_BOX, "font-medium"]),
      );
    }
  });

  it("empty views use the same targets for clearing keywords and browsing public jobs", () => {
    const noHit = renderSearch({ ...baseData, q: "nohit", search: { hits: [] } }, "?q=nohit");
    const noInterest = renderSearch({ ...baseData, tab: "interests" }, "?tab=interests");
    for (const [markup, testId] of [
      [noHit, "search-empty-clear-keyword"],
      [noInterest, "interests-empty-browse-link"],
    ] as const) {
      expect(classesByTestId(markup, testId), testId).toEqual(
        expect.arrayContaining([...STANDALONE_LINK_BOX]),
      );
    }
  });
});
