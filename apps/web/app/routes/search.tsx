import {
  type DesiredOfficeFrequency,
  type DesiredSalaryRow,
  type EmploymentType,
  employmentTypesCondition,
  frameFromProfile,
  FULL_OFFICE_FREQUENCY,
  type JobFacts,
  salaryRowsAfterLocationChange,
} from "@matchwire/schema";
import {
  type CSSProperties,
  type MouseEvent,
  type ReactNode,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  data,
  Form,
  Link,
  redirect,
  useSearchParams,
  useLocation,
  useNavigation,
  type NavigateOptions,
  UNSAFE_DataRouterContext,
} from "react-router";
import { CONDITIONS_EMPLOYMENT_TYPE_ORDER } from "../components/conditions/conditions-module";
import { InPageLens } from "../components/in-page-lens";
import { landingOptions } from "../components/landing-focus";
import { employmentTypeLabel, remoteWorkOptions, salaryLabel } from "../components/job-labels";
import { isImeCommitEnter } from "../components/search/ime-guard";
import { jobLocationsLabel, locationPreferenceLabel } from "../components/location-labels";
import { salaryAmountLabel } from "../components/salary-labels";
import { inPageMoveOptions, inPageMoveLinkProps, useInPageTabMove } from "../lib/in-page-move";
import { formatNumber } from "../lib/intl-format";
import { pageRailHeight } from "../lib/page-rail-height";
import { interestAgoLabel, publishedAgoLabel } from "../lib/published-time";
import { SearchBand } from "../components/search/search-band";
import { Banner } from "../components/ui/banner";
import { Button } from "../components/ui/button";
import { ChipRemoveButton } from "../components/ui/chip";
import { cn, FOCUS_RING, STANDALONE_LINK_CLASSES } from "../components/ui/cn";
import { Disclosure, DisclosureContent, DisclosureTrigger } from "../components/ui/disclosure";
import { EmptyState } from "../components/ui/empty-state";
import { Spinner } from "../components/ui/icons";
import { Input } from "../components/ui/input";
import { officeFrequencyRangeLabel } from "../components/ui/office-frequency-range";
import { PageHeader } from "../components/ui/page-header";
import { Pagination, PaginationRange } from "../components/ui/pagination";
import { dropThePressRepeatsOn } from "../components/ui/press-repeats";
import { SendFailedBanner } from "../components/ui/send-failed-banner";
import { pageCountOf } from "../lib/page-param";
import { StarMark } from "../components/ui/star-mark";
import { LinkTab, LinkTabs } from "../components/ui/tabs";
import { getInstance } from "../i18n/i18next.server";
import { resolveLocale } from "../i18n/locale";
import { handleSearchQuery } from "../interpret-query-action.server";
import {
  clearSearchInterpretationNoticeHeaders,
  readSearchInterpretationNotice,
} from "../interpret-query.server";
import { loadProfile } from "../profile.server";
import {
  BROWSE_PAGE_SIZE,
  familyTokens,
  legacySearchRedirect,
  type OverlayFamily,
  paramsAfterFamilyEdit,
  parseSearchOverlay,
  paramsWithoutFamily,
  paramsWithoutOverrides,
  paramsWithPage,
  paramsWithTab,
  type SavedConditions,
  effectiveConditions,
} from "../search-params";
import type { OccupationSelection } from "../components/ui/occupation-combobox";
import { loadDiscovery, resolveBandOccupations } from "../search.server";
import { requireCandidateSession, signOutCandidateHeaders } from "../session.server";
import { guardTransport } from "../lib/transport-failure";
import { useSendFailed } from "../lib/use-send-failed";
import type { Route } from "./+types/search";

/**
 * Saved preferences form the default frame and URL parameters form an unsaved
 * override layer. Band edits update the URL so loader, list, count, and chips
 * change together. Counts share the conditions-rail choke. Browse uses the
 * numbered offset pager (`?page=N`); submit-driven free text carries the
 * complete facet state.
 */

/** Band-edit debounce before the URL write (the FRAME_COUNT_DEBOUNCE_MS posture). */
const BAND_DEBOUNCE_MS = 300;
/** The condition row, as a landing names it, and the visible lead that names the row. */
const COND_ROW_ID = "search-cond-row";
const COND_LEAD_ID = "search-cond-lead";
/** The keyword field, as a landing names it. */
const QUERY_ID = "search-query";

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

export async function loader({ request, context: routerContext }: Route.LoaderArgs) {
  const url = new URL(request.url);
  // Canonicalize legacy facet parameters with a permanent redirect while preserving `q`.
  const legacyTarget = legacySearchRedirect(url);
  if (legacyTarget !== null) {
    return redirect(legacyTarget, { status: 301 });
  }
  const session = await requireCandidateSession(request);
  const { t } = getInstance(routerContext);
  const overlay = parseSearchOverlay(url.searchParams);
  if (overlay === null) {
    throw data(t("search:discover.invalidSearch"), { status: 400 });
  }
  const profile = await loadProfile(session.personId);
  if (profile === null) {
    throw redirect("/signin", { headers: await signOutCandidateHeaders(request) });
  }
  // Derive saved conditions with the same `frameFromProfile` projection used
  // by the conditions rail count. The band's employment default copies the
  // saved types in the conditions page's display order (ADR-0232:
  // browsing-state defaults come only from saved values); the frame carries
  // them in the condition spelling.
  const savedFrame = frameFromProfile(profile.resume);
  const savedEmploymentTypes = profile.resume.desiredEmploymentTypes ?? [];
  const saved: SavedConditions = {
    occupationIds: savedFrame.occupations,
    locations: savedFrame.locations,
    salaryRows: savedFrame.salaryRows,
    officeFrequency: profile.resume.desiredOfficeFrequency,
    employmentTypes: CONDITIONS_EMPLOYMENT_TYPE_ORDER.filter((type) =>
      savedEmploymentTypes.includes(type),
    ),
  };
  const effective = effectiveConditions(saved, overlay);
  // A page out of range is rounded inside (past the end → the last page), so
  // the URL's page never 400s — the one rule of every numbered pager.
  const discovery = await loadDiscovery({
    personId: session.personId,
    query: overlay.q,
    effective,
    page: overlay.page,
    lens: overlay.tab,
  });
  if (discovery === null) {
    throw redirect("/signin", { headers: await signOutCandidateHeaders(request) });
  }
  const bandOccupations = await resolveBandOccupations({
    saved: profile.resume.desiredOccupations ?? [],
    effective,
    locale: resolveLocale(request),
  });
  // Consume the action's one-shot interpretation notice on the first loader read.
  // The loader itself never interprets, so a deep-linked query stays literal.
  const interpretationNotice = readSearchInterpretationNotice(request.headers.get("cookie"));
  return data(
    {
      ...(interpretationNotice?.kind === "interpreted" && {
        interpretedFrom: interpretationNotice.source,
      }),
      interpretationUnavailable: interpretationNotice?.kind === "unavailable",
      metaTitle: t("search:discover.metaTitle"),
      q: overlay.q,
      tab: overlay.tab,
      band: {
        occupations: bandOccupations,
        locations: effective.locations,
        salaryRows: effective.salaryRows,
        officeFrequency: effective.officeFrequency ?? null,
        // Display order is the conditions page's, whatever order a deep link spelled `emp` in.
        employmentTypes: CONDITIONS_EMPLOYMENT_TYPE_ORDER.filter((type) =>
          effective.employmentTypes.includes(type),
        ),
        skills: effective.skills,
      },
      overridden: effective.overridden,
      anyOverride: effective.anyOverride,
      // The salary baseline depends on the locations in the next search.
      savedSalaryRows: saved.salaryRows.map(({ currency, min, unit }) => ({ currency, min, unit })),
      // Canonical-form baselines for rebuilding the URL on the client.
      baselineTokens: {
        occ: familyTokens("occ", { occupationIds: saved.occupationIds }),
        loc: familyTokens("loc", { locations: saved.locations }),
        office: familyTokens("office", { officeFrequency: saved.officeFrequency }),
        emp: familyTokens("emp", { employmentTypes: saved.employmentTypes }),
        // Skills have no saved value (ADR-0242): the baseline is always empty.
        skl: [],
      },
      ...discovery,
    },
    interpretationNotice !== null
      ? { headers: clearSearchInterpretationNoticeHeaders() }
      : undefined,
  );
}

/**
 * The one POST this route answers is the free-word form.
 * The list cards' shared star (`StarMark`) saves the job through the job
 * page's own action at `/search/:jobId` — one writer path for the weak verb on
 * every face (D-088(3), D-105) — and this route's loader revalidates behind it.
 */
export async function action({ request, context: routerContext }: Route.ActionArgs) {
  const { t } = getInstance(routerContext);
  const session = await requireCandidateSession(request);
  const form = await request.formData();
  // The free-word form POSTs on Enter and
  // leaves as a 303 to the canonical GET URL (interpreted or keyword-same).
  if (form.get("_action") === "search") {
    return handleSearchQuery(form, {
      rateLimitKey: session.personId,
      locale: resolveLocale(request),
    });
  }
  return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
}

const CARD_CLASSES = "rounded-card border border-border-soft bg-surface p-5 shadow-card";
const SEARCHBAR_CLASSES =
  "rounded-row border border-border-soft bg-surface px-4 py-3.5 shadow-card";
const ROW_CLASSES = "rounded-row border border-border-soft bg-surface px-4 py-3.5 shadow-card";

/** The list card's heading row: title, company, and the star at the right end (D-105). */
const ROW_HEAD_CLASSES = "flex flex-wrap items-baseline gap-2";
/** The star's seat in that row — the trailing edge, centred on the line, never in a row of hands. */
const ROW_STAR_CLASSES = "ml-auto self-center";

/**
 * The one card body the browse list and the interest lens share: heading row
 * (title, company, the star) → condition row → excerpt → one sentence at the
 * bottom-right, under the star's column. The two lenses differ in that
 * sentence only — the posting age on browse, the verb's age on the interest
 * lens. A gone posting keeps the heading row and the sentence (no star, no
 * conditions, no excerpt). The keyword-search row is not this card: it
 * carries a snippet and no posting age.
 */
function JobRowCard({
  testId,
  title,
  company,
  star,
  conditions,
  excerpt,
  tail,
}: {
  testId: string;
  title: ReactNode;
  company: string;
  /** `null` on a gone posting: the write target refuses a job that no longer exists. */
  star: ReactNode;
  /** The condition row; `""` renders nothing. */
  conditions: string;
  excerpt: string | null;
  tail: { testId: string; text: string };
}) {
  return (
    <li className={ROW_CLASSES} data-testid={testId}>
      <div className={ROW_HEAD_CLASSES}>
        {title}
        <span className="wrap-anywhere text-fg-faint text-sub" data-testid="job-row-company">
          {company}
        </span>
        {star}
      </div>
      {conditions !== "" ? <p className="m-0 mt-1 text-fg-muted text-sub">{conditions}</p> : null}
      {excerpt !== null ? <p className="m-0 mt-1 text-fg text-sub">{excerpt}</p> : null}
      <div className="mt-1 flex justify-end">
        <span className="text-fg-faint text-sub" data-testid={tail.testId}>
          {tail.text}
        </span>
      </div>
    </li>
  );
}

type BandDraft = {
  occ?: OccupationSelection[];
  loc?: string[];
  sal?: DesiredSalaryRow[];
  office?: DesiredOfficeFrequency;
  emp?: EmploymentType[];
  skl?: string[];
};

/**
 * Every edit starts with the preceding edit's URL, including one still
 * loading. Only the controls show the draft. The loader owns chips, counts
 * and rows, and supplies normalized controls when the last read settles.
 */
function useBandDraft(
  search: URLSearchParams,
  setSearch: ReturnType<typeof useSearchParams>[1],
  baseline: Route.ComponentProps["loaderData"]["baselineTokens"],
  savedSalaryRows: DesiredSalaryRow[],
) {
  const router = useContext(UNSAFE_DataRouterContext)?.router;
  const location = useLocation();
  const navigation = useNavigation();
  const [draft, setDraft] = useState<BandDraft>({});
  type Batch = {
    origin: string;
    params: URLSearchParams;
    fields: BandDraft;
    timer?: ReturnType<typeof setTimeout>;
    sent?: object;
  };
  const pending = useRef<Batch | null>(null);
  const current = (): Batch =>
    pending.current ?? { origin: location.key, params: search, fields: {} };

  // React can still be drawing the old page after the router starts a move.
  // Check the router itself again when the timer fires.
  useLayoutEffect(() => () => clearTimeout(pending.current?.timer), []);
  useLayoutEffect(() => {
    const batch = pending.current;
    if (
      !batch ||
      router?.state.location.key !== location.key ||
      router.state.navigation.location !== navigation.location
    )
      return;
    if (navigation.location) {
      if (navigation.location.state === batch.sent) return;
    } else if (
      batch.timer !== undefined &&
      (location.state === batch.sent || location.key === batch.origin)
    ) {
      return;
    }
    clearTimeout(batch.timer);
    pending.current = null;
    setDraft({});
  }, [location, navigation, router]);

  // A location edit can remove or restore a saved salary. Compare an
  // edited salary with the default for the pending URL, in either edit order.
  const syncSalary = (batch: Batch) => {
    if (batch.fields.sal === undefined) return;
    const locations = batch.params.has("loc")
      ? batch.params.getAll("loc").filter(Boolean)
      : baseline.loc;
    const salaryRows = salaryRowsAfterLocationChange(savedSalaryRows, baseline.loc, locations);
    batch.params = paramsAfterFamilyEdit(
      batch.params,
      "sal",
      familyTokens("sal", { salaryRows: batch.fields.sal }),
      familyTokens("sal", { salaryRows }),
    );
  };

  const syncEdit = (batch: Batch, family: OverlayFamily) => {
    if (family !== "sal") {
      const { occ, loc, emp, office, skl } = batch.fields;
      const tokens = familyTokens(family, {
        occupationIds: occ && [...new Set(occ.map((entry) => entry.id))],
        locations: loc,
        employmentTypes: emp,
        officeFrequency: office,
        skills: skl,
      });
      batch.params = paramsAfterFamilyEdit(batch.params, family, tokens, baseline[family]);
    }
    if (family === "loc" || family === "sal") syncSalary(batch);
  };

  const edit = <K extends OverlayFamily>(family: K, value: Required<BandDraft>[K]) => {
    const batch = current();
    clearTimeout(batch.timer);
    batch.fields = { ...batch.fields, [family]: value };
    syncEdit(batch, family);
    pending.current = batch;
    setDraft(batch.fields);
    batch.timer = setTimeout(() => {
      delete batch.timer;
      const state = router?.state;
      if (
        state &&
        (state.navigation.location ?? state.location).key !== location.key &&
        (state.navigation.location ?? state.location).state !== batch.sent
      )
        return;
      const options = inPageMoveOptions();
      batch.sent = { ...options.state, searchConditions: true };
      setSearch(batch.params, { ...options, state: batch.sent, replace: true });
    }, BAND_DEBOUNCE_MS);
  };

  // Removing a chip commits the other edits in the same navigation so a
  // later timer cannot restore the removed chip or steal the focus landing.
  const remove = (options: NavigateOptions, family?: OverlayFamily) => {
    const batch = current();
    clearTimeout(batch.timer);
    delete batch.timer;
    batch.params = family
      ? paramsWithoutFamily(batch.params, family)
      : paramsWithoutOverrides(search);
    batch.fields = family ? { ...batch.fields } : {};
    if (family) delete batch.fields[family];
    if (family === "loc") syncSalary(batch);
    batch.sent = { ...options.state };
    pending.current = batch;
    setDraft(batch.fields);
    setSearch(batch.params, { ...options, state: batch.sent });
  };

  return { draft, edit, remove, refreshing: navigation.location?.state?.searchConditions === true };
}

export default function SearchPage({ loaderData }: Route.ComponentProps) {
  const { t, i18n } = useTranslation("search");
  const locale = i18n.language;
  const {
    q,
    tab,
    page,
    interpretedFrom,
    interpretationUnavailable,
    band,
    overridden,
    anyOverride,
    baselineTokens,
    employmentOptions,
    count,
    browse,
    search,
    interests,
    savedJobIds: savedJobIdList,
  } = loaderData;
  const [searchParams, setSearchParams] = useSearchParams();
  // This face reads no answer of its own: the keyword form's answer is a
  // redirect, and the stars write to the job page's action. A send cut off
  // before the verdict is heard here as another hand's (D-248) — the pressed
  // star or button is still on the page and is its retry.
  const sendFailed = useSendFailed(undefined);
  // Tabs and pages leave the count alone. Automatic condition changes
  // refresh both columns. The keyword form still uses the global overlay.
  const move = useInPageTabMove((search) =>
    new URLSearchParams(search).get("tab") === "interests" ? "interests" : "browse",
  );
  const shownTab = move.pendingTab ?? tab;
  const [bandOpen, setBandOpen] = useState(false);
  // Remember composition end because Safari reports its confirming Enter with `isComposing=false`.
  const lastCompositionEnd = useRef<number | null>(null);
  const remoteLabels = new Map(remoteWorkOptions(t));

  // The weak mark's state on every card. Each star writes through its own
  // fetcher to `/search/:jobId`; this loader's revalidation then refreshes the
  // set, the interest lens and the tab count together — so a dismissed row on
  // the interests tab leaves, and the toast's undo brings it back (ADR-0138).
  const savedJobIds = new Set(
    savedJobIdList ??
      interests.filter((entry) => entry.kind === "saved").map((entry) => entry.jobId),
  );

  /** The card's condition row — salary, remote classification, employment type, location — on both lenses. */
  const lensFactsRow = (facts: JobFacts): string =>
    [
      salaryLabel(t, facts.baseSalary, locale),
      facts.remote !== undefined ? (remoteLabels.get(facts.remote) ?? null) : null,
      facts.employmentType !== undefined ? employmentTypeLabel(t, facts.employmentType) : null,
      jobLocationsLabel(t, locale, facts),
    ]
      .filter((part): part is string => part !== null)
      .join(t("job.otherSeparator"));

  const { draft, edit, remove, refreshing } = useBandDraft(
    searchParams,
    setSearchParams,
    baselineTokens,
    loaderData.savedSalaryRows,
  );
  const countBusy = move.busy && refreshing;

  // ---- Condition row: overridden families use chips; inherited families use
  // quiet text — except a family with no saved baseline, which says nothing
  // until something is chosen (`silentWhenInherited`: "not limited" is an
  // absence there, not a state, D-133).
  const familyLine: {
    family: OverlayFamily;
    label: string;
    value: string;
    lit: boolean;
    silentWhenInherited?: boolean;
  }[] = [
    {
      family: "occ",
      label: t("chips.occ"),
      value:
        band.occupations.length === 0
          ? t("chips.occNone")
          : band.occupations.map((entry) => entry.name).join(t("chips.join")),
      lit: overridden.occ,
    },
    {
      family: "skl",
      label: t("chips.skl"),
      value: band.skills.join(t("chips.join")),
      lit: overridden.skl,
      silentWhenInherited: true,
    },
    {
      family: "loc",
      label: t("chips.loc"),
      value:
        band.locations.length === 0
          ? t("chips.locNone")
          : band.locations
              .map((entry) => locationPreferenceLabel(t, locale, entry))
              .join(t("chips.join")),
      lit: overridden.loc,
    },
    {
      family: "sal",
      label: t("chips.sal"),
      value:
        band.salaryRows.length === 0
          ? t("chips.salNone")
          : band.salaryRows
              .map((row) =>
                t("chips.salFloor", {
                  amount: salaryAmountLabel(t, locale, row.currency, row.min),
                }),
              )
              .join(t("chips.join")),
      lit: overridden.sal,
    },
    {
      family: "office",
      label: t("chips.office"),
      value: officeFrequencyRangeLabel(t, band.officeFrequency ?? undefined),
      lit: overridden.office,
    },
    {
      family: "emp",
      label: t("chips.emp"),
      // Every type and none are the same read (no condition, undisclosed
      // included), so both show no restriction. A proper subset lists its labels.
      value:
        employmentTypesCondition(band.employmentTypes) === undefined
          ? t("chips.empNone")
          : band.employmentTypes
              .map((value) => employmentTypeLabel(t, value))
              .join(t("chips.join")),
      lit: overridden.emp,
    },
  ];

  /**
   * A condition chip and the reset to saved preferences button disappear once
   * the changed URL loads. The chip takes its remove button with it, and
   * with no override left the reset is drawn no more. A key's press on the
   * hand that held the focus marks the move as a landing on the row itself
   * (`landing-focus.tsx`): a focus nobody holds when the read is back — on
   * `body`, or on the page scrim a slow read raised — goes there, and the next
   * Tab is the row's first hand left. A pointer's press marks nothing (a click
   * counts at least one press).
   */
  const condRowMove = (press: { currentTarget: HTMLElement; detail: number }) => {
    const byKey = press.detail === 0 && document.activeElement === press.currentTarget;
    return { preventScrollReset: true, ...(byKey ? landingOptions(COND_ROW_ID) : null) };
  };

  const removeFamily = (
    family: OverlayFamily,
    press: { currentTarget: HTMLElement; detail: number },
  ) => {
    remove(condRowMove(press), family);
  };

  const resetOverrides = (press: { currentTarget: HTMLElement; detail: number }) => {
    remove(condRowMove(press));
  };

  // Hidden inputs keep the override layer through the GET submit (q change
  // drops only the page position).
  const carriedParams = [...searchParams.entries()].filter(
    ([key]) => key !== "q" && key !== "page",
  );

  /**
   * The option to clear the keyword disappears when the new results load:
   * the empty panel goes, and the link with it. A key's press on the link that
   * held the focus takes the same move with a landing on the keyword field it
   * emptied (`landing-focus.tsx`), and keeps the held key's repeats out of the
   * field's form until the key comes up (`press-repeats.ts`) — a repeated Enter
   * there would send the empty field again and again. A pointer's press, and a
   * modified one (a new tab or window), stay the link's own.
   */
  const clearKeyword = (press: MouseEvent<HTMLAnchorElement>) => {
    const byKey = press.detail === 0 && document.activeElement === press.currentTarget;
    if (!byKey || press.metaKey || press.ctrlKey || press.shiftKey || press.altKey) return;
    press.preventDefault();
    const field = document.getElementById(QUERY_ID);
    if (field instanceof HTMLInputElement && field.form !== null) {
      dropThePressRepeatsOn(field.form);
    }
    setSearchParams(new URLSearchParams(carriedParams), landingOptions(QUERY_ID));
  };

  // Matched currencies carry a strict band count (`/reports` reads the same rows).
  const bandEntries = count.byCurrency.filter((entry) => entry.applied === "matched");
  return (
    <main className="mx-auto w-full max-w-shell p-6">
      <div className="mx-auto w-full max-w-shell space-y-3">
        <PageHeader title={t("discover.title")} />
        {/* The lens tabs span the workspace. Both content columns then begin
            on the same row below them at desktop widths. The tabs are links
            (the columns below are the lens, no panel), so the rail is a
            LinkTabs, not a tablist. */}
        <LinkTabs aria-label={t("tabs.label")}>
          <LinkTab
            to={{ search: paramsWithTab(searchParams, "browse").toString() }}
            current={shownTab === "browse"}
            {...inPageMoveLinkProps()}
            data-testid="search-tab-browse"
          >
            {t("tabs.browse")}
          </LinkTab>
          <LinkTab
            to={{ search: paramsWithTab(searchParams, "interests").toString() }}
            current={shownTab === "interests"}
            count={interests.length}
            {...inPageMoveLinkProps()}
            data-testid="search-tab-interests"
          >
            {t("tabs.interests")}
          </LinkTab>
        </LinkTabs>
        <div
          className="grid grid-cols-1 items-start gap-5 min-[981px]:grid-cols-(--search-workspace-cols)"
          style={{ "--search-workspace-cols": "minmax(0,1fr) 360px" } as CSSProperties}
        >
          {/* The lens is the search column: the interests lens, or the keyword
              box with its results, or the browse list. The column's own box
              carries no `space-y-*` (the pending seat's condition, D-242 /
              ADR-0238): the one gap it spaced, between the keyword box and the
              results or browse section, is those sections' `mt-3`. */}
          <InPageLens move={move} className="min-w-0" data-testid="search-lens">
            {tab === "interests" ? (
              /* Saved jobs are newest-first and independent of the search frame. */
              <section className="space-y-3" data-testid="interests-section">
                {interests.length === 0 ? (
                  <EmptyState
                    title={<span className="sr-only">{t("tabs.interests")}</span>}
                    // Tab switching is URL-derived; this door reuses the tab's params.
                    action={
                      <Link
                        to={`?${paramsWithTab(searchParams, "browse")}`}
                        className={STANDALONE_LINK_CLASSES}
                        data-testid="interests-empty-browse-link"
                      >
                        {t("interests.emptyAction")}
                      </Link>
                    }
                    data-testid="interests-empty"
                  />
                ) : (
                  <ul className="flex list-none flex-col gap-2.5 p-0" data-testid="interests-list">
                    {interests.map((entry) => (
                      <JobRowCard
                        key={entry.jobId}
                        testId={`interest-${entry.jobId}`}
                        title={
                          entry.jobTitle !== null ? (
                            <Link
                              to={`/search/${entry.jobId}?from=interests`}
                              className={cn(STANDALONE_LINK_CLASSES, "wrap-anywhere font-medium")}
                              data-testid={`interest-title-${entry.jobId}`}
                            >
                              {entry.jobTitle}
                            </Link>
                          ) : (
                            /* Interest history survives a missing job, but a dead destination gets no link. */
                            <span
                              className="font-medium text-fg-muted"
                              data-testid={`interest-gone-${entry.jobId}`}
                            >
                              {t("interests.gone")}
                            </span>
                          )
                        }
                        company={entry.companyName}
                        // The star is the row's one hand on the weak mark; on an interested
                        // row it mirrors the weak mark's own state. A gone posting gets no
                        // hand: the write target refuses a job that no longer exists
                        // (`job_not_found`), so a star there would only ever fail.
                        star={
                          entry.jobTitle !== null ? (
                            <StarMark
                              jobId={entry.jobId}
                              saved={savedJobIds.has(entry.jobId)}
                              testId={`job-star-${entry.jobId}`}
                              className={ROW_STAR_CLASSES}
                            />
                          ) : null
                        }
                        conditions={entry.facts !== null ? lensFactsRow(entry.facts) : ""}
                        excerpt={entry.facts?.summary ?? null}
                        // The verb the row stands on, at the posting age's thresholds.
                        tail={{
                          testId: `interest-verb-${entry.jobId}`,
                          text: interestAgoLabel(t, entry.kind, entry.at, locale),
                        }}
                      />
                    ))}
                  </ul>
                )}
              </section>
            ) : (
              <>
                <Disclosure open={bandOpen} onOpenChange={setBandOpen}>
                  {/* The override band opens INSIDE this box: the box grows downward and the
                      band sits under the condition row behind one border. */}
                  <div className={SEARCHBAR_CLASSES} data-testid="search-box">
                    <Form
                      method="post"
                      className="flex flex-wrap items-center gap-2"
                      data-testid="search-form"
                    >
                      <input type="hidden" name="_action" value="search" />
                      {carriedParams.map(([key, value]) => (
                        <input key={`${key}=${value}`} type="hidden" name={key} value={value} />
                      ))}
                      <Input
                        // Remount after interpretation redirects with the residual query;
                        // otherwise uncontrolled input would retain consumed source text.
                        key={`q:${q}`}
                        id={QUERY_ID}
                        type="search"
                        name="q"
                        defaultValue={q}
                        placeholder={t("discover.freeWordPlaceholder")}
                        aria-label={t("discover.freeWordLabel")}
                        className="min-w-56 flex-1"
                        data-testid="search-query"
                        onCompositionEnd={() => {
                          lastCompositionEnd.current = Date.now();
                        }}
                        onKeyDown={(event) => {
                          // Never submit the Enter used to confirm IME composition in Chrome or Safari.
                          if (
                            isImeCommitEnter(
                              {
                                key: event.key,
                                isComposing: event.nativeEvent.isComposing,
                                keyCode: event.nativeEvent.keyCode,
                                at: Date.now(),
                              },
                              lastCompositionEnd.current,
                            )
                          ) {
                            event.preventDefault();
                            return;
                          }
                          if (event.key === "Enter") {
                            event.preventDefault();
                            event.currentTarget.form?.requestSubmit();
                          }
                        }}
                      />
                      <Button
                        size="control"
                        type="submit"
                        variant="solid"
                        data-testid="search-submit"
                      >
                        {t("discover.submit")}
                      </Button>
                    </Form>
                    {sendFailed !== null ? <SendFailedBanner className="mt-2" /> : null}
                    {interpretationUnavailable ? (
                      <Banner
                        variant="error"
                        className="mt-2"
                        data-testid="search-interpretation-error"
                      >
                        {t("discover.interpretationUnavailable")}
                      </Banner>
                    ) : interpretedFrom !== undefined ? (
                      /* The one-shot interpretation notice appears only on the redirect's first render. */
                      <p
                        className="m-0 mt-2 text-fg-faint text-sub"
                        data-testid="search-interpreted-note"
                      >
                        {t("discover.readFrom", { text: interpretedFrom })}
                      </p>
                    ) : null}
                    {/* The seat a removed chip's focus lands on: a group named by
                    its visible lead, no control, no ring. */}
                    {/* biome-ignore lint/a11y/useSemanticElements: a <fieldset> would bring its own box and a legend slot to a wrapping flex row; the seat uses the role="group" contract (the option rows' precedent). */}
                    <div
                      id={COND_ROW_ID}
                      role="group"
                      aria-labelledby={COND_LEAD_ID}
                      tabIndex={-1}
                      className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1.5 text-meta outline-none"
                      data-testid="search-cond-row"
                    >
                      <span id={COND_LEAD_ID} className="text-fg-faint text-sub">
                        {t("chips.lead")}
                      </span>
                      {familyLine.map((segment) =>
                        segment.lit ? (
                          <span
                            key={segment.family}
                            // The pill keeps its own face (wire border, `text-fg`); its × is
                            // the chips' shared remove button (`ChipRemoveButton`, D-209, D-237), so
                            // the right padding pulls in to `pr-1` the way `Chip` does. Its
                            // sentence carries a chosen skill's name, so the pill stops at the
                            // row's width and the sentence folds inside it (D-355).
                            className="inline-flex max-w-full items-center gap-1 rounded-full border border-wire bg-wire-tint py-0.5 pr-1 pl-2.5 text-fg"
                            data-testid={`search-chip-${segment.family}`}
                          >
                            <span className="wrap-anywhere">{`${segment.label}: ${segment.value}`}</span>
                            <ChipRemoveButton
                              aria-label={t("chips.remove", { label: segment.label })}
                              onClick={(event) => removeFamily(segment.family, event)}
                              data-testid={`search-chip-remove-${segment.family}`}
                            />
                          </span>
                        ) : segment.silentWhenInherited === true ? null : (
                          <span key={segment.family} className="text-fg-muted">
                            {`${segment.label}: ${segment.value}`}
                          </span>
                        ),
                      )}
                      <DisclosureTrigger
                        asChild
                        className={cn(
                          "coarse-hit-target cursor-pointer rounded-input border border-border bg-surface px-2.5 py-1 text-fg text-meta hover:bg-ink-tint",
                          FOCUS_RING,
                        )}
                      >
                        <button type="button" data-testid="search-band-toggle">
                          {bandOpen ? t("band.close") : t("band.open")}
                        </button>
                      </DisclosureTrigger>
                      {anyOverride ? (
                        <button
                          type="button"
                          onClick={resetOverrides}
                          className={cn(
                            "coarse-hit-target cursor-pointer rounded-input border-0 bg-transparent px-1 py-1 text-meta text-wire-text underline",
                            FOCUS_RING,
                          )}
                          data-testid="search-reset-overrides"
                        >
                          {t("chips.reset")}
                        </button>
                      ) : null}
                    </div>
                    <DisclosureContent className="mt-3 border-border-soft border-t pt-3">
                      {bandOpen ? (
                        <SearchBand
                          occupations={draft.occ ?? band.occupations}
                          onOccupationsChange={(occupations) => edit("occ", occupations)}
                          locations={draft.loc ?? band.locations}
                          onLocationsChange={(locations) => edit("loc", locations)}
                          salaryRows={draft.sal ?? band.salaryRows}
                          onSalaryRowsChange={(salaryRows) => edit("sal", salaryRows)}
                          officeFrequency={
                            draft.office ?? band.officeFrequency ?? FULL_OFFICE_FREQUENCY
                          }
                          onOfficeFrequencyChange={(officeFrequency) =>
                            edit("office", officeFrequency)
                          }
                          employmentOptions={employmentOptions}
                          employmentTypes={draft.emp ?? band.employmentTypes}
                          onEmploymentTypesChange={(employmentTypes) =>
                            edit("emp", employmentTypes)
                          }
                          skills={draft.skl ?? band.skills}
                          onSkillsChange={(skills) => edit("skl", skills)}
                        />
                      ) : null}
                    </DisclosureContent>
                  </div>
                </Disclosure>

                {search !== undefined ? (
                  <section className="mt-3 space-y-3" data-testid="search-results-section">
                    {/* RAG top-k has no defined total; show only the displayed count. */}
                    {"hits" in search ? (
                      <p className="text-fg-faint text-sub" data-testid="search-topk">
                        {t("results.topKShown", { shown: String(search.hits.length) })}
                      </p>
                    ) : null}
                    {"searchUnavailable" in search ? (
                      <Banner variant="error" data-testid="search-unavailable">
                        {t("results.unavailable")}
                      </Banner>
                    ) : search.hits.length === 0 ? (
                      <EmptyState
                        title={t("results.empty")}
                        // Dropping q (and the page position) lands back on the
                        // browse list with the override layer intact.
                        action={
                          <Link
                            to={`?${new URLSearchParams(carriedParams)}`}
                            className={STANDALONE_LINK_CLASSES}
                            onClick={clearKeyword}
                            data-testid="search-empty-clear-keyword"
                          >
                            {t("results.emptyAction")}
                          </Link>
                        }
                        data-testid="search-empty"
                      />
                    ) : (
                      <ul
                        className="flex list-none flex-col gap-2.5 p-0"
                        data-testid="search-results"
                      >
                        {search.hits.map((hit) => (
                          <li
                            key={hit.jobId}
                            className={ROW_CLASSES}
                            data-testid={`hit-${hit.jobId}`}
                          >
                            <div className={ROW_HEAD_CLASSES}>
                              <Link
                                to={`/search/${hit.jobId}`}
                                className={cn(STANDALONE_LINK_CLASSES, "font-medium")}
                              >
                                {hit.job.title}
                              </Link>
                              <span className="text-fg-faint text-sub">
                                {hit.job.hiringOrganization.name}
                              </span>
                              {hit.matchedName !== undefined ? (
                                <span
                                  className="text-fg-faint text-sub"
                                  data-testid={`hit-known-as-${hit.jobId}`}
                                >
                                  {t("common:orgSearch.knownAs", { name: hit.matchedName })}
                                </span>
                              ) : null}
                              <StarMark
                                jobId={hit.jobId}
                                saved={savedJobIds.has(hit.jobId)}
                                testId={`job-star-${hit.jobId}`}
                                className={ROW_STAR_CLASSES}
                              />
                            </div>
                            <p className="m-0 mt-1 text-fg-muted text-sub">
                              {[
                                salaryLabel(t, hit.job.baseSalary, locale),
                                hit.job.employmentType !== undefined
                                  ? employmentTypeLabel(t, hit.job.employmentType)
                                  : null,
                                jobLocationsLabel(t, locale, hit.job),
                              ]
                                .filter((part): part is string => part !== null)
                                .join(t("job.otherSeparator"))}
                            </p>
                            <span
                              className="mt-1 block text-fg-faint text-sub"
                              data-testid={`hit-snippet-${hit.jobId}`}
                            >
                              {hit.snippet}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </section>
                ) : browse !== undefined ? (
                  <section className="mt-3 space-y-3" data-testid="browse-section">
                    {/* The one pager shape of the person's faces (D-155): the range line
                        above the list, the numbered pager below it; the section's own
                        gap spaces both. */}
                    <PaginationRange
                      total={browse.total}
                      pageSize={BROWSE_PAGE_SIZE}
                      page={page ?? 1}
                      shownCount={browse.rows.length}
                    />
                    {browse.rows.length === 0 ? (
                      <EmptyState
                        title={t("browse.empty")}
                        action={
                          <button
                            type="button"
                            onClick={() => setBandOpen(true)}
                            className={cn(
                              "coarse-hit-target cursor-pointer rounded-input border border-border bg-surface px-3 py-1.5 text-body text-fg hover:bg-ink-tint",
                              FOCUS_RING,
                            )}
                            data-testid="browse-empty-open-band"
                          >
                            {t("browse.emptyAction")}
                          </button>
                        }
                        data-testid="browse-empty"
                      />
                    ) : (
                      <ul className="flex list-none flex-col gap-2.5 p-0" data-testid="browse-list">
                        {browse.rows.map((row) => (
                          <JobRowCard
                            key={row.jobId}
                            testId={`browse-${row.jobId}`}
                            title={
                              <Link
                                to={`/search/${row.jobId}`}
                                className={cn(STANDALONE_LINK_CLASSES, "wrap-anywhere font-medium")}
                                data-testid={`browse-title-${row.jobId}`}
                              >
                                {row.facts.title}
                              </Link>
                            }
                            company={row.orgName}
                            star={
                              <StarMark
                                jobId={row.jobId}
                                saved={savedJobIds.has(row.jobId)}
                                testId={`job-star-${row.jobId}`}
                                className={ROW_STAR_CLASSES}
                              />
                            }
                            conditions={lensFactsRow(row.facts)}
                            excerpt={row.facts.summary}
                            // The posting age sits at the card's bottom-right, under the star's column.
                            tail={{
                              testId: `browse-published-${row.jobId}`,
                              text: publishedAgoLabel(t, row.publishedAt, locale),
                            }}
                          />
                        ))}
                      </ul>
                    )}
                    <Pagination
                      page={page ?? 1}
                      pageCount={pageCountOf(browse.total, BROWSE_PAGE_SIZE)}
                      hrefFor={(target) => `?${paramsWithPage(searchParams, target)}`}
                      inPageMove
                    />
                  </section>
                ) : null}
              </>
            )}
          </InPageLens>

          <aside
            ref={pageRailHeight}
            className="flex min-w-0 flex-col gap-3 min-[981px]:page-rail"
            aria-label={t("rail.label")}
          >
            <div
              className={CARD_CLASSES}
              aria-live="polite"
              aria-busy={countBusy || undefined}
              data-testid="search-count-card"
            >
              <p className="m-0 font-semibold text-fg-muted text-meta">{t("rail.kicker")}</p>
              <p className="m-0 mt-1">
                <strong
                  className="font-semibold text-fg text-page"
                  data-testid="search-frame-count"
                >
                  {formatNumber(count.total, locale)}
                </strong>
                <span className="ml-1 text-fg-muted text-meta">{t("rail.countUnit")}</span>
                {countBusy && move.overdue ? <Spinner className="ml-1 text-fg-muted" /> : null}
              </p>
              <p className="m-0 mt-1 text-fg-muted text-meta">{t("rail.countNote")}</p>
              {count.byCurrency.length >= 2 ? (
                <p
                  className="m-0 mt-1 text-fg-muted text-meta"
                  data-testid="search-count-breakdown"
                >
                  {count.byCurrency
                    .map((entry) => {
                      const row = band.salaryRows.find(
                        (candidate) => candidate.currency === entry.currency,
                      );
                      return entry.applied === "matched" && row !== undefined
                        ? t("rail.breakdownMatched", {
                            currency: entry.currency,
                            jobCount: entry.count,
                            min: salaryAmountLabel(t, locale, entry.currency, row.min),
                          })
                        : t("rail.breakdownNoRow", {
                            currency: entry.currency,
                            jobCount: entry.count,
                          });
                    })
                    .join(t("chips.join"))}
                </p>
              ) : null}
              {/* Browse lists exactly the frame count's set (one predicate set, employment
                 included), so only keyword search says how far below it the list stops. */}
              {search !== undefined && "hits" in search ? (
                <p className="m-0 mt-1 text-fg-muted text-meta" data-testid="search-count-narrowed">
                  {t("rail.narrowedTopK", { shown: String(search.hits.length) })}
                </p>
              ) : null}
              {/* The salary-band figure: the strict count per matched currency, the same read as the
                 /reports market tile (`bandSatisfied`). The frame above counts a disclosed salary
                 leniently and an undisclosed one in; this band counts only postings whose disclosed
                 salary reaches the requested minimum, so the two numbers stand side by side. */}
              {bandEntries.length > 0 ? (
                <div
                  className="mt-3 border-border-soft border-t pt-3"
                  data-testid="search-count-band"
                >
                  <p className="m-0 font-semibold text-fg-muted text-meta">
                    {t("rail.bandKicker")}
                  </p>
                  {bandEntries.map((entry) => {
                    const row = band.salaryRows.find(
                      (candidate) => candidate.currency === entry.currency,
                    );
                    return (
                      <div key={entry.currency}>
                        <p className="m-0 mt-1">
                          <strong
                            className="font-semibold text-fg text-page"
                            data-testid={`search-count-band-${entry.currency}`}
                          >
                            {formatNumber(entry.bandSatisfied, locale)}
                          </strong>
                          <span className="ml-1 text-fg-muted text-meta">
                            {t("rail.countUnit")}
                          </span>
                        </p>
                        <p className="m-0 mt-1 text-fg-muted text-meta">
                          {row === undefined
                            ? t("rail.bandNotePlain", { currency: entry.currency })
                            : t("rail.bandNote", {
                                currency: entry.currency,
                                money: salaryAmountLabel(t, locale, entry.currency, row.min),
                              })}
                        </p>
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </div>
          </aside>
        </div>
      </div>
    </main>
  );
}

export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}

// The settings modal opens over this route: a `?settings=`-only URL move
// (open/close/tab switch) re-runs no loader here.
export { shouldRevalidateIgnoringSettings as shouldRevalidate } from "../lib/settings-revalidate";
