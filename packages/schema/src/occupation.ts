import { z } from "zod";
import { writtenBy } from "./text-author";
import { STRING_SHORT_MAX_LENGTH } from "./string-limits";

/**
 * Occupation-vocabulary text normalization.
 *
 * The single implementation of the occupation matching key — the DB folds the four display names with its SQL
 * twin (`mw_normalize_occupation`), and the one search choke (`searchOccupationsSemantic`'s exact-name pin in
 * `@matchwire/db`) applies the SAME function to incoming queries, so index-time and query-time normalization can
 * never drift. There is no text-match search beside it (ADR-0237 Decision 2).
 * Normalize with NFKC (full-width/half-width), case folding, Katakana → Hiragana, and separator removal.
 * The result is one flat key: the stored column, the UNIQUE dedup key and the SQL substring-filter key.
 */

const OCCUPATION_MIDDLE_DOT_PATTERN = /[・･]/g;

/**
 * The flat search key: NFKC → lowercase → Katakana→Hiragana, then strip U+30FB/U+FF65 middle dots and ALL whitespace.
 * Applied to stored labels (the `normalized` column) and to incoming queries.
 */
export function normalizeOccupationQuery(s: string): string {
  return s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[ァ-ヶ]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0x60))
    .replace(OCCUPATION_MIDDLE_DOT_PATTERN, "")
    .replace(/\s+/g, "");
}

/**
 * Occupation contracts (ADR-0237): an occupation is ONE number — a row of the `occupations` table — and a stored
 * reference to it is `{ id, name? }`. The number is the identity every predicate and count runs on; `name` is
 * a display name in transit only: a writer may hand one over (the combobox's chip, an agent's search hit), the
 * save chokes drop it ({@link occupationNumbersOnly}) and store the number alone, and every reader fills it from
 * the row's column in the reader's language (`displayOccupationRefs` in `@matchwire/db`). A document that still
 * carries a stored `name` predates the strip; it is read only where the number names no row. There is no second
 * state: a word that is not yet a row cannot be stored until a row exists for it.
 *
 * Occupation codes are PREDICATE-ONLY (ADR-0072/0104): nothing in this module — or its consumers — feeds
 * content-RRF ranking.
 */

/** Trimmed, non-empty string — the house pattern from candidate.ts. */
const TRIMMED_NON_EMPTY_PATTERN = /^\S(?:[\s\S]*\S)?$/;

/**
 * Engineering ceiling for desired occupations — the single source for the validation ceiling on
 * `desiredOccupations`: the canonical schema's `.max(...)`, the /conditions route's `conditionsFieldsSchema`,
 * and the candidate-side `OccupationCombobox` `maxSelected` all reference this constant so they can never
 * drift apart (a UI without the ceiling lets a 21st entry through to a silent 400). Never surfaced as a "limit"
 * in UI or error copy.
 */
export const DESIRED_OCCUPATIONS_CEILING = 20;

/**
 * Engineering ceiling for a job posting's occupations — the single source for the validation
 * ceiling on `JobPosting.occupations`: the canonical schema's `.max(...)` and the web editor's
 * `OccupationCombobox` `maxSelected` both reference this constant so they can never drift apart.
 * Never surfaced as a "limit" in UI or error copy.
 */
export const JOB_OCCUPATIONS_CEILING = 3;

/**
 * One occupation reference — the same shape on the candidate side (`desiredOccupations`) and the job side
 * (`occupations`): the row's number, and optionally a display name — the one a writer selected on the way in,
 * the reader's-language one on the way out. A stored reference keeps the number alone.
 */
export const occupationRefSchema = z
  .strictObject({
    id: z
      .uuid()
      .describe("Occupation ID from an occupation search. Use it when saving a profile or job."),
    name: writtenBy("either", z.string().regex(TRIMMED_NON_EMPTY_PATTERN))
      .optional()
      .describe(
        "Current display name in the reader's language. A supplied name alongside an ID is ignored on save.",
      ),
  })
  .describe(
    "Occupation ID and optional display name. Reads supply the name in the reader's language. Writes use only the ID.",
  );
export type OccupationRef = z.infer<typeof occupationRefSchema>;

/**
 * The DISPLAYED element: a reference whose `name` has been filled for a reader — what `displayOccupationRefs`
 * returns and what a face's occupation chips take. Never a write boundary: the write element is
 * {@link occupationRefSchema} itself (`name` optional), and the save chokes keep the number alone.
 */
export const occupationRefNamedSchema = occupationRefSchema.required({ name: true });
export type OccupationRefNamed = z.infer<typeof occupationRefNamedSchema>;

/**
 * The save chokes' strip: the same references with the number alone, in the input's order. Applied after the
 * write parse in every choke that stores an occupation list (`normalizeResumeForWrite`, `createJobPosting` /
 * `saveJobPosting` in `@matchwire/db`), so a stored document carries no writer's-language name and the
 * match-relevant projection (numbers only) cannot move on a re-save of the same numbers.
 */
export function occupationNumbersOnly(refs: readonly OccupationRef[]): OccupationRef[] {
  return refs.map((ref) => ({ id: ref.id }));
}

/**
 * The STORED shape of a candidate-side document: {@link occupationNumbersOnly} over `desiredOccupations`, every
 * other key the same reference. `absent` stays absent and `[]` stays `[]` (the list's polarity is the writer's).
 * This is the one definition of what the profile save choke keeps (`normalizeResumeForWrite` in `@matchwire/db`
 * applies it after the write parse), and so the one definition of the self-export's round-trip
 * (docs/decisions/0065): the person's JSON Resume export carries display names, and
 * `withOccupationNumbersOnly(fromJsonResume(exported))` is the stored document. A test that states the round-trip
 * builds the stored shape here, never by hand.
 */
export function withOccupationNumbersOnly<
  T extends { desiredOccupations?: readonly OccupationRef[] },
>(profile: T): T {
  return profile.desiredOccupations === undefined
    ? profile
    : { ...profile, desiredOccupations: occupationNumbersOnly(profile.desiredOccupations) };
}

export type DesiredOccupation = OccupationRef;

/** The four display names of one occupation row (`occupations.name_*`), keyed by locale. */
export interface OccupationDisplayNames {
  en: string;
  ja: string;
  zhHans: string;
  zhHant: string;
}

/**
 * Display names keyed by occupation number — what a reader that keeps every language hands the
 * condition-reject twins. `@matchwire/db`'s `getOccupationNames(db, { ids, locale: "all" })` is the one
 * read that produces it; a number absent from the map has no row (deleted, or never one).
 */
export type OccupationNamesById = ReadonlyMap<string, OccupationDisplayNames>;

/**
 * The occupation arm of both condition-reject twins (`evaluateConditionPredicate` over a posting's
 * `occupations`, `evaluateJobConditionPredicate` over a person's `desiredOccupations`) — the TS spelling
 * of `@matchwire/db`'s `occupationSurfacesContainTermSql`, the one SQL both lanes share. A reference is
 * read by its NUMBER: the row's four display names, each folded through `normalizeOccupationQuery`, and
 * any of them containing any folded term is a hit. The stored `name` is never read (ADR-0237: the number
 * is the identity; the display name is the row's).
 *
 * Three-valued, true dominating: `"true"` when some referenced row's four names contain a term;
 * otherwise `"unknown"` when some reference has no row in `names` (a deleted row, an unknown number —
 * nothing can be said about what it was, so the rule stays open and never fires, the "row-less number is
 * unknown" ruling); `"false"` only when every reference has a row and none contains a term. The SQL twin
 * is two-valued and reads only the definite hit: its INNER JOIN drops a row-less element, which lands on
 * the same side as `unknown` once folded through `coalesce(…, false)`. The empty / absent polarity of
 * the list is the caller's — this function reads the entries it is handed.
 */
export function occupationNamesContainTerm(
  entries: readonly OccupationRef[],
  names: OccupationNamesById,
  terms: readonly string[],
): "true" | "false" | "unknown" {
  const folded = terms.map((term) => normalizeOccupationQuery(term));
  let sawRowless = false;
  for (const entry of entries) {
    const row = names.get(entry.id);
    if (row === undefined) {
      sawRowless = true;
      continue;
    }
    for (const name of [row.en, row.ja, row.zhHans, row.zhHant]) {
      const surface = normalizeOccupationQuery(name);
      if (folded.some((term) => surface.includes(term))) return "true";
    }
  }
  return sawRowless ? "unknown" : "false";
}

/**
 * Uniqueness refine shared by every occupation list: no number twice.
 */
export function occupationsAreUnique(occupations: readonly OccupationRef[]): boolean {
  return new Set(occupations.map(({ id }) => id)).size === occupations.length;
}

/**
 * The ONE occupation-list schema: the canonical candidate profile's `desiredOccupations`, the job posting's
 * `occupations`, the conditions surface's replacement list and the JSON Resume `x_matchwire` mirror all
 * instantiate it — a ceiling and a uniqueness rule spelled once. `element` selects the element: the canonical
 * reference (`name` optional, the default — every write boundary) or the displayed one
 * ({@link occupationRefNamedSchema}).
 */
export function occupationListSchema<Element extends z.ZodType<OccupationRef>>(
  ceiling: number,
  element: Element = occupationRefSchema as unknown as Element,
) {
  return (
    z
      .array(element)
      // Engineering validation ceiling only — never surfaced as a "limit"
      // in UI or error copy.
      .max(ceiling)
      .refine(occupationsAreUnique, { message: "Occupations must be unique (by id)" })
  );
}

/**
 * The agent door's element: a writer may hand over a bare `{ name }` — a word the
 * vocabulary does not know — and the tool's handler turns it into `{ id, name }` through the row-creating
 * choke (`resolveOrCreateOccupationRefs` in `@matchwire/db`) BEFORE the save choke sees it. Only the MCP write tools'
 * input schemas take this element; the canonical element stays `{ id, name? }` and the save chokes keep the
 * number alone. The word is trimmed, non-empty and within the short-string ceiling — the same guard the choke
 * applies.
 */
export const occupationNameInputSchema = z
  .strictObject({
    name: z
      .string()
      .regex(TRIMMED_NON_EMPTY_PATTERN)
      .max(STRING_SHORT_MAX_LENGTH)
      .describe("New occupation name. Supply a nonempty name without an ID to add it."),
  })
  .describe("Send { name } alone to add a new occupation when saving.");

/**
 * The widest element any input twin can hand a resolver: a reference that already carries its number
 * (`name` optional) or a bare typed word.
 */
export type OccupationRefInput = OccupationRef | z.infer<typeof occupationNameInputSchema>;

/**
 * The input-side list: the same ceiling as {@link occupationListSchema}, uniqueness by id over the elements
 * that carry one — a `{ name }` element has no number yet; after resolution two spellings of one key fold
 * onto one element, so the save choke's "unique by id" refine holds downstream. `element` selects the
 * NUMBERED branch and defaults to the canonical reference ({@link occupationRefSchema}, `name` optional).
 */
export function occupationInputListSchema<Element extends z.ZodType<OccupationRef>>(
  ceiling: number,
  element: Element = occupationRefSchema as unknown as Element,
) {
  return (
    z
      .array(z.union([element, occupationNameInputSchema]))
      // Engineering validation ceiling only — never surfaced as a "limit"
      // in UI or error copy.
      .max(ceiling)
      .refine(
        (occupations) =>
          occupationsAreUnique(
            // `Element` is a schema OF `OccupationRef`, so a parsed element
            // that carries `id` IS one — the generic's output type just
            // cannot say so.
            (occupations as ReadonlyArray<OccupationRef | { name: string }>).filter(
              (occupation): occupation is OccupationRef => "id" in occupation,
            ),
          ),
        { message: "Occupations must be unique (by id)" },
      )
  );
}

/**
 * The occupation search's wire shape — what `/api/occupations` (GET) and the MCP `search_occupations` tool
 * answer, both projected from the ONE meaning-based choke (`searchOccupationsSemantic` in `@matchwire/db`,
 * ADR-0237 Decision 2). `mode` says how the list was made: `semantic` when the typed text was embedded and the
 * neighbourhood read; `exact_only` when no query vector could be had and only the rows whose display name folds
 * onto the typed key answer. A hit is the row's number, the viewer's-language display name and the exact-name
 * mark; the choke's distance stays inside the server — it orders, it means nothing to a person or an agent.
 */
export const occupationSearchModeSchema = z
  .enum(["semantic", "exact_only"])
  .describe(
    "How the hits were found: `semantic` = nearest by meaning with exact display-name matches first; " +
      "`exact_only` = no embedding could be made, so only exact display-name matches answer.",
  );

export const occupationSemanticHitSchema = z
  .strictObject({
    id: z.uuid().describe("Occupation ID for the profile or posting."),
    name: writtenBy("either", z.string().min(1)).describe(
      "Display name in the requested language.",
    ),
    exact: z
      .boolean()
      .describe("True for an exact name match after normalization. These results come first."),
  })
  .describe(
    "One occupation search hit: the occupation's number, its display name in the requested locale, and " +
      "whether that name matched the typed word exactly. Store its id ({ id }; the name may ride along and is not kept).",
  );
export type OccupationSemanticHitWire = z.infer<typeof occupationSemanticHitSchema>;

export const occupationSearchResultSchema = z.strictObject({
  mode: occupationSearchModeSchema,
  hits: z
    .array(occupationSemanticHitSchema)
    .describe("Ranked hits, best first: exact display-name matches, then the nearest by meaning."),
});
export type OccupationSearchResultWire = z.infer<typeof occupationSearchResultSchema>;
