import {
  type GoogleJobPosting,
  MARKDOWN_STRONG_PATTERN,
  parseMarkdownBlocks,
  type PublicJobPublication,
  toGoogleJobPosting,
} from "@matchwire/schema";
import { withReturnTo } from "./components/auth/entrance";
import { publicJobUrl } from "./job-external-publication.server";

/**
 * The public job page's loader body, pure over the model and the
 * public origin so a test pins it by identity. Server-only because the
 * canonical joins the public web origin (`job-external-publication.server`),
 * and the route module keeps it out of its client exports.
 */

/** The `og:description` / `description` ceiling, in code points. */
const SUMMARY_MAX_LENGTH = 160;

/** The body's first block as plain text, emphasis marks removed, cut at the ceiling. */
export function publicJobSummary(description: string): string {
  const [first] = parseMarkdownBlocks(description);
  const text =
    first === undefined ? "" : first.kind === "list" ? first.items.join(" ") : first.text;
  const plain = text.replace(MARKDOWN_STRONG_PATTERN, "$1").trim();
  const points = Array.from(plain);
  return points.length > SUMMARY_MAX_LENGTH
    ? `${points.slice(0, SUMMARY_MAX_LENGTH - 1).join("")}…`
    : plain;
}

export interface PublicJobPageBody {
  model: PublicJobPublication;
  /** The page's absolute canonical URL — the string the staff section shows and the MCP read returns. */
  canonicalUrl: string;
  /** `/signin?returnTo=/search/<jobId>` from the verified id — never from the request. */
  ctaHref: string;
  head: {
    title: string;
    description: string;
    jsonLd: GoogleJobPosting | null;
  };
}

/** The loader's body — pure over the model and the public origin, so a test pins it by identity. */
export function publicJobPage(
  model: PublicJobPublication,
  page: { origin: string },
): PublicJobPageBody {
  const canonicalUrl = publicJobUrl(page.origin, model.jobId);
  return {
    model,
    canonicalUrl,
    ctaHref: withReturnTo("/signin", `/search/${model.jobId}`),
    head: {
      title: `${model.view.title} — ${model.view.hiringOrganization.name} — matchwire`,
      description: publicJobSummary(model.view.description),
      jsonLd: toGoogleJobPosting(model, { url: canonicalUrl }),
    },
  };
}
