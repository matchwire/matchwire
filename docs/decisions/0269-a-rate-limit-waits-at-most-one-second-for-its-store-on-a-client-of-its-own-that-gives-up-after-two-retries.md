# 0269 — A rate limit waits at most one second for its store, on a client of its own that gives up after two retries

Status: Accepted (2026-12-01)

## Context

Every rate limit that counts in the shared store (ADR-0031) asks the store
once per request, and the request waits for the answer. ADR-0267 and ADR-0268
decided what happens when the store cannot count: the backend's limit, the
web app's soft limits and the auth counters let the request through and
record it; org signup refuses. Neither decided how long the request waits
first.

Measured on the real backend app and on the web app's own functions, with
the real store client pointed at a stand-in store, the wait was whatever the
client's defaults added up to. A store that refused the connection held each
request for 4.3 seconds: the client sent the request again five times, with
growing pauses, before it threw. A store that accepted the request and never
answered held each one for 5.0 seconds, the limiter's default time limit. An
auth step, which asks the store twice, could wait twice that. A store that
answered an error held nothing.

While the store is down, that wait costs every request the limit stands
in front of — every call an agent makes, every sign-in step — and it
buys nothing: the request is let through at the end of it either way.

## Decision

**A rate limit stops waiting for its store after one second. The number
lives in one place, the package that holds the shared limiter, and the
limits count on a store client of their own that sends a request again at
most twice.**

- **One number.** The shared limiter gives up on a store that has not
  answered after one second and answers as ADR-0267 describes: allowed, and
  marked as not counted. The auth counters, which count on the store
  directly, read the same number from the same place for each of their two
  steps. No other product code writes it.
- **A client for counting.** The limits share a Redis client that retries
  twice. The library defaults to five retries. When the store refuses a
  connection, the client makes three attempts in about a fifth of a second.
  The error retains the system code so the caller can log the refusal.
- **The counting client cancels what it sent.** Each request to the store is
  cancelled two seconds after it was sent — twice the wait, derived from the
  one number and written nowhere else. The wait always ends first, so
  cancelling is never what ends it: it closes the connection of a request
  nobody is waiting for any more, and stops the client from sending that
  request again. The cancelling is made anew for each request; one shared by
  every request would, once it fired, fail every later request before it was
  sent.
- **Two mechanisms, on purpose.** The time limit ends the wait on a store
  that is silent or slow. The retry count ends the wait on a store that
  cannot be reached, sooner than the time limit would, and keeps the two
  causes apart in the record.
- **Who lets through and who refuses is ADR-0267's and ADR-0268's.** This
  decision changes when, not what: the same request is let through or
  refused, after at most one second per step instead of five.
- **The number was chosen without production data.** One count is one round
  trip to the store. Against a stand-in on the same machine the client's own
  share of that was tens of milliseconds at most; the network's share in a
  deployment was not measured. One second is long against any healthy round
  trip that was observed and short enough that a person signing in, or an
  agent's client with its own time limit, gets through an outage.
- **How to tell it is too short.** The store shows no outage on its side, and
  the process writes `rate limit fail-open: timeout passed=<n>` followed
  shortly by `rate limit fail-open ended`; where org signup is open, a
  `rate limit store failed: timeout` error is reported while the store is
  answering. Then the one number is raised.
- **It is not a setting.** The record tells an operator whether the number
  fits their store; a deployment that needs another number changes it in
  the one place.

## Alternatives considered

- **Stop asking the store for a while after it fails, and let requests
  through unasked** — only the first request of each pause would wait. The
  count of requests let through would come to include requests nobody tried
  to count; the store's return would be noticed up to one pause late, with
  the limit off in front of a working store in between; and two more numbers
  would need choosing. With the wait at one second the remaining cost is
  small enough to do without it.
- **Count in the process while the store is down** — a brake would remain,
  per instance, and the two ways of counting would need a rule for meeting
  again. ADR-0267 chose to let through and record.
- **Keep the default retries and set only the limiter's time limit** —
  this would simplify configuration. A refused connection would then also wait
  the full second and be recorded as `timeout`, and a `timeout` record would
  stop meaning "the number may be too short".
- **Apply the limit to the backend only** — two numbers, and the web app
  would go on waiting five seconds in front of the same store.
- **End the wait by aborting the request** — one mechanism would both end
  the wait and close the connection. The wait's end would become a thrown
  error, so the record's cause would change from `timeout` to `error`.
- **Cancel at one second, the same moment the wait ends** — the connection
  would close a second sooner. Which of the two fires first would then be
  the client library's ordering of its timers, not a decision, and a store
  that answers in between one and two seconds would have its connection
  torn down on every request.
- **Cancel nothing** — against a store that accepts requests and never
  answers, each request let through left one connection open for about
  fifteen minutes: the HTTP client gave up on the response after five
  minutes, and the store client sent the same count again, twice. Open
  connections grew by one per request, and a store that came back was sent
  every abandoned count at once.
- **Half a second** — half the wait during an outage, with no measurement of
  how much room a deployment's round trip and a fresh connection need.
- **Two seconds** — more room for a slow store, and an auth step that can
  wait four.
- **No retry, one, or three** — none records a single lost request as a
  failure; one is as good as two to a person and tries once less; three
  takes more than half the second.
- **Read the number from the environment** — a dial for a number nobody has
  yet had a reason to turn.

## Consequences

- While the store refuses connections, a request in front of a rate limit
  waits about a fifth of a second; while the store is silent, one second;
  an auth step whose count is answered and whose lifetime is not, up to two.
- A store that is working but slower than one second is treated as down: the
  soft limits, the auth counters and the backend let requests through
  uncounted and record them, and org signup refuses. The same holds for a
  request that could only have been sent on a fourth or later try.
- Requests that arrive together are sent to the store as one, so when that
  one is slow all of them stop waiting together, and each is counted in the
  record.
- A request that was given up on is cancelled about a second later, and its
  connection closes then. While the store is silent, the process holds about
  two connections to it for each request per second it lets through, and
  none about six seconds after the requests stop. Measured against a
  stand-in on Node 22, the HTTP client opened one idle connection in place
  of each one closed; the next request used it, or it closed by itself
  after four seconds.
- The cancelling comes after the wait has ended, so it reaches no caller:
  the record's cause stays `timeout`, and a refused connection stays `error`.
- A store slower than two seconds has each request's connection closed under
  it, and the next request opens a new one. This follows from the mechanism;
  a slow store was not measured.
