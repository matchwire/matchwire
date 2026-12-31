import * as Sentry from "@sentry/react-router";
import { redirect } from "react-router";
import {
  checkInterpretRateLimit,
  INTERPRET_QUERY_MAX,
  interpretQueryForSearch,
  interpretedNoticeCookieHeader,
  interpretationUnavailableNoticeCookieHeader,
} from "./interpret-query.server";
import { paramsWithInterpretation } from "./search-params";

type LoggedInterpretationFailureReason =
  | Extract<Awaited<ReturnType<typeof interpretQueryForSearch>>, { kind: "unavailable" }>["reason"]
  | "rate_limited";

const logInterpretationFailure = (
  reason: LoggedInterpretationFailureReason,
  durationMs?: number,
): void => {
  const details = {
    reason,
    ...(durationMs !== undefined && { duration_ms: durationMs }),
  };
  // Send transient provider errors to tracing. A non-retryable provider rejection needs
  // an alert because every later call can fail until the configuration changes.
  if (
    reason === "occupation_resolution_error" ||
    reason === "skill_resolution_error" ||
    reason === "contract_invalid" ||
    reason === "unexpected_error" ||
    reason === "provider_rejected"
  ) {
    Sentry.captureMessage("search interpretation application failure", {
      level: "error",
      tags: { search_interpretation_reason: reason },
      contexts: { search_interpretation: details },
    });
  }
  console.warn("search_interpretation_unavailable", {
    reason,
    ...(durationMs !== undefined && { durationMs }),
  });
};

/**
 * The `_action=search` handler body for one explicit Enter submission on the candidate box (`/search`;
 * the employer-box twin retired with the search surface, ADR-0134). The form POSTs the free word plus the
 * carried override layer; this expands an interpretation onto the canonical GET URL and answers a 303 — the
 * loader stays the single reader and NEVER interprets (deep links, reloads, and back are structurally
 * untouched). Every non-interpretation band redirects to the SAME URL shape today's GET submit produced;
 * unavailable interpretation additionally carries a one-shot recovery notice and emits a safe failure log.
 *
 * Lives next to (not inside) interpret-query.server.ts so tests' `vi.mock("../interpret-query.server")` seam
 * intercepts the LLM call and the limiter (the rewrite-action.server.ts split).
 */

/** The free word + the carried override layer — `q`/`cursor` never ride (a q change drops the pager). */
function splitForm(form: FormData): { query: string; carried: URLSearchParams } {
  const rawQuery = form.get("q");
  const query = typeof rawQuery === "string" ? rawQuery.trim() : "";
  const carried = new URLSearchParams();
  for (const [key, value] of form.entries()) {
    if (key === "_action" || key === "q" || key === "cursor") continue;
    if (typeof value === "string") carried.append(key, value);
  }
  return { query, carried };
}

const toUrl = (pathname: string, params: URLSearchParams): string => {
  const qs = params.toString();
  return qs === "" ? pathname : `${pathname}?${qs}`;
};

export async function handleSearchQuery(
  form: FormData,
  args: { rateLimitKey: string; locale: string },
): Promise<Response> {
  const { query, carried } = splitForm(form);
  const keywordFallback = (interpretationUnavailable = false): Response => {
    const next = new URLSearchParams(carried);
    if (query !== "") next.set("q", query);
    return redirect(toUrl("/search", next), {
      status: 303,
      ...(interpretationUnavailable && {
        headers: { "Set-Cookie": interpretationUnavailableNoticeCookieHeader() },
      }),
    });
  };
  if (query === "" || query.length > INTERPRET_QUERY_MAX) return keywordFallback();
  // Rate-limit BEFORE the LLM call. An exceeded limit uses the same honest
  // recovery notice as an unavailable interpretation.
  const allowed = await checkInterpretRateLimit(args.rateLimitKey);
  if (!allowed) {
    logInterpretationFailure("rate_limited");
    return keywordFallback(true);
  }
  const startedAt = performance.now();
  const outcome = await interpretQueryForSearch({ query, locale: args.locale });
  if (outcome.kind === "keyword") return keywordFallback();
  if (outcome.kind === "unavailable") {
    logInterpretationFailure(outcome.reason, Math.round(performance.now() - startedAt));
    return keywordFallback(true);
  }
  return redirect(toUrl("/search", paramsWithInterpretation(carried, outcome.value)), {
    status: 303,
    // The original text rides a one-shot cookie (never a URL parameter); the loader reads it once for the
    // interpretation notice and clears it.
    headers: { "Set-Cookie": interpretedNoticeCookieHeader(query) },
  });
}
