/** Only these documents/resources delegate indexing to their publication contract. */
export function isPublicIndexingPath(pathname: string): boolean {
  return (
    /^\/public\/jobs(?:\/[^/.]+)?\/?$/.test(pathname) ||
    pathname === "/sitemap-jobs.xml" ||
    /^\/sitemap-jobs\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.xml$/.test(
      pathname,
    )
  );
}
