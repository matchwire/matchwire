import type { ReactNode } from "react";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { renderJa } from "./i18n.test-helper";
import { Pagination, PaginationRange } from "./pagination";

/** Link mode renders a router `Link`, so it needs a router around it — the routes stub is that router. */
function renderRouted(node: ReactNode, path = "/candidates"): string {
  const Stub = createRoutesStub([{ path, Component: () => node }]);
  return renderJa(<Stub initialEntries={[path]} />);
}

/**
 * Pagination hides for one page, disables Previous and Next at boundaries,
 * marks the current page, and supports link or button modes.
 */
describe("Pagination", () => {
  it("renders nothing at pageCount<=1", () => {
    expect(renderJa(<Pagination page={1} pageCount={1} />)).toBe("");
    expect(renderJa(<Pagination page={1} pageCount={0} />)).toBe("");
  });

  it("marks the current page with aria-current and the wire-tint pill", () => {
    const markup = renderJa(<Pagination page={2} pageCount={3} onPageChange={() => undefined} />);
    expect(markup).toContain('aria-current="page"');
    expect(markup).toContain("bg-wire-tint");
    expect(markup).toContain('aria-label="ページ送り"');
  });

  it("renders router links with hrefFor and buttons without", () => {
    const links = renderRouted(
      <Pagination page={2} pageCount={3} hrefFor={(page) => `/candidates?page=${page}`} />,
    );
    expect(links).toContain('href="/candidates?page=1"');
    expect(links).toContain('href="/candidates?page=3"');
    // The current page is marked on its own link, and the boundary items stay buttons.
    const current = links.match(/<a[^>]*aria-current="page"[^>]*>/)?.[0] ?? "";
    expect(current).toContain('href="/candidates?page=2"');
    const buttons = renderJa(<Pagination page={2} pageCount={3} onPageChange={() => undefined} />);
    expect(buttons).not.toContain("href=");
    expect(buttons).toContain("<button");
  });

  it("ignores inPageMove in button mode without changing markup", () => {
    const plain = renderJa(<Pagination page={2} pageCount={3} onPageChange={() => undefined} />);
    const marked = renderJa(
      <Pagination page={2} pageCount={3} onPageChange={() => undefined} inPageMove />,
    );
    expect(marked).toBe(plain);
  });

  it("puts inPageMove in location.state without changing the link DOM, href or class", () => {
    const hrefFor = (page: number) => `/candidates?page=${page}`;
    const plain = renderRouted(<Pagination page={2} pageCount={3} hrefFor={hrefFor} />);
    const marked = renderRouted(<Pagination page={2} pageCount={3} hrefFor={hrefFor} inPageMove />);
    expect(marked).toBe(plain);
  });

  it("resolves a search-only target against the current path (client-side Link)", () => {
    const links = renderRouted(
      <Pagination page={1} pageCount={2} hrefFor={(page) => `?page=${page}`} />,
      "/search",
    );
    expect(links).toContain('href="/search?page=2"');
  });

  it("disables both ends of a link-mode pager at its boundaries", () => {
    const first = renderRouted(
      <Pagination page={1} pageCount={3} hrefFor={(page) => `/candidates?page=${page}`} />,
    );
    expect(first).toMatch(/<button[^>]*disabled=""[^>]*>前へ<\/button>/);
    const last = renderRouted(
      <Pagination page={3} pageCount={3} hrefFor={(page) => `/candidates?page=${page}`} />,
    );
    expect(last).toMatch(/<button[^>]*disabled=""[^>]*>次へ<\/button>/);
  });

  it("windows long ranges with gaps, keeping 1 and the last page", () => {
    const markup = renderJa(<Pagination page={7} pageCount={20} onPageChange={() => undefined} />);
    expect(markup).toContain(">1<");
    expect(markup).toContain(">6<");
    expect(markup).toContain(">7<");
    expect(markup).toContain(">8<");
    expect(markup).toContain(">20<");
    expect(markup).toContain("…");
    expect(markup).not.toContain(">3<");
  });

  it("never wraps or shrinks an item: the nav wraps whole items, every item stays on one line", () => {
    // The widest shape: Previous 1 … 3 4 5 … 8 Next, with both ends enabled.
    const markup = renderJa(<Pagination page={4} pageCount={8} onPageChange={() => undefined} />);
    const nav = markup.match(/<nav[^>]*>/)?.[0] ?? "";
    expect(nav).toContain("flex-wrap");
    // Every previous / number / next item carries both classes — the disabled
    // ends too (the first and last page render one).
    const items = markup.match(/<(?:a|button)\b[^>]*>/g) ?? [];
    expect(items).toHaveLength(7);
    for (const item of items) {
      expect(item).toContain("whitespace-nowrap");
      expect(item).toContain("shrink-0");
    }
    // The nav's other flex children (number wrappers and the … gaps) do not shrink either.
    const spans = markup.match(/<span\b[^>]*>/g) ?? [];
    expect(spans).toHaveLength(7);
    for (const span of spans) expect(span).toContain("shrink-0");
    const ends = renderJa(<Pagination page={1} pageCount={8} onPageChange={() => undefined} />);
    const disabled = ends.match(/<button\b[^>]*disabled=""[^>]*>/g) ?? [];
    expect(disabled).toHaveLength(1);
    expect(disabled[0]).toContain("whitespace-nowrap");
    expect(disabled[0]).toContain("shrink-0");
  });

  it("every pressable item is its own 44×44 seat on a coarse pointer — links, buttons and the disabled ends; the … gap is not (D-278)", () => {
    const hrefFor = (page: number) => `/candidates?page=${page}`;
    const seated = (markup: string, expected: number) => {
      const items = markup.match(/<(?:a|button)\b[^>]*>/g) ?? [];
      expect(items).toHaveLength(expected);
      for (const item of items) {
        const classes = /class="([^"]*)"/.exec(item)?.[1]?.split(/\s+/) ?? [];
        expect(classes, item).toEqual(
          expect.arrayContaining(["coarse-hit-target", "min-w-8", "rounded-full", "text-meta"]),
        );
      }
      return items;
    };
    // Link mode, middle page: Previous 1 2 3 Next are all links.
    const links = seated(renderRouted(<Pagination page={2} pageCount={3} hrefFor={hrefFor} />), 5);
    expect(links.every((item) => item.startsWith("<a"))).toBe(true);
    // Link mode at the two ends: the disabled Previous / Next is a button wearing the same seat.
    for (const [page, label] of [
      [1, "前へ"],
      [3, "次へ"],
    ] as const) {
      const markup = renderRouted(<Pagination page={page} pageCount={3} hrefFor={hrefFor} />);
      seated(markup, 5);
      const disabled = markup.match(/<button\b[^>]*disabled=""[^>]*>([^<]*)</);
      expect(disabled?.[1]).toBe(label);
      expect(disabled?.[0]).toContain("coarse-hit-target");
    }
    // Button mode, windowed: Previous 1 … 6 7 8 … 20 Next.
    const windowed = renderJa(
      <Pagination page={7} pageCount={20} onPageChange={() => undefined} />,
    );
    const buttons = seated(windowed, 7);
    const current = buttons.filter((item) => item.includes('aria-current="page"'));
    expect(current).toHaveLength(1);
    expect(current[0]).toContain("bg-wire-tint");
    const gaps = windowed.match(/<span\b[^>]*aria-hidden="true"[^>]*>/g) ?? [];
    expect(gaps).toHaveLength(2);
    for (const gap of gaps) expect(gap).not.toContain("coarse-hit-target");
  });
});

/** The range line above a paged list: 「{total}件中{from}〜{to}件」, no space, nothing at zero. */
describe("PaginationRange", () => {
  it("prints the ja range without a space, from the page's first row to its last shown row", () => {
    const markup = renderJa(
      <PaginationRange total={25} pageSize={10} page={2} shownCount={1} className="mb-3" />,
    );
    expect(markup).toContain('data-testid="pagination-range"');
    expect(markup).toContain("25件中11〜11件");
    expect(markup).toContain("mb-3");
    expect(renderJa(<PaginationRange total={4} pageSize={10} page={1} shownCount={4} />)).toContain(
      "4件中1〜4件",
    );
  });

  it("draws on a single page too (the count is the point) and nothing at total 0", () => {
    expect(renderJa(<PaginationRange total={3} pageSize={10} page={1} shownCount={3} />)).toContain(
      "3件中1〜3件",
    );
    expect(renderJa(<PaginationRange total={0} pageSize={10} page={1} shownCount={0} />)).toBe("");
  });

  it("prints nothing for a page that shows no row, even when the total is positive", () => {
    expect(renderJa(<PaginationRange total={5} pageSize={10} page={3} shownCount={0} />)).toBe("");
  });
});
