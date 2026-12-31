import { getDb, listPublicJobIndexPage } from "@matchwire/db";
import { publicJobPath } from "@matchwire/schema";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Link, useLocation } from "react-router";
import {
  employmentTypeLabel,
  officeFrequencyJobLabel,
  salaryLabel,
} from "../components/job-labels";
import { InPageLens } from "../components/in-page-lens";
import { jobLocationsLabel } from "../components/location-labels";
import { PublicChrome } from "../components/public-chrome";
import { usePublicEntry } from "../components/public-entry";
import { Card } from "../components/ui/card";
import { cn, FOCUS_RING } from "../components/ui/cn";
import { EmptyState } from "../components/ui/empty-state";
import { Pagination, PaginationRange } from "../components/ui/pagination";
import { getInstance } from "../i18n/i18next.server";
import { useInPageTabMove } from "../lib/in-page-move";
import { publicWebOrigin } from "../job-external-publication.server";
import { pageCountOf } from "../lib/page-param";
import {
  PUBLIC_JOBS_PAGE_PARAM,
  type PublicJobIndexFacts,
  publicJobsIndexPath,
} from "../public-jobs";
import {
  PUBLIC_JOBS_INDEX_PAGE_SIZE,
  publicJobsIndexPage,
  readPublicJobsIndexPage,
} from "../public-jobs.server";
import { sitemapMethodNotAllowed } from "../sitemap-jobs.server";
import type { Route } from "./+types/public-jobs";

/**
 * The anonymous index of the jobs listed on the internet — `/public/jobs`
 * (D-083): the public site's job entrance, drawn from the ONE public
 * judgement's page read (`listPublicJobIndexPage`) and nothing else. Page
 * type list without facets or a search box (§2 keeps those for the
 * candidate's search): one low-density card per job — the company name, the
 * title as the link to the anonymous page, and the four facts the public
 * page's chips state, in one line — newest listing first, twenty a page,
 * under the one pager shape of the person's faces: the range line above the
 * list, the numbered pager below it, every page a plain `<a href>` to
 * `?page=N` a crawler can follow.
 *
 * The total the range line states is the number of jobs the judgement calls
 * public — counted from the same rows the page is cut from, so the number
 * and the list cannot disagree. No JSON-LD (JobPosting belongs to the job
 * page alone; an ItemList earns nothing), no session read, no exposure
 * logged, nothing cached (`no-store`): a signed-in candidate and a crawler
 * receive byte-identical HTML for one locale. A page that is not a number or
 * is below 1 is the first page and a page past the end is the last one; any
 * other query parameter is not read. Every page is its own canonical, by its
 * number after the clamp.
 */

export async function loader({ request, context }: Route.LoaderArgs) {
  const raw = new URL(request.url).searchParams.get(PUBLIC_JOBS_PAGE_PARAM);
  const { result, page } = await readPublicJobsIndexPage(raw, (offset) =>
    listPublicJobIndexPage(getDb(), { offset, limit: PUBLIC_JOBS_INDEX_PAGE_SIZE }),
  );
  const { t } = getInstance(context);
  return publicJobsIndexPage(result, {
    page,
    origin: publicWebOrigin(request),
    head: {
      title: t("jobs:public.index.metaTitle"),
      description: t("jobs:public.index.description"),
    },
  });
}

/** GET-only: every other method is the same machine-readable 405 the sitemap answers. */
export function action() {
  return sitemapMethodNotAllowed();
}

/**
 * No cache anywhere — a grant, a close or a withdrawal is the next GET's
 * list. A UI route's document response takes its headers from here alone
 * (the action's own headers are not merged), so the 405's `Allow` rides
 * through explicitly.
 */
export function headers({ actionHeaders }: Route.HeadersArgs) {
  const allow = actionHeaders.get("Allow");
  return { "Cache-Control": "no-store", ...(allow === null ? {} : { Allow: allow }) };
}

export function meta({ loaderData }: Route.MetaArgs) {
  if (loaderData === undefined) return [{ title: "404 | matchwire" }];
  return [
    { title: loaderData.head.title },
    { tagName: "link", rel: "canonical", href: loaderData.canonicalUrl },
    { name: "description", content: loaderData.head.description },
  ];
}

export default function PublicJobsIndexPage({ loaderData }: Route.ComponentProps) {
  const { t, i18n } = useTranslation("jobs");
  const entry = usePublicEntry("public-jobs");
  const { items, page, total, pageSize } = loaderData;
  const heading = useRef<HTMLHeadingElement>(null);
  // Every page move lands on the heading (the mock's `tabindex=-1` landing),
  // so the list's name is announced before its cards — on a fresh load too.
  // The navigation is the move's identity, not the page number: a link to the
  // page a clamped URL already shows is still a move.
  const { key: navigation } = useLocation();
  // biome-ignore lint/correctness/useExhaustiveDependencies: the same route instance survives a pager Link, so the landing re-fires per navigation, not per mount
  useEffect(() => heading.current?.focus(), [navigation]);
  // A page turn is an in-page move (D-242): the root scrim stays away and the
  // list bundle — or the empty face in its place — wears the wait. The marker
  // rides `location.state`, never the anchor's `href`, so the crawler's
  // `?page=N` anchors and the SSR HTML are unchanged.
  const move = useInPageTabMove(() => "index");
  const factsLine = (facts: PublicJobIndexFacts) =>
    [
      salaryLabel(t, facts.baseSalary, i18n.language),
      jobLocationsLabel(t, i18n.language, facts) ?? undefined,
      officeFrequencyJobLabel(t, facts),
      facts.employmentType === undefined ? undefined : employmentTypeLabel(t, facts.employmentType),
    ]
      .filter((fact): fact is string => typeof fact === "string" && fact !== "")
      .join(" · ");
  return (
    <PublicChrome entry={entry} signInHref="/signin">
      <main className="mx-auto w-full max-w-shell p-6" data-testid="public-jobs-index">
        <div className="mx-auto w-full max-w-shell">
          <div className="max-w-form">
            <h1
              ref={heading}
              tabIndex={-1}
              className="m-0 font-bold text-fg text-page outline-none"
              data-testid="public-jobs-title"
            >
              {t("public.index.title")}
            </h1>
            {items.length === 0 ? (
              <InPageLens move={move} className="mt-6" data-testid="public-jobs-lens">
                <EmptyState
                  title={t("public.index.empty.title")}
                  description={t("public.index.empty.body")}
                  // empty-action-none: an anonymous reader has no next move here — the chrome's lockup is the way home, and registration waits behind a job, not behind an empty list
                  action={null}
                  data-testid="public-jobs-empty"
                />
              </InPageLens>
            ) : (
              // One bundle: the range line, the list and the pager keep their
              // own margins between each other, and the bundle alone is
              // spaced from the heading. The bundle is the lens: busy while a
              // page turn loads, the previous page still drawn.
              <InPageLens move={move} className="mt-6" data-testid="public-jobs-lens">
                <PaginationRange
                  total={total}
                  pageSize={pageSize}
                  page={page}
                  shownCount={items.length}
                  className="mb-3"
                />
                <ol
                  className="m-0 flex list-none flex-col gap-4 p-0"
                  data-testid="public-jobs-list"
                >
                  {items.map((item) => (
                    <li key={item.jobId} data-testid="public-jobs-item">
                      <Card padding="lg">
                        <p
                          className="m-0 text-fg-muted text-meta"
                          data-testid="public-jobs-item-organization"
                        >
                          {item.organizationName}
                        </p>
                        <h2 className="m-0 mt-1 font-semibold text-fg text-title">
                          <Link
                            to={publicJobPath(item.jobId)}
                            className={cn(
                              "wrap-anywhere coarse-hit-target inline-flex items-center text-wire-text underline underline-offset-4",
                              FOCUS_RING,
                            )}
                            {...entry.link("open")}
                            data-testid="public-jobs-item-link"
                          >
                            {item.title}
                          </Link>
                        </h2>
                        <p
                          className="m-0 mt-2 text-fg-muted text-meta"
                          data-testid="public-jobs-item-facts"
                        >
                          {factsLine(item.facts)}
                        </p>
                      </Card>
                    </li>
                  ))}
                </ol>
                <Pagination
                  page={page}
                  pageCount={pageCountOf(total, pageSize)}
                  hrefFor={publicJobsIndexPath}
                  inPageMove
                  className="mt-4"
                />
              </InPageLens>
            )}
            <footer className="mt-8 mb-2 text-fg-faint text-sub" data-testid="public-jobs-footer">
              {t("publicPreview.footer")}
            </footer>
          </div>
        </div>
      </main>
    </PublicChrome>
  );
}
