/**
 * The market-rate chapter's DATA: five organizations, twenty published
 * postings per currency, and a five-organization reply plan — enough for the
 * anonymized market snapshot (the market module on the EE side) to clear
 * every aggregation floor, so a lane shooting the market-rate card beside
 * `/reports`' market tiles — a fragment of the EE web bundle, the private
 * side's lane to pin — gets the strip and the reply tile
 * instead of the suppressed sentence. The forty postings also move the
 * unframed candidate's `/reports` market count and home count, which the
 * community baselines of those pages carry.
 *
 * Keep this module independent of workspace packages so the arithmetic
 * tests can read the tables without loading the database. The seeder in
 * `vrt-seed.ts` turns them into `jobs`, `job_versions`, `interests`,
 * `threads` and `messages` rows.
 *
 * The literals below follow the aggregation floors in ADR-0093's
 * seventh assumption:
 *   ≥5 organizations, ≥20 points, single-organization share ≤25%, a window of
 *   `[now−15 months, now−3 months)`, and ≥5 in-window sends per organization
 *   for the reply-rate median.
 */

/** Distinct contributing organizations a series needs (the organization floor). */
export const MARKET_FLOOR_MIN_ORGS = 5;
/** Data points a distribution series needs (the point floor). */
export const MARKET_FLOOR_MIN_POINTS = 20;
/** The most one organization may contribute to a distribution (the single-organization share cap). */
export const MARKET_FLOOR_ORG_SHARE_MAX = 0.25;
/** In-window sends an organization needs to enter the reply-rate median (the reply-rate floor). */
export const MARKET_FLOOR_MIN_ORG_CONVERSATIONS = 5;
/**
 * The publish backdate, in whole months before the run day's anchor, that
 * keeps a posting inside the lagged window on any calendar day: the window
 * ends 3 months before now and opens 15 months before it, and the anchor is
 * at most a day behind now, so 4 months is safely past the lag and 14 months
 * safely inside the opening.
 */
export const MARKET_PUBLISH_MONTHS_MIN = 4;
export const MARKET_PUBLISH_MONTHS_MAX = 14;

export type MarketCurrency = "JPY" | "USD";

/** The five market organizations, fixed ids (`b001`…`b005`) and names; no members, no profile. */
export const VRT_MARKET_ORGS: ReadonlyArray<{ id: string; name: string }> = [
  { id: "00000000-0000-4000-8000-00000000b001", name: "VRT Market One" },
  { id: "00000000-0000-4000-8000-00000000b002", name: "VRT Market Two" },
  { id: "00000000-0000-4000-8000-00000000b003", name: "VRT Market Three" },
  { id: "00000000-0000-4000-8000-00000000b004", name: "VRT Market Four" },
  { id: "00000000-0000-4000-8000-00000000b005", name: "VRT Market Five" },
];

/** The annual JPY floor `vrt-seed.ts` saves for the search-world seeker: the ▼ on the JPY strip. */
export const VRT_SEARCH_SEEKER_FLOOR_JPY = 6_000_000;

/**
 * Each currency's twenty annual UPPER bounds, ascending. The snapshot values a
 * posting at its upper bound (`POSTING_ANNUAL_AMOUNT`) and `percentile_disc`
 * returns the 5th, 10th and 15th of twenty ascending values, so the readable
 * figures sit exactly there: JPY 5,200,000 / 7,000,000 / 9,000,000 and USD
 * 95,000 / 120,000 / 150,000. The search-world seeker's saved JPY floor
 * (`VRT_SEARCH_SEEKER_FLOOR_JPY`) lands between the JPY lower quartile and
 * median, which is what puts her ▼ inside the strip; nobody saves a USD floor,
 * so the USD strip renders without a mark.
 */
export const VRT_MARKET_UPPER_BOUNDS: Readonly<Record<MarketCurrency, readonly number[]>> = {
  JPY: [
    4_500_000, 4_800_000, 5_000_000, 5_000_000, 5_200_000, 5_600_000, 6_000_000, 6_400_000,
    6_800_000, 7_000_000, 7_200_000, 7_600_000, 8_000_000, 8_500_000, 9_000_000, 9_500_000,
    10_000_000, 11_000_000, 12_000_000, 14_000_000,
  ],
  USD: [
    80_000, 85_000, 90_000, 92_000, 95_000, 100_000, 105_000, 110_000, 115_000, 120_000, 125_000,
    130_000, 135_000, 140_000, 150_000, 160_000, 170_000, 180_000, 200_000, 220_000,
  ],
};

/** The posting location per currency — outside every VRT persona's saved location frame (JP-13). */
export const VRT_MARKET_LOCATION: Readonly<Record<MarketCurrency, string>> = {
  JPY: "JP-27",
  USD: "US-CA",
};

export interface MarketPosting {
  /** Fixed `jobs.id`: `…-0000000b1<org digit><currency digit><sequence within the organization>`. */
  id: string;
  currency: MarketCurrency;
  /** 1-based index into the organization list. */
  org: number;
  organizationId: string;
  /** Annual lower bound: four fifths of the upper bound (exact for every value above). */
  min: number;
  /** Annual upper bound — the market's data point. */
  max: number;
  /** Whole months before the run day's anchor the posting was published. */
  monthsAgo: number;
}

const CURRENCY_DIGIT: Readonly<Record<MarketCurrency, string>> = { JPY: "1", USD: "2" };

/**
 * The forty postings: per currency, the i-th upper bound (1-based) goes to
 * organization `((i−1) mod 5) + 1` — round-robin, four per organization, a
 * 20% share — and is published `4 + (i mod 11)` months before the anchor,
 * which walks 5…14, 4, 5…13: every value inside the window's safe band above.
 */
export function vrtMarketPostings(): MarketPosting[] {
  const postings: MarketPosting[] = [];
  for (const currency of ["JPY", "USD"] as const) {
    const bounds = VRT_MARKET_UPPER_BOUNDS[currency];
    const perOrgSequence = new Map<number, number>();
    bounds.forEach((max, index) => {
      const i = index + 1;
      const org = ((i - 1) % VRT_MARKET_ORGS.length) + 1;
      const sequence = (perOrgSequence.get(org) ?? 0) + 1;
      perOrgSequence.set(org, sequence);
      const organization = VRT_MARKET_ORGS[org - 1];
      if (organization === undefined) throw new Error(`market seed: no organization ${org}`);
      postings.push({
        id: `00000000-0000-4000-8000-0000000b1${org}${CURRENCY_DIGIT[currency]}${sequence}`,
        currency,
        org,
        organizationId: organization.id,
        min: (max * 4) / 5,
        max,
        monthsAgo: MARKET_PUBLISH_MONTHS_MIN + (i % 11),
      });
    });
  }
  return postings;
}

/**
 * The reply plan: every organization scouts the SAME five existing persons
 * (the find world's Jiro Tanaka…Mutsumi, fixed ids 812…816) from its OLDEST JPY
 * posting (published 10…14 months before the anchor, per organization), one
 * send each, 5…9 months before the anchor — every send after the posting was
 * published, the shape the product writes; the first `repliers` of them
 * answer in a job-subject thread the day after. Existing
 * persons rather than new rows because the employer report's market snapshot
 * counts every `persons` row against the staff world's axis-less posting — a
 * new person anywhere would move the community `/report` baselines.
 *
 * Reply counts 1, 2, 2, 3, 3 of 5 give rates 20, 40, 40, 60, 60; the lower
 * median (`percentile_disc(0.5)`, the 3rd of five ascending) is 40.
 */
export const VRT_MARKET_REPLY_RECIPIENT_IDS: readonly string[] = [
  "00000000-0000-4000-8000-000000000812",
  "00000000-0000-4000-8000-000000000813",
  "00000000-0000-4000-8000-000000000814",
  "00000000-0000-4000-8000-000000000815",
  "00000000-0000-4000-8000-000000000816",
];

export interface MarketReplyPlanRow {
  /** 1-based index into the organization list. */
  org: number;
  organizationId: string;
  /** How many of the five recipients (in list order) reply. */
  repliers: number;
  /** Months before the anchor of the k-th send (k = 0…4). */
  sendMonthsAgo: readonly number[];
}

export const VRT_MARKET_REPLY_PLAN: readonly MarketReplyPlanRow[] = [1, 2, 2, 3, 3].map(
  (repliers, index) => {
    const organization = VRT_MARKET_ORGS[index];
    if (organization === undefined) throw new Error(`market seed: no organization ${index + 1}`);
    return {
      org: index + 1,
      organizationId: organization.id,
      repliers,
      sendMonthsAgo: [5, 6, 7, 8, 9],
    };
  },
);

/** The posting an organization's sends hang on: its oldest JPY posting (the largest publish backdate). */
export function vrtMarketReplyPosting(org: number): MarketPosting {
  const candidates = vrtMarketPostings().filter(
    (posting) => posting.org === org && posting.currency === "JPY",
  );
  const oldest = candidates.reduce<MarketPosting | undefined>(
    (best, posting) => (best === undefined || posting.monthsAgo > best.monthsAgo ? posting : best),
    undefined,
  );
  if (oldest === undefined) throw new Error(`market seed: organization ${org} has no JPY posting`);
  return oldest;
}

/** Fixed `threads.id` for organization `org`'s reply from recipient `recipient` (0-based): `…-00000000b2<org><recipient+2>`. */
export function vrtMarketReplyThreadId(org: number, recipient: number): string {
  return `00000000-0000-4000-8000-00000000b2${org}${recipient + 2}`;
}

/**
 * PostgreSQL `percentile_disc(p) WITHIN GROUP (ORDER BY value)`: the smallest
 * value whose cumulative share of the sorted input reaches `p` — an actual
 * input value, never an interpolation.
 */
export function percentileDisc(values: readonly number[], p: number): number {
  if (values.length === 0) throw new Error("percentileDisc: no values");
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.max(1, Math.ceil(p * sorted.length)) - 1;
  const value = sorted[index];
  if (value === undefined) throw new Error("percentileDisc: index out of range");
  return value;
}

/** Each organization's integer reply rate under the plan, ascending. */
export function vrtMarketReplyRates(): number[] {
  return VRT_MARKET_REPLY_PLAN.map((row) =>
    Math.round((row.repliers / VRT_MARKET_REPLY_RECIPIENT_IDS.length) * 100),
  ).sort((a, b) => a - b);
}
