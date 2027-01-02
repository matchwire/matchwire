# 0267 — The backend's rate limit lets a request through when its store cannot count, and records that at most once per five minutes without the counted key

Status: Accepted (2026-12-01)

## Context

The backend checks a per-client-IP rate limit on its bearer routes before it
resolves the credential, so a caller guessing credentials is stopped before
the expensive step. The counters live in a shared store when one is
configured, and in the process otherwise (ADR-0031).

When the store could not count, the limiter let the request through. That was
the behaviour, and no decision record said so. It also left nothing behind:
measured on the real app with the real store client pointed at a stand-in
store, a store that refused the connection, one that accepted and never
answered, one that answered 500 and one that answered 401 all let every
request through and produced zero console writes and zero tracker events.
While the store is down the brake on credential guessing is off, and nobody
can tell.

The same measurement showed three things a record has to deal with.

- **There are two ways through.** A store that throws is caught by the
  backend. A store that does not answer is not: the store client's limiter
  gives up after its own time limit and answers "allowed", with a limit and a
  remaining count of zero. The backend took that for a counted answer and
  sent `RateLimit-Limit: 0` and `RateLimit-Remaining: 0` with the request it
  let through.
- **The store client's error message quotes the counted key.** An error the
  store answers comes back as the answer followed by the command that was
  sent, and the command holds the key — the prefix, the identifier, the
  window. The identifier can be a client IP or credential digest. Either
  would identify a particular request source. The client has no switch for this, and the tracker's scrubber does not
  remove an IP.
- **The limiter sits in front of authentication.** Anyone can send the
  requests that pass it. A record written per request could be multiplied
  from outside for as long as the store is down.

## Decision

**When the store behind the backend's rate limit cannot count, the request is
let through, and that is recorded on stderr and to the error tracker at most
once per five minutes, with the number of requests let through. The limiter's
error says what kind of failure it was and never the counted key.**

- **Letting the request through stays.** A store outage must not take the API
  down. This holds for both ways through: the limiter throwing, and the
  limiter giving up on its store. The guard reads the address budget and,
  for a presented bearer secret, the credential budget before resolution.
  It then attempts at most one count (ADR-0277). The first error or timeout
  ends limiter calls for this request. Authentication and authorization
  still apply. The guard records one outcome per request, including a
  successful read that refuses a request before the count.
- **A request that passes because the store failed carries no rate headers.**
  The guard cannot confirm the budget. A timeout does not cancel a remote
  count, so the guard never retries it. The in-process limiter never times out.
- **The record of passing** is one stderr write and one capture. The headline
  is `rate limit fail-open: <cause> passed=<n>`. The cause is a closed
  vocabulary: `error` (the limiter threw) and `timeout` (the limiter gave up
  on its store). `<n>` is how many requests were let through since the
  previous record of either kind, this one included. Under the headline is
  the error folded by ADR-0247's rule — for `timeout`, an error made on the
  spot with a fixed message. The capture is the same error, tagged
  `rate_limit_fail_open` with the cause. What the tracker attaches to and
  strips from an event is ADR-0020's.
- **The record of the store's return** is one stderr line,
  `rate limit fail-open ended passed=<n>`, written the first time the limiter
  answers from its store — allowed or over the limit — after a record of
  passing. `<n>` counts what was let through since that record. It is not
  sent to the tracker and is not written again until the next record of
  passing.
- **When a record is written.** Every request let through adds one to a
  count. If no record of passing has been written yet, or the last one is
  five minutes old, that request writes it and the count starts again. There
  is no timer: the clock is read when a request arrives, and a clock found
  set back behind the last record writes at once instead of staying silent
  until it catches up. The state belongs to
  one limiter in one process; several instances each write their own.
- **What a record carries, and what it never does.** The cause, the count,
  the error. No URL, no route, no path value, no query, no client IP, no
  credential, and no counted key of either kind: the limiter counts a request
  under its client IP or a digest of the resolved credential. It also reads
  the digest before resolution (ADR-0277). Neither key reaches a record. The route is left out on purpose: what failed is the store, not
  a route, and the one request that happened to write the record says nothing
  about the others.
- **The limiter's error names the kind of failure.** The package that wraps
  the store client replaces whatever the client threw with its own error:
  `rate limit store failed: <the thrown error's name>`, followed by the
  system error code in parentheses when the thrown error or one of its causes
  has one; a name or a code that is not shaped like one is not copied. The
  thrown error is not kept as the cause, where a log or the tracker would
  write its message out again. This is ADR-0247's "a message
  that quotes a value is the thrower's to fix", done by the one package that
  holds the client, so every caller of the shared limiter gets the same
  error. A limiter a caller hands to the app throws what it throws; the
  record folds it as it is.
- **Recording cannot change the answer.** A console that throws, a tracker
  that throws and a tracker whose promise rejects are held inside the
  recorder.
- **The two headlines, the cause names and the tag are what an operator
  searches for.** Adding a cause is free; renaming or removing any of them is
  a change to this decision.

## Alternatives considered

- **Stop letting requests through: answer 503 or 429 while the store is
  down** — the brake would hold, and a store outage would become an API
  outage for every caller, which is the worse failure for a product whose
  whole surface is these routes.
- **Reuse the record of an MCP failure answered `internal` (ADR-0266) with
  one more stage** — its headline and stages mean "the caller was answered
  `internal` here". A request let through was not, and a search for that
  headline would return something else.
- **Write the caught error as it is** — the first line holds the client IP.
- **Keep only the part of the store client's message before the command** —
  the store's own words (a wrong password, a quota) would stay readable, but
  the cut depends on how a library phrases a message: the day the phrasing
  changes it either writes the key or writes nothing, silently. ADR-0247
  turned down cleaning messages by rule for the same reason.
- **Remove the identifier from the message by matching it** — independent of
  the phrasing, but an identifier the client escapes inside the quoted
  command no longer matches, and closing that makes two rules where one
  test can pin "the kind only".
- **Hash the identifier before it reaches the store** — an IPv4 hash is
  reversible by enumeration, and every counted key would change to serve a
  log line.
- **Replace the error only inside the backend's recorder** — the error that
  quotes the key is thrown by the shared limiter to all of its callers; the
  place to fix it is where it is thrown.
- **Turn the limiter's giving up into a thrown error** — one way through
  instead of two for the backend, and a caller of the shared limiter that
  does not catch would start failing requests it passes.
- **One record per request, as ADR-0266 does** — there the volume is the
  signal, and the callers are authenticated. Here the requests come before
  authentication, so the volume is whatever an outsider sends.
- **Record only when the state changes** — a store that fails now and then
  changes state on every other request, and a store that stays down writes
  once and then nothing, so a reader arriving an hour later sees no sign the
  brake is still off.
- **One minute, or one hour, between records** — the first record is written
  at once whatever the interval; the interval only sets how often "still
  down" is repeated and the ceiling on tracker events. One minute is 1,440
  events a day; one hour reads an outage's length too coarsely.
- **Separate intervals for stderr and the tracker** — a second number for a
  ceiling of 288 events a day that needs no lowering.
- **Put the route on the record** — see above; it would also need a limiter
  per route.
- **Set the store client's time limit to zero** — the way through by giving
  up disappears, and a request waits on a silent store for as long as the
  store stays silent.

## Consequences

- An operator reading the deployment log can grep `rate limit fail-open` and
  read when the brake went off, why, how many requests passed without a confirmed count, and
  when the store answered again.
- The counts are a floor. A failure that starts within five minutes of the
  last record and stops before the five minutes are up is not written until
  the next failure, whose count then includes it.
- What the store itself answered — a wrong password, an exhausted quota — is
  no longer readable from this side. The record tells "could not reach it"
  (with the system code), "it answered an error", "its answer could not be
  read" and "it did not answer in time" apart; the rest is read at the store.
- A process writes at most one record of passing and one of return per five
  minutes, so at most 288 tracker events a day per process. The tracker may
  fold identical consecutive events further; the stderr lines are where an
  outage's length is read.
- Each of the up to three serial limiter operations can wait up to one
  second (ADR-0269).
- The web app's limiters receive the same error from the shared limiter, and
  the recorder is shared with them; which of them let a request through, and
  what they record, is ADR-0268.
