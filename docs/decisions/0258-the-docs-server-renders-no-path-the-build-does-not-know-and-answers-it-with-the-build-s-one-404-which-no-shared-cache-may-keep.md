# 0258 — The docs server renders no path the build does not know and answers it with the build's one 404, which no shared cache may keep

Status: Accepted (2026-11-15)

## Context

The docs host is a public, anonymous, read-only site whose pages are all
made by the build: every language, every document and every MCP tool page is
listed when the site is built, and nothing a reader can ask for is made
later.

Next nevertheless treats a route segment that takes a parameter as open: a
value the build did not list is rendered when it is asked for. On the docs
host every such render could only end in "not found", and it still had a
cost and a shape of its own, measured on the production server on a
development machine:

- A path that matched a page shape — at the root, under the documentation
  tree, under any language — was rendered as its own 404 on the first
  request, kept in the server's cache, and answered again from there.
- That 404 said `s-maxage=31536000`: any shared cache in front of the host
  was told it may keep "not found" for a year, so a page published later at
  that path could stay missing for those behind it.
- The body carried the path as the caller spelled it, and differed from one
  path to the next.
- A path that matched no page shape got something else: the single 404 the
  build made, with a `Cache-Control` that refuses storage and a body that
  names nothing.

So which 404 a caller got depended on the shape of a path that does not
exist, and a request with no login and no key made the server render, and
hold, a page per name of the caller's choosing.

## Decision

The production docs server **renders no path the build does not know**. A
path with no built page is answered with the one 404 the build made,
whatever shape the path has.

- **Parameters are closed where the list is made.** The language segment,
  which every page sits under, declares that only the values the build
  listed exist; the pages that list their own values declare the same. A
  value outside the list is not rendered, in any parameter of any page.
- **One answer for every unknown path.** Its status is 404, its body is the
  build's page byte for byte and does not carry the path, and it is the same
  for the same name asked twice and for another name. The header over
  which Next answered such a path with a 200 is not handed to Next
  (ADR-0259), and under each of the other request headers Next gives a
  meaning of its own that a test sweeps, alone and in the sets Next's
  router sends, the path ends at a 404 wherever it ends. One way of asking
  changes the status, takes the body away and changes nothing else: under a condition for reading that
  matches the validator of the build's 404 — `If-None-Match` with `*` or
  with that page's `ETag`, with neither `If-Modified-Since` nor a request's
  `Cache-Control: no-cache` beside it — Next answers 304, with no body,
  nothing of the path, and the 404's own `Cache-Control`. It reaches only a
  caller that states the condition itself: the 404 refuses storage, so a
  browser or a cache that honours that holds no validator for it, and a
  page that appears at the path later has another. Next compares the validator without looking at
  the status it settled on, and the server does not turn the answer back
  (ADR-0259); the test holds the 304 as it is, and it comes out when Next
  stops. Where Next sends a request
  on first — the default language's prefix, a trailing slash — the answer
  is the one the reader ends at. A request for a page's data is sent on
  too, once, to the same path under a query Next computes, and ends there
  at a 404 that names no path, that no shared cache keeps, and that is not
  this page.
- **A path has one page route.** Under the app directory no path is matched
  by two page routes: the MCP tool pages are written out by the route that
  serves the documents, not by a route of their own beside it. When the
  route a path matches first answers that the value is not one it listed,
  Next hands the same request to the next route that matches. By then the
  first pass has taken the router's headers off the request, so for a
  request for a page's data the second pass computes another query than the
  first and sends the request on again, and the two never agree: measured,
  with the router's state or the address the reader was on beside it, such
  a request was sent on without end — in the release in use and in the
  newest when this was decided. With one route, what follows "not listed"
  is the build's 404. The sweep of request headers holds that a request for
  a page's data is sent on at most once under every page shape the walk
  finds, so a second route added over a path another already matches turns
  it red.
- **No shared cache is offered the 404.** The answer keeps the
  `Cache-Control` Next gives the build's 404, which refuses storage. The
  server does not rewrite it, to a shorter shared lifetime or otherwise.
- **Nothing that exists changes.** A built page, a language's home, the
  metadata files and the route handlers keep their status and headers; a
  route handler answers for its own unknown values as it did, and its 404,
  which has no validator, is 404 under any condition. What a condition for
  reading does to a page is written in ADR-0259.
- **What is held is the answer, not the setting.** A test walks the app
  directory for every route shape that passes through a parameter, checks
  that walk against the build's route manifest, and asks a real production
  server for an unknown value in every parameter of every page shape: each
  answer must be the build's 404, byte for byte, with no shared lifetime.
  A page shape added later that renders unknown values turns the test red
  under its own name; so does a framework upgrade that changes what the
  setting does.
- **A target Next is not handed is outside this.** A path whose percent
  escapes do not read is no path the build could know, and a path that
  names an output of the build only once its escapes are decoded is one
  Next's router does not answer as an unknown path. Nor is a path that
  asks for one of the outputs Next added itself — the "not found" and
  failure pages, under the names the build gave them (`/_not-found`,
  `/404`): Next serves those as pages, one of them with a 500 and all of
  them with a year's shared lifetime, where this decision offers the 404
  to no shared cache. The server refuses all three with 400 before Next
  (ADR-0259), not with this 404.
- **The development server is outside this.**

A docs page whose values are not all known at build time — one made on
demand from a source that grows — starts by changing this decision, and
with it what its 404 tells a cache.

## Alternatives considered

- **Answer unknown paths in the server in front of Next** — the server
  would need the list of languages, documents and tools, and would repeat
  Next's rewrites and redirects in their order: a second router to keep
  true, where the framework already knows the list. The names of the
  build's outputs the server does read (ADR-0259) are not that list: with
  them it decides only that a path is not handed to Next, never what
  answers one.
- **Rewrite only the 404's `Cache-Control` in the server in front** — the
  header is corrected and the render, the per-path body and the held page
  all remain.
- **Give the 404 a short shared lifetime** — a cache in front could then
  absorb a flood of unknown paths. It means overriding the framework's
  header from the server, for a cache this host does not have; the question
  belongs to the decision that puts a cache in front.
- **Close only the language segment, or only the documentation page** —
  closing the language segment alone was measured to close every page under
  it, and the page's own declaration alone leaves the language's root open.
  Both are stated so that neither depends on the other staying.
- **Give the tool pages a route of their own and switch off Next's check
  of a data request's query** — the request is then not sent on at all,
  for any page. The check is what keeps a page's data from being stored as the page
  by a cache in front that does not read `Vary`, and built pages carry a
  year's shared lifetime.
- **Give the tool pages a route of their own with an open parameter** —
  measured to change nothing while the language segment above it is closed,
  and opening that is the render per unknown path this decision ends.
- **Turn Next's in-memory cache off** — measured: the per-path render and
  the year-long lifetime stay, and the server's memory under a flood moves
  the same way.
- **Hold the memory in a test** — resident memory moves with the machine
  and the collector's timing; under one flood the same server's reading rose
  and fell by a couple of hundred megabytes. The answer is what can be held.

## Consequences

- An unknown path costs the server the serving of one prebuilt page: on a
  development machine, a flood of unknown documentation paths was answered
  in about a third of the time per request, and the server holds no page
  per name.
- The server's resident memory still climbs under a flood of unknown paths,
  to a plateau some hundreds of megabytes above its idle size with no heap
  limit, and stays near idle with a small one. The same climb shows for
  paths that never were rendered, so it is the framework's per-request
  garbage, not rendering; this decision does not remove it, and the server
  still has no rate or connection limit.
- A reader's browser shows the same 404 either way. The HTML the server
  sends for it carries the 404 text itself, where a rendered one is an
  empty shell a script fills in; it is `noindex` either way.
- The 404 is not kept by the browser either, so a reader who reloads a
  missing path asks the server again.
- A single prebuilt document explains the error in all four languages and
  links to each home. A reader can recover with JavaScript disabled, and
  no part of the response depends on the requested path.
- Built pages carry, in the data Next embeds for its router, the fact that
  their parameters are closed; what they show does not change.
- Targets that carry the IndexNow key are still kept from Next (ADR-0252):
  that guard does not rest on what Next does with a path.
