import { interpretSearchQueryPrompt } from "@matchwire/prompts";
import {
  type InterpretedSalary,
  type InterpretedSearchQuery,
  interpretedSearchQuerySchema,
  normalizeSkillTerm,
  officeFrequencyLevelSchema,
  SEARCH_QUERY_RESIDUAL_MAX,
  STRING_SHORT_MAX_LENGTH,
  employmentTypeSchema,
} from "@matchwire/schema";
import { generateObject } from "ai";
import { z } from "zod";
import {
  INTERPRET_QUERY_TIMEOUT_MS,
  normalizeLocationCodes,
  normalizeOfficeLevels,
  normalizeSalaryFloor,
  OCCUPATION_TERM_RESOLUTION_LIMIT,
  type ResolveOccupationsFn,
  type ResolveSkillTermsFn,
  SKILL_TERM_EXTRACTION_LIMIT,
} from "./interpret-query-core";
import { type LlmFailureReason, llmFailureReason } from "./llm-failure";
import { modelFor } from "./model";

/**
 * Natural-language query interpretation seam: expand one Enter-confirmed free-text query into the search override
 * layer's canonical vocabulary. The primary `interpretSearchQueryOutcome` API distinguishes an interpreted result,
 * an ordinary keyword, and an unavailable interpretation with a stable reason; no failure band throws to the caller.
 * The backward-compatible `interpretSearchQuery` wrapper maps both non-interpreted outcomes to `null` for consumers
 * that still use the Typesense v29 fail-to-keyword posture.
 *
 * To prevent invented identifiers, the LLM returns surface occupation terms only; the injected
 * `resolveOccupations` (the `searchOccupationsSemantic` choke, wired by the web tier — this package stays DB-free)
 * resolves each term to its vocabulary matches, nearest in meaning. The whole match set (capped per term) becomes an OR
 * set of occupation numbers — no single arbitrary winner — and a term with no match returns to the residual
 * keyword. Skills follow the same posture with two extraction fields (ADR-0242): a word the sentence names as
 * a skill with a marker phrase (`markedSkillTerms`) may fire on its own; a bare vocabulary word (`skillTerms`)
 * is resolved only inside a sentence that fired, like occupations — so a bare word list cannot become a chip
 * even if the model mis-files it. Both fields go through the injected `resolveSkills` (the public-job
 * vocabulary's exact read), which answers the vocabulary's spelling or nothing. Locations are
 * catalog-validated fail-closed; salary floors normalize DOWN to the currency's band step
 * (`normalizeSalaryFloor`, in `interpret-query-core.ts`).
 */

/** Interactive surface timeout — the core constant under this seam's historical name. */
export const INTERPRET_SEARCH_QUERY_TIMEOUT_MS = INTERPRET_QUERY_TIMEOUT_MS;

export {
  normalizeLocationCodes,
  normalizeSalaryFloor,
  type ResolveOccupationsFn,
  type ResolveSkillTermsFn,
};

/**
 * The LLM's output contract is small and fully required because Anthropic's
 * strict tool grammar rejects large optional-heavy
 * schemas. Empty array = the family is absent; the canonical contract
 * (`interpretedSearchQuerySchema`) is assembled AFTER resolution.
 */
export const searchQueryExtractionSchema = z.object({
  occupationTerms: z
    .array(z.string())
    .max(5)
    .describe("surface occupation words, only when a marker family fired"),
  // A string the model fills is bounded (the SHORT tier, the facet's own entry
  // cap); an over-limit word fails the grammar into the keyword fallback, the
  // residual's own posture.
  markedSkillTerms: z
    .array(z.string().max(STRING_SHORT_MAX_LENGTH))
    .max(SKILL_TERM_EXTRACTION_LIMIT)
    .describe(
      "surface skill words the sentence names as a skill with a marker phrase (〜を使う, 〜の経験, with X); fires on its own",
    ),
  skillTerms: z
    .array(z.string().max(STRING_SHORT_MAX_LENGTH))
    .max(SKILL_TERM_EXTRACTION_LIMIT)
    .describe("surface skill words without a marker phrase, only when another family fired"),
  locationCodes: z
    .array(z.string())
    .max(5)
    .describe("ISO 3166-1 alpha-2 or ISO 3166-2 codes for desired work locations"),
  salaries: z
    .array(
      z.object({
        currency: z.string().describe("ISO 4217 code"),
        min: z.number().describe("annual floor in raw currency units"),
      }),
    )
    .max(3)
    .describe("minimum annual salary floors"),
  officeLevels: z
    .array(officeFrequencyLevelSchema)
    .max(2)
    .describe("empty = not mentioned; [level] = exactly that level; [a,b] = inclusive range"),
  employment: z.array(employmentTypeSchema).max(5).describe("employment types"),
  residual: z
    .string()
    .max(SEARCH_QUERY_RESIDUAL_MAX)
    .describe("unconsumed keywords; wish-words cleaned"),
});
export type SearchQueryExtraction = z.infer<typeof searchQueryExtractionSchema>;

export interface InterpretSearchQueryInput {
  /** The Enter-confirmed free-word query. */
  query: string;
  /** The viewer's UI locale (prompt hint + occupation-resolution locale). */
  locale: string;
}

export type ExtractSearchQueryFn = (
  input: InterpretSearchQueryInput,
) => Promise<SearchQueryExtraction>;

/** Injectable seams for `vi.mock`-free testing. */
export interface InterpretSearchQueryDeps {
  /** Canonical occupation resolution — REQUIRED (this package stays DB-free). */
  resolveOccupations: ResolveOccupationsFn;
  /** Public-job skill vocabulary resolution — REQUIRED for the same reason. */
  resolveSkills: ResolveSkillTermsFn;
  /** LLM seam (defaults to `modelFor("fast")` + `generateObject`). */
  extract?: ExtractSearchQueryFn;
  /** `experimental_telemetry` passthrough for the default extract (ADR-0020). */
  telemetry?: {
    isEnabled: boolean;
    functionId?: string;
    metadata?: Record<string, string | number | boolean>;
  };
  /** Default-extract timeout; defaults to {@link INTERPRET_SEARCH_QUERY_TIMEOUT_MS}. */
  timeoutMs?: number;
}

/**
 * Transport callers need to distinguish an unavailable interpretation from an ordinary
 * keyword search.
 */
export type SearchQueryInterpretationOutcome =
  | { kind: "interpreted"; value: InterpretedSearchQuery }
  | { kind: "keyword" }
  | { kind: "unavailable"; reason: SearchQueryInterpretationFailureReason };

export type SearchQueryInterpretationFailureReason =
  | LlmFailureReason
  | "occupation_resolution_error"
  | "skill_resolution_error"
  | "contract_invalid"
  | "unexpected_error";

const defaultExtract =
  (deps: InterpretSearchQueryDeps): ExtractSearchQueryFn =>
  async (input) => {
    const { object } = await generateObject({
      model: modelFor("fast"),
      schema: searchQueryExtractionSchema,
      abortSignal: AbortSignal.timeout(deps.timeoutMs ?? INTERPRET_SEARCH_QUERY_TIMEOUT_MS),
      prompt: interpretSearchQueryPrompt({ query: input.query, locale: input.locale }),
      ...(deps.telemetry !== undefined && { experimental_telemetry: deps.telemetry }),
    });
    return object;
  };

/**
 * Surface skill words as they may reach the vocabulary choke: folded with the
 * shared `normalizeSkillTerm` key (duplicates collapse, first spelling wins,
 * blank keys drop) and present in the folded query — a surface word is by
 * definition a word of the sentence, so a spelling the model produced that the
 * sentence never contained is a hallucination and is dropped before the choke
 * sees it (a cheap gate, placed only on the family that can fire alone).
 */
function surfaceSkillTerms(terms: readonly string[], normalizedQuery: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const term of terms) {
    const key = normalizeSkillTerm(term);
    if (key === "" || seen.has(key) || !normalizedQuery.includes(key)) continue;
    seen.add(key);
    out.push(term);
  }
  return out;
}

type ResolvedSkillTerms = Awaited<ReturnType<ResolveSkillTermsFn>>;

/**
 * One batch through the skill choke: the resolved rows in input order, and
 * the surface words the vocabulary did not know (they return to the residual
 * keyword). An empty batch never calls the choke.
 */
async function resolveSkillBatch(
  resolve: ResolveSkillTermsFn,
  terms: readonly string[],
): Promise<{ resolved: ResolvedSkillTerms; unresolved: string[] }> {
  if (terms.length === 0) return { resolved: [], unresolved: [] };
  const resolved = await resolve(terms);
  const resolvedKeys = new Set(resolved.map((row) => normalizeSkillTerm(row.term)));
  const unresolved = terms.filter((term) => !resolvedKeys.has(normalizeSkillTerm(term)));
  return { resolved, unresolved };
}

function interpretedSalaries(extraction: SearchQueryExtraction) {
  const salaries: InterpretedSalary[] = [];
  const seenCurrencies = new Set<string>();
  for (const row of extraction.salaries) {
    if (seenCurrencies.has(row.currency)) continue; // At most one row per currency; first wins.
    const min = normalizeSalaryFloor(row.currency, row.min);
    if (min === undefined) continue; // uncurated currency / out-of-band amount
    seenCurrencies.add(row.currency);
    salaries.push({ currency: row.currency, min });
  }
  return salaries;
}

function pushTermExpansion(hits: Awaited<ReturnType<ResolveOccupationsFn>>, occupations: string[]) {
  for (const hit of hits.slice(0, OCCUPATION_TERM_RESOLUTION_LIMIT)) {
    if (!occupations.includes(hit.id)) occupations.push(hit.id);
  }
}

/**
 * Interpret one natural-language query into the detailed transport outcome.
 * Firing requires at least one unambiguous marker (mirroring the contract refinement): a location, salary,
 * office or employment family that survived normalization, or a marker-phrase skill word the public-job
 * vocabulary knows. Occupation terms and bare skill words resolve only AFTER firing — a bare word list never
 * reaches either vocabulary choke.
 */
export async function interpretSearchQueryOutcome(
  input: InterpretSearchQueryInput,
  deps: InterpretSearchQueryDeps,
): Promise<SearchQueryInterpretationOutcome> {
  const query = input.query.trim();
  if (query === "") return { kind: "keyword" };
  let extraction: SearchQueryExtraction;
  try {
    const extract = deps.extract ?? defaultExtract(deps);
    extraction = await extract({ query, locale: input.locale });
  } catch (error) {
    return { kind: "unavailable", reason: llmFailureReason(error) };
  }

  try {
    const locations = normalizeLocationCodes(extraction.locationCodes);
    const salaries = interpretedSalaries(extraction);
    const officeFrequency = normalizeOfficeLevels(extraction.officeLevels);
    const employment = [...new Set(extraction.employment)];

    // Marker-phrase skill words may fire on their own, but only through the
    // vocabulary choke: a marked word that no published job
    // that recruits lists is not a marker (it stays a keyword), never a chip.
    const normalizedQuery = normalizeSkillTerm(query);
    const markedTerms = surfaceSkillTerms(extraction.markedSkillTerms, normalizedQuery);
    let marked: Awaited<ReturnType<typeof resolveSkillBatch>>;
    try {
      marked = await resolveSkillBatch(deps.resolveSkills, markedTerms);
    } catch {
      return { kind: "unavailable", reason: "skill_resolution_error" };
    }

    // No unambiguous marker family remains after resolution → no interpretation (remains a keyword).
    const hasNoMarkerFamily =
      locations.length === 0 &&
      salaries.length === 0 &&
      officeFrequency === undefined &&
      employment.length === 0 &&
      marked.resolved.length === 0;
    if (hasNoMarkerFamily) {
      return { kind: "keyword" };
    }

    // Bare skill words resolve only after firing, the occupation posture: a
    // word already carried by a marked term is not looked up twice.
    const markedKeys = new Set(markedTerms.map((term) => normalizeSkillTerm(term)));
    const bareTerms = surfaceSkillTerms(extraction.skillTerms, normalizedQuery).filter(
      (term) => !markedKeys.has(normalizeSkillTerm(term)),
    );
    let bare: Awaited<ReturnType<typeof resolveSkillBatch>>;
    try {
      bare = await resolveSkillBatch(deps.resolveSkills, bareTerms);
    } catch {
      return { kind: "unavailable", reason: "skill_resolution_error" };
    }
    // The chip's words are the vocabulary's spellings, folded once more so two
    // surface spellings of one row make one chip (marked first, first wins).
    const skills: string[] = [];
    const skillKeys = new Set<string>();
    for (const row of [...marked.resolved, ...bare.resolved]) {
      const key = normalizeSkillTerm(row.display);
      if (skillKeys.has(key)) continue;
      skillKeys.add(key);
      skills.push(row.display);
    }

    // Resolve occupations only after firing; never accept an LLM-invented
    // number — the `occ` vocabulary is the occupation id the choke returns.
    const occupations: string[] = [];
    const unresolvedTerms: string[] = [];
    for (const term of [...new Set(extraction.occupationTerms)]) {
      let hits: Awaited<ReturnType<ResolveOccupationsFn>>;
      try {
        hits = await deps.resolveOccupations(term, input.locale);
      } catch {
        return { kind: "unavailable", reason: "occupation_resolution_error" };
      }
      if (hits.length === 0) {
        unresolvedTerms.push(term); // Return no-match terms to the residual keyword.
        continue;
      }
      pushTermExpansion(hits, occupations);
    }

    const residual = [
      extraction.residual.trim(),
      ...unresolvedTerms,
      ...marked.unresolved,
      ...bare.unresolved,
    ]
      .filter((part) => part !== "")
      .join(" ");

    const candidate = {
      families: {
        ...(occupations.length > 0 && { occupations }),
        ...(skills.length > 0 && { skills }),
        ...(locations.length > 0 && { locations }),
        ...(salaries.length > 0 && { salaries }),
        ...(officeFrequency !== undefined && { officeFrequency }),
        ...(employment.length > 0 && { employment }),
      },
      residual,
    };
    // Fail-closed: a contract-invalid assembly is a seam bug band, and the
    // user's answer is still the honest keyword fallback.
    const parsed = interpretedSearchQuerySchema.safeParse(candidate);
    return parsed.success
      ? { kind: "interpreted", value: parsed.data }
      : { kind: "unavailable", reason: "contract_invalid" };
  } catch {
    // Unexpected normalization/assembly failure: keep details private while
    // returning a stable reason suitable for the web tier's structured log.
    return { kind: "unavailable", reason: "unexpected_error" };
  }
}

/**
 * Return null for both a plain keyword query and an unavailable interpretation so
 * callers can search with the original terms.
 */
export async function interpretSearchQuery(
  input: InterpretSearchQueryInput,
  deps: InterpretSearchQueryDeps,
): Promise<InterpretedSearchQuery | null> {
  const outcome = await interpretSearchQueryOutcome(input, deps);
  return outcome.kind === "interpreted" ? outcome.value : null;
}
