import { indexNowKeyFilePath, isIndexNowHostKey } from "@matchwire/schema";
import { deploymentNoindex } from "../deployment-indexing";
import type { Route } from "./+types/indexnow-key";

/**
 * The host's IndexNow key file: the key and nothing else, as plain text, for
 * the search engines to verify a submission against. The key
 * (`MW_INDEXNOW_KEY`) is treated as a secret, and the file is named after it
 * — `/<key>.txt` — so only whoever holds the key can name the file. The route
 * takes every root `<name>.txt` no other route or static file answers, and
 * answers the key on three conditions together: the deployment is production
 * (the one judgement that lets a page be indexed), it states a key a host may
 * serve, and the request's path is that key's file byte for byte: the router
 * matches without regard to case and with a trailing slash, the comparison
 * does not. The path here is the one the URL parser resolved; a target that
 * only resolves to this file (`/a/../<key>.txt`) is refused by the server
 * before the app (`server-root-text-file.ts`), so the file has one spelling. Anything else is a bodiless 404, the fixed `/indexnow-key.txt`
 * included whatever value is set. No session and no database are read.
 */

/** Whether two strings of the same length are equal, read to the end either way. */
function sameBytes(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let at = 0; at < left.length; at++) {
    difference |= left.charCodeAt(at) ^ right.charCodeAt(at);
  }
  return difference === 0;
}

/** The key this request names the file of, or `null` when there is no key file at its path. */
function keyServedAt(request: Request): string | null {
  if (deploymentNoindex(process.env)) return null;
  const key = process.env.MW_INDEXNOW_KEY?.trim();
  if (!isIndexNowHostKey(key)) return null;
  return sameBytes(new URL(request.url).pathname, indexNowKeyFilePath(key)) ? key : null;
}

export function loader({ request }: Route.LoaderArgs) {
  const key = keyServedAt(request);
  if (key === null) return new Response(null, { status: 404 });
  return new Response(request.method === "HEAD" ? null : key, {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}

/** A mutation is refused where the key file is, and finds nothing anywhere else. */
export function action({ request }: Route.ActionArgs) {
  if (keyServedAt(request) === null) return new Response(null, { status: 404 });
  return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
}
