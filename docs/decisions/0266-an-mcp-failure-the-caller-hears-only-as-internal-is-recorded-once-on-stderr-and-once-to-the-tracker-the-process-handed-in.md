# 0266 — An MCP failure the caller hears only as internal is recorded once on stderr and once to the tracker the process handed in

Status: Accepted (2026-12-01)

## Context

The product MCP server answers a failure it did not intend with one stable
word, `internal`, and nothing else: no message, no stack, no database detail
(ADR-0073). The HTTP entrance does the same one step earlier — a credential
it could not resolve is a bare 503, a server it could not build a bare 500.
That silence toward the caller is the design. The same silence toward the
operator was not: the place that folds an error into `internal` caught it and
dropped it, so nothing reached the process's stderr and nothing reached the
error tracker. Measured on the real app with the database unreachable — a
credential that could not be resolved, a server that could not be built, a
tool handler and a seat read that could not reach the database — every one of
the four answered as designed and left zero console writes and zero tracker
calls. A pool that has run out of connections (ADR-0265) is such a failure:
every tool call answers `internal`, and the deployment log and the tracker
both stay empty.

Three facts constrain where a record can be written. The error exists only
where it is caught: what crosses from the MCP package to the host is the
in-band answer, which by design no longer holds it. The MCP package also runs
as a stdio process, where stdout is the protocol line and no tracker is
initialized. And the database library's query error carries the failed
statement's parameters as own properties and in its message, so Node's
default rendering of it writes request-supplied values — the reason the web
server folds every exception before writing it (ADR-0247).

## Decision

**A failure the caller hears only as `internal`, or as the entrance's bare 503
or 500, is recorded once on stderr and once to the tracker the process handed
in. The answer to the caller does not change by a byte.**

- **What is recorded.** A tool call answered `internal`, at whichever step it
  failed: the input refinement throwing something that is not the caller's
  validation error, a tool with no usable subject declaration, the seat read,
  the roster read, the published-job check or the handler — a handler's own
  refusal that carries `internal` included — and a result that does not pass
  its output schema. At the entrance: a credential that could not be
  resolved, a seat that could not be read on a bearer route an EE module
  added, and a server that could not be built, connected or handed the
  request, whether or not the response had begun. Every other answer —
  a refusal, a missing scope, a caller's invalid input, an unknown
  credential, a rate limit — is recorded nowhere.
- **The stderr record** is one write: a headline,
  `mcp internal failure: <stage>`, followed by ` tool=<name>` for a tool call
  or ` route=<shape>` at the entrance, then the error folded by the one rule
  ADR-0247 set — name and message, stack frames, the `cause` chain, a query
  error as its statement and never its parameters. The stage is a closed
  vocabulary: `input`, `subject`, `seat`, `membership`, `handler`, `output`,
  `auth`, `server`. It is written to stderr on every transport and never to
  stdout.
- **The tracker record** is one capture of the error itself, tagged
  `mcp_stage` and `mcp_tool` or `mcp_route`. What the tracker strips from an
  event — the request, a failed statement's parameters — is ADR-0020's.
- **What a record carries, and what it never does.** The stage; the tool's
  registered name; the route as mounted (`/mcp`, or the method and path an EE
  module declared), never a request's path; the error. No URL, no query, no
  tool argument, no credential, no organization or person id, no locale. A
  message that itself quotes a value is the thrower's to fix, as in ADR-0247.
- **A result that fails its output schema is recorded by place and kind.**
  The validator's own message quotes what it was given — an unknown key by
  name, a record's key in the path — and what it was given is the handler's
  result, which is somebody's data. The record names the output field the
  tool declares, list positions under it, and the kind of each failure; a
  deeper key is not written, because a key under a record is data and the
  path cannot tell the two apart. A result that passes its schema and still
  cannot be serialized is recorded as that fact alone.
- **The MCP package writes the record; the process hands in the tracker.**
  The package owns one recording function and calls it where each error is
  caught; the host calls the same function for the two failures it catches
  itself, so the shape has one home. The stderr write needs nothing handed
  in, so a process that forgot the wiring, and the stdio process, are not
  silent. The tracker is a capture function passed where the server is built
  and where the seat read is asked; the package depends on no tracker SDK,
  the way the edition seam takes its host tracker.
- **Recording cannot change the answer.** A console that throws, a tracker
  that throws and a tracker whose promise rejects are all held inside the
  recording function.
- **The fold lives in the data package.** The rule that writes a query error
  as its statement belongs beside the type that carries the parameters, and
  the web server, the backend and the MCP package all already depend on that
  package. The web server's error writer is a caller of it.

## Alternatives considered

- **Record at the host's boundary and leave the MCP package alone** — the
  error is gone by then; carrying it out on the answer would hold "never
  reaches the caller" outside the types, and the stdio process would still
  record nothing.
- **Make the MCP package depend on the tracker SDK** — the stdio process
  initializes none, and the edition seam already shows the shape that takes a
  capture function without knowing the SDK.
- **Register one recorder per process in a module variable** — fewer
  arguments, but a process that forgets to register is silent, and tests see
  each other's registration.
- **Have the stderr write handed in too** — forgetting the wiring would leave
  exactly the silence this decision removes.
- **Copy the fold into the backend and the MCP package** — the rule that
  keeps statement parameters out of stderr would live in three places and
  drift in one.
- **Write only the stage and the error's type, and leave the message and
  stack to the tracker** — a self-hosted deployment with no tracker could not
  tell a pool timeout from a missing relation.
- **Put the organization or the person on the record** — it would help
  triage, and it crosses the line ADR-0247 drew: nothing a request brought.
- **Answer `unavailable` for dependency failures instead of `internal`** — a
  change to what the caller hears, which this decision deliberately leaves
  alone.

## Consequences

- An operator reading the deployment log can grep `mcp internal failure` and
  read which tool or entrance failed, at which step, and why; the tracker
  groups the same failures by stage and tool.
- The record is not rate-limited: while a dependency is down, every failed
  call writes one. The volume is the signal.
- The headline and the stage names are what operators search for. Adding a
  stage is free; renaming or removing one is a change to this decision.
- A path that turns an error into `internal` without passing the recording
  function is silent again. The wrapper's unit test walks every stage it
  knows; a new catch site has to join it.
- What an EE module's own REST handler catches and answers `internal` is that
  handler's to record; this decision covers the core's guard in front of it.
- The backend's limiter letting a request through when its store cannot count
  is not an `internal` answer; its record, with its own headline and its own
  rate, is ADR-0267's.
