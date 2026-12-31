# 0247 — The web server's own stdout and stderr name the matched route and the failed statement, never a URL, a path value or a query argument

Status: Accepted (2026-10-11)

## Context

The web app's URLs carry secrets. Sign-in links, e-mail and company
registration confirmations, the authorization code an external login returns
with and the password-reset page carry a token in the query string; a staff
invitation link and the auth library's password-reset link carry it in the
path. The server process's own output is a second place those values can end
up, beside the events the monitoring service receives (ADR-0020): the hosting
platform keeps a container's stdout and stderr as its deployment log, for days
to months depending on the plan, readable by every member of the project.

The framework's bundled production server wrote one access-log line per
request with the method and the full URL, query string included; a request to
an invitation or password-reset URL left the token in the deployment log. The
auth library, and the router layer under it, rendered a failed database call
with Node's default error printing, which includes every own property of the
error — for the database library's query error, the statement's parameters,
holding the token the statement was looking up. The framework's own uncaught
error hook printed the error the same way.

The same requests reach the platform's edge HTTP log, which the platform
writes itself with the request path among its fields. The app cannot switch
that log off or change its fields; a path token is in it for as long as the
platform keeps it. The edge log's `path` field holds the path without the
query string, measured on the development service's HTTP log on 2026-10-23:
a `GET /org/invite?token=<marker>` sent on 2026-10-21 is written as
`"path": "/org/invite"`, a `GET /api/health?probe=<marker>` as
`"path": "/api/health"`, and no other field of the line (`requestId`,
`timestamp`, `method`, `host`, `httpStatus`, `upstreamProto`,
`downstreamProto`, `responseDetails`, `totalDuration`, `upstreamAddress`,
`clientUa`, `upstreamRqDuration`, `txBytes`, `rxBytes`, `srcIp`,
`edgeRegion`, `upstreamErrors`) carries the query. A token in the query
string therefore never reaches that log; a token in a path segment does.

## Decision

- **The app runs its own production server.** `apps/web` starts the built
  server bundle through a startup file of its own — the framework's express
  adapter, compression and the static files exactly as the bundled server
  served them — so the access log is the app's to write. The bundled server
  package is no longer a dependency; the adapter, express and compression are.
- **The access log names the route, never the URL.** Each request the app
  answers writes one line on stdout: method, the matched route's shape joined
  from the route tree the build carries (`/org/invite`,
  `/api/auth/*`, `/search/:jobId`, `/*` for the catch-all), status, content
  length and elapsed time — the columns the bundled server's `tiny` format
  had. The query string is not read. A data request keeps its suffix on the
  shape. A path no route matches is written as `(unmatched)`, a path that
  cannot be decoded as well, so no path value reaches stdout. Static files
  answer before the log and write no line; the startup line names the listen
  URL and nothing else.
- **An accepted auth mail writes its receipt, never its recipient.** When the
  SMTP server accepts a sign-in, confirmation, password-reset or invitation
  mail, the app writes one line on stdout: the Message-ID the mail was sent
  with and the server's last reply, which is where a mail provider puts its
  own id for the message. With those two values an operator finds the
  provider's record of a mail that did not arrive. The recipient's address is
  the value the request supplied, and neither it nor a hash of it is on the
  line. The reply is the provider's text and may quote the address, so every
  address shape in it is masked by the rule the data package applies to a
  delivery row's last error, and the reply is cut to one line of bounded
  length. A refused recipient and a failed submission write no such line. The
  line is the record only while auth mail has no row of its own per send.
- **An exception is folded, never inspected.** One error writer serves the
  auth library's logger and error hook on both realms and the framework's
  uncaught-error hook: the name and message, the stack frames, and the `cause`
  chain under the same rule, indented. The database library's query error is
  written as its statement — parameter placeholders, no values — and its
  parameters are written nowhere. A non-`Error` value is one line. Properties
  an error carries beyond those are not written. The fold itself lives in the
  data package, beside the query error it guards against, so every server
  process that writes an exception folds it by the same rule; the web
  server's error writer is one caller of it.
- **The worker's record of a failed attempt is folded by the same rule.** The
  job queue library writes what a task threw to the queue row's last error and,
  with its stack, as one line on stdout; neither the row nor the line is ours
  to write. So the task list the worker runs folds what every task throws on
  its way out — a failed statement's message becomes the statement and its
  stack that headline over the same frames — in place, keeping the error's
  class, cause and other properties: the task's own code reads the error as
  it was thrown, and the monitoring service groups it by the same type and
  chain as before. The fold goes on every
  task of the composed list, the core's and a module's alike, without naming
  one, whether or not the host puts anything around a job, and inside what the
  host puts there. A task that copies a caught error's text into an error of
  its own copies it through the same rule; that copy is the thrower's to
  make, and the composed list cannot see it.
- **The auth library's error hook answers for the router layer.** An
  `APIError` is the library's own answer: a 4xx stays unwritten, as the
  default kept it, and a 5xx is written; both are returned so the router
  answers with them. Any other exception is written by the error writer and
  replaced by a 500 `APIError`, so the router layer never reaches its own
  print of the raw error.
- **The record is pinned on the real artifact.** An integration test boots the
  built server the way the image does, sends requests whose path and query
  carry marker values, and asserts the markers appear nowhere in stdout or
  stderr while the route shapes, statuses and the folded statement do.

What this decision does not cover: a message that itself quotes a value is
the thrower's to fix, as it is for the monitoring service's events; the edge
HTTP log's path field, which records a path segment and not the query string
(measured 2026-10-23) and which only the links' shape — a token in the query
string, never in the path, as the invitation and password-reset links are
now constructed — keeps empty of tokens; and the backend's HTTP server,
which writes no per-request line — what it writes to stderr when an MCP caller
is answered `internal` is ADR-0266's, and what it writes when its rate limit
lets a request through uncounted is ADR-0267's, both folded by this
decision's rule, as the worker's record of a failed attempt is above.

## Alternatives considered

- **Change the links so no token travels in a URL path** — the one change that
  also empties the edge log and the browser history, but it alters the
  invitation and password-reset flows, needs a compatibility window for links
  already sent, and must follow the invitation screen's redesign. Tracked
  separately; this decision is about the server's own output.
- **Keep the bundled server and rewrite its stdout** — the instrumentation
  file loads before the server and could wrap `process.stdout.write`, but it
  would recognise the access-log line by a pattern and fall silent the day the
  line's format changes.
- **Keep the logging middleware and substitute a token for the path value** —
  once the server is the app's own there is no reason to carry a logging
  dependency for one line; the route tree the build already holds names the
  route without a list of secret-bearing paths to maintain.
- **Mask only the path segments known to carry secrets** — a list that must be
  kept in step with the routes; the route shape masks every value, ids
  included, with nothing to maintain.
- **Scrub exception text with the monitoring service's text rules** — would
  make the server's output depend on a heuristic over message strings; the
  record's shape is the fix here, and messages stay the thrower's.

## Consequences

- An operator reading the deployment log sees which route a request hit, with
  what status and how fast, and nothing a request supplied. Beside the line of
  a request that sent an auth mail stands the provider's receipt for it. A failed
  statement is readable with its cause; its arguments are not — in the web
  server's log, the worker's log and a failed job's queue row alike.
- The platform's edge HTTP log still holds path tokens for as long as the
  platform keeps it; only the link-shape change can remove them.
- The server startup is the app's code: changes to how the framework's
  bundled server serves static files or compresses responses no longer arrive
  with a dependency bump and have to be made here.
- A new place that prints a request-derived value with Node's default error
  rendering is outside this rule's reach; there is no sweep over the two
  streams, because one would have to read every line written.
