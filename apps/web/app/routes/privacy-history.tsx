import type { CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { redirect } from "react-router";
import { InPageLens } from "../components/in-page-lens";
import { PrivacyLedgerList } from "../components/settings/privacy-ledger";
import {
  AutoSharedRailCard,
  RAIL_CARD_CLASSES,
  RAIL_HEADING_CLASSES,
} from "../components/settings/privacy-rail";
import { SharedCompaniesSlimList } from "../components/settings/shared-companies-section";
import { EmptyState } from "../components/ui/empty-state";
import { PageHeader } from "../components/ui/page-header";
import { Pagination, PaginationRange } from "../components/ui/pagination";
import { PrivacyShieldGlyph } from "../components/settings/privacy-shield-glyph";
import { getInstance } from "../i18n/i18next.server";
import { useInPageTabMove } from "../lib/in-page-move";
import { loadPrivacyLedger } from "../privacy-ledger.server";
import { loadPrivacyOverview } from "../privacy.server";
import { requireCandidateSession, signOutCandidateHeaders } from "../session.server";
import type { Route } from "./+types/privacy-history";

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

const PAGE_SIZE = 50;

/**
 * `?page=N`, 1-based. A non-number reads as page 1 and an out-of-range page
 * clamps in the read model to the last page — an old bookmark is never a 400
 * (the `decisions.tsx` posture).
 */
function requestedPage(url: URL): number {
  const parsed = Number.parseInt(url.searchParams.get("page") ?? "1", 10);
  return Number.isNaN(parsed) ? 1 : parsed;
}

/**
 * The full privacy history page (the rail shows only the latest
 * three): a single timeline of consent, materials, sharing requests, contact details
 * and exclusions, newest first, served page by page from the one ledger read
 * (fifty a page, `?page=N`, the page links under the list). The right rail
 * repeats the summary of what gets shared automatically and adds a
 * compact list of companies with active shares (name and chips, no links). The body shows the past,
 * the rail the present. Same settings layout as /privacy.
 */
export async function loader({ request, context: routerContext }: Route.LoaderArgs) {
  const session = await requireCandidateSession(request);
  const { t } = getInstance(routerContext);
  const [overview, ledger] = await Promise.all([
    loadPrivacyOverview(session.personId),
    loadPrivacyLedger(session.personId, {
      page: requestedPage(new URL(request.url)),
      pageSize: PAGE_SIZE,
    }),
  ]);
  if (overview === null || ledger === null) {
    throw redirect("/signin", { headers: await signOutCandidateHeaders(request) });
  }
  return {
    metaTitle: t("settings:privacy.historyMetaTitle"),
    sharedCompanies: overview.sharedCompanies,
    identityPolicy: overview.identityPolicy,
    emailPolicy: overview.emailPolicy,
    phonePolicy: overview.phonePolicy,
    phoneRowVisible: overview.phoneRowVisible,
    autoSharedMaterials: overview.autoSharedMaterials,
    ledger,
    timeZone: overview.timeZone,
  };
}

export default function PrivacyHistoryPage({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation("settings");
  const { t: tc } = useTranslation("consent");
  const {
    sharedCompanies,
    identityPolicy,
    emailPolicy,
    phonePolicy,
    phoneRowVisible,
    autoSharedMaterials,
    ledger,
    timeZone,
  } = loaderData;
  // A page turn is an in-page move (D-242): the root scrim stays away and the
  // ledger bundle — or the empty face in its place — wears the wait; the rail
  // beside it states the present and is not part of it. The pager is the one
  // move this route marks, so the resolver names the one lens it has.
  const move = useInPageTabMove(() => "history");
  return (
    <main className="mx-auto w-full max-w-shell p-6" data-testid="privacy-history-page">
      {/* Use the same settings layout and column split as /privacy. */}
      <div className="mx-auto w-full max-w-shell">
        <PageHeader
          breadcrumbs={[
            { label: t("privacy.title"), href: "/privacy", testId: "privacy-history-crumb" },
            { label: t("privacy.historyTitle") },
          ]}
          title={t("privacy.historyTitle")}
        />
        <div
          className="grid grid-cols-1 items-start gap-6 min-[981px]:grid-cols-(--privacy-workspace-cols)"
          style={{ "--privacy-workspace-cols": "minmax(0,1fr) 380px" } as CSSProperties}
        >
          <section className="min-w-0" aria-label={t("privacy.historyTitle")}>
            {ledger.total === 0 ? (
              <InPageLens move={move} data-testid="privacy-history-lens">
                <EmptyState
                  visual={<PrivacyShieldGlyph />}
                  title={tc("history.empty")}
                  description={tc("history.emptyDescription")}
                  // empty-action-none: Entries record actions taken elsewhere.
                  action={null}
                  data-testid="privacy-history-empty"
                />
              </InPageLens>
            ) : (
              <InPageLens move={move} data-testid="privacy-history-lens">
                {/* The range line above the card, the numbered pager below it (D-047, D-155). */}
                <PaginationRange
                  total={ledger.total}
                  pageSize={PAGE_SIZE}
                  page={ledger.page}
                  shownCount={ledger.entries.length}
                  className="mb-3"
                />
                <div className="rounded-card border border-border-soft bg-surface p-5 shadow-card">
                  <PrivacyLedgerList
                    entries={ledger.entries}
                    timeZone={timeZone}
                    data-testid="privacy-history-list"
                  />
                </div>
                {/* One page at a time; the component hides itself at one page. The
                    turn is an in-page move; the list is the page's subject, so it lands at the top. */}
                <Pagination
                  page={ledger.page}
                  pageCount={ledger.pageCount}
                  hrefFor={(target) => `/privacy/history?page=${target}`}
                  inPageMove
                  className="mt-4"
                />
              </InPageLens>
            )}
          </section>
          <aside className="flex flex-col gap-3" aria-label={t("privacy.rail.autoHeading")}>
            <AutoSharedRailCard
              materials={autoSharedMaterials}
              identityPolicy={identityPolicy}
              emailPolicy={emailPolicy}
              phonePolicy={phonePolicy}
              phoneRowVisible={phoneRowVisible}
            />
            {sharedCompanies.length > 0 ? (
              <div className={RAIL_CARD_CLASSES} data-testid="privacy-rail-companies">
                <p className={RAIL_HEADING_CLASSES}>
                  {t("privacy.sharedHeading")}{" "}
                  <span className="font-normal text-fg-faint">
                    {t("privacy.sharedCount", { total: sharedCompanies.length })}
                  </span>
                </p>
                <div className="mt-3">
                  <SharedCompaniesSlimList rows={sharedCompanies} />
                </div>
              </div>
            ) : null}
          </aside>
        </div>
      </div>
    </main>
  );
}

// The settings modal opens over this route: a `?settings=`-only URL move
// (open/close/tab switch) re-runs no loader here.
export { shouldRevalidateIgnoringSettings as shouldRevalidate } from "../lib/settings-revalidate";
