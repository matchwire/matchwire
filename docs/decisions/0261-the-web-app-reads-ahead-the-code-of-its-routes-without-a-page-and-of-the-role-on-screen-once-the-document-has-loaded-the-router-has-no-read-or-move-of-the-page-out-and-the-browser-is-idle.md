# 0261 — The web app reads ahead the code of its routes without a page and of the role on screen, once the document has loaded, the router has no read or move of the page out, and the browser is idle

Status: Accepted (2026-11-19), revised 2026-11-20 — the set widens from the routes without a page to every route of the role on screen, read the first time a document shows that role and not at all for a browser that asks to save data

## Context

`apps/web` runs React Router in framework mode with the whole route table
shipped in the first document (ADR-0233). Route **code** stays lazy: a route
that was not part of the first document has its module fetched on first use —
by a navigation, by a `useFetcher().load`, or by a submission to its action —
and the router loads every lazy property of that route on that first use, so
even a read-only wire needs its module file.

When that fetch fails the framework does not throw. `loadRouteModule` logs,
calls `window.location.reload()` and returns a promise that never settles.
Its reason is a deploy that removed the old files. With the line down the
reload fails too, and the tab shows the browser's own error page: no app
frame, no "the page could not be loaded" face with its reload hand (design
ledger D-201), no send-failed banner (D-248), and whatever was typed is gone.

On a production build with a cold browser cache and the line cut before the
action, every first use measured ended there: typing in a typeahead, opening
the job switcher, opening settings, navigating to a page not yet opened. The
framework offers the application no way in: no setting stops the reload,
`HydratedRouter`'s `onError` never sees it (nothing is thrown), and client
instrumentation only observes. The framework's own prefetch
(`<Link prefetch>`, `PrefetchPageLinks`) also fetches loader data and calls
`loadRouteModule` itself, so a failed prefetch reloads the document as well.

A file the browser has fetched once is served from its cache without the
network (assets are immutable for a year), so the exposure is exactly the
code this browser has never read.

The routes fall into two groups. A route **without a page** — a resource
route a part of a page reads or sends to: the typeaheads, the job switcher,
the settings wires, the calendar reads — has almost no client code: most are
an empty module, and the whole group with its split client actions and
imports is a few kilobytes. A route **with a page** carries the page: reading
every page ahead would add most of a page's own weight again.

The pages matter where a person loses something. Navigating to a page not yet
opened only swaps the app's load-failed face for the browser's. A **send** to
another page's action loses what was typed: the staff home's reply posts to
the staff decisions page, so a reply written on the home and sent with the
line down took the home and the reply with it, where D-248 says the face and
the input stay and the person is told.

Signed-in use happens inside one of two **roles** — company staff or
candidate. Each has a layout route that wraps its pages, and a few pages that
draw the same frame themselves outside that layout: the decisions pages of
both roles and the candidate home. A person in one role does not reach the
other role's pages, the sign-in screens or the public pages by the parts of
the page in front of them.

Measured on a production build (2026-11-20, before compression / brotli):
the routes without a page are 3.7 KB / 3.0 KB in 80 files. Every route of the
role on screen, minus what the open page already holds, is 475–743 KB /
143–216 KB in 164–213 files for staff and 330–594 KB / 99–155 KB in 145–194
files for a candidate — between a quarter and two thirds of the open page's
own code again. Every route of the app is 827–1,082 KB / 249–322 KB.

**That weight is downloaded per release, not once.** A file's name carries a hash
of its content and of the names it imports, so one changed shared chunk
renames every file that imports it. Across three consecutive releases whose
application source differed by 7, 17 and 13 files, 72–93% of the role's set
had new names each time: 158–180 KB (brotli) re-read on the staff
organization settings page, 74–84 KB on the candidate home. The app released
twelve times in the 41 hours those releases fall in. The open page's own code
is re-fetched for the same reason; the read-ahead adds the pages the person
did not open.

**When the read starts matters as much as what it reads.** A document opened
on a URL that carries the decisions panel (`?panel=`, the staff panel's only
entrance) sends the panel's first read from an effect of the commit that
hydrates the page, and that read also loads the detail route's code. Read
ahead at the first idle turn after `load`, the first file left within about
30 ms of the panel's read (median 2 ms), and before its content, in all 50
opens, to the same server process. On a
production build in Chromium, with the browser cache on and a fresh context
per open (2026-12-04, load average 38–110), the time from the panel's read to
its content was 117 / 407 / 955 ms (median / 90th percentile / max) with no
read-ahead, 241 / 691 / 1,476 ms reading the routes without a page only, and
219 / 744 / 1,476 ms reading the role's set too; the progress face showed in
19, 33 and 28 of 50 opens. The deployed app answers over HTTP/2 through the
host's edge with no CDN in front, and the code files and the reads come from
the same process there too.

## Decision

**Once a document has finished loading, the router has none of the page's
own reads or moves out, and the browser is idle, the app fetches, at low
priority, the code files the document does not already hold of (a) every
route without a page, and (b) every route of the role on screen.** One
resident in the root layout does it; pure functions decide the sets from the
manifest and the routes on screen.

- **"None of the page's own reads or moves out" is read off the router**:
  its navigation and its revalidation are idle and no fetcher is loading or
  submitting. The resident waits for that through the router's subscription,
  then asks for the browser's idle turn, and reads the router again when the
  turn comes: a read a part started after the turn was asked for — the
  decisions panel's first read is sent from an effect of the commit that
  hydrates the page — holds the read-ahead until it is back, and the wait
  starts over. The router's state is read at the moment of asking, never off
  a render, which can still say idle in the commit that started the read. No
  part declares anything, and there is no upper bound on the wait (below).

- **The read is a plain `fetch` into the HTTP cache, never
  `<link rel="modulepreload">`.** The assets are immutable, so the router's
  later `import()` of the same URL is answered from the cache with the line
  down. A preload that fails stays in the document's module map as a failure:
  the `import()` that follows rejects without a request — even with the line
  back — and the router reloads the document. A read-ahead must not be able to
  turn a working first use into a reload.
- **Set (a) is the manifest's routes whose `hasDefaultExport` is `false`** —
  their module, its imports, and the split `clientAction` / `clientLoader` /
  `clientMiddleware` modules. It is read on every document, once. No part and
  no page declares anything: a new route without a page is in the set by being
  in the manifest.
- **Set (b) is a role's layout route, every route under it, and the role's
  pages outside the layout, which are named.** The layout alone is not the
  role: the page the staff home sends to sits outside it. A route under the
  layout is in the set by being in the manifest; a page at the root of the
  core route table is sorted by name into one role or outside both, and a test
  that walks that table fails on a page sorted nowhere. A page an edition
  module joins at the root, without a shell, is outside both roles.
- **The role on screen is the role whose layout or named page is shown.** `/`
  draws the entrance for a visitor and the home for a candidate; it counts for
  the candidate role only while its loader says it draws the home. Outside
  both roles — the sign-in screens, the public pages, the entrance — only
  set (a) is read.
- **Set (b) is read once per document and per role, the first time the
  document shows a page of that role.** Signing in moves from a screen outside
  both roles into one without a new document, so a read decided only when the
  document settles would never happen on the commonest way in. A later page of
  the same role adds nothing; the other role, shown in the same document, is
  read once as well.
- **Set (a) is asked for before set (b).** It is the small one and guards the
  parts of the page already open.
- **A browser that asks to save data (`navigator.connection.saveData`) reads
  set (a) only.** The preference is the person's own statement, and set (b)
  is downloaded again after almost every release. Such a person keeps the earlier
  behaviour: a page of the role never opened in that browser, reached or sent
  to with the line down, reloads the document. The estimated speed of the
  line (`effectiveType`, `downlink`) is not consulted: it is the browser's
  guess, the read is idle-time and low-priority, and the people on a bad line
  are the people the read is for. A browser without `navigator.connection`
  reads both sets.
- **A manifest without the page mark reads nothing ahead**, of either set.
  The build writes `hasDefaultExport` for every route but the router's types
  do not carry it; if it ever disappears the reader goes quiet instead of
  widening itself, and the e2e pin below goes red.
- **A failed read is no event**: no retry, no report, no reload, nothing left
  behind. The router fetches the file itself when it is needed, as before.
- **Nothing is rendered.** The server's HTML and hydration are unchanged; the
  requests leave from an effect. The dev server compiles a module per
  request, so only a production build reads ahead.
- **Each set has a ceiling in a test**, before compression: 16 KB for a
  document outside both roles, 900 KB for a staff page and 660 KB for a
  candidate page, each about a quarter above the set measured on the page the
  test opens. A set that grows by another step turns the pin red before the
  delivery grows unnoticed.

With the code held, a first use while the line is down lands where a later
use lands: a part's failed read by the landing rule for reads, a move to a
page of the same role on the app's own load-failed face with its reload hand
(D-201), a cut-off send in the D-248 banner or toast with the face and the
input kept.

**Not read ahead**: the other role's pages, the sign-in and sign-out screens
and the public pages. A move to one of them with the line down still reloads
the document.

## Alternatives considered

- **Read every route's code ahead** — one rule and no residue, at 249–322 KB
  (brotli) after almost every release. What it adds over the role on screen
  is the other role's pages and the public ones, which the person in front of
  the page does not reach from it.
- **Only the routes under the role's layout** — no named list. It leaves out
  the decisions pages and the candidate home, so the send that motivated the
  widening — the staff home's reply — would still reload the document.
- **Only the routes without a page** — the first form of this decision. Parts
  of a page were covered; navigations and sends to another page were not.
- **No data-saver branch** — one path, and right while the set was a few
  kilobytes fetched once per browser. The role's set is two orders larger and
  returns with each release.
- **Under data saving, read only the pages that take sends** — would keep the
  reply. Writes go to many routes, not one, and the set's rule would have
  three tiers.
- **Skip on a slow line too** — see the decision: an estimate, not a
  statement, and the wrong people to leave uncovered.
- **Patch the framework to throw instead of reloading** — no extra delivery,
  and reads and navigations would reach the app's error face. A submission is
  not saved by it (the target's `clientAction` itself cannot load, so the face
  is replaced and the input lost), every framework release needs the patch
  re-rolled, and a failed import would no longer trigger a reload.
- **Each part declares the route it reads** — `useFetcher` is used across the app's parts;
  a forgotten declaration is a silent hole and no walk can follow targets
  built from variables.
- **Read through `fetch()` outside the router** — rejected in ADR-0233 for the
  same class.
- **The framework's prefetch** — fetches data as well, and a failed prefetch
  reloads the document.
- **`<link rel="modulepreload">`** — the framework's own shape for code, and
  it fills the module map as well as the cache; rejected for what a failed one
  leaves behind (above).
- **Read ahead at the first idle turn after the document's `load`** — no
  watch on the router. It ignores the page's own first reads, which a page
  sends from its effects after hydration, so the read-ahead and the
  decisions panel's first read go out together (Context).
- **Delay the read by a fixed time** — one line. Whatever the delay, a slow
  line keeps the page's first reads out longer than it, and on a fast line it
  only lengthens the uncovered window. What to wait for is the page's reads,
  not a time.
- **Let the page or the panel declare its first read** — exact about what is
  waited for. A part that forgets to declare is a silent hole with no walk to
  find it, the reason declarations are refused above; the router's state
  holds every read without one.
- **Read in batches and stop the rest when the page starts a read** — would
  also keep a panel opened by a link after the read-ahead began from sharing
  the server with it. It stretches the time until the read-ahead is done,
  which is the window a dropped line is not covered in, and that overlap was
  not measured.
- **Serve the local build over HTTP/2, or the code from another process** —
  less contention for connections or for the process, but a change to how the
  app is delivered, and the read-ahead and the page's first read would still
  leave at the same moment.
- **Wait for upstream** (remix-run/react-router#15567) — the change proposed
  there redirects the reload and does not help a line that is down.

## Consequences

- The routes without a page cost one small request per file, once per browser
  while those files keep their names — an empty module's name does not change
  between builds.
- **The role's set is re-read after almost every release**: about 100–220 KB
  compressed in 150–210 requests on the first document a browser opens in a
  role after a release that renamed a shared chunk — which a small fix does.
  With several releases a day, a person who opens the app after each one
  downloads it each time. Cutting shared chunks so that fewer names change per release
  would lower this and is not part of this decision.
- A line that drops before the read-ahead has finished is not covered. With
  the role's set that window is seconds after the document loads, and after a
  release it is open again until the first document's read completes. It
  starts once the page's own first reads are back, so it moves later by as
  long as they take; a read that never comes back — a line or a server that
  has stopped, or a fetcher the router leaves loading after aborting its read
  without running it again — keeps the read-ahead from starting at all, and
  no upper bound on that wait is set. The page's timed re-reads (the import poll, the match
  cards' poll) leave idle gaps between their passes, and the read-ahead starts
  in one.
- A document opened with the decisions panel on its URL reads ahead after
  the panel's content is shown: in 50 of 50 opens measured the same way as in
  Context, the first file left 239–1,363 ms after the content, and the time to
  the content was 295 / 569 / 883 ms against 286 / 590 / 1,144 ms with no
  read-ahead, opens of the two taken in turn (two-sided Mann–Whitney U,
  p = 0.26; load average 41–53).
- With the line up, a first move to a page of the same role no longer waits
  for its code.
- Each read is a `fetch`, which the browser's error reporting would record
  like any other — a breadcrumb per file, and a span where a page load is
  being traced. The reporting setup keeps the app's reads of its own build
  files out of that record (ADR-0020); this reader knows nothing of it.
- If a release removes a route module and the browser tries to import it,
  the failed import can still trigger a reload. A page that already has
  the code can read fresh data without importing anything. ADR-0233
  explains how to keep those responses compatible.
- Reading code ahead does not change how the app handles a failed data
  request. For example, if a panel fails to load over the network, the
  page can stay open (design ledger D-295).
- `apps/web-e2e/tests/offline-unloaded-code.spec.ts` pins the rule on the
  production lane: the manifest marks a resource route `false` and a page
  `true`; a document outside both roles reads no page's module; a document in
  a role reads every route of that role and no page of the other role or
  outside both, under its ceiling; a browser that asks to save data reads the
  routes without a page only. With the line cut (`context.setOffline`, which
  also stops code files — a `.data` abort does not) the first use of four
  parts, a move to a page of the same role not opened before, and the staff
  home's reply all stay in the same document, the reply with its text kept
  and sent once the line is back. A read-ahead that was dropped leaves the
  part's first use working once the line is back.
