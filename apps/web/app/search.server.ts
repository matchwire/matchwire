import {
  CANDIDATE_OR_ENGINE_VIEWER,
  canRenewInterest,
  countPublishedJobsInFrame,
  getCandidateProfile,
  getCompanyProfile,
  getDb,
  getInterestNoteDraft,
  getJobPosting,
  getPersonToken,
  getRequisitionState,
  jobEmploymentFacetOptions,
  listInterestLensForPerson,
  listJobsInFrameForBrowse,
  listPersonInterests,
  listPublishedJobsInFrame,
  listPersonMatchCards,
  listWithdrawnSelections,
} from "@matchwire/db";
import { QueryEmbeddingUnavailableError, searchJobsForViewer } from "@matchwire/rag";
import type {
  CandidateProfile,
  DesiredOccupation,
  DisclosureContext,
  FrameProfileInput,
  JobEmploymentFacetOptions,
  JobFrame,
  JobFrameCount,
  JobFrameListPage,
  JobFrameListRow,
  InterestLensEntry,
  JobSearchHit,
  OccupationRefNamed,
  SupportedLocale,
  MatchCardOrigin,
  MatchFitByAxis,
  StrongInterestKind,
  WeakInterestKind,
} from "@matchwire/schema";
import { deriveJobFacts, judgeMatchFit, UUID_PATTERN } from "@matchwire/schema";
import { discoveryExclusion, newMatchingPauseMemo } from "./matching-pause.server";
import { type QueryEmbeddingMemo, queryEmbeddingMemo } from "./query-embedding-memo.server";
import {
  type DisplayedJobPosting,
  displayOccupations,
  type WithDesiredOccupationNames,
  withDesiredOccupationNames,
  withOccupationNames,
} from "./occupation-names.server";
import { clampPage, pageCountOf } from "./lib/page-param";
import { BROWSE_PAGE_SIZE, type EffectiveConditions, facetsProjection } from "./search-params";

/**
 * Server-side candidate discovery data access (ADR-0077): the `/search`
 * loaders compose the frame choke points —
 * `listPublishedJobsInFrame` / `countPublishedJobsInFrame` /
 * `jobEmploymentFacetOptions` (ADR-0100) — with the rag seams
 * `searchJobsForViewer` / `matchJobsForPerson` (ADR-0072), and log every
 * shown result set through the ONE `recordImpressions` choke point
 * (exposure-or-fail). Three surfaces, three ranker versions, one log.
 */

type SearchResult = { hits: JobSearchHit[] } | { searchUnavailable: true };

export interface DiscoveryData {
  /** Employment-type chip options — GROUP BY all published postings without applying the frame. */
  employmentOptions: JobEmploymentFacetOptions;
  /**
   * Effective-frame count — the SAME `countPublishedJobsInFrame` choke the conditions rail reads, so the
   * default view shows the SAME number.
   */
  count: JobFrameCount;
  /** Browse mode (`q` empty): one offset page + the SQL total. Absent in search mode. */
  browse?: JobFrameListPage;
  /**
   * Browse mode: the 1-based page actually shown — the requested page rounded into
   * `1..pageCountOf(count.total)` (past the end lands on the last page, below 1 on the first).
   */
  page?: number;
  /** Search mode (`q` non-empty): hits or the typed unavailability flag. */
  search?: SearchResult;
  /**
   * Saved-interest lens rows — ALWAYS loaded (the tab count, rail summary, and interests list all read this ONE
   * fetch). A record read, independent of the frame/overlay by construction.
   */
  interests: InterestLensEntry[];
  /** Jobs whose folded candidate-side weak state is currently `saved`, even when a strong interest coexists. */
  savedJobIds: string[];
}

/**
 * Load the `/search` page data for one signed-in candidate. The EFFECTIVE conditions (saved frame ⊕ URL
 * override layer) drive one offset browse page (or the free-word seam with the full facet copy), the rail
 * count, and the employment chip options. Every shown result set is logged before this returns
 * (exposure-or-fail): `web:job-search` via the rag seam, `web:job-browse` here — exactly the page's rows, 1:1.
 * The free-word query's embedding is read through this process's memo, so a re-read of the same person's same
 * search asks the provider once; the search itself and its log run on every read.
 */
export async function loadDiscovery(
  input: {
    personId: string;
    query: string;
    effective: EffectiveConditions;
    /** The requested 1-based page (`?page=N` as parsed); rounded here against the count's total. */
    page?: number | undefined;
    /** The lens: `interests` skips the browse/search list reads. */
    lens: "browse" | "interests";
  },
  deps: {
    /** Where the query's embedding comes from. Default this process's {@link queryEmbeddingMemo}. */
    queryEmbeddings?: Pick<QueryEmbeddingMemo, "forPerson">;
  } = {},
): Promise<DiscoveryData | null> {
  const db = getDb();
  const viewerToken = await getPersonToken(db, input.personId);
  if (viewerToken === null) return null; // session person gone → route signs out

  const employmentOptions = await jobEmploymentFacetOptions(db);
  // The band's skill words narrow the count and the page through the SAME
  // predicate (ADR-0242): one WHERE, so the rail's two numbers and the list
  // move together, and no skills = today's read verbatim.
  const skills = input.effective.skills.length > 0 ? input.effective.skills : undefined;
  // The candidate face at zero (ADR-0133): an organization not taking new
  // relationships now has its postings left out of the count, the page and
  // the search alike — one answer per organization for this whole request,
  // applied inside each read's own WHERE, so the rail's numbers and the list
  // move together and nothing about the organization reaches the person.
  const isOrganizationExcluded = newMatchingPauseMemo();
  const count = await countPublishedJobsInFrame(db, input.effective.frame, {
    ...(skills !== undefined && { skills }),
    isOrganizationExcluded,
  });
  // ONE read feeds the tab count, rail summary, and interests list — every surface mirrors the same
  // value.
  const [interests, personInterests] = await Promise.all([
    listInterestLensForPerson(db, { personId: input.personId }),
    listPersonInterests(db, input.personId),
  ]);
  const savedJobIds = personInterests
    .filter((entry) => entry.mine.weak === "saved")
    .map((entry) => entry.jobId);

  const shared = {
    employmentOptions,
    count,
    interests,
    savedJobIds,
  };

  // The interests lens shows the record list only — the browse page
  // and the free-word seam are neither shown nor fetched, so NO browse/search
  // impression is logged (exposure 1:1: log exactly what is shown). The rail
  // (count) stays.
  if (input.lens === "interests") {
    return shared;
  }

  if (input.query !== "") {
    // Search mode: the rag seam owns dedupe, facets, cut, and the log. The facets are the FULL projection of
    // the effective conditions: country locations and multi-currency rows included, never a lossy copy.
    try {
      const hits = await searchJobsForViewer(
        db,
        {
          query: input.query,
          viewerToken,
          surface: "web:job-search",
          limit: BROWSE_PAGE_SIZE,
          facets: facetsProjection(input.effective),
          isOrganizationExcluded,
        },
        { embed: (deps.queryEmbeddings ?? queryEmbeddingMemo).forPerson(input.personId) },
      );
      return { ...shared, search: { hits } };
    } catch (error) {
      if (error instanceof QueryEmbeddingUnavailableError) {
        // Typed degradation: free-word search is down; browse
        // (embedding-free) keeps working.
        return { ...shared, search: { searchUnavailable: true } };
      }
      throw error;
    }
  }

  // Browse mode: ONE offset page + its exposure log through the shared
  // `listJobsInFrameForBrowse` composition — newest first, fixed, the same
  // "list → log" core the MCP `list_jobs_in_frame` lane reads through with a
  // keyset cursor instead. The page's rows are the ONLY exposure logged (1:1
  // — display and record are the same 10; the composition owns the ranker
  // stamp and exposure-or-fail, and an empty page logs nothing). The
  // employment condition is inside the frame, so the page and the rail's
  // count read one predicate set — which is why the count's total may size
  // the pager: a requested page past the end is rounded to the last page
  // BEFORE the one read, so no row is fetched that is not shown.
  const pageCount = pageCountOf(count.total, BROWSE_PAGE_SIZE);
  const page = clampPage(String(input.page ?? 1), pageCount);
  const browse = await listJobsInFrameForBrowse(db, {
    frame: input.effective.frame,
    ...(skills !== undefined && { skills }),
    offset: (page - 1) * BROWSE_PAGE_SIZE,
    limit: BROWSE_PAGE_SIZE,
    surface: "web:job-browse",
    viewerToken,
    isOrganizationExcluded,
  });
  return { ...shared, browse, page };
}

/**
 * The band's occupation display entries in the viewer's language (D-119): the default view shows the SAVED
 * desired occupations, an overridden view the URL's bare numbers, and both go through the one display rule —
 * the vocabulary's column for the viewer's locale first, the saved entry's own name when the vocabulary does
 * not know the number, the number itself when nothing names it.
 */
export async function resolveBandOccupations(input: {
  saved: readonly DesiredOccupation[];
  effective: EffectiveConditions;
  locale: SupportedLocale;
}): Promise<OccupationRefNamed[]> {
  const savedByNumber = new Map(input.saved.map((entry) => [entry.id, entry]));
  const refs: readonly DesiredOccupation[] = input.effective.overridden.occ
    ? input.effective.occupationIds.map((id) => savedByNumber.get(id) ?? { id })
    : input.saved;
  return await displayOccupations(input.locale, refs);
}

export interface CandidatePostingView {
  inactiveFace: "paused" | "closed" | null;
  jobId: string;
  posting: DisplayedJobPosting;
  /** The `published_at` visibility fact shown by the headline publication-date chip. */
  publishedAt: Date;
  /** The viewer's own current verbs on this pair, plus the mutual badge. */
  mine: { strong?: StrongInterestKind; weak?: WeakInterestKind };
  mutual: boolean;
  /**
   * The person withdrew from the job's selection and can show interest again
   * (ADR-0142): the page then offers the act over the standing interest.
   */
  canRenew: boolean;
  /** The note the person sent with their standing interested — quoted after the answer; null when none. */
  note: string | null;
  /**
   * The pair's standing match card (ADR-0235 §2): the job page is the
   * match's own page, so while a card stands the headline says so, the rail
   * holds the card's draft and the pass, and the interest hand is the
   * decision. A card stands from the person's round or because the company
   * proposed the job (`origin`); `proposalOfferedAt` is the company's open
   * proposal on it, null when none stands. `null` when the person found the
   * job themselves (or answered).
   */
  standing: {
    draft: string | null;
    origin: MatchCardOrigin;
    proposalOfferedAt: Date | null;
  } | null;
  /**
   * The draft the person requested for a job they
   * found themselves — a pure read, nothing is generated by opening
   * the page (D-052). `null` when none was ever made, or when it was made
   * before a withdrawal that the person can answer: it was for the interest
   * already sent. The box uses it only while no card stands.
   */
  outreachDraft: string | null;
  /** The per-axis fit against the person's desires (the card's chips); null without a profile. */
  fit: MatchFitByAxis | null;
  /**
   * The organization's company intro for the "About the company" block — intro only, the minimal disclosure; `null`
   * when the organization has no profile or the profile has no intro (the block stays absent).
   */
  companyIntro: string | null;
  /**
   * The viewer's preference slice — `frameFromProfile` derives the frame from it and the comparison table renders
   * its display material (labels ride the desiredOccupations entries). `{}` when the person has no profile.
   */
  frameProfile: WithDesiredOccupationNames<FrameProfileInput>;
  /**
   * Other published jobs at this company — same-organization postings (Stage1 runs one organization per company), current
   * job excluded, ≤6, newest first.
   */
  otherJobs: JobFrameListRow[];
}

/** All-axes-open frame for the "no condition" `listPublishedJobsInFrame` read. */
const NO_CONDITION_FRAME: JobFrame = {
  occupations: [],
  locations: [],
  salaryRows: [],
  officeModes: { none: true, hybrid: true, full: true },
  employmentTypes: [],
};

/** At most 6 other postings; limit 7 covers the excluded current posting. */
const OTHER_POSTINGS_CAP = 6;

/** The `frameFromProfile` slice of one resume (absent axes stay absent). */
function frameProfileOf(resume: CandidateProfile | undefined): FrameProfileInput {
  if (resume === undefined) return {};
  return {
    ...(resume.desiredOccupations !== undefined && {
      desiredOccupations: resume.desiredOccupations,
    }),
    ...(resume.desiredLocations !== undefined && { desiredLocations: resume.desiredLocations }),
    ...(resume.desiredSalaries !== undefined && { desiredSalaries: resume.desiredSalaries }),
    ...(resume.desiredOfficeFrequency !== undefined && {
      desiredOfficeFrequency: resume.desiredOfficeFrequency,
    }),
    ...(resume.desiredEmploymentTypes !== undefined && {
      desiredEmploymentTypes: resume.desiredEmploymentTypes,
    }),
  };
}

/**
 * The candidate posting view (`/search/:jobId`): the full published posting plus the viewer's own interest
 * state, preference slice, and the POSTING employer's other postings through the existing ADR-0100 choke point
 * `listPublishedJobsInFrame` with a no-condition frame, never a new full scan). Nonexistent and unpublished ids
 * resolve to `null` — one indistinguishable not-found, no existence oracle. A posting from another employer is
 * NOT a not-found: the market is the whole install (ADR-0070), so `published_at` is the only visibility fact.
 * This route logs NO impression because this is deliberate navigation, not ranked exposure.
 */
export async function loadCandidatePostingView(
  context: DisclosureContext,
  input: { personId: string; jobId: string; locale: SupportedLocale },
): Promise<CandidatePostingView | null> {
  if (!UUID_PATTERN.test(input.jobId)) return null;
  const db = getDb();
  const job = await getJobPosting(db, context, CANDIDATE_OR_ENGINE_VIEWER, input.jobId, "current");
  if (job === null || job.publishedAt === null) return null;
  // Read the seat only after publication. Its own state comes first.
  // One gate answer covers the posting and the same owner's other jobs.
  const seat = await getRequisitionState(db, { organizationId: job.organizationId }, job.jobId);
  const excluded =
    seat === "open" ? await discoveryExclusion(job.organizationId, undefined, job.jobId) : false;
  const interest = (await listPersonInterests(db, input.personId)).find(
    (pair) => pair.jobId === input.jobId,
  );
  const mutual = interest?.mutual ?? false;
  const [withdrawn] = await listWithdrawnSelections(db, {
    personIds: [input.personId],
    jobIds: [job.jobId],
  });
  const canRenew = canRenewInterest(withdrawn, mutual);
  // The stop on new relationships is not about a mutual pair that the person
  // withdrew from, before they show interest again or after.
  const paused =
    !(mutual && withdrawn !== undefined) &&
    (excluded === true || (excluded !== false && excluded.has(job.jobId)));
  const inactiveFace =
    seat === "open" ? (paused ? "paused" : null) : seat === "on_hold" ? "paused" : "closed";
  // The person's card of this job — from the round, or stood up by the
  // company's proposal — is a pure read (no draw): the page never puts a
  // round out, and a job page opened before any face drew reads no round card.
  const card = (await listPersonMatchCards(db, { personId: input.personId })).find(
    (each) => each.jobId === input.jobId,
  );
  // Everything about the employer comes from the POSTING's own organization,
  // not the reader's: a candidate browses the whole market (ADR-0070), so the
  // two are routinely different employers. Intro only — the minimal exposure,
  // and a published posting's company intro is public to the market it is
  // published into.
  const jobOrganization = { organizationId: job.organizationId };
  const companyProfile = await getCompanyProfile(db, jobOrganization);
  const candidateProfile = await getCandidateProfile(db, input.personId);
  const others =
    inactiveFace !== null
      ? { rows: [] }
      : await listPublishedJobsInFrame(
          db,
          {
            frame: NO_CONDITION_FRAME,
            // "Other open jobs at THIS company" — the heading's promise, so the
            // organization is stated explicitly rather than inherited from the reader.
            organizationId: job.organizationId,
            limit: OTHER_POSTINGS_CAP + 1,
          },
          excluded ? { isOrganizationExcluded: async () => excluded } : {},
        );
  const outreachDraft = await getInterestNoteDraft(db, {
    personId: input.personId,
    jobId: job.jobId,
  });
  return {
    inactiveFace,
    jobId: job.jobId,
    posting: await withOccupationNames(input.locale, job.posting),
    publishedAt: job.publishedAt,
    mine: interest?.mine ?? {},
    mutual,
    canRenew,
    note: interest?.note ?? null,
    standing:
      card === undefined
        ? null
        : { draft: card.draft, origin: card.origin, proposalOfferedAt: card.proposalOfferedAt },
    outreachDraft:
      outreachDraft === null || (canRenew && outreachDraft.generatedAt <= withdrawn.withdrawnAt)
        ? null
        : outreachDraft.body,
    fit:
      candidateProfile === null
        ? null
        : judgeMatchFit(
            candidateProfile.resume,
            deriveJobFacts({
              title: job.posting.title,
              posting: job.posting,
              publishedAt: job.publishedAt,
            }),
          ),
    companyIntro: companyProfile?.intro ?? null,
    frameProfile: await withDesiredOccupationNames(
      input.locale,
      frameProfileOf(candidateProfile?.resume),
    ),
    otherJobs: others.rows.filter((row) => row.jobId !== job.jobId).slice(0, OTHER_POSTINGS_CAP),
  };
}
