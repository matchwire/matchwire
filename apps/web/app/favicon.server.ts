import { createSoftRateLimit } from "./rate-limit-fail-open.server";
import { assertFetchableUrl, guardedFetch } from "@matchwire/vc";

/**
 * Favicon proxy core. The client never fetches external domains directly (CSP and privacy); the server retrieves
 * `https://<domain>/favicon.ico` and passes through only an image. `assertFetchableUrl` judges how each target is
 * written, and the fetch itself is `guardedFetch`, which also puts the addresses the name resolves to through the
 * same rules and connects to a checked address. `guardedFetch` never follows a redirect: the loop here re-runs the
 * guard on every hop's target and calls it once per hop, so every hop's name is resolved and checked the same way.
 * V1 checks only `/favicon.ico`; discovering HTML `<link rel="icon">` elements is a non-goal.
 *
 * Nothing here remembers an icon. The route's answers are kept by the browser of the person who asked, for as
 * long as the declarations below say, and that is the only thing that keeps a row's redraw from reaching the
 * linked site again.
 */

/** The one path the icon route answers at — the indexing policy reads it to let the declarations below through. */
export const FAVICON_PATH = "/api/favicon";
/** What the icon route declares for a fetched icon: the asking person's browser keeps it for seven days. */
export const FAVICON_FETCHED_CACHE_CONTROL = "private, max-age=604800";
/** What it declares for the bundled default icon: an hour, so a site that failed once is asked again. */
export const FAVICON_DEFAULT_CACHE_CONTROL = "private, max-age=3600";

const FAVICON_FETCH_TIMEOUT_MS = 5_000;
export const FAVICON_MAX_BYTES = 64 * 1024;
const FAVICON_MAX_REDIRECTS = 3;
const FAVICON_USER_AGENT = "matchwire-favicon/1";

/**
 * Raster-image allowlist. `image/svg+xml` is explicitly denied because the proxy serves from the same origin;
 * rejecting the type closes the direct-navigation SVG-script (stored XSS) path.
 */
const ALLOWED_FAVICON_CONTENT_TYPES = new Set([
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "image/png",
  "image/gif",
  "image/jpeg",
  "image/webp",
]);

/**
 * Bundled default icon: a 16px PNG equivalent to the mock `FAVICON_FALLBACK` (rounded square + dot). Keeping the
 * fallback raster means every proxy response is raster, whether fetched or local; SVG is never served.
 */
export const FALLBACK_FAVICON_BYTES: Uint8Array = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAABpklEQVR42qWTPW7bQBCFv1nv0pCpH4QwCEGFbhH4Di50idQuXMVHSGpXKly7V+E+pZFbuBAEQmCgH1oIl95JYUsQacJIkKkWszvz3sx7K9Pp1D0/D787F32pqrKrqoYPQkSCtdHW+/Lu7Gzx1RZF+q3b7V0XxZq/CVU13v/ux3H/ersNakCudrttUFVtQUNE2probrcNIFdWBBdCqD0UEVSVsvQAOGcPubd7CSGICMYA2kT1vkJEGI9TxuO0lmuSsYA0i8/P+1xefiZNBwBk2YqHh58sl2ucsxxNK6YxG9aeMJlckKYDQlBCUNJ0wGRygbUnNFdljtHLsmI0SkiSHiEoxgjGCCEoSdJjNEooy/oohv8Mc0w/iizzeU6ebw7IeyZ5vmE+z4mi2g7qDESEqnphNnsky1aHEbJsxWz2SFW9vFPCvskoexbOWZbLNff3PxgOPwGwWPzC+6qpwHsZj5uoKk9P2cFILcWvMqrijTE1K++PUeSIIlfL7a38WoM3oLedTtdIm81U21AREel0ugb01sZxdlMURpw7/afvXBSbuzjObv4Ab+zqjmYnS/UAAAAASUVORK5CYII=",
  ),
  (char) => char.charCodeAt(0),
);

// RFC 1035-style bare hostname: dot-separated labels must start and end with alphanumerics. Schemes, paths, `@`,
// whitespace, ports, and IPv6 brackets fail at this syntax layer.
const DOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;
const DOMAIN_MAX_LENGTH = 253;

/** Validate `?domain=` into a lowercase bare hostname, or `null`. */
export function parseFaviconDomain(raw: string | null): string | null {
  if (raw === null) return null;
  const domain = raw.toLowerCase();
  const isNotBareHostname =
    domain.length === 0 || domain.length > DOMAIN_MAX_LENGTH || !DOMAIN_PATTERN.test(domain);
  if (isNotBareHostname) return null;
  return domain;
}

/** The shape of `guardedFetch`: a GET that returns a redirect instead of following it. */
export type FaviconFetch = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<Response>;

/** Read a bounded body; missing or dishonest Content-Length cannot expand it past the cap. */
async function readBodyCapped(response: Response, cap: number): Promise<Uint8Array | null> {
  const declared = response.headers.get("content-length");
  if (declared !== null && Number(declared) > cap) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  if (response.body === null) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function isRedirectStatus(response: Response) {
  return response.status >= 300 && response.status < 400;
}

/**
 * Fetch `https://<domain>/favicon.ico` with redirect guards. Every fetch or validation failure returns `null`,
 * letting the caller use the default icon without a client-side branch. The route must run `assertFetchableUrl`
 * on the initial URL before calling this function and owns the corresponding 400 response.
 */
export async function fetchFavicon(
  domain: string,
  fetchImpl: FaviconFetch = guardedFetch,
): Promise<{ bytes: Uint8Array; contentType: string } | null> {
  let url: URL;
  try {
    url = assertFetchableUrl(`https://${domain}/favicon.ico`);
  } catch {
    return null;
  }
  for (let hop = 0; hop <= FAVICON_MAX_REDIRECTS; hop += 1) {
    let response: Response;
    try {
      response = await fetchImpl(url.href, {
        headers: { "user-agent": FAVICON_USER_AGENT, accept: "image/*" },
        signal: AbortSignal.timeout(FAVICON_FETCH_TIMEOUT_MS),
      });
    } catch {
      return null;
    }
    if (isRedirectStatus(response)) {
      await response.body?.cancel().catch(() => undefined);
      const location = response.headers.get("location");
      if (location === null || hop === FAVICON_MAX_REDIRECTS) return null;
      try {
        // Re-guard every hop's target; the fetch then checks what its name resolves to.
        url = assertFetchableUrl(new URL(location, url).href);
      } catch {
        return null;
      }
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    const contentType = ((response.headers.get("content-type") ?? "").split(";", 1)[0] ?? "")
      .trim()
      .toLowerCase();
    if (!ALLOWED_FAVICON_CONTENT_TYPES.has(contentType)) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    const bytes = await readBodyCapped(response, FAVICON_MAX_BYTES).catch(() => null);
    if (bytes === null) return null;
    return { bytes, contentType };
  }
  return null;
}

/**
 * The per-user rate limit (60/min) applies only when Redis is configured; otherwise only the login gate applies.
 * As in `rewrite.server.ts`, this is abuse protection rather than a correctness gate, so Redis failure is open.
 */
export const checkFaviconRateLimit = createSoftRateLimit({
  requests: 60,
  window: "1 m",
  prefix: "mw:rl:favicon",
});
