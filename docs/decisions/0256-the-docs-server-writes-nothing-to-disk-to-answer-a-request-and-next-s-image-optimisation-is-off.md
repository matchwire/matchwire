# 0256 — The docs server writes nothing to disk to answer a request, and Next's image optimisation is off

Status: Accepted (2026-11-15)

## Context

The docs host is a public, anonymous, read-only site: built pages, three
read-only route handlers, metadata files and redirects, behind a server of
its own that hands Next whatever it does not answer itself.

Next keeps what it renders or serves in a cache, and by default copies each
entry to disk beside the build, under the path the request asked for. On the
docs host that meant, measured on the production server on a development
machine:

- A path no page exists for — at the root, under the documentation tree,
  under any language — was rendered as its own 404 page and written as
  several files named after it, about a hundred kilobytes a path. Nothing
  bounded it but the disk.
- A built page was copied the same way the first time it was served.
- A name that cannot be a file — one with a NUL byte, one longer than the
  filesystem allows — failed to be written, and Next wrote the failure to
  stderr with the path as the caller spelled it.
- The image optimisation endpoint, which no docs page uses, asked the same
  server for whatever its `url` parameter named, so it reached the same
  cache, and wrote a line to stderr naming the path when that inner request
  failed.

So a request with no login and no key could grow the container's disk
without limit and put a string of the caller's choosing into file names,
file contents and the deployment's log. The server has no access log
(ADR-0254); these lines were a caller's way into the log.
The server that holds the IndexNow key keeps targets carrying it away from
Next for the same reason (ADR-0252), but only for the spellings it searches.

## Decision

The production docs server **writes nothing to disk in order to answer a
request**, and with the cache off disk and image optimisation off, neither
writes a line about the path it was asked for.

- **Next's cache stays in memory.** Next is configured not to flush what it
  renders or serves to disk. The files under the build directory after any
  request are the files the build left there.
- **Image optimisation is declared unused.** The docs app tells Next its
  images are not optimised, so the optimisation endpoint fetches nothing,
  caches nothing and logs nothing, whatever its `url`. An image added to
  the documentation later is served as the file it is.
- **No answer changes.** A page that exists, a redirect, a route handler and
  the 404 for an unknown path keep their status, headers and body (what that
  404 is, is ADR-0258). Only the
  image endpoint answers differently — the 404 page for every request, where
  it optimised a local image, refused a malformed request and failed on a
  missing one — and no docs page asks it.
- **What is held is the outcome, not the setting.** The test asks a real
  production server for unknown paths under every page shape the build's
  route manifest names, for built pages, for names that cannot be a file and
  for the image endpoint, and requires the walked build directory and both
  output streams to be unchanged over those requests. A framework upgrade that renames or drops
  a setting turns that test red.
- **The development server is outside this.** Writing under its own
  directory is what it is for.

A docs page that needs its rendered output kept on disk — one regenerated on
a timer whose result must survive a restart — or that needs optimised
images starts by changing this decision.

## Alternatives considered

- **Stop rendering unknown paths** (close the dynamic parameters of the
  language and documentation segments) — no file is named after a request
  any more, but the 404 changes its `Cache-Control` and body, the first
  serving of each built page is still copied to disk, and a page shape added
  later without the same line reopens the hole. Whether to render unknown
  paths at all is a separate question about memory and the 404's lifetime
  (ADR-0258); it does not decide what is written to disk.
- **Answer unknown shapes in the server in front of Next** — the server
  would need the list of documents and tools as well as the languages, and
  would repeat Next's rewrites and redirects in their order: a second router
  to keep true.
- **Make the cache directory unwritable** (owned by another user, a
  read-only filesystem) — the files stop, and every request then produces
  the failure line, with the path, on stderr. It trades the disk for the log.
- **A cache handler of our own that reads and never writes** — the same
  result through code written against the framework's internal contract,
  where one setting does it.
- **Close the image endpoint with an empty allow-list of local patterns** —
  it answers 400 and fetches nothing, but an image added to the
  documentation later is broken rather than served.
- **Refuse the image endpoint in the server in front** — it works, and Next
  still believes it optimises images, so a later image breaks the same way.
- **Silence the framework's lines** — the lines go and the disk keeps
  growing; a filter on a framework's wording stops matching silently when
  the wording changes (ADR-0254).

## Consequences

- No request, however many and whatever their paths, adds a file to the
  docs container, and an unknown path, a name that cannot be a file and the
  image endpoint do not put the path into the log.
- The lines Next's errors left for a request target that is not a path, and
  for a server-action header on a body-less `POST`, came from neither the
  cache nor the image endpoint and are outside this decision; ADR-0259
  closes them.
- The setting that keeps the cache off disk is one the framework marks
  experimental. Its name may change; the outcome test, not the spelling, is
  what holds the decision.
- Whether an unknown path is rendered, what its 404 carries and what that
  404 tells a cache are not decided here (ADR-0258). The key-carrying
  targets are kept from Next whatever it does with a path (ADR-0252).
- Nothing kept in the cache survives a restart: a restarted server serves
  built pages from the build again.
- The server still has no rate or connection limit.
