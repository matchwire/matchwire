# Routes of the web app

- `apps/web` ships its whole route manifest in the first document, so no
  fetcher waits for lazy route discovery. Keep route discovery initial, never
  lazy (ADR-0233).
- Every route that has children and a loader runs
  `outerRedirectWins(<its own route id>)` as client middleware
  (`apps/web/app/lib/outer-redirect.ts`), so that a move whose reads split
  across requests still follows the outer route's redirect. A standing test
  walks the route table and fails on such a route without it (ADR-0263).
- `apps/web` reads code ahead once a document has settled
  (`app/lib/route-code-ahead.tsx`): the routes without a page, and every
  route of the role on screen. The router reloads the document when a route's
  code fails to load, so without the read a first use with the line down
  lands on the browser's error page. A new route without a page is in the
  first set by being in the manifest; a role's page outside its layout is
  named in the second (ADR-0261).
