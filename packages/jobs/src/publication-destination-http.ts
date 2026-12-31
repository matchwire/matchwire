import type { PublicationFetch } from "./publication-delivery-page";

/**
 * The one way a destination is called: a POST that follows no redirect,
 * waits ten seconds at most, and lets only the status and the `Retry-After`
 * header leave the response. The body is never read, so nothing a
 * destination says about a request can reach a receipt, a log or an error.
 */

export const DESTINATION_TIMEOUT_MS = 10_000;

export interface DestinationResponse {
  status: number;
  /** `Retry-After` as milliseconds from now, or `null` when absent or unreadable. */
  retryAfterMs: number | null;
}

const HTTP_DATE = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/**
 * `Retry-After` — whole delay seconds or an HTTP date, the header's two
 * forms — as milliseconds from `now`, never negative. Anything else is
 * `null`: a value that is neither is not guessed at.
 */
export function parseRetryAfterMs(value: string | null, now: number): number | null {
  const text = value?.trim() ?? "";
  if (/^\d{1,9}$/.test(text)) return Number(text) * 1000;
  if (!HTTP_DATE.test(text)) return null;
  const at = Date.parse(text);
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

/** POST once; `null` when no answer came (a network error, a timeout, a redirect). */
export async function postToDestination(
  fetchImpl: PublicationFetch,
  url: string,
  request: { headers: Record<string, string>; body: string },
  now: number = Date.now(),
): Promise<DestinationResponse | null> {
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: request.headers,
      body: request.body,
      redirect: "error",
      signal: AbortSignal.timeout(DESTINATION_TIMEOUT_MS),
    });
    await response.body?.cancel().catch(() => undefined);
    return {
      status: response.status,
      retryAfterMs: parseRetryAfterMs(response.headers.get("retry-after"), now),
    };
  } catch {
    return null;
  }
}
