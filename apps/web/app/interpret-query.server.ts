import { createSoftRateLimit } from "./rate-limit-fail-open.server";
import {
  interpretSearchQueryOutcome,
  OCCUPATION_TERM_RESOLUTION_LIMIT,
  type ResolveOccupationsFn,
  type ResolveSkillTermsFn,
  type SearchQueryInterpretationOutcome,
} from "@matchwire/agent";
import {
  getDb,
  type LlmSpendSeam,
  llmSpendSeam,
  lookupJobSkillTermDisplays,
  type OccupationLocale,
  searchOccupationsSemantic,
} from "@matchwire/db";
import { telemetrySettings } from "@matchwire/observability";
import { EMBEDDING_MODEL, embedTexts } from "@matchwire/rag";
import { DEFAULT_LOCALE, normalizeSkillTerm, supportedLocaleSchema } from "@matchwire/schema";
import { z } from "zod";

/**
 * Web wiring for the natural-language query interpretation seam
 * (`interpretSearchQuery` for the candidate's job search — `@matchwire/agent`): DB,
 * rate limit, and telemetry live HERE (the rewrite.server.ts split); the seam package stays DB-free with the
 * `searchOccupationsSemantic` and `lookupJobSkillTermDisplays` chokes injected. Nothing here ever throws to the action and nothing writes anywhere — the
 * seam's answer only shapes a redirect URL. The one-shot interpretation-notice cookie also lives here (no flash mechanism
 * exists; the locale cookie's raw-header style).
 */

/** Longer inputs skip interpretation and stay a plain keyword search. */
export const INTERPRET_QUERY_MAX = 200;

/**
 * The occupation vocabulary locale for the seam's locale string: the four
 * supported locales pass through (the reader's own language names the hit —
 * no rounding to ja|en), anything unreadable falls to the default.
 */
function toOccupationLocale(locale: string): OccupationLocale {
  const parsed = supportedLocaleSchema.safeParse(locale);
  return parsed.success ? parsed.data : DEFAULT_LOCALE;
}

/**
 * The ONE occupation resolution the seam injects: the meaning-based choke
 * (`searchOccupationsSemantic` — the same door the typeahead and MCP
 * `search_occupations` read). A term such as “engineer” returns the rows
 * nearest in meaning (an exact display-name match pinned first, at most
 * `OCCUPATION_TERM_RESOLUTION_LIMIT`) rather than one arbitrary winner or
 * nothing; the seam expands the set into the `occ` override's OR predicate,
 * whose vocabulary is the occupation NUMBER (`occupations.id`) — the same
 * token `parseSearchOverlay` reads back. `exact_only` (no embedding could be
 * made) answers the exact rows alone through the same shape. No match =
 * empty list, and the term returns to the residual keyword. Exported so the
 * integration test can drive the real choke through
 * `paramsWithInterpretation` and the parser.
 */
export const resolveOccupations: ResolveOccupationsFn = async (term, locale) => {
  const { hits } = await searchOccupationsSemantic(getDb(), {
    query: term,
    locale: toOccupationLocale(locale),
    limit: OCCUPATION_TERM_RESOLUTION_LIMIT,
    embed: embedTexts,
    model: EMBEDDING_MODEL,
  });
  return hits.map(({ id, name }) => ({ id, name }));
};

/**
 * The ONE skill resolution the seam injects: the public-job vocabulary's exact
 * read (ADR-0242). Each surface word is folded with `normalizeSkillTerm` — the
 * same fold the `skl` predicate applies on both sides — and looked up in ONE
 * batch; a word that a published, recruiting job lists answers the
 * vocabulary's own spelling (`display`), which the `skl` override then carries
 * and the band's chip shows. Any other word is absent from the answer and
 * returns to the residual keyword. Exported so the integration test can drive
 * the real choke through `paramsWithInterpretation` and the parser.
 */
export const resolveSkills: ResolveSkillTermsFn = async (terms) => {
  const keyed = terms
    .map((term) => ({ term, key: normalizeSkillTerm(term) }))
    .filter((entry) => entry.key !== "");
  const displays = await lookupJobSkillTermDisplays(
    getDb(),
    keyed.map((entry) => entry.key),
  );
  const resolved: { term: string; display: string }[] = [];
  for (const entry of keyed) {
    const display = displays.get(entry.key);
    if (display !== undefined) resolved.push({ term: entry.term, display });
  }
  return resolved;
};

/** Injectable seam of {@link interpretQueryForSearch} — tests inject the ledger. */
export interface InterpretQueryDeps {
  /** The spend ledger's seam; defaults to the ledger over `getDb()`. */
  spend?: LlmSpendSeam;
}

/**
 * Interpret one Enter-confirmed query. The detailed outcome lets the action
 * distinguish an ordinary keyword from an unavailable interpretation while
 * preserving the same literal-keyword fallback URL for both. The action hands
 * over only a non-empty query, so the seam's one model call runs on every
 * pass through here and lands one row on the spend ledger (ADR-0199) — a
 * ledger failure is the same `unavailable` degrade as the model's.
 */
export async function interpretQueryForSearch(
  input: {
    query: string;
    locale: string;
  },
  deps: InterpretQueryDeps = {},
): Promise<SearchQueryInterpretationOutcome> {
  const spend = deps.spend ?? llmSpendSeam(getDb());
  try {
    return await spend("search_interpretation", () =>
      interpretSearchQueryOutcome(input, {
        resolveOccupations,
        resolveSkills,
        telemetry: telemetrySettings("interpret-search-query"),
      }),
    );
  } catch {
    // The seam already maps its failure band to `unavailable`; this is
    // belt-and-braces for wiring-level surprises.
    return { kind: "unavailable", reason: "unexpected_error" };
  }
}

/**
 * Sliding-window limit: 10 interpretations/min per `${organizationId}:${personId}`.
 * Returns true when the call may proceed. Without Redis (dev) the limit
 * soft-skips; an unreachable Redis fails open (the rewrite.server posture) —
 * and an exceeded limit falls back to keyword search with the same recovery
 * notice as an unavailable interpretation.
 */
export const checkInterpretRateLimit = createSoftRateLimit({
  requests: 10,
  window: "1 m",
  prefix: "mw:rl:interpret",
});

/** Versioned one-shot notice; the previous raw-source cookie keeps its own name for safe rollouts. */
const SEARCH_INTERPRETATION_NOTICE_COOKIE = "mw_search_notice_v1";
const LEGACY_INTERPRETED_NOTICE_COOKIE = "mw_search_read";
const NOTICE_COOKIE_MAX_AGE_SECONDS = 60;

// Path=/ on purpose: the SPA loader fetch hits `/search.data`, which does
// NOT path-match a `Path=/search` cookie
// (RFC 6265 §5.1.4 — the char after the prefix is "." not "/"), so a
// narrower path would hide the notice from every client-side navigation.
const cookieAttributes = (maxAge: number): string => {
  const attributes = ["Path=/", `Max-Age=${maxAge}`, "SameSite=Lax", "HttpOnly"];
  if (process.env.NODE_ENV === "production") attributes.push("Secure");
  return attributes.join("; ");
};

const searchInterpretationNoticeSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("interpreted"),
      source: z.string().min(1).max(INTERPRET_QUERY_MAX),
    })
    .strict(),
  z.object({ kind: z.literal("unavailable") }).strict(),
]);

export type SearchInterpretationNotice = z.infer<typeof searchInterpretationNoticeSchema>;

const NOTICE_V1_PREFIX = "v1:";

const noticeCookieHeader = (name: string, notice: SearchInterpretationNotice): string =>
  `${name}=${encodeURIComponent(`${NOTICE_V1_PREFIX}${JSON.stringify(notice)}`)}; ${cookieAttributes(NOTICE_COOKIE_MAX_AGE_SECONDS)}`;

const clearNoticeHeader = (name: string): string => `${name}=; ${cookieAttributes(0)}`;

const readCookieValue = (name: string, cookieHeader: string | null): string | null => {
  if (cookieHeader === null) return null;
  for (const pair of cookieHeader.split(";")) {
    const eq = pair.indexOf("=");
    if (eq === -1 || pair.slice(0, eq).trim() !== name) continue;
    const value = pair.slice(eq + 1).trim();
    return value === "" ? null : value;
  }
  return null;
};

const readCurrentNotice = (cookieHeader: string | null): SearchInterpretationNotice | null => {
  const value = readCookieValue(SEARCH_INTERPRETATION_NOTICE_COOKIE, cookieHeader);
  if (value === null) return null;
  try {
    const decoded = decodeURIComponent(value);
    if (!decoded.startsWith(NOTICE_V1_PREFIX)) return null;
    const parsed = JSON.parse(decoded.slice(NOTICE_V1_PREFIX.length)) as unknown;
    const result = searchInterpretationNoticeSchema.safeParse(parsed);
    return result.success ? result.data : null;
  } catch {
    return null; // a forged/garbled cookie is not an error surface
  }
};

const legacyNoticeSourceSchema = z.string().min(1).max(INTERPRET_QUERY_MAX);

const readLegacyNotice = (cookieHeader: string | null): SearchInterpretationNotice | null => {
  const value = readCookieValue(LEGACY_INTERPRETED_NOTICE_COOKIE, cookieHeader);
  if (value === null) return null;
  try {
    const result = legacyNoticeSourceSchema.safeParse(decodeURIComponent(value));
    return result.success ? { kind: "interpreted", source: result.data } : null;
  } catch {
    return null;
  }
};

/** Set-Cookie for the interpreted /search redirect (short-lived; loader consumes it). */
export function interpretedNoticeCookieHeader(original: string): string {
  return noticeCookieHeader(SEARCH_INTERPRETATION_NOTICE_COOKIE, {
    kind: "interpreted",
    source: original,
  });
}

/** Set-Cookie for a keyword fallback caused by an unavailable interpretation. */
export function interpretationUnavailableNoticeCookieHeader(): string {
  return noticeCookieHeader(SEARCH_INTERPRETATION_NOTICE_COOKIE, { kind: "unavailable" });
}

/** Clear current and legacy names after the loader consumes either format. */
export function clearSearchInterpretationNoticeHeaders(): Headers {
  const headers = new Headers();
  headers.append("Set-Cookie", clearNoticeHeader(SEARCH_INTERPRETATION_NOTICE_COOKIE));
  headers.append("Set-Cookie", clearNoticeHeader(LEGACY_INTERPRETED_NOTICE_COOKIE));
  return headers;
}

/** The one-shot success/failure notice carried across the search PRG. */
export function readSearchInterpretationNotice(
  cookieHeader: string | null,
): SearchInterpretationNotice | null {
  return readCurrentNotice(cookieHeader) ?? readLegacyNotice(cookieHeader);
}
