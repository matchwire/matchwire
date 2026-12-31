# 0259 — The docs server hands Next only a path asked with GET or HEAD, without the request headers it lists because Next answers them with a failure or a stand-in body, and writes the kind and place of what Next throws, never its words

Status: Accepted (2026-11-15)

## Context

The docs host is a public, anonymous, read-only site: built pages, three
read-only route handlers, metadata files and redirects, behind a server of
its own that answers the health check and the IndexNow key file and hands
Next the rest. The server has no access log, refuses any stated body
(ADR-0254) and writes nothing to disk or to its streams for a path it is
asked (ADR-0256, ADR-0258).

Requests that are not "a path, asked for reading" still reached Next, and
for some of them a line was written to stderr. Measured on the production
server on a development machine:

- **A target that is not a path.** HTTP lets a request line carry an
  absolute URL or an asterisk. For an absolute URL that does not parse, and
  for an asterisk, Next threw, caught the error in its own request handler
  and printed it there, and the error carried the target whole. The server's
  own print never saw it. An absolute URL that did parse wrote
  nothing and was answered with a redirect to itself — to whatever host the
  caller had named.
- **A body-less `POST` Next took for a server action.** The docs build has
  no server action. A `POST` carrying the header that names one, or a form
  content type with nothing after it, was still treated as a call to one,
  and Next itself wrote a line — for the header, with the header's value in
  it.
- **A method Next does not support.** `TRACE` to any path made Next write a
  line of its own.
- **A path that names an output of the build only once it is decoded.**
  Next's router compares a path with the names of the build's outputs — the
  page shapes, the route handlers, the metadata files, its own 404 and 500
  pages — as the path is spelled, and in production once more as
  `decodeURIComponent` reads it. A path that matched only the second way
  (`/%5Blang%5D` for the page shape `/[lang]`, `/%72obots.txt` for
  `/robots.txt`) was given to that output; when the output had no page for
  it, the router started over, and the record of outputs already tried was
  kept under the decoded name and looked up under the spelling asked, so it
  never matched. The same output was tried until Next gave up, answered 500
  and wrote the target, with what followed the path, to stderr. So was the
  same path behind a dot segment (`/./%5Blang%5D`, `/x/%2e%2e/%5Blang%5D`)
  and inside the wrapper of the data route
  (`/_next/data/<build id>/%5Blang%5D.json`, which reaches any path of the
  build): Next takes both off a path before it compares it. Not every
  such path got there: which did was decided by the order of the router's
  steps, and others got a 404, a redirect or a handler's answer. The same
  mismatch stood in the newest release when this was decided. And so was
  the same path before the suffix of a segment prefetch, which Next takes
  off a path late, after the route is decided
  (`/%5Blang%5D/docs/%5B%5B...slug%5D%5D.segments/_tree.segment.rsc`). On a
  build whose page shapes are a language's root and the docs page alone,
  every name of the build was asked for with `GET`, in each spelling
  through escapes the server's tests make of every name, in fixed ways and
  from a seed, behind the suffix of a segment prefetch and behind stacks of
  it and the flight suffix (`.rsc.rsc`, `.rsc.rsc.rsc`, the two kinds in
  either order, the prefetch suffix twice), under each of the three sets of
  headers the tests send as Next's router does and under none: 6,156
  requests to Next 16.4.1 alone, on Node 22.23.1 on macOS. 64 were answered
  500 with the same line, through a redirect. Each of those was the docs
  page's shape with no character but its brackets written as escapes,
  behind one prefetch suffix, under every set of headers alike. Every other
  answer, every one behind a stack included, was a 404 that told no cache
  it may keep it. On the build a step earlier, which also had a second page
  shape under the docs page's, the same sweep over its names, 6,768
  requests to the same Next on the same Node, got 80 answers of 404 with
  `s-maxage=31536000`, a "not found" a shared cache was told it may keep for
  a year, each a spelling of that second shape's name behind a prefetch
  suffix or two or three `.rsc`: which name gets there, behind which stack,
  moved between two builds on one release, and is not something the server
  can hold. On the build without the second shape, and without a prefetch
  suffix or a stack, that 404 was still given: of 2,052 requests asking
  its spellings as they are, before one `.rsc`, or before a prefetch
  suffix with a slash after it, 196 got it, under four names, as they are
  or before the `.rsc`.
  The server this decision makes answers all 8,208 of that build's
  requests, the 6,156 and the 2,052, 400.

Two more kinds of request wrote no line and still got an answer the host
has no reason to give:

- **A path whose percent escapes do not read.** A `%` without two hex
  digits after it, or escapes whose bytes are not UTF-8 (`/docs/%ZZ`,
  `/%ff`), was answered 500 by Next's router, with a fixed body, before any
  page or the proxy was reached. Not every such path got it: one that
  matched no page shape got the build's 404, one behind a redirect was
  redirected first and failed at the next request, and one whose unreadable
  segment a `..` removed got the page that was left.
- **A path that asks for an output Next added itself.** Four of the build's
  output names came from no file of the app: Next makes a "not found" page
  and a failure page for every app and gives each two names, `/_not-found`
  and `/_global-error` among the app's routes and `/404` and `/500` among
  the pages. Asked for by name, each was served as a page. `/_global-error`
  was answered 500, with the failure page as its body, for `GET` and `HEAD`
  — a server that had not failed said it had, to anyone who asked. The
  other three were answered 404 with the build's "not found" page, and all
  four said `s-maxage=31536000`: a shared cache was told it may keep the
  500, and a "not found", for a year (ADR-0258 offers the 404 to no shared
  cache). The same answers came behind a dot segment. Before the flight
  suffix, which Next takes off a path as well, the three 404s came as the
  page's data with the same lifetime (`/404.rsc`), and `/_global-error.rsc`
  was sent on to the name itself. Inside the data route's wrapper
  `/_global-error` and `/_not-found` got the same answers — also under a
  leading `/index`, which Next takes off a path it finds in the wrapper
  (`/_next/data/<build id>/index/_global-error.json`) — and `/404` and
  `/500` got the data route's own `{}`, the second with a 200. No request
  header closed it: with the header
  Next's router sends for page data, `/_global-error` was redirected to
  itself with a query added, and the other three were served as before. A
  `global-error` file of the app's own was measured to change nothing: the
  name, the 500 and the lifetime stayed. Next has no setting that keeps
  these outputs from being asked for. The official host answered the same
  way when this was decided.

And one kind reached a file and was answered as a failure of the server:

- **A file Next sends from disk, asked any way Next answers with a status
  other than 200, 206, 304 or 404.** Next sends two sets of files from disk
  itself: the build's, under `/_next/static`, and whatever `public/` holds.
  Asked for with `OPTIONS`, with a `Range` the file does not hold or one
  that does not read, with an `If-Match` that names another version, or
  with an `If-Unmodified-Since` earlier than the file, each was answered
  500 with a fixed body, and no line was written. Next had settled on the
  right status — 405 for the method, 416 for the range, 412 for the
  condition — and then looked for a page to draw that status with. A build
  with only an app directory has such a page for 404 and 500 and no other,
  so the status was replaced by 500. The same file was reached, and the
  same 500 given, under other spellings of its path: a character of its
  name written as an escape, behind a dot segment, inside the data route's
  wrapper, and for a file of `public/` before the flight suffix. Nothing
  else on the host read those three headers: a page, a route handler, a
  metadata file and a path with no page answered the same with them as
  without. `OPTIONS` got four different answers — 400 from a page and from
  a path with no page, 405 from a metadata file and one handler, 204 from
  the two other handlers, 500 from a file — and none of use: the 204 named
  no origin, so a browser's question before a request from another origin
  did not pass on any path. The official host answered the same way when
  this was decided.

And one kind was answered with a body that is no answer to the path:

- **Any path of a route with a parameter, asked with the header of a
  pages-router data prefetch.** The client of Next's pages router fetches a
  page's data ahead with the header `x-middleware-prefetch`, and Next
  answers such a request early, without drawing anything: 200, the two
  bytes `{}`, and a `Cache-Control` that refuses storage. The docs build has
  no pages-router page, but the early answer was given to every path that
  has the form of an app route with a parameter — a path with no page, in
  place of the build's 404 (ADR-0258); a page that exists, in place of the
  page; a route handler's
  unknown value, in place of the handler's 404. The header's value and its
  casing made no difference, `HEAD` got the same 200, and no line was
  written. A path of no such form — a metadata file, a route handler without
  a parameter, a path three segments deep — answered as without the header. No page of the docs sends that header: in a browser,
  over the site's own loads, prefetches and presses, no request carried it. The official host
  answered the same way when this was decided.

The other request headers Next gives a meaning of its own — its router's,
the ones it passes between its own processes, the ones a platform in front
of it sets — were measured beside it, alone and in the sets Next's router
sends, on paths with no page. None made such a path anything but a 404. A
request for a page's data (`rsc`) was sent on first, to the same path under
a query Next computes from the router's headers, and answered 404 there.

HTTP's two conditions for reading, `If-None-Match` and `If-Modified-Since`,
were measured apart from those. When Next sends an answer the build wrote
out ahead — a page, the build's 404 — it
compares the request's condition with the answer's `ETag` without looking
at the status it has settled on, and answers 304 when they match:
`If-None-Match` with `*`, or with that `ETag`, weak or one of a list, when
neither `If-Modified-Since` nor a request's `Cache-Control: no-cache` comes
with it. So a path with no page, asked that way, was 304 where it is 404, with no body and the same `Cache-Control`. HTTP has a server ignore a condition when its answer without it
would be neither a 2xx nor a 412 (RFC 9110, section 13.2.1), so that 304 is
Next's and not HTTP's. A 404 that has no `ETag` — a route handler's, the
file sender's, the one a request for a page's data gets — stayed 404 under
every condition; no answer became a 200 or a failure, and none gained a
shared lifetime. A browser was not seen to ask this way: the 404 refuses
storage, so nothing holds its validator, and in a walk of a real browser
over a missing path — opened, reloaded, returned to, fetched twice from a
page — no request for it carried a condition, where the requests for a
page did.

So a caller with no login and no key could add lines to the deployment's
log, some of them carrying characters of its choosing, could have the
host answer that it had failed, and could have it answer 200 for a path
that does not exist. The server that holds
the IndexNow key stops key-carrying targets before Next (ADR-0252), but a
header is outside that guard.

## Decision

The production docs server **hands Next a request only when its target is a
path and its method is `GET` or `HEAD`**, **hands it without the request
headers on one list — those a file's sender refuses over, and the one Next
answers with a stand-in body** — and **what it writes when Next
throws names the kind and the place, never the words**.

- **The target begins with `/`, or the answer is 400.** The server parses no
  target itself, so it does not tell an absolute URL it could read from one
  it could not, nor an asterisk asked with `OPTIONS` from any other.
- **The path's percent escapes read, or the answer is 400.** The path is
  what stands before the target's first `?` or `#`, and it reads when
  `decodeURIComponent` — the reading Next gives each segment — does not
  fail on it. One rule for every such path, wherever it would have gone:
  the ones Next answered 404, redirected or resolved to a page are 400 as
  well. What follows the
  path is not read; Next does not fail on it, and those answers stay.
- **The path names no output of the build through an escape, or the answer
  is 400.** A path that is not one of the build's output names as it is
  spelled, and is one once `decodeURIComponent` has read it, is not handed
  on — the outer condition of the router's second comparison, whole, and not
  the part of it that ends in 500. A name the app made is handed on as it
  is spelled, as before, and so is a path whose escapes spell no name.
  The path is compared again under the suffixes Next takes off late — the
  suffix of a segment prefetch, `.segments/<segment>.segment.rsc` from the
  last `.segments/` on as Next's own pattern reads it, or else one flight
  suffix, `.rsc` — taken off its end one at a time until none is left; if
  any form on the way, the path with only the `.rsc` of a prefetch suffix
  off among them, is no name as it is spelled and is one once decoded, the
  answer is 400. Whether Next would reach the output through that stack,
  under the headers asked with, is not repeated: a spelled name under any
  stack is refused, also where Next answered a 404 no cache keeps. A
  suffix that is itself escaped or in upper case is none to Next and none
  here. A name as it is spelled is handed on under any of them
  (`/docs.segments/_tree.segment.rsc` is Next's 404, as before). The
  reading goes from the end of the path and costs its length, however
  many suffixes are stacked.
- **The path asks for no output Next added itself, or the answer is 400.**
  A path that is, as it is spelled, one of the names Next gave its own
  "not found" and failure pages is not handed on — all of those names, not
  only the one answered 500: which of them fails, and what each says to a
  cache, is Next's to change. No page links to one and no reader was given
  one. The page Next shows when the server does fail is not touched: the
  build makes it as before and Next serves it from inside; the refusal
  stands only where the name is asked for from outside.
- **The path compared, for both rules, is the path with its dot segments
  taken out as the URL standard reads them, then as Next's readings leave
  it**: the dots of a dot segment written plainly or as `%2e`,
  then out of the data route's wrapper, under whatever build id — and, of
  a path that was inside it, without a leading `/index`, unless one of its
  segments is a parameter. The dot segments are the one reading the server
  does not take from Next. Next reads a request's path with the runtime's
  own URL parser (`new URL`), and that parser is not the standard on every
  Node: the one in Node 22 (22.23.1 was the one asked) returns a path as
  it was asked, dot segments and
  all, when a dot segment stands behind a segment that begins with a dot
  (`/a/.b/..`, `//.rsc/.`) and the path holds no character the parser
  writes another way — the test writes the shape out in full; the one in
  Node 24 was not seen to leave any. The server writes
  the standard's reading out itself and asks no parser, so what it refuses
  does not move with the runtime: a path the standard reads as a refused
  name is refused on any Node. Where the runtime's parser leaves a dot
  segment in place, Next goes on with the path as it was asked. Over the
  build, on Node 22, every such path the test asks ended as the path the
  standard reads does or in the build's 404, which no cache keeps — the
  404 also where the standard reads a page there is (`/docs/.b/..`). That
  answer is left as it is. For Next's own names it is then compared
  without one flight suffix, `.rsc` in lower case, and no further: behind
  the suffix of a segment prefetch or a second `.rsc` each of those names
  is answered a 404 no cache keeps, and is handed on. For a name spelled
  through an escape it is compared under every late suffix taken off, as
  above. The wrapper's id and the order in which Next takes the
  suffixes off are not repeated: a name inside a wrapper under another id,
  or before a suffix inside the wrapper, or spelled through an escape
  under the wrapper's `/index`, is refused whether or not Next would have
  reached the output. A trailing slash, a
  doubled slash, a backslash and the default language's prefix are not
  read here: those are redirected first, and the path sent to is refused
  when it is asked.
- **The server reads the names of the build's outputs once, when it
  starts**, from the two files of the build the router's comparison is made
  over: the values of the app route manifest and the keys of the pages
  manifest. It reads names and nothing else — not which output answers, not
  a page's values, no rewrite or redirect — and decides one thing with
  them, that a path is not handed on. Which names are Next's own is read
  from the names too, never from a list kept in the server: every key of
  the pages manifest, since the app has no pages directory, and each value
  of the app route manifest that holds a segment beginning with `_`, since
  an app folder named that way is private and routes nothing. A pages
  directory, or an app folder that spells a leading underscore through an
  escape (`%5F…`, which is routed), starts by changing this decision. A
  production server whose build does
  not give those names does not start: it writes one fixed line and ends
  with a failure, so a release of Next that keeps them elsewhere fails
  every test that starts the server, not one request in production.
- **The target rules come before the method rule**, so an unreadable
  path, a name spelled through an escape, or one of Next's own names, asked
  with `POST` or `OPTIONS` is 400.
- **The method is `GET` or `HEAD`, or the answer is 405** with those two in
  `Allow`. Pages and files are read with them. `OPTIONS` is refused with
  every other method, on every path: asked of a file Next sends from disk
  it was a 500, and none of its other answers let a browser's question
  pass. The path is not read to decide it — which path is such a file is
  Next's reading, under every spelling Next takes.
- **A request handed to Next goes without `Range`, `If-Match`,
  `If-Unmodified-Since` and `x-middleware-prefetch`.** The server takes
  them out of the request's headers immediately before Next, however they
  are cased and whatever their value. The
  request is not refused: Next answers it as one that never carried them.
  A range is then answered 200 with the whole file, which HTTP lets a
  server that reads no range do; the two after it are conditions for
  writing, and nothing is written on this host. A request with the header
  of a data prefetch gets what the path gets without it: the build's 404,
  the page, the redirect, the handler's answer. Here too no path is read —
  whether a path exists is not the server's to know (ADR-0258) — so the
  answer of a page that exists changes with the answer of a path that does
  not. The
  conditions for reading, `If-None-Match` and `If-Modified-Since`, are
  handed on, and a file not changed is still 304; `If-Range` is handed on
  and is read by nothing once no range comes with it. The names are
  one list in the server, with its reasons beside it; another name starts
  by changing this decision.
  Nothing is taken out of a request the server answers itself — none of
  those answers reads any of them.
- **What Next answers under a condition for reading stands.** A page or a
  file that has not changed is 304. So is a path with no page when the
  condition matches the validator of the build's 404. The response has no body. The server does not turn
  it back. It is given only to a caller that states the condition itself,
  and carries no body, nothing of the path and no lifetime the answer it
  stands for does not have; each way of removing it costs more than it
  does (below).
- **The headers a browser's router sends are handed on.** `rsc`,
  `next-router-prefetch`, `next-router-segment-prefetch`,
  `next-router-state-tree` and `next-url` are what a press on a link and a
  touched link's prefetch are made of. That Next sends a request for a
  page's data on to the same path under a query of its own, also for a path
  with no page, is left as it is.
- **No other header Next reads is taken out.** A header is on the list
  because an answer was measured to change over it, never because Next has
  a reading of it: a name taken out for no measured reason is one nobody
  can account for when a release changes what it means. What stands in
  place of a longer list is a sweep of those headers, which turns red when
  one of them starts to change where an unknown path ends.
- **The refusals have no body**, carry the deployment's `noindex` where
  every other answer does, and write nothing to stdout or stderr. Next is
  not reached.
- **They stand immediately before Next, after everything the server answers
  itself.** The health check, the key file, the retired key file and a
  key-carrying target keep the answer they give each method. A stated body
  is still refused first, with 413 (ADR-0254).
- **This replaces one clause of ADR-0254.** A body-less `POST`, `PUT` or
  `DELETE` to a page used to be handed on and got the page. No reader asks
  for a page that way, and that open door is the one the server-action lines
  came through.
- **The line for what Next throws is the error's name, its `code` when it
  has one, and the frames of its stack.** A name or code that is not plain
  letters and digits is replaced by a fixed word; a thrown value that is no
  error is not written at all. The message, every other property and the
  cause are left out: the thrower is the framework, and it words them from
  the request. The frames are taken after the message, so a message cannot
  pass for one. No request measured here reached this print — Next caught
  and printed each of those errors itself — so it is the server's line for
  an error that leaves Next's own handler, not the fix for one seen.
- **Lines Next writes itself for its own failures are left as they are.**
  They are not filtered by their wording (ADR-0254, ADR-0256).
- **The development server refuses nothing**, takes no header out and reads no names: Next's
  development endpoints are asked with `POST`, and its router compares no
  decoded path there. The line for a thrown error has the same form there.

A docs route that must be asked with another method — a server action, a
handler that takes a `POST`, a handler that answers a browser's question
with `OPTIONS` — or that reads a range or a condition for writing, or a
page of the pages router, whose client prefetches data with that header,
starts by changing this decision.

## Alternatives considered

- **Refuse only what was seen to write: the server-action header, the form
  content type on a body-less `POST`, and `TRACE`** — no existing answer
  changes, but each is a spelling of Next's internals, and a release that
  looks at another signal reopens the log from outside the list. It also
  keeps handing Next a `POST` that nothing on the host can mean.
- **Put the method rule beside the body gate, in front of everything** —
  one place, but the health check and the key file already answer each
  method their own way, and those answers would change.
- **Only change what the server prints** — no measured line changes: every
  one of them, the target's included, was printed by Next's own handler
  before the server's print could see the error.
- **Filter Next's lines by their wording** — a filter on a framework's
  wording stops matching silently when the wording changes (ADR-0254).
- **Hand `OPTIONS` on, as `GET` and `HEAD` are** — the handlers' 204 stays,
  and so does the 500 for every file Next sends from disk. The 204 names
  no origin and lets no browser's question pass, so nothing a reader uses
  is kept by it.
- **Refuse `OPTIONS` only for a path under `/_next/static`** — the smallest
  change, and it leaves the files of `public/` and every other spelling
  that reaches a file: an escape in the name, a dot segment, the data
  route's wrapper. Telling a file's path from its head is repeating Next's
  reading once more.
- **Read the files' names and sizes when the server starts, and answer 405,
  416 and 412 for a path that is one of them** — the answers HTTP names,
  and a range a file holds is still answered in part. The server would hold
  the files' names and sizes beside the names of the outputs, decide that a
  path is a file under every reading Next gives one, and for 412 repeat how
  Next makes a file's `ETag`. No reader of this host was found to ask for a
  part of a file or to state a condition for writing.
- **Refuse a request that carries a header a file's sender refuses over** — no request
  is changed on its way, but a client that asks for the rest of a file it
  has half of gets no file at all. Without the header it gets the whole
  file.
- **Hand on the ranges every file holds, from the first byte or counted
  from the end** — some partial answers stay, the one a resumed download
  asks for does not, and an empty file brings the 500 back.
- **Give the build a page Next can draw those statuses with** — the cause
  itself: a pages-router error page. The build was measured to fail with
  one, and a pages directory changes how the names Next added are told
  from the app's.
- **Turn the 500 back into the status Next had settled on, in the server**
  — the server rewrites no answer of Next's (ADR-0258), and it would rest
  on the order in which Next sets a status and then replaces it.
- **Take the conditions for reading out once Next has settled on a status
  that is no 2xx** — measured: every path with no page is 404 under every condition, as HTTP names, and nothing
  that exists changes. It rests on Next writing the status before it
  compares the validator, and on its reading the condition from the
  request's headers at that later moment: the same order of Next's inner
  steps as the alternative above, for a way of asking no browser was seen
  to use.
- **Turn Next's `ETag`s off** — measured: the 304 of a path with no page is
  gone, and with it the 304 of every page; a browser that reloads and a
  crawler that asks again are sent each page whole.
- **Hand `If-None-Match` on to no one** — the same loss for pages, which
  have no `Last-Modified` for the other condition to match: a page that
  has not changed is 200 with its bytes.
- **Act on the 404's validator in the server: take the `ETag` off that
  answer, or hold its value and take a condition that names it out of the
  request** — the first rewrites an answer of Next's (ADR-0258) after Next
  has already chosen the 304, and `*` matches without any `ETag`. The
  second has the server compute Next's `ETag` for the build's 404, and `*` taken out makes a page asked
  with it 200.
- **Refuse a request that carries the header of a data prefetch, with 400**
  — one more kind of refusal, and the first made over a header: a path
  with no page would be 400 where it is the build's 404 without the
  header, and a page that exists would be refused. Taken out, the
  header leaves every path its own answer.
- **Leave that header alone and write the exception into ADR-0258** — the
  harm is small: the answer refuses storage, writes no line, is no failure,
  and no crawler sends the header. But removing it costs one name on a
  list that was already there, and takes nothing from any other answer;
  an exception is written down only where removing it costs more than
  that.
- **Take that header out only for a path with no page, or turn the `{}`
  back into the 404** — the server would have to know which paths exist,
  the second router ADR-0258 turned down, or rewrite an answer of Next's.
- **Take out every header Next keeps for itself, or follow the list Next
  strips between its own processes** — a longer list with no measured
  reason behind most of its names, tied to an inner list that moves with
  each release.
- **Take `rsc` out too, or answer a request for the data of a path with no
  page at once** — the browser's router moves between pages and prefetches
  with `rsc`; without it every press would load a whole document.
- **Hand on an absolute URL that parses, refuse one that does not** — the
  server would parse targets, and any difference from Next's own reading
  brings the line back; the redirect to the caller's host would stay.
- **Print the message too, as the web server does (ADR-0247)** — easier to
  diagnose, but here the message is worded by the framework from the
  request.
- **Print the name alone** — the smallest line, and with no request in the
  log and no place in the line, a failure could not be found again.
- **Answer an unreadable path with the build's 404, as any path without a
  page (ADR-0258)** — one answer for everything that is not there. The
  page is Next's to serve: the server in front would hand Next a target
  that was not asked, or read the build's files itself, the second router
  ADR-0258 turned down. A 404 with no body would break "the same bytes for
  every unknown path".
- **Refuse only the unreadable paths Next answers 500** — the 404s and
  redirects stay, but which path fails is decided by the order of Next's
  router, which the server would have to repeat; a page shape added later
  moves it.
- **Turn the 500 into another answer where it is made, or in the server's
  catch** — it is made inside Next's router, ahead of the proxy, and written
  out whole; nothing is thrown to the server.
- **Refuse an escape that does not read in the query too** — pages asked
  that way are answered today, and nothing fails.
- **Hand Next the decoded name in place of the spelling** — `/%72obots.txt`
  is another spelling of `/robots.txt`, and would get the file. The answer
  then differs from name to name — a page shape's name is the build's 404,
  one handler's is its own 400, one name is redirected — and every one of
  them rests on Next answering the unescaped name without a line, for a
  spelling no reader asks with.
- **Answer a name spelled through an escape with the build's 404, or a 404
  with no body** — the same two answers turned down for an unreadable path
  above, for the same reasons; one rule for what Next is not handed keeps
  one answer.
- **Refuse only the spellings Next answers 500** — the 404s and the redirect
  stay, but which spelling fails is the order of the router's steps, which
  the server would repeat.
- **Refuse by the spelling alone, reading nothing of the build** — refusing
  a path that escapes a character it could have written plainly needs a
  list of the characters a name can hold, kept by hand, and changes pages
  that are answered today; refusing every path with a `%` in it closes the
  door on a page named in another script.
- **Patch the mismatch in Next** — the cause itself, but a patch to a
  dependency is carried across every upgrade, and the refusal in front
  holds whatever the release.
- **Stop it in the proxy** — the proxy is not run for a path with a dot in
  it or under `/api`, and a file's name spelled through an escape is one of
  those.
- **Refuse every path with a dot segment, and every path under the data
  route** — no reading of Next's is repeated, but a page asked behind a
  `..` and a page asked through the data route are answered today, and
  those answers would change for a failure only a spelled name has.
- **Hand Next the path with its dot segments taken out, in place of the
  one asked** — on a runtime whose parser leaves a dot segment, a page
  asked behind one would be reached, and the server would in fact compare
  the path Next compares. The server would ask Next for a path nobody
  asked for, as with the build's 404 below, and the rewriting is a reading
  of its own to hold on every Next release. The requests that gain are
  those of a client that sends dot segments as they were typed; a client
  that reads a URL by the standard takes them out before it asks.
- **Refuse a path with a dot segment behind a segment that begins with a
  dot** — a 400 where Node 22 gives the build's 404. The reason for the
  refusal would be one runtime's parser, it would stay after the runtime
  changed, and it would refuse the pages a runtime that reads the standard
  reaches behind such a path. A 404 no cache keeps becomes a 400, and
  nothing more is kept out.
- **Run the docs host on a Node whose parser reads the standard** — the
  two readings would agree. Node 22 is what CI and the local toolchain run
  (ADR-0044) and what the image is built from; the docs image alone on
  another Node would run on a runtime no test of it ran on, and moving all
  of them is not decided by a 404. The decision here holds on either.
- **Refuse only `/_global-error`, the one name answered 500** — the three
  that are 404 keep their page, which is kinder to someone who types
  `/404`. They would keep telling a shared cache to hold "not found" for a
  year, and the rule would be a list, kept by hand, of which of Next's
  pages fails.
- **Answer one of Next's own names with the build's 404** — the same bytes
  as any unknown path, by handing Next another target in place of the one
  asked. The server would ask Next for a path nobody asked for, and
  someone would have to keep that path from ever getting a page; the name
  that looks made for it, `/_not-found`, is one of the four and carries the
  year-long lifetime itself.
- **Rewrite the status and `Cache-Control` of those answers in the server**
  — the pages could stay, but the server rewrites no answer of Next's
  (ADR-0258), and turning a 500 into a 404 means holding the answer back
  until it is read.
- **Give the app a `global-error` file of its own, or switch the outputs
  off in Next's settings** — the first was measured and changed nothing;
  there is no such setting.
- **Stop Next's own names in the proxy** — the proxy is not run for a path
  with a dot in it, so `/404.rsc` passes it, and it is fixed before the
  build, so the names would be written by hand.
- **Tell Next's own names by walking the app's source at startup** — the
  most direct reading of "no file made it". It rests on the source being
  beside the build in the image, and goes quiet when the image is built
  another way; the tests walk the source instead and hold the two readings
  against each other.
- **Read a third file of the build for outputs whose status is 404 or 500**
  — no reliance on the shape of a name, but the server would read what an
  output answers with, not only what it is called.

## Consequences

- No request target, header or method that was measured makes the docs
  server write a line, and none of a caller's characters reaches the
  deployment's log through one. This closes what ADR-0256 left open.
- A body-less `POST`, `PUT`, `DELETE` or any other writing method to a page
  or a route handler is answered 405 where it got the page, or Next's own
  405 or 404. An absolute-URL target is answered 400 where it was
  redirected, and `OPTIONS *` 400 where it was 500.
- `OPTIONS` is answered 405, with `GET, HEAD` in `Allow`, on every path:
  where a page answered 400, two handlers 204, and a file 500. A browser
  that asks before a request from another origin is refused, as it was not
  let through before; reading a schema file with a plain `GET` asks no such
  question.
- A file Next sends from disk is answered with no failure, whatever the
  method and whatever of those headers is carried, under any spelling of
  its path. A range is answered 200 with the whole file where a range the
  file holds was answered in part and any other was 500; the answer still
  says `Accept-Ranges: bytes`, which is Next's to say. A condition for
  writing that fails is answered 200 where it was 500, not the 412 HTTP
  names. A page, a handler and a metadata file answer as before: they read
  none of those three.
- A request that carries the header of a data prefetch is answered as one
  that does not, on every path: the build's 404 where a path with no page
  was a 200 with `{}`, the page where a page was. Something in front of a reader that adds the header
  to every request no longer empties the site: pages load, links prefetch
  and presses move.
- A test asks a real server for the unknown paths under every route shape
  found by walking the app directory, with that header in several casings
  and values, and for pages, redirects, metadata files, a handler and a
  file that exist: each answer has the status, the `Cache-Control`, the
  `Location` and the bytes it has without the header, and so have the
  health check, the retired key file's answer and the refusals, which the
  server gives before Next. With the name off the list,
  the ones Next answers are red.
- A second test sweeps request headers Next reads — names its
  distribution spells for a request, written out in the test, alone and in
  the sets its router sends, some eighty sets — over unknown paths of every shape and of none,
  follows each to where it ends under the same headers, and holds that
  the end is a 404 with no shared lifetime and without the path in it —
  for any set that does not ask for a page's data, the bytes the path gets
  with no header at all. It uses nothing of the server's own reading, not
  the list either. The sweep is what is looked at, not a rule: a header
  outside it, or a set of headers it does not combine, is not seen.
- A request for a page's data on a path with no page is sent on once and
  ends at the 404, under the router's state and the address the reader was
  on as under the rest: the sweep holds that no such request is sent on a
  second time, and a browser walk holds that a router asked to move to a
  tool that has no page ends at the 404 page after asking for that path at
  most three times. That rests on
  each path having one page route (ADR-0258), not on anything the server
  reads.
- A browser walk over the built site — loads, touched links, presses, the
  search — reads every request the pages make and holds that none carries
  the header of a data prefetch, so a page that starts to send it turns
  the walk red before the server silently drops it; a second browser that
  adds the header to every request still loads a page, prefetches and
  moves.
- A path with no page asked under a condition for reading that matches the
  validator of the build's 404 is answered 304 with no body, the `Cache-Control`
  of the answer it stands for, nothing of the path. It is not the answer
  HTTP names, and it is left as Next gives it. A test holds it as it is: it
  asks for unknown paths of every shape and of none under the forms of the
  two conditions written out in it, with `GET` and `HEAD`, follows each to
  where it ends, and holds that the end is 304 exactly where the path's 404
  has a validator and the condition matches it, and otherwise has the
  status, the `Cache-Control` and the bytes the path has without the
  condition — never a 200, a failure or a shared lifetime. The number of
  304s is held too, so the test is not green over none. The root of every
  language but the default is held the same way, and so is what exists: a
  page is 304 under its own validator and whole under the 404's. A release
  of Next that stops answering so turns the test red, and the case comes
  out.
- What is left open is a failure of the file's sender that no header
  causes — a file gone between the lookup and the read. Next would take
  the same way to a 500; no request was found that brings it about.
- A path whose percent escapes do not read is answered 400 where it was
  500, the build's 404, a redirect or, behind a `..`, a page, so a caller's misspelling no longer
  reads as a failure of the server. It is not one of ADR-0258's unknown
  paths: it never reaches Next.
- A path that names a build output only once decoded is answered 400 where
  it was 500 with a line or a 404 a shared cache was told to keep — as it
  is, behind the readings the server repeats and under the late suffixes,
  stacked — and also where it was a 404 no cache keeps, a redirect, a
  handler's answer or the data route's `{}`: on the build this was decided
  over, about a third of the spellings tried were not 500 before, and
  under the late suffixes all but a fiftieth of what turned 400 had been
  one of those. Such a path is another spelling
  of an address that may exist — `/%72obots.txt` gets no robots file — and
  no page links to one.
- A path that asks for one of Next's own outputs — four names on the build
  this was decided over — is answered 400 where one was a 500 and three
  were a 404 a shared cache was told to keep, and also where a request for
  page data under such a name was redirected or answered by the data
  route. Someone who types `/404` gets a bare 400 and no page. An unknown
  path is the build's 404 as before (ADR-0258), and a real failure still
  shows Next's failure page.
- The server knows the names of the build's outputs, where before it knew
  nothing of the build, and it repeats the readings Next gives a path
  around the comparison — the data route's wrapper, the
  `/index` in front of a path inside the wrapper, the flight suffix, and
  for a spelled name the suffix of a segment prefetch and flight suffixes
  stacked — and reads the dot segments as the URL standard does, so that
  behind those it compares the path Next compares wherever the runtime's
  parser reads a path as the standard does. Where the parser leaves a dot
  segment in place, the server has compared a path Next does not: Next is
  handed the path as it was asked. It still
  holds no list of languages, documents or tools and decides no answer but
  its own refusal (ADR-0258). A name Next compares from a collection other
  than those two files, a reading that is none of these, or an
  output of Next's own whose name has neither shape, is not known to it.
- A test reads the names from the build, never from a list of its own,
  spells each through escapes in fixed ways and in ways made from a seed,
  and holds that the real server answers every one 400 and none 500, as it
  is and behind a dot segment or the data route's wrapper; the page and
  handler shapes found by walking the app directory must be among the
  names. The names Next added are found a second way, by walking the app
  directory for the file that answers each route of the build, and taking
  every key of the pages manifest once there is no pages directory; that
  set must be the one the server reads from the names, and must not be
  empty. Each of them is asked for as it is spelled, with `GET` and `HEAD`,
  behind every reading above and with the headers Next's own router sends:
  every answer is 400. One more test does not use the server's reading of
  a path at all: it puts every two of a list of things in front of each
  name — dot segments, the wrapper, `/index`, a language, another route —
  and a list of suffixes after it, some four thousand requests, follows
  each to where it ends, and holds only the answer: none is 500 and none
  is a 404 with a shared lifetime. A reading the server misses turns that
  one red whenever the list holds its pieces; a reading made of pieces
  outside the list is still not seen. A second such test goes round the
  names the app made: every spelling of each through escapes, behind a dot
  segment, the wrapper, its `/index` or a language, before each of a list
  of late suffixes — a prefetch suffix under several segment names, two
  and three `.rsc`, the two kinds stacked in either order — under each set
  of headers Next's router sends, some thirty-nine thousand requests
  followed to where they end, held to the same two things; with the late
  suffixes left unread it is red. Each name of the build, spelled, is also
  asked for behind each of those suffixes under each of those headers, and
  every answer is 400; each name the app made, as it is spelled, is asked
  the same way, and none is the refusal, a 500 or a 404 with a shared
  lifetime, and so is each of Next's own names. A page asked with the
  headers the router sends for a prefetch is answered with its data, as
  before. The reading of the
  suffixes is held against Next's own pattern over paths made of their
  pieces, and its steps against the path's length, a few thousand suffixes
  deep. The paths near them — a trailing or doubled slash, a
  language prefix, another case, a segment below — are followed to where
  they end: none is 500 and none is a 404 with a shared lifetime. Another
  test asks for a thousand targets made from escapes that read, escapes
  that do not, spellings of names, Next's own names, dot segments, the
  wrapper, the flight suffix and the prefetch suffix, and holds that none is 500 and that 400
  falls exactly on the unreadable paths, the names spelled through an
  escape and Next's own names; a Next release that fails on another
  spelling turns it red. The failure page is held as the build leaves it —
  present, and the same bytes under both of its names — but no request
  over the build makes Next serve it for a failure, so that answer is not
  asked for.
- On Node 22 a path with a dot segment behind a segment that begins with
  a dot can be the build's 404 where the path the standard reads ends in a
  page, a file or a 400. A test puts such a dot segment in front of, at
  each slash inside and after every name Next added, every name the app
  made, pages and files there are, with a control for each that has no
  leading dot on the segment — some two thousand requests on the
  production deployment, half of them controls, under the headers Next's router sends, followed to where
  they end and held against the path the standard reads, asked as it is.
  None is a failure, a 404 with a shared lifetime, or sent on without end
  or to another host. A request whose path the runtime's parser reads
  without a dot segment left ends as the standard's path does, with the
  same body where that is a 200; one whose dot segment the parser leaves
  ends that way or in the build's 404. The parser is asked only which of
  the two holds, so the test is the same on a Node that leaves none, and
  stricter there. A second walk goes the same way from the places Next
  sends files from, up as far as four directories and down to files on
  disk that are no page — the build's records, the app's source, the
  repository's: every answer is a 404 no cache keeps or the refusal, and
  none is the file's bytes.
- A proxy in front of the server may answer such a path itself. The
  official host's edge did when this was decided, with a 502 of its own
  for every unreadable path, whatever the server answers; that answer is
  the edge's.
- A failure inside Next that reaches the server's own handler is diagnosed
  from its kind and its frames; its message is not in the log.
- The set of methods is held by identity against every method Node parses,
  and the list of headers by identity too; the outcome — both streams
  unchanged over the refused requests — is what the test holds, not the
  wording of any line.
- A test walks the files Next sends from disk — the build's directory of
  static files and `public/`, never a list — and asks for each with `GET`,
  `HEAD` and `OPTIONS` under some thirty forms of those headers and the
  ones beside them, as it is named and under the other spellings above. It
  calls nothing of the server's and reads no path: it holds that no answer
  is a failure, that every `OPTIONS` is 405 and every other answer 200 or
  304, that every spelling reaches the files it is made for, that a file
  asked plainly is its bytes on disk, and that neither stream grew. The
  taking-out rests on Next reading a request's headers from the one object
  the server changes; this walk is what holds that. With `OPTIONS` handed on and the headers left in, more than
  half of what it asks is 500.
- The frames are read from the stack's text, under the name and message as
  they are when the line is written. A stack that does not begin with them
  gives no frame, and a name replaced by the fixed word gives none either.
  What the text cannot tell apart is left open: a name or message cut
  short or emptied after the stack was first read, or a stack rewritten by
  hand, can
  leave words that read as frames. Next was not seen to do either.
- The server still has no rate or connection limit.
