import { getDb, listPublicJobSitemapBoundaries } from "@matchwire/db";
import { publicWebOrigin } from "../job-external-publication.server";
import {
  JOBS_SITEMAP_PAGE_SIZE,
  renderSitemapIndex,
  sitemapMethodNotAllowed,
  sitemapResponse,
} from "../sitemap-jobs.server";
import type { Route } from "./+types/sitemap-jobs";

/**
 * The jobs sitemap's index — `/sitemap-jobs.xml`: one `<sitemap>` per
 * keyset page over the jobs the ONE public judgement calls `public` right
 * now, each page's `<loc>` joined from the same public origin the public
 * page's canonical uses. Anonymous, no session read or written, `no-store`;
 * an empty set is an index with no `<sitemap>`. The host-local `/robots.txt`
 * advertises this index; other hosts keep their own sitemap discovery.
 */
export async function loader({ request }: Route.LoaderArgs) {
  const keys = await listPublicJobSitemapBoundaries(getDb(), {
    pageSize: JOBS_SITEMAP_PAGE_SIZE,
  });
  return sitemapResponse(renderSitemapIndex(publicWebOrigin(request), keys));
}

export function action() {
  return sitemapMethodNotAllowed();
}
