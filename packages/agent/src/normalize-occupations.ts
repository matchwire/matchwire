import { normalizeOccupationsPrompt, renderNormalizeOccupationItems } from "@matchwire/prompts";
import {
  type OccupationDisplayNames,
  STRING_MEDIUM_MAX_LENGTH,
  STRING_SHORT_MAX_LENGTH,
  tidyOccupationNames,
} from "@matchwire/schema";
import { generateObject } from "ai";
import { z } from "zod";
import { modelFor } from "./model";

/**
 * The nightly job retries failed calls and incomplete translations. Keep a failed batch
 * (`null`) distinct from a successful batch whose items all failed validation. Match only
 * supplied IDs, taking the first answer for each. An untranslated name can lose spaces
 * during normalization and look complete on later runs. Keep non-occupation text verbatim
 * for its author's display (ADR-0237).
 */

/** Larger batches increase request latency. A batch of 40 took twice as long as 20. */
export const NORMALIZE_OCCUPATIONS_MAX_ITEMS = 40;

/** 20 items answered in 9.5–15.6 s and 40 in 23 s (audit ④); 2.5× the widest measurement. */
export const NORMALIZE_OCCUPATIONS_TIMEOUT_MS = 60_000;

/** The language verdict vocabulary — counted by the run, never written to a row. */
export const OCCUPATION_TEXT_LANGS = ["ja", "en", "zh-Hans", "zh-Hant", "other"] as const;
export type OccupationTextLang = (typeof OCCUPATION_TEXT_LANGS)[number];

/**
 * The model's output contract — flat and fully required (Anthropic's strict
 * tool grammar; no `.min`/`.max` on the strings so a slip is a value the
 * seating tidies or drops, never a parse failure that loses the batch).
 * Registered as-is in `STRUCTURED_OUTPUT_SEAMS`, so the live smoke sends
 * this exact object.
 */
export const occupationNormalizationSchema = z.object({
  items: z.array(
    z.object({
      // unbounded-string: LLM-output mirror — the seating admits only ids the caller actually supplied, so an oversized value can never seat.
      id: z.string().describe("the id of the input item, copied verbatim"),
      lang: z.enum(OCCUPATION_TEXT_LANGS).describe("the language the input text is written in"),
      names: z.object({
        // unbounded-string: LLM-output mirror — the four names are tidied and then written by markOccupationNormalized, whose columns are text; a strict-grammar `.max` would turn a long name into a lost batch instead of a dropped item.
        en: z.string().describe("lowercase singular ESCO-style English name"),
        // unbounded-string: LLM-output mirror — see `en`.
        ja: z.string().describe("Japanese job-board title, no spaces"),
        // unbounded-string: LLM-output mirror — see `en`.
        zhHans: z.string().describe("Simplified Chinese job-board title, no spaces"),
        // unbounded-string: LLM-output mirror — see `en`.
        zhHant: z.string().describe("Traditional Chinese (Taiwan) job-board title, no spaces"),
      }),
      // unbounded-string: LLM-output mirror — the seating cuts it to STRING_MEDIUM_MAX_LENGTH before anything is written.
      description: z
        .string()
        .describe('2-4 English sentences describing the occupation; "" when notAnOccupation'),
      notAnOccupation: z
        .boolean()
        .describe("true only when the text cannot be read as an occupation or role at all"),
    }),
  ),
});
export type OccupationNormalization = z.infer<typeof occupationNormalizationSchema>;

/** One typed word as the seam receives it: the row's number and the text as typed. */
export interface NormalizeOccupationItem {
  id: string;
  text: string;
}

export interface NormalizeOccupationsInput {
  /** 1..{@link NORMALIZE_OCCUPATIONS_MAX_ITEMS} items, texts already bounded. */
  items: readonly NormalizeOccupationItem[];
}

/** One seated answer — what the caller marks the row with. */
export interface NormalizedOccupation {
  id: string;
  lang: OccupationTextLang;
  names: OccupationDisplayNames;
  /** `null` exactly when `notAnOccupation`. */
  description: string | null;
  notAnOccupation: boolean;
}

export interface NormalizeOccupationsResult {
  /** At most one per input id; an input id missing here is a failed item. */
  items: NormalizedOccupation[];
  /** Model answers discarded by the seating (count only — never a text trace). */
  dropped: number;
}

export type ExtractOccupationNormalizationFn = (
  input: NormalizeOccupationsInput,
) => Promise<OccupationNormalization>;

/** Injectable seams for `vi.mock`-free testing. */
export interface NormalizeOccupationsDeps {
  /** LLM seam (defaults to `modelFor("fast")` + `generateObject`). */
  extract?: ExtractOccupationNormalizationFn;
  /** `experimental_telemetry` passthrough for the default extract (ADR-0020). */
  telemetry?: {
    isEnabled: boolean;
    functionId?: string;
    metadata?: Record<string, string | number | boolean>;
  };
  /** Default-extract timeout; defaults to {@link NORMALIZE_OCCUPATIONS_TIMEOUT_MS}. */
  timeoutMs?: number;
}

/** Assemble the bounded seam input: every text cut to the row-text ceiling the create choke already enforces. */
export function buildNormalizeOccupationsInput(
  items: readonly NormalizeOccupationItem[],
): NormalizeOccupationsInput {
  return {
    items: items.map((item) => ({
      id: item.id,
      text:
        item.text.length > STRING_SHORT_MAX_LENGTH
          ? item.text.slice(0, STRING_SHORT_MAX_LENGTH)
          : item.text,
    })),
  };
}

const defaultExtract =
  (deps: NormalizeOccupationsDeps): ExtractOccupationNormalizationFn =>
  async (input) => {
    const { object } = await generateObject({
      model: modelFor("fast"),
      schema: occupationNormalizationSchema,
      abortSignal: AbortSignal.timeout(deps.timeoutMs ?? NORMALIZE_OCCUPATIONS_TIMEOUT_MS),
      prompt: normalizeOccupationsPrompt({ items: renderNormalizeOccupationItems(input.items) }),
      ...(deps.telemetry !== undefined && { experimental_telemetry: deps.telemetry }),
    });
    return object;
  };

/**
 * A Japanese or Chinese name with no kana or Han character, made of two or
 * more Latin words: the English phrase copied instead of translated ("HR
 * business partner"). Read on the name BEFORE the tidy, which deletes the
 * spaces. Keep names containing kana or Han, such as "Ruby on Railsエンジニア"
 * (Ruby on Rails engineer) and "HR ビジネスパートナー" (HR business partner).
 * Keep single Latin words such as "SRE" too. The
 * tidy closes its spacing slips.
 */
const CJK_CHARACTER = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const LATIN_WORDS = /[A-Za-z]\s+[A-Za-z]/;

function leftInEnglish(names: OccupationDisplayNames) {
  return [names.ja, names.zhHans, names.zhHant].some(
    (name) => !CJK_CHARACTER.test(name) && LATIN_WORDS.test(name),
  );
}

function isHalfAnswer(names: OccupationDisplayNames, description: string) {
  return (
    names.en === "" ||
    names.ja === "" ||
    names.zhHans === "" ||
    names.zhHant === "" ||
    description === ""
  );
}

/**
 * The deterministic seating of one model answer against the batch it
 * answered. Pure: the same answer over the same input seats the same way.
 */
export function seatNormalizedOccupations(
  answers: OccupationNormalization["items"],
  input: NormalizeOccupationsInput,
): NormalizeOccupationsResult {
  const typed = new Map(input.items.map((item) => [item.id, item.text]));
  const seen = new Set<string>();
  const items: NormalizedOccupation[] = [];
  let dropped = 0;
  for (const answer of answers) {
    const text = typed.get(answer.id);
    if (text === undefined) continue; // an id the input never carried — not ours to count
    if (seen.has(answer.id)) {
      dropped += 1;
      continue;
    }
    seen.add(answer.id);
    if (answer.notAnOccupation) {
      items.push({
        id: answer.id,
        lang: answer.lang,
        names: { en: text, ja: text, zhHans: text, zhHant: text },
        description: null,
        notAnOccupation: true,
      });
      continue;
    }
    const names = tidyOccupationNames(answer.names);
    const description = answer.description.trim().slice(0, STRING_MEDIUM_MAX_LENGTH);
    if (leftInEnglish(answer.names) || isHalfAnswer(names, description)) {
      dropped += 1;
      continue;
    }
    items.push({ id: answer.id, lang: answer.lang, names, description, notAnOccupation: false });
  }
  return { items, dropped };
}

/**
 * Tidy one batch, or `null` on the LLM failure band (timeout, provider
 * error, an output the contract rejects). Throws `RangeError` — a caller
 * bug, not a model failure — for an empty batch or one over
 * {@link NORMALIZE_OCCUPATIONS_MAX_ITEMS}.
 */
export async function normalizeOccupations(
  input: NormalizeOccupationsInput,
  deps: NormalizeOccupationsDeps = {},
): Promise<NormalizeOccupationsResult | null> {
  if (input.items.length === 0 || input.items.length > NORMALIZE_OCCUPATIONS_MAX_ITEMS) {
    throw new RangeError(
      `normalizeOccupations takes 1..${NORMALIZE_OCCUPATIONS_MAX_ITEMS} items, got ${input.items.length}`,
    );
  }
  let raw: unknown;
  try {
    const extract = deps.extract ?? defaultExtract(deps);
    raw = await extract(input);
  } catch {
    return null;
  }
  const parsed = occupationNormalizationSchema.safeParse(raw);
  if (!parsed.success) return null;
  return seatNormalizedOccupations(parsed.data.items, input);
}
