import type { PublicJobIndexPage } from "@matchwire/db";
import { pageCountOf, readClampedPage } from "./lib/page-param";
import { type PublicJobIndexItem, publicJobIndexItem, publicJobsIndexPath } from "./public-jobs";

/**
 * The anonymous job index's server half: the page size the route
 * hands to the db's page read, the absolute self canonical (it joins the
 * public web origin, which is why this module is server-only) and the
 * loader's body — pure over the page and the origin so a test pins it by
 * identity. The client-safe path and card projection live in
 * `public-jobs.ts`.
 */

/** Cards per page: a person's scroll, not a crawler's ceiling (the mock shows ten; the product states twenty). */
export const PUBLIC_JOBS_INDEX_PAGE_SIZE = 20;

/**
 * The page `raw` names, after the clamp, read through `read`. The set can
 * shrink between the clamp's two reads (a page past the end is only known
 * once the total is): a page left empty while jobs remain is read once more
 * at the last page of the total that read stated — once, never a loop: a set
 * that crosses a page boundary again under that third read shows what it
 * returned.
 */
export async function readPublicJobsIndexPage(
  raw: string | null,
  read: (offset: number) => Promise<PublicJobIndexPage>,
): Promise<{ result: PublicJobIndexPage; page: number }> {
  const clamped = await readClampedPage(raw, PUBLIC_JOBS_INDEX_PAGE_SIZE, read);
  if (clamped.result.items.length > 0 || clamped.result.total === 0) return clamped;
  const page = pageCountOf(clamped.result.total, PUBLIC_JOBS_INDEX_PAGE_SIZE);
  return { result: await read((page - 1) * PUBLIC_JOBS_INDEX_PAGE_SIZE), page };
}

/** The page's absolute self canonical — every page its own, by its number after the clamp. */
export function publicJobsIndexUrl(origin: string, page: number): string {
  return new URL(publicJobsIndexPath(page), origin).href;
}

export interface PublicJobsIndexBody {
  items: PublicJobIndexItem[];
  /** The 1-based page shown — the requested page after the clamp. */
  page: number;
  /** The number of listed jobs the pages divide. */
  total: number;
  pageSize: number;
  /** This page's absolute self canonical. */
  canonicalUrl: string;
  head: {
    title: string;
    description: string;
  };
}

/** The loader's body — pure over the page read, the clamped page number, the origin and the localized head. */
export function publicJobsIndexPage(
  read: PublicJobIndexPage,
  input: { page: number; origin: string; head: PublicJobsIndexBody["head"] },
): PublicJobsIndexBody {
  return {
    items: read.items.map(publicJobIndexItem),
    page: input.page,
    total: read.total,
    pageSize: PUBLIC_JOBS_INDEX_PAGE_SIZE,
    canonicalUrl: publicJobsIndexUrl(input.origin, input.page),
    head: input.head,
  };
}
