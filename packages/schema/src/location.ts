import { z } from "zod";
import { writtenBy } from "./text-author";

/**
 * Location code vocabulary — the shared ISO 3166 code schemas. It lives in
 * its own module so both the candidate side (desiredLocations) and the job side
 * (jobLocation / applicantLocation) import one source without a circular
 * dependency.
 */

/** ISO 3166-2 subdivision code, e.g. `JP-13` (Tokyo). */
const ISO_3166_2_PATTERN = /^[A-Z]{2}-[A-Z0-9]{1,3}$/;

export const regionCodeSchema = writtenBy(
  "matchwire",
  z.string().regex(ISO_3166_2_PATTERN),
).describe(
  'ISO 3166-2 subdivision code: two uppercase letters, a hyphen, then 1-3 uppercase alphanumerics, e.g. "JP-13" (Tokyo). Country-only codes ("JP"), place names, and lowercase are rejected.',
);

/** ISO 3166-1 alpha-2 country code, e.g. `JP`; residence and job locations reuse it. */
const ISO_3166_1_ALPHA_2_PATTERN = /^[A-Z]{2}$/;

export const countryCodeSchema = writtenBy(
  "matchwire",
  z.string().regex(ISO_3166_1_ALPHA_2_PATTERN),
).describe(
  'ISO 3166-1 alpha-2 country code: exactly two uppercase letters, e.g. "JP". Three-letter codes ("JPN"), subdivision codes ("JP-13"), country names, and lowercase are rejected.',
);

/**
 * One desired-work-location entry: either a whole country
 * (ISO 3166-1 alpha-2, e.g. `"US"`) or one subdivision (ISO 3166-2, e.g.
 * `"JP-13"`). The two patterns are mutually exclusive — a value matches
 * exactly one arm — so the union stays unambiguous without a discriminator.
 */
export const locationPreferenceSchema = z
  .union([countryCodeSchema, regionCodeSchema])
  .describe(
    'Desired-location entry: a whole country as an ISO 3166-1 alpha-2 code (e.g. "US") or one region as an ISO 3166-2 subdivision code (e.g. "JP-13"). Names, lowercase, and three-letter codes are rejected.',
  );
export type LocationPreference = z.infer<typeof locationPreferenceSchema>;
