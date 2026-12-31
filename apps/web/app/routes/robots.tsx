import { publicWebOrigin } from "../job-external-publication.server";
import type { Route } from "./+types/robots";

/** Discovery only: crawl permissions remain the existing robots defaults. */
export function loader({ request }: Route.LoaderArgs) {
  return new Response(
    request.method === "HEAD"
      ? null
      : `Sitemap: ${new URL("/sitemap-jobs.xml", publicWebOrigin(request)).href}\n`,
    { headers: { "Content-Type": "text/plain; charset=utf-8" } },
  );
}

export function action() {
  return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
}
