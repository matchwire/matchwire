import { getDb, listPublicJobSitemapPage } from "@matchwire/db";
import { publicWebOrigin } from "../job-external-publication.server";
import {
  JOBS_SITEMAP_PAGE_SIZE,
  renderSitemapUrlset,
  sitemapMethodNotAllowed,
  sitemapPageKey,
  sitemapResponse,
} from "../sitemap-jobs.server";
import type { Route } from "./+types/sitemap-jobs-page";

/**
 * One jobs sitemap page — `/sitemap-jobs/<key>.xml`: at most one page's worth
 * of the `public` jobs at or after the keyset key in id order, each `<loc>`
 * the public page's canonical and each `<lastmod>` the instant the public
 * body or state last changed (omitted when the ledger predates the job).
 * A key the index no longer states still answers today's contiguous window
 * from that id; a key past the tail is an empty `<urlset>`. Anything but a
 * lowercase-UUID `.xml` key is one bodiless 404 before any read.
 */
export async function loader({ request, params }: Route.LoaderArgs) {
  const key = sitemapPageKey(params["*"]);
  if (key === null) throw new Response(null, { status: 404 });
  const entries = await listPublicJobSitemapPage(getDb(), {
    fromJobId: key,
    limit: JOBS_SITEMAP_PAGE_SIZE,
  });
  return sitemapResponse(renderSitemapUrlset(publicWebOrigin(request), entries));
}

export function action() {
  return sitemapMethodNotAllowed();
}
