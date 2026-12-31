import type { SalaryRange } from "../candidate";
import type { EmploymentType, JobContact } from "../job";
import type { PublicJobPublication } from "../job-public-view";
import { renderMarkdownBlocksHtml } from "../markdown-blocks";

/**
 * Google JobPosting structured data — the SEO projection of the ONE public
 * model (ADR-0082), a different house from the lossless schema.org export
 * (`schema-org-job-posting.ts`, ADR-0065).
 *
 * The lossless export carries the whole contract (`additionalProperty` for
 * every matchwire-only axis, the first region as a single Place, the
 * `Country "Anywhere"` sentinel, the raw description) so a consumer can
 * round-trip it. A job-search rich result needs the opposite: only what the
 * page shows, spelled the way Google reads it — every work location as a
 * Place, a whole-country location as a country-only address, `TELECOMMUTE`
 * for 100% remote only, applicant countries only when the posting names
 * countries, no invented sentinel, no vendor properties, the description as
 * the HTML the page renders. So the projection is a SEPARATE pure function
 * over {@link PublicJobPublication}: posting content reaches it only through
 * `view` (the allowlist), the dates are the employer's stated facts, and the
 * `url` is the page's own canonical.
 *
 * MARKUP SUPPRESSION. A rich result needs a work location, or `TELECOMMUTE`
 * with at least one applicant country. A model that has neither (an
 * undisclosed-location or world-remote posting) returns `null`: the page is
 * plain HTML with no structured data rather than markup Google would reject.
 * The other required properties (`title`, `description`,
 * `hiringOrganization.name`, `datePosted`, `validThrough`) are non-empty by
 * the model's types, so the location arm is the only suppression.
 *
 * Deliberately absent: `directApply` (the page hosts no application; the
 * CTA leads to registration), `additionalProperty`, `occupationalCategory`,
 * the organization's address (a Text address on `Organization` carries no
 * meaning for Google; it stays on the HTML), and every non-public key —
 * none of which is on the input type.
 */

export interface GoogleJobPostingOrganization {
  "@type": "Organization";
  name: string;
  sameAs?: string;
}

/** One work location: a whole country (`addressCountry` only) or one ISO 3166-2 region. */
export interface GoogleJobPostingPlace {
  "@type": "Place";
  address: {
    "@type": "PostalAddress";
    /** ISO 3166-1 alpha-2, e.g. "JP". */
    addressCountry: string;
    /** The full ISO 3166-2 code, e.g. "JP-13" — absent for a whole-country location. */
    addressRegion?: string;
  };
}

/** One applicant country — only ever an ISO 3166-1 alpha-2 code (no sentinel). */
export interface GoogleJobPostingCountry {
  "@type": "Country";
  name: string;
}

export interface GoogleJobPostingMonetaryAmount {
  "@type": "MonetaryAmount";
  currency: string;
  value: {
    "@type": "QuantitativeValue";
    minValue?: number;
    maxValue?: number;
    unitText: SalaryRange["unit"];
  };
}

/** The employer's published point of contact — the same values the contact row in the HTML shows. */
export interface GoogleJobPostingContactPoint {
  "@type": "ContactPoint";
  email?: string;
  telephone?: string;
}

export interface GoogleJobPostingIdentifier {
  "@type": "PropertyValue";
  name: "matchwire";
  value: string;
}

/** The emitted JSON-LD document. Key order is the emission order. */
export interface GoogleJobPosting {
  "@context": "https://schema.org";
  "@type": "JobPosting";
  title: string;
  /** `renderMarkdownBlocksHtml(view.description)` — the HTML the page renders. */
  description: string;
  /** The employer's original listing date, verbatim from the model. */
  datePosted: string;
  /** The listing deadline, verbatim from the model. */
  validThrough: string;
  hiringOrganization: GoogleJobPostingOrganization;
  identifier: GoogleJobPostingIdentifier;
  /** The page's canonical URL — the same string the `<link rel="canonical">` carries. */
  url: string;
  employmentType?: EmploymentType;
  /** Every work location, always an array when present. */
  jobLocation?: GoogleJobPostingPlace[];
  /** Only for `remote === "full"`. */
  jobLocationType?: "TELECOMMUTE";
  /** Only for `applicantLocation.type === "countries"`. */
  applicantLocationRequirements?: GoogleJobPostingCountry[];
  baseSalary?: GoogleJobPostingMonetaryAmount;
  applicationContact?: GoogleJobPostingContactPoint;
}

/** The complete key set the projection can emit — the negative pins subtract from it. */
export const GOOGLE_JOB_POSTING_KEYS = [
  "@context",
  "@type",
  "title",
  "description",
  "datePosted",
  "validThrough",
  "hiringOrganization",
  "identifier",
  "url",
  "employmentType",
  "jobLocation",
  "jobLocationType",
  "applicantLocationRequirements",
  "baseSalary",
  "applicationContact",
] as const satisfies readonly (keyof GoogleJobPosting)[];

/** `"JP"` → country only; `"JP-13"` → country + region. */
function place(entry: string): GoogleJobPostingPlace {
  const [country] = entry.split("-", 1) as [string];
  return {
    "@type": "Place",
    address: {
      "@type": "PostalAddress",
      addressCountry: country,
      ...(entry.includes("-") ? { addressRegion: entry } : {}),
    },
  };
}

/** Canonical contact → ContactPoint; each absent channel omits its key. The note never travels. */
function contactPoint(contact: JobContact): GoogleJobPostingContactPoint {
  return {
    "@type": "ContactPoint",
    ...(contact.email !== undefined ? { email: contact.email } : {}),
    ...(contact.phone !== undefined ? { telephone: contact.phone } : {}),
  };
}

function shouldSuppressMarkup(
  jobLocation: GoogleJobPostingPlace[],
  jobLocationType: "TELECOMMUTE" | undefined,
  applicantLocationRequirements: GoogleJobPostingCountry[] | undefined,
) {
  return (
    jobLocation.length === 0 &&
    (jobLocationType === undefined || applicantLocationRequirements === undefined)
  );
}

/**
 * Project the public model to Google JobPosting JSON-LD, or `null` when the
 * model cannot carry a rich result (see the module note). Pure: no clock, no
 * I/O, no derivation of any value the model does not state.
 */
export function toGoogleJobPosting(
  model: PublicJobPublication,
  page: { url: string },
): GoogleJobPosting | null {
  const { view } = model;
  const jobLocation = (view.jobLocations ?? []).map(place);
  const jobLocationType = view.remote === "full" ? ("TELECOMMUTE" as const) : undefined;
  const applicantLocationRequirements =
    view.applicantLocation?.type === "countries"
      ? view.applicantLocation.countries.map(
          (code): GoogleJobPostingCountry => ({ "@type": "Country", name: code }),
        )
      : undefined;
  if (shouldSuppressMarkup(jobLocation, jobLocationType, applicantLocationRequirements)) {
    return null;
  }
  const document: GoogleJobPosting = {
    "@context": "https://schema.org",
    "@type": "JobPosting",
    title: view.title,
    description: renderMarkdownBlocksHtml(view.description),
    datePosted: model.originalPublishedAt,
    validThrough: model.validThrough,
    hiringOrganization: {
      "@type": "Organization",
      name: view.hiringOrganization.name,
      ...(view.hiringOrganization.sameAs !== undefined
        ? { sameAs: view.hiringOrganization.sameAs }
        : {}),
    },
    identifier: { "@type": "PropertyValue", name: "matchwire", value: model.jobId },
    url: page.url,
  };
  if (view.employmentType !== undefined) document.employmentType = view.employmentType;
  if (jobLocation.length > 0) document.jobLocation = jobLocation;
  if (jobLocationType !== undefined) document.jobLocationType = jobLocationType;
  if (applicantLocationRequirements !== undefined) {
    document.applicantLocationRequirements = applicantLocationRequirements;
  }
  const salary = view.baseSalary;
  const hasSalaryBound =
    salary !== undefined && (salary.min !== undefined || salary.max !== undefined);
  if (hasSalaryBound) {
    document.baseSalary = {
      "@type": "MonetaryAmount",
      currency: salary.currency,
      value: {
        "@type": "QuantitativeValue",
        ...(salary.min !== undefined ? { minValue: salary.min } : {}),
        ...(salary.max !== undefined ? { maxValue: salary.max } : {}),
        unitText: salary.unit,
      },
    };
  }
  if (view.contact !== undefined) document.applicationContact = contactPoint(view.contact);
  return document;
}
