import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import type { Route } from "./+types/pools";
import PoolsPage from "./pools";

/**
 * `/pools` is the standalone pool list (ADR-0134): pools are one of the
 * three employer-facing candidate lists, no longer a lens on a search
 * surface. Member names never render here; the page carries only pool rows
 * (watchlist pinned first), their aggregate counts, and the create
 * and delete hands.
 */

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

type PoolRow = {
  id: string;
  kind: "watchlist" | "pool" | "target";
  name: string;
  jobTitle?: string;
  aggregates: { members: number; unevaluated: number; evaluated: number };
};

const WATCHLIST: PoolRow = {
  id: uuid(1),
  kind: "watchlist",
  name: "Watchlist",
  aggregates: { members: 2, unevaluated: 1, evaluated: 1 },
};

const TARGET: PoolRow = {
  id: uuid(2),
  kind: "target",
  name: "Experienced SRE",
  jobTitle: "SRE",
  aggregates: { members: 3, unevaluated: 3, evaluated: 0 },
};

function renderPools(pools: PoolRow[], jobs: Array<{ jobId: string; title: string }> = []): string {
  const loaderData = { metaTitle: "On hand — matchwire", pools, poolJobs: jobs };
  const Stub = createRoutesStub([
    {
      path: "/pools",
      Component: () => (
        <PoolsPage {...({ loaderData, params: {} } as unknown as Route.ComponentProps)} />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/pools"]} />
    </I18nextProvider>,
  );
}

function expectWatchlistRowLinksToPool(markup: string) {
  expect(markup).toContain('data-testid="pool-watchlist-row"');
  expect(markup).toContain(`/pools/${WATCHLIST.id}`);
  expect(markup).toContain("手元に置いた人");
}

describe("/pools standalone list", () => {
  it("pins the watchlist row first and renders other pools with kind chip, counts, and delete", () => {
    const markup = renderPools([TARGET, WATCHLIST], [{ jobId: uuid(9), title: "SRE" }]);
    expect(markup).toContain('data-testid="pools-list"');
    // The watchlist row links to its own pool page under the shortlist vocabulary.
    expectWatchlistRowLinksToPool(markup);
    // Watchlist renders BEFORE the target pool (pinned first).
    expect(markup.indexOf("pool-watchlist-row")).toBeLessThan(markup.indexOf(`pool-${TARGET.id}`));
    // The target pool: name as the door, kind chip, delete hand, counts.
    expect(markup).toContain(`/pools/${TARGET.id}`);
    expect(markup).toContain("Experienced SRE");
    expect(markup).toContain(`data-testid="pool-kind-${TARGET.id}"`);
    expect(markup).toContain(`data-testid="pool-delete-${TARGET.id}"`);
    // The delete hand is idle on the server render: the question and the
    // confirm step exist only once a press arms the row (D-198).
    expect(markup).not.toContain("pool-delete-question-");
    expect(markup).not.toContain("pool-delete-confirm-");
    expect(markup).not.toContain("元に戻せません");
    expect(markup).toContain(`data-testid="pool-aggregates-${TARGET.id}"`);
    // The source line went with the one-value provenance vocabulary (D-053).
    expect(markup).not.toContain(`data-testid="pool-sources-${TARGET.id}"`);
    // The create form offers the job anchor options.
    expect(markup).toContain('data-testid="pool-create-form"');
    expect(markup).toContain('data-testid="pool-create-job"');
  });

  it("the pool rows' links stand alone on their line and wear the coarse hit box (D-212)", () => {
    const markup = renderPools([TARGET, WATCHLIST]);
    for (const id of [WATCHLIST.id, TARGET.id]) {
      const tag = new RegExp(`<a[^>]*data-testid="pool-link-${id}"[^>]*>`).exec(markup)?.[0] ?? "";
      expect(tag).toContain(`href="/pools/${id}"`);
      expect(tag).toMatch(/class="[^"]*\binline-link\b/);
      expect(tag).toMatch(/class="[^"]*\bcoarse-hit-target\b/);
      expect(tag).toMatch(/class="[^"]*\binline-flex\b/);
      expect(tag).toMatch(/class="[^"]*\bfont-medium\b/);
    }
  });

  it("holds the watchlist slot with an unlinked placeholder when nobody is on hand", () => {
    const markup = renderPools([TARGET]);
    expect(markup).toContain('data-testid="pool-watchlist-empty"');
    // No lying door: the placeholder row carries no /pools/:id link for the
    // nonexistent watchlist.
    expect(markup).not.toContain(`/pools/${WATCHLIST.id}`);
  });

  it("renders the empty state (with the create form still present) when no pools exist", () => {
    const markup = renderPools([]);
    expect(markup).toContain('data-testid="pools-empty"');
    expect(markup).toContain('data-testid="pool-create-form"');
    expect(markup).not.toContain('data-testid="pools-list"');
  });
});
