import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  JOB_POSTING_VERSION,
  jobPostingSchema,
  type PublicJobPublication,
  publicJobPostingView,
} from "@matchwire/schema";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub, Meta } from "react-router";
import { describe, expect, it } from "vitest";
import type { SupportedLocale } from "../i18n/config";
import { localeTestInstance } from "../i18n/test-instance";
import { publicJobIndexItem, publicJobsIndexPath } from "../public-jobs";
import { classesByTestId } from "../testing/tag-classes";
import {
  PUBLIC_JOBS_INDEX_PAGE_SIZE,
  type PublicJobsIndexBody,
  publicJobsIndexPage,
  publicJobsIndexUrl,
  readPublicJobsIndexPage,
} from "../public-jobs.server";
import type { Route } from "./+types/public-jobs";
import PublicJobsIndexPage, { action, headers, meta } from "./public-jobs";

/**
 * The anonymous index's face: N cards from N models — the company name, the
 * title as the link to the anonymous page, the four facts in one line —
 * under one `<title>`, one self canonical and one description, with no
 * JSON-LD and no `noindex`; the range line above the list and the numbered
 * pager below it, the range line alone on a lone page; the empty face's two
 * sentences; GET-only, `no-store`, no session module imported.
 */

const ORIGIN = "https://app.matchwire.example";
const jobId = (n: number) => `00000000-0000-4000-8000-0000000002${String(n).padStart(2, "0")}`;

const POSTING = jobPostingSchema.parse({
  schemaVersion: JOB_POSTING_VERSION,
  title: "Product Engineer",
  description: "Help grow an AI-native talent marketplace.",
  occupations: [{ id: "00000000-0000-4000-8000-00000000a001", name: "Software Engineer" }],
  hiringOrganization: {
    name: "VRT Ltd.",
    address: "10F Marunouchi Building, 1-1-1 Marunouchi, Chiyoda, Tokyo",
  },
  contact: { email: "careers@example.com", phone: "03-1234-5678" },
  employmentType: "FULL_TIME",
  jobLocations: ["JP-13", "JP-27"],
  remote: "hybrid",
  baseSalary: { currency: "JPY", min: 8_000_000, max: 14_000_000, unit: "YEAR" },
  skillRequirements: [{ name: "TypeScript", necessity: "required" }],
  materialRequirements: [{ kind: "resume", stage: "match", necessity: "required" }],
  laborConditions: { placeOfWork: "Head office, 1-1-1 Marunouchi, Chiyoda, Tokyo" },
});

function modelOf(n: number, posting = POSTING): PublicJobPublication {
  return {
    jobId: jobId(n),
    view: publicJobPostingView(posting),
    originalPublishedAt: "2026-08-31T15:00:00.000Z",
    validThrough: "2027-03-31T14:59:59.999Z",
    postingUpdatedAt: "2026-09-10T03:00:00.000Z",
  };
}

const HEAD = {
  title: "Jobs currently listed — matchwire",
  description: "The jobs now recruiting that companies chose to list on the internet.",
};

/** The body of `page`, cut from `total` models the way the read cuts them. */
function bodyOf(
  models: PublicJobPublication[],
  input: { page?: number; total?: number } = {},
): PublicJobsIndexBody {
  return publicJobsIndexPage(
    { items: models, total: input.total ?? models.length },
    { page: input.page ?? 1, origin: ORIGIN, head: HEAD },
  );
}

const modelsOf = (from: number, count: number) =>
  Array.from({ length: count }, (_, index) => modelOf(from + index));

/** SSR of the route the way the framework composes it: `<Meta />` from `meta`, then the page over the body. */
function renderRoute(body: PublicJobsIndexBody, locale: SupportedLocale = "ja"): string {
  const Stub = createRoutesStub([
    {
      id: "routes/public-jobs",
      path: "/public/jobs",
      meta: meta as never,
      Component: () => (
        <>
          <Meta />
          <PublicJobsIndexPage
            {...({
              loaderData: body,
              actionData: undefined,
              params: {},
            } as unknown as Route.ComponentProps)}
          />
        </>
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={localeTestInstance(locale)}>
      <Stub
        initialEntries={[publicJobsIndexPath(body.page)]}
        hydrationData={{ loaderData: { "routes/public-jobs": body } }}
      />
    </I18nextProvider>,
  );
}

const count = (markup: string, needle: string) => markup.split(needle).length - 1;

/** The `<main>`'s text alone — tags stripped, so a class like `m-0` cannot pass for a stated number. */
const textOf = (markup: string) =>
  (markup.match(/<main[^>]*>(.*)<\/main>/s)?.[1] ?? "").replace(/<[^>]+>/g, " ");

describe("public-jobs / public-jobs.server — the pure halves", () => {
  it("the path and the canonical: the bare prefix on the first page, the page number as one query parameter otherwise", () => {
    expect(publicJobsIndexPath()).toBe("/public/jobs");
    expect(publicJobsIndexPath(1)).toBe("/public/jobs");
    expect(publicJobsIndexPath(2)).toBe("/public/jobs?page=2");
    expect(publicJobsIndexPath(137)).toBe("/public/jobs?page=137");
    expect(publicJobsIndexUrl(ORIGIN, 1)).toBe(`${ORIGIN}/public/jobs`);
    expect(publicJobsIndexUrl(ORIGIN, 3)).toBe(`${ORIGIN}/public/jobs?page=3`);
    expect(PUBLIC_JOBS_INDEX_PAGE_SIZE).toBe(20);
  });

  it("the card projection: the two names and the four facts, key by key — nothing else of the view", () => {
    const item = publicJobIndexItem(modelOf(1));
    expect(item).toEqual({
      jobId: jobId(1),
      title: "Product Engineer",
      organizationName: "VRT Ltd.",
      facts: {
        baseSalary: { currency: "JPY", min: 8_000_000, max: 14_000_000, unit: "YEAR" },
        jobLocations: ["JP-13", "JP-27"],
        remote: "hybrid",
        officeFrequency: undefined,
        employmentType: "FULL_TIME",
      },
    });
    const json = JSON.stringify(item);
    for (const absent of [
      "careers@example.com",
      "Marunouchi",
      "TypeScript",
      "description",
      "resume",
    ]) {
      expect(json, absent).not.toContain(absent);
    }
  });

  it("the loader's body: the items projected, the page, the total and the page size carried, the canonical of THIS page, the head as given", () => {
    const body = bodyOf([modelOf(1), modelOf(2)], { page: 2, total: 22 });
    expect(Object.keys(body).sort()).toEqual([
      "canonicalUrl",
      "head",
      "items",
      "page",
      "pageSize",
      "total",
    ]);
    expect(body.items.map((item) => item.jobId)).toEqual([jobId(1), jobId(2)]);
    expect(body.page).toBe(2);
    expect(body.total).toBe(22);
    expect(body.pageSize).toBe(20);
    expect(body.canonicalUrl).toBe(`${ORIGIN}/public/jobs?page=2`);
    expect(body.head).toBe(HEAD);
  });
});

describe("readPublicJobsIndexPage — the clamp, and a set that shrinks under it", () => {
  /** A read over `totals`: each call states the next total and cuts its page from it. */
  function readOver(totals: number[]) {
    const offsets: number[] = [];
    const read = async (offset: number) => {
      const total = totals[Math.min(offsets.length, totals.length - 1)] ?? 0;
      offsets.push(offset);
      const length = Math.max(0, Math.min(20, total - offset));
      return { items: modelsOf(1, length), total };
    };
    return { read, offsets };
  }

  it("a page inside the set is one read; a page past the end is a second read at the last page", async () => {
    const inside = readOver([45]);
    expect(await readPublicJobsIndexPage("2", inside.read)).toMatchObject({ page: 2 });
    expect(inside.offsets).toEqual([20]);
    const past = readOver([45]);
    const last = await readPublicJobsIndexPage("99", past.read);
    expect(last.page).toBe(3);
    expect(last.result.items).toHaveLength(5);
    expect(past.offsets).toEqual([1960, 40]);
  });

  it("a set that shrinks between the two reads is read once more at its new last page", async () => {
    const shrinking = readOver([45, 40, 40]);
    const shown = await readPublicJobsIndexPage("99", shrinking.read);
    expect(shrinking.offsets).toEqual([1960, 40, 20]);
    expect(shown.page).toBe(2);
    expect(shown.result.total).toBe(40);
    expect(shown.result.items).toHaveLength(20);
    // A numbered link whose page emptied under it takes the same road.
    const emptied = readOver([40, 40]);
    const back = await readPublicJobsIndexPage("3", emptied.read);
    expect(emptied.offsets).toEqual([40, 20]);
    expect(back.page).toBe(2);
    expect(back.result.items).toHaveLength(20);
  });

  it("an empty set is one read and page 1", async () => {
    const empty = readOver([0]);
    expect(await readPublicJobsIndexPage(null, empty.read)).toEqual({
      result: { items: [], total: 0 },
      page: 1,
    });
    expect(empty.offsets).toEqual([0]);
  });
});

describe("the route module — headers, method, session (A8)", () => {
  it("declares no cache, answers every non-GET with 405 whose Allow: GET the document headers carry, and its 404 meta is the bare title", () => {
    const headersArgs = (actionHeaders: Headers) =>
      ({
        loaderHeaders: new Headers(),
        parentHeaders: new Headers(),
        actionHeaders,
      }) as Route.HeadersArgs;
    expect(headers(headersArgs(new Headers()))).toEqual({ "Cache-Control": "no-store" });
    const refused = action();
    expect(refused.status).toBe(405);
    expect(refused.headers.get("Allow")).toBe("GET");
    // The document response is built from `headers()` alone: the action's Allow must ride through it.
    expect(headers(headersArgs(refused.headers))).toEqual({
      "Cache-Control": "no-store",
      Allow: "GET",
    });
    expect(headers(headersArgs(new Headers({ "X-Other": "no" })))).toEqual({
      "Cache-Control": "no-store",
    });
    expect(meta({ loaderData: undefined } as unknown as Route.MetaArgs)).toEqual([
      { title: "404 | matchwire" },
    ]);
  });

  it("neither the route module nor its two pure halves import a session module — the page reads no session", () => {
    for (const file of [
      "app/routes/public-jobs.tsx",
      "app/public-jobs.server.ts",
      "app/public-jobs.ts",
    ].map((path) => resolve(process.cwd(), path))) {
      const source = readFileSync(file, "utf8");
      expect(source, file).not.toMatch(/session\.server|org\.server|auth\/staff|auth\/candidate/);
      expect(source, file).not.toMatch(
        /getCandidateSession|getStaffSession|requireCandidateSession|requireStaffSession|requireFullStaff|requireOrgAdmin/,
      );
      expect(source, file).not.toMatch(/recordImpressions|ld\+json|ownsSocialMeta/);
    }
  });
});

describe("the page with N ≤ 20 jobs", () => {
  const models = [modelOf(1), modelOf(2), modelOf(3)];
  const markup = renderRoute(bodyOf(models));

  it("draws the chrome, the h1, one card per model with the name, the linked title and the four facts in order, the footer — the range line above the list and no pager", () => {
    expect(markup).toContain('data-testid="public-chrome"');
    expect(markup).toContain('data-testid="public-chrome-signin" href="/signin"');
    expect(markup).toContain('data-testid="public-jobs-index"');
    expect(markup).toMatch(
      /<h1 tabindex="-1"[^>]*data-testid="public-jobs-title"[^>]*>掲載中の求人<\/h1>/,
    );
    expect(count(markup, 'data-testid="public-jobs-item"')).toBe(3);
    for (const model of models) {
      // The title is the link, inside the h2, to the anonymous page of THAT job.
      expect(markup).toMatch(
        new RegExp(
          `<h2 [^>]*><a [^>]*data-testid="public-jobs-item-link" href="/public/jobs/${model.jobId}"[^>]*>Product Engineer</a></h2>`,
        ),
      );
    }
    expect(count(markup, 'data-testid="public-jobs-item-organization">VRT Ltd.</p>')).toBe(3);
    // The four facts, the chips' order, joined by the middle dot.
    expect(markup).toContain(
      'data-testid="public-jobs-item-facts">800万円〜1,400万円 · 東京都・大阪府 · 一部リモート · 正社員（フルタイム）</p>',
    );
    expect(markup).toContain(
      'data-testid="public-jobs-footer">このページの情報は募集企業が掲載しています。</footer>',
    );
    expect(markup).toContain('data-testid="pagination-range">3件中1〜3件</p>');
    expect(markup.indexOf('data-testid="pagination-range"')).toBeLessThan(
      markup.indexOf('data-testid="public-jobs-list"'),
    );
    expect(markup.indexOf('data-testid="public-jobs-title"')).toBeLessThan(
      markup.indexOf('data-testid="pagination-range"'),
    );
    expect(markup).not.toContain("<nav");
    expect(markup).not.toContain('data-testid="public-jobs-empty"');
    // The title links are the ONLY anchors beside the chrome's two.
    const hrefs = [...markup.matchAll(/<a [^>]*href="([^"]*)"/g)].map((match) => match[1]);
    expect(hrefs.filter((href) => href !== "/signin" && href !== "/")).toEqual(
      models.map((model) => `/public/jobs/${model.jobId}`),
    );
  });

  it("the head: one title, one self canonical, one description — no JSON-LD, no robots, no rel prev/next, no OG of its own", () => {
    expect(markup).toContain("<title>Jobs currently listed — matchwire</title>");
    expect(count(markup, 'rel="canonical"')).toBe(1);
    expect(markup).toContain(`<link rel="canonical" href="${ORIGIN}/public/jobs"/>`);
    expect(count(markup, 'name="description"')).toBe(1);
    expect(markup).not.toContain("ld+json");
    expect(markup).not.toContain('name="robots"');
    expect(markup).not.toContain("noindex");
    expect(markup).not.toContain('rel="prev"');
    expect(markup).not.toContain('rel="next"');
    expect(markup).not.toContain("og:title");
  });

  it("states the range line as its only count, and nothing of the posting beyond the two names and the four facts", () => {
    const main = textOf(markup);
    expect(main.match(/\d+\s*件/g)).toEqual(["3件", "3件"]);
    for (const absent of [
      "careers@example.com",
      "03-1234-5678",
      "Marunouchi",
      "TypeScript",
      "掲載日",
      "募集期限",
      "2026",
      "興味あり",
      "この求人を検討する",
      "Software Engineer",
    ]) {
      expect(main, absent).not.toContain(absent);
    }
  });

  it("an empty fact is skipped, never an empty segment: a world-remote job with no wage states its remaining facts", () => {
    const remote = jobPostingSchema.parse({
      ...POSTING,
      jobLocations: undefined,
      remote: "full",
      applicantLocation: { type: "anywhere" },
      baseSalary: undefined,
    });
    const one = renderRoute(bodyOf([modelOf(4, remote)]));
    const facts = one.match(/data-testid="public-jobs-item-facts">([^<]*)<\/p>/)?.[1] ?? "";
    expect(facts).not.toMatch(/^ · | · {2}· | · $/);
    expect(facts).toContain("正社員");
    expect(facts).toContain("フルリモート");
  });
});

describe("the empty face", () => {
  it("empty: the EmptyState's two sentences, no card, no range line, no pager, no number", () => {
    const markup = renderRoute(bodyOf([]));
    expect(markup).toContain('data-testid="public-jobs-empty"');
    expect(markup).toContain("現在、掲載中の求人はありません");
    expect(markup).toContain("企業がインターネットへの掲載を選んだ求人が、ここに並びます。");
    expect(count(markup, 'data-testid="public-jobs-item"')).toBe(0);
    expect(markup).not.toContain('data-testid="pagination-range"');
    expect(markup).not.toContain("<nav");
    // The empty face states no number at all — not a count, not a zero.
    expect(textOf(markup)).not.toMatch(/\d/);
    // The empty face has no hand: the chrome's two anchors are the only ones.
    const hrefs = [...markup.matchAll(/<a [^>]*href="([^"]*)"/g)].map((match) => match[1]);
    expect(hrefs.filter((href) => href !== "/signin" && href !== "/")).toEqual([]);
  });
});

/** The pager's entries in order: an anchor's href, or `null` for a disabled button; the current page marked. */
function pagerOf(markup: string) {
  const nav = markup.match(/<nav [^>]*>(.*?)<\/nav>/s);
  const entries = [...(nav?.[1] ?? "").matchAll(/<(a|button) ([^>]*)>([^<]*)<\/\1>/g)].map(
    ([, tag, attributes = "", label]) => ({
      label,
      href: tag === "a" ? (attributes.match(/href="([^"]*)"/)?.[1] ?? "") : null,
      current: attributes.includes('aria-current="page"'),
      disabled: tag === "button" && /\bdisabled\b/.test(attributes),
    }),
  );
  return { open: nav?.[0].slice(0, nav[0].indexOf(">") + 1) ?? "", entries };
}

describe("the numbered pager", () => {
  const middle = renderRoute(bodyOf(modelsOf(21, 20), { page: 2, total: 45 }));

  it("shows 21–40 of 45 above page 2 with plain pagination links below, a bare first path and the current page marked", () => {
    expect(middle).toContain('data-testid="pagination-range">45件中21〜40件</p>');
    const range = middle.indexOf('data-testid="pagination-range"');
    const list = middle.indexOf('data-testid="public-jobs-list"');
    const nav = middle.indexOf("<nav");
    const footer = middle.indexOf('data-testid="public-jobs-footer"');
    expect(range).toBeGreaterThan(-1);
    expect(range).toBeLessThan(list);
    expect(middle.indexOf("</ol>")).toBeLessThan(nav);
    expect(nav).toBeLessThan(footer);
    expect(count(middle, "<nav")).toBe(1);
    expect(middle).toMatch(
      /<div aria-busy="false" class="mt-6" data-testid="public-jobs-lens"><p class="[^"]*\bmb-3\b[^"]*" data-testid="pagination-range">[^<]*<\/p><ol /,
    );
    expect(middle).toMatch(/<\/ol><nav [^>]*class="[^"]*\bmt-4\b[^"]*"/);
    expect(middle).not.toContain('rel="prev"');
    expect(middle).not.toContain('rel="next"');
    const pager = pagerOf(middle);
    expect(pager.open).toContain('aria-label="ページ送り"');
    expect(pager.entries).toEqual([
      { label: "前へ", href: "/public/jobs", current: false, disabled: false },
      { label: "1", href: "/public/jobs", current: false, disabled: false },
      { label: "2", href: "/public/jobs?page=2", current: true, disabled: false },
      { label: "3", href: "/public/jobs?page=3", current: false, disabled: false },
      { label: "次へ", href: "/public/jobs?page=3", current: false, disabled: false },
    ]);
    expect(middle).toContain(`<link rel="canonical" href="${ORIGIN}/public/jobs?page=2"/>`);
  });

  it("disables previous on the first page and next on the last and shows the final range", () => {
    const first = renderRoute(bodyOf(modelsOf(1, 20), { page: 1, total: 45 }));
    expect(first).toContain('data-testid="pagination-range">45件中1〜20件</p>');
    expect(pagerOf(first).entries).toEqual([
      { label: "前へ", href: null, current: false, disabled: true },
      { label: "1", href: "/public/jobs", current: true, disabled: false },
      { label: "2", href: "/public/jobs?page=2", current: false, disabled: false },
      { label: "3", href: "/public/jobs?page=3", current: false, disabled: false },
      { label: "次へ", href: "/public/jobs?page=2", current: false, disabled: false },
    ]);
    expect(first).toContain(`<link rel="canonical" href="${ORIGIN}/public/jobs"/>`);
    const last = renderRoute(bodyOf(modelsOf(41, 5), { page: 3, total: 45 }));
    expect(last).toContain('data-testid="pagination-range">45件中41〜45件</p>');
    expect(pagerOf(last).entries.at(-1)).toEqual({
      label: "次へ",
      href: null,
      current: false,
      disabled: true,
    });
    expect(count(last, 'data-testid="public-jobs-item"')).toBe(5);
  });

  it("exactly twenty jobs: the range line alone, no pager", () => {
    const one = renderRoute(bodyOf(modelsOf(1, 20)));
    expect(one).toContain('data-testid="pagination-range">20件中1〜20件</p>');
    expect(one).not.toContain("<nav");
  });

  it("omits the retired pager testid and first-page label and localizes the range in every locale", () => {
    const ranges: Record<SupportedLocale, string> = {
      ja: "45件中21〜40件",
      en: "21–40 of 45",
      "zh-Hans": "共45项，第21–40项",
      "zh-Hant": "共45項，第21–40項",
    };
    for (const [locale, range] of Object.entries(ranges)) {
      const markup = renderRoute(
        bodyOf(modelsOf(21, 20), { page: 2, total: 45 }),
        locale as SupportedLocale,
      );
      expect(markup, locale).toContain(`data-testid="pagination-range">${range}</p>`);
      expect(markup, locale).not.toContain("ld+json");
      expect(markup, locale).not.toContain("noindex");
      expect(markup, locale).not.toContain('rel="prev"');
      expect(markup, locale).not.toContain('rel="next"');
    }
  });
});

describe("the in-page lens (D-242)", () => {
  /** The opening tag of the element carrying `testid`, attributes included. */
  const openingTagOf = (markup: string, testid: string): string => {
    const at = markup.indexOf(`data-testid="${testid}"`);
    expect(at, testid).toBeGreaterThan(-1);
    return markup.slice(markup.lastIndexOf("<", at), markup.indexOf(">", at) + 1);
  };

  it("one `public-jobs-lens`, `aria-busy=false` and not `relative`, wrapping the bundle (range line, list, pager) under the h1 and before the footer; no pending face at rest", () => {
    const markup = renderRoute(bodyOf(modelsOf(21, 20), { page: 2, total: 45 }));
    expect(count(markup, 'data-testid="public-jobs-lens"')).toBe(1);
    const lensTag = openingTagOf(markup, "public-jobs-lens");
    expect(lensTag).toContain('aria-busy="false"');
    expect(lensTag).not.toMatch(/\brelative\b/);
    const title = markup.indexOf('data-testid="public-jobs-title"');
    const lens = markup.indexOf('data-testid="public-jobs-lens"');
    const footer = markup.indexOf('data-testid="public-jobs-footer"');
    const inside = markup.slice(lens, footer);
    expect(title).toBeLessThan(lens);
    expect(inside).toContain('data-testid="pagination-range"');
    expect(inside).toContain('data-testid="public-jobs-list"');
    expect(inside).toContain('aria-label="ページ送り"');
    expect(markup).not.toContain('data-testid="tab-pending"');
    // The pager's anchors carry neither `aria-busy` nor `disabled`, and the
    // marker never reaches the HTML: `?page=N` is spelled as before and no
    // anchor carries a `state` attribute.
    const anchors = inside.match(/<a [^>]*href="\/public\/jobs(\?page=\d+)?"[^>]*>/g) ?? [];
    expect(anchors.length).toBeGreaterThan(0);
    for (const anchor of anchors) {
      expect(anchor).not.toContain("aria-busy");
      expect(anchor).not.toContain("disabled");
      expect(anchor).not.toMatch(/\sstate=/);
    }
  });

  it("the empty face sits inside the same lens, `aria-busy=false`", () => {
    const markup = renderRoute(bodyOf([]));
    expect(count(markup, 'data-testid="public-jobs-lens"')).toBe(1);
    expect(openingTagOf(markup, "public-jobs-lens")).toContain('aria-busy="false"');
    const lens = markup.indexOf('data-testid="public-jobs-lens"');
    const footer = markup.indexOf('data-testid="public-jobs-footer"');
    expect(markup.slice(lens, footer)).toContain('data-testid="public-jobs-empty"');
    expect(markup).not.toContain('data-testid="tab-pending"');
  });
});

describe("keeps public-jobs-item-link styling with a 44×44 coarse pointer target", () => {
  it("applies target classes and preserves underline offset 4 and wire color without inline-link", () => {
    const classes = classesByTestId(renderRoute(bodyOf([modelOf(1)])), "public-jobs-item-link");
    expect(classes).toEqual(
      expect.arrayContaining([
        "coarse-hit-target",
        "inline-flex",
        "underline",
        "underline-offset-4",
        "text-wire-text",
      ]),
    );
    expect(classes).not.toContain("inline-link");
  });
});
