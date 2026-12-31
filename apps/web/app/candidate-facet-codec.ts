import {
  type CandidateSearchFacets,
  type CandidateSalaryFacetRow,
  candidateSearchFacetsSchema,
} from "@matchwire/schema";

/**
 * The candidate facet wire codec, in ONE place — the job brief's
 * `/candidates/count` fit-count resource is the reader's only consumer. The
 * general writer half (facets → URLSearchParams) retired with the pool rule
 * editor (ADR-0141); {@link salaryFacetToken} is the one surviving writer
 * seam, so the salary token grammar has a single home on both sides.
 * Client-safe: pure functions over the schema package only (imported from
 * route components at render time).
 */

/** `<CUR>:<min>..<max>` with either side omissible (never both). */
const SALARY_TOKEN_PATTERN = /^([A-Z]{3}):(\d*)\.\.(\d*)$/;

/**
 * The salary wire WRITER: one per-currency facet row as one repeated
 * `desiredSalary` token, `<CUR>:<min>..<max>` with an absent bound written
 * empty — the exact spelling {@link parseFacets} reads back.
 */
export function salaryFacetToken(row: CandidateSalaryFacetRow): string {
  return `${row.currency}:${row.min ?? ""}..${row.max ?? ""}`;
}

/** `<min>..<max>` over the office-frequency level tokens. */
const OFFICE_TOKEN_PATTERN = /^([a-z0-9_]+)\.\.([a-z0-9_]+)$/;

/** A sentinel distinguishing "malformed token" from "family absent". */
const MALFORMED = Symbol("malformed");

/** Parse the repeated `desiredSalary` tokens; empty values are skipped (the clear layer reads them, not this codec). */
function parseSalaryTokens(params: URLSearchParams): CandidateSalaryFacetRow[] | typeof MALFORMED {
  const rows: CandidateSalaryFacetRow[] = [];
  for (const token of params.getAll("desiredSalary")) {
    if (token === "") continue;
    const match = SALARY_TOKEN_PATTERN.exec(token);
    if (match === null) return MALFORMED;
    const [, currency, minRaw, maxRaw] = match as unknown as [string, string, string, string];
    if (minRaw === "" && maxRaw === "") return MALFORMED;
    rows.push({
      currency,
      ...(minRaw !== "" && { min: Number(minRaw) }),
      ...(maxRaw !== "" && { max: Number(maxRaw) }),
    });
  }
  return rows;
}

/**
 * Parse the facet query params; `null` = malformed request.
 * THE single reader of the facet wire format — the `/candidates/count`
 * resource route is its one caller. Keys:
 * `skills`/`mobility`/`desiredLocation`/`occupations`
 * multi-valued, `officeFrequency` a `<min>..<max>` level-range token,
 * `desiredSalary` repeated `<ISO4217>:<min>..<max>` per-currency rows (either
 * bound omissible). The retired deprecated salary scalars are not read: a
 * request still carrying them is treated like any unknown key — ignored, so
 * an old bundle's fit-count fetch keeps answering across a deploy window.
 * Empty values are skipped here.
 */
export function parseFacets(params: URLSearchParams): CandidateSearchFacets | null {
  const skills = params.getAll("skills").filter((value) => value !== "");
  const mobility = params.getAll("mobility").filter((value) => value !== "");
  const desiredLocation = params.getAll("desiredLocation").filter((value) => value !== "");
  const occupations = params.getAll("occupations").filter((value) => value !== "");
  const salaryRows = parseSalaryTokens(params);
  if (salaryRows === MALFORMED) return null;
  const officeToken = params.get("officeFrequency");
  let officeFrequency: { min: string; max: string } | undefined;
  if (officeToken !== null && officeToken !== "") {
    const match = OFFICE_TOKEN_PATTERN.exec(officeToken);
    if (match === null) return null;
    officeFrequency = { min: match[1] as string, max: match[2] as string };
  }
  const parsed = candidateSearchFacetsSchema.safeParse({
    ...(skills.length > 0 && { skills }),
    ...(mobility.length > 0 && { mobility }),
    ...(desiredLocation.length > 0 && { desiredLocation }),
    ...(occupations.length > 0 && { occupations }),
    ...(officeFrequency !== undefined && { officeFrequency }),
    ...(salaryRows.length > 0 && { desiredSalaries: salaryRows }),
  });
  return parsed.success ? parsed.data : null;
}
