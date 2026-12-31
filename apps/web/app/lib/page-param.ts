/**
 * The `?page=N` reading rule every numbered pager of the person's faces
 * shares: a page that is not a number, or is below 1, is the first page; a
 * page past the end is the last page (an old bookmark lands on what is
 * still there instead of a 400 or an empty list).
 */
export function clampPage(raw: string | null, pageCount: number): number {
  const parsed = Number.parseInt(raw ?? "1", 10);
  if (Number.isNaN(parsed)) return 1;
  return Math.min(Math.max(parsed, 1), Math.max(pageCount, 1));
}

/**
 * The page count a total implies: at least 1 (an empty list is still page 1),
 * optionally capped for the faces whose read overfetches page × size rows.
 */
export function pageCountOf(total: number, pageSize: number, cap?: number): number {
  const count = Math.max(1, Math.ceil(total / pageSize));
  return cap === undefined ? count : Math.min(count, cap);
}

/**
 * Read a numbered pager's page from an offset read: `raw` is the URL's
 * `?page=N` value, `read` the list read at an offset. A page past the end
 * is only known once the total is — so that case (an old bookmark, or a page
 * emptied by a removal) reads a second time at the last page's offset.
 */
export async function readClampedPage<T extends { total: number }>(
  raw: string | null,
  pageSize: number,
  read: (offset: number) => Promise<T>,
): Promise<{ result: T; page: number }> {
  const wanted = clampPage(raw, Number.MAX_SAFE_INTEGER);
  // Any offset past the end reads the same empty page, so a page number too
  // large to multiply exactly is held inside the safe integers.
  const offset = Math.min((wanted - 1) * pageSize, Number.MAX_SAFE_INTEGER - pageSize);
  const result = await read(offset);
  const page = Math.min(wanted, pageCountOf(result.total, pageSize));
  if (page === wanted) return { result, page };
  return { result: await read((page - 1) * pageSize), page };
}
