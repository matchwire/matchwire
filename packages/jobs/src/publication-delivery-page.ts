import type { ServedPage } from "./publication-delivery-rules";

/**
 * The served page, as an anonymous reader would get it (ADR-0251): one GET
 * with no cookie and no credential, redirects NOT followed, ten seconds at
 * most. Only the status and the `X-Robots-Tag` header leave the response —
 * the application's own `noindex` is always in that header, so the body is
 * never read. The database says what a job's public state IS; this says what
 * the deployment actually SERVES, which a stale web release, a wrong origin
 * or a wall in front of the app can make different.
 */

export const SERVED_PAGE_TIMEOUT_MS = 10_000;

/** The injectable fetch seam: tests supply a fake, production the global. */
export type PublicationFetch = (
  url: string,
  init: {
    method: "GET" | "POST";
    headers?: Record<string, string>;
    body?: string;
    redirect: "manual" | "error";
    signal: AbortSignal;
  },
) => Promise<Response>;

/** `noindex`, or `none` (its superset), as a whole directive of an `X-Robots-Tag` value. */
const WITHHOLDS_INDEXING = /(?:^|[\s,:])(?:noindex|none)(?=$|[\s,])/i;

/**
 * GET `url` once and report what it showed, or `null` when it showed nothing
 * usable (a network error, a timeout). A redirect comes back as its own 3xx
 * status, never as the page it points to.
 */
export async function observeServedPage(
  fetchPage: PublicationFetch,
  url: string,
): Promise<ServedPage | null> {
  try {
    const response = await fetchPage(url, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(SERVED_PAGE_TIMEOUT_MS),
    });
    // The body is never read; cancel so the connection is released.
    await response.body?.cancel().catch(() => undefined);
    return {
      status: response.status,
      noindex: WITHHOLDS_INDEXING.test(response.headers.get("x-robots-tag") ?? ""),
    };
  } catch {
    return null;
  }
}
