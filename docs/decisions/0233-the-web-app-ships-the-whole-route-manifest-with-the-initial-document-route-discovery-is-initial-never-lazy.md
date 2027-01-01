# 0233 — The web app ships the whole route manifest with the initial document — route discovery is initial, never lazy

Status: Accepted (2026-09-13)

## Context

When we chose initial discovery, `apps/web` ran React Router 8.3.0 in
framework mode with SSR (ADR-0001, ADR-0063). The framework's default
`routeDiscovery` is `lazy` ("fog of war"):
a document carries only the manifest entries of the routes matching its URL,
inlined as `window.__reactRouterManifest`, and every navigation or
`useFetcher().load` to a route outside that set first asks
`/__manifest?paths=…` and patches the answer into the client route tree.

The route tree ends in a catch-all (`route("*", "routes/not-found.tsx")`)
whose loader answers `data(null, { status: 404 })`, so an unknown path renders
the 404 page instead of throwing into `handleError`.

The two combine into a window. The brief editor reads
`/api/occupation-suggestions` through `useFetcher().load` 300 ms after it
mounts. The resource route is not in the partial manifest, so the load enters
discovery. An earlier discovery in the same document had asked for an ancestor
path that matches nothing but the catch-all (`/candidates`, the ancestor of the
fit-count read), so the catch-all is already patched into the client tree.
When an action completes during the discovery round trip, the router's
revalidation walks the pending fetcher, re-matches its path against the tree
as it stands — the catch-all now matches — and reads it as
`_routes=routes/not-found`; the 404 becomes a fetcher error and the nearest
ErrorBoundary replaces the whole page. The mid-discovery guard in
`getMatchesToLoad` covers only "no match at all"; a catch-all match walks past
it. Measured: one CI run of the conditions section, 3 of 4 local prod-bundle
runs of the publish walk, and — with the occupation manifest response held for
400 ms — 5 of 5 local runs of a save issued the moment the read goes on the
wire.

Upstream knows the mechanism: remix-run/react-router#15326, fixed by #15395
(merged 2026-09-10) for 8.4.0, which was unpublished on 2026-09-13; the
published 8.3.1 walks the same code.

The exposure is a class, not an instance: `apps/web/app` holds 13
`fetcher.load` call sites plus the brief editor's two `useRef`-carried loads,
and `TermCombobox` reads five resource routes the same way (`/api/occupations`,
`/api/skills`, `/api/companies`, `/api/certifications`, `/api/organizations`).
The candidate's `/conditions` typeahead measured the same discovery
(`__manifest?paths=/api,/api/occupations`) before this decision and none
after.

## Decision

**`apps/web/react-router.config.ts` sets `routeDiscovery: { mode: "initial" }`.**
The whole manifest ships with every document as one hashed, immutable asset —
in the framework's `<Scripts>` source, a `<link rel="modulepreload">` for
`/assets/manifest-<hash>.js` plus an `import` of it in the module script (the
element is gone from the DOM once hydrated, so a post-hydration query shows
none) — with no inline partial manifest, no `/__manifest` endpoint and no
`patchRoutesOnNavigation`. Route modules stay
lazy; only the route table is whole from the first byte. A fetcher reading a
resource route therefore never waits on discovery, and a revalidation can
never match it to the catch-all.

Two grounds, either sufficient on its own:

1. The React Router 8.3.x misfire above, which no per-call-site change closes
   for the class.
2. Size. The manifest holds 135 route entries at 113,342 B raw, 8,780 B gzip,
   7,356 B brotli (production build, 2026-09-13). As a hashed asset it is
   fetched once per deploy and read from cache afterwards. Lazy mode instead
   costs a `__manifest` round trip on each first discovery and inlines a
   pretty-printed partial manifest into every document. At this scale the
   whole manifest is the lighter delivery.

The decision survives React Router 8.4.0: ground 1 goes away, ground 2 does
not. Returning to lazy discovery is a new decision, taken when the manifest's
weight matters against the document, and it rewrites this record and the e2e
pin below in the same commit.

The e2e precondition helper that waited for the first occupation read before
the first action (`occupationSuggestionsRead`) is retired with its call sites:
kept, it would hide exactly the regression the pin guards.

### When a page stays open across a release

**The app keeps reading data without comparing release identifiers.** A
change of release alone causes no reload or prompt. The manifest identifies
assets. It cannot tell us whether the code in a tab can use a response.

For example, when staff have matches on Home, the page can refresh
every 15 seconds if the tab is visible and the router's revalidator is idle.
A write can also trigger a fresh read, subject to the route's
`shouldRevalidate` rules. Neither read needs to import code that the page
already has. The existing code renders the data that the server returns.

The fallback in `keepThroughTimedReread` can keep the previous data when a
timed read fails in transit. It passes a successful response through without
checking its shape. Redirects and refusals of access still take effect.
A failed read after a write tells us nothing about whether the write
succeeded. Do not repeat the write on that basis. It could apply twice.

We stage changes so that people can keep working through a release.
Compare the previous page with the proposed response and the new page
with the previous response.

- Suppose Home reads `top[kind].totalCount` for each group of decisions.
  Removing a group immediately makes that expression throw in an older
  tab. First ship a page that can do without the group. Keep sending the
  group in the response for older pages. If the group is empty, return
  `{ totalCount: 0, entries: [] }`. Remove the group in a later release.
- When adding a field, let the new page handle its absence while older
  servers can still answer.

Compatibility never justifies returning data the person may no longer see.

## Alternatives considered

- Reload on every release mismatch. Even a compatible update could cost
  someone an edit. A cached document or servers running different releases
  could repeat the mismatch.
- Ask the person to reload when ready. This would give them time to finish
  editing, but the app would need to withhold incompatible data before
  rendering, preserve edits and account for writes still in flight.
  Freezing the page could hide a loss of access.
- Restore lazy discovery to check manifest versions. That would bring back
  discovery requests and still miss reads of routes the page already knows.
- Read the occupation suggestions with `fetch()` outside the router — closes
  one instance; the 13 other call sites and the five typeahead routes keep the
  window.
- Stop the fetcher's revalidation when the brief's action completes — not
  implementable: the mid-initial-load branch of `getMatchesToLoad` never
  consults `shouldRevalidate`, and the target it would consult is the
  not-found module.
- Bump to react-router 8.4.0 — unpublished at decision time; when it ships,
  Renovate's ordinary bump takes it, and ground 2 stands regardless.
- `pnpm patch` #15395 onto 8.3.0 — the change spans the development and
  production bundles of `dist/`, the repository has no `patchedDependencies`
  precedent, and the maintenance surface is wider than one config line.
- Drop the catch-all — loses the 404 page: unknown paths would throw into
  `handleError`.

## Consequences

- Adding a route changes the manifest hash: returning visitors fetch it once
  more per deploy, as they already do for the entry chunk.
- `/__manifest` answers 404. Nothing in the repository waits on it
  (`grep` over apps, packages, scripts and workflows: 0 hits, 2026-09-13).
- Eager discovery from `<a data-discover>` no longer exists; link prefetching
  of route modules is unchanged.
- Initial discovery skips the version check on `/__manifest` (a 204 with
  `X-Remix-Reload-Document` on a mismatch). If the browser fails to import
  a route module, `loadRouteModule` can reload the document (ADR-0261).
- No number of releases guarantees that every older tab has closed. Even
  a staged removal can break a page that still expects the old response.
  The person may see an error page, lose unsaved input and need to reload
  manually. Revisit release detection if a necessary change cannot be
  staged safely or if this failure recurs despite staging.
- `apps/web-e2e/tests/job-lifecycle.spec.ts` pins the rule ("saving immediately after mount
  "): every `__manifest` request is counted, the occupation one is
  answered 400 ms late, and a save issued the moment the read goes on the wire
  must show its toast with no error heading and a count of 0. The count is
  red on any lazy tree regardless of timing; the toast is the experience.
