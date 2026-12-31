# 0265 — The shared database pool bounds the wait for a connection at ten seconds

Status: Accepted (2026-12-01)

## Context

Every process — the web server, the backend, the worker — reads and writes
through one `pg` pool, built once by `getDb()` in `@matchwire/db`. The pool
lends at most ten connections and, as the library ships, a caller that asks
for an eleventh waits for one without limit.

That wait has one shape that never ends. A transaction holds a connection for
its whole length. If the work inside it asks the pool for a second connection
— a query on the pool's handle instead of the transaction's, a second
transaction, a function handed in from another package that reads on the pool
— it holds one and waits for one. Ten such callers at once hold all ten and
wait for ten more: nobody commits, nobody returns a connection, and every
later request in the process queues behind them. Measured against a real
PostgreSQL with the real client: the ten callers and a bystander's `SELECT 1`
were all still waiting when the measurement stopped, with or without a row
lock involved, and the process recovers only by restarting.

Three bounds were measured against that shape and against its variants (the
second connection wanted by a lock holder; a lock holder waiting on something
outside the database):

- **A bound on the wait for a connection** turned both stopping shapes into
  an error after the bound, and the pool was whole afterwards: the waiters
  fail, their transactions roll back, the connections return.
- **The server's bound on a transaction that sits idle** did not bring the
  process back by itself: the server closes the session, and the pool still
  counts the connection as lent to work that is waiting on the pool. It helps
  only when a transaction waits on something outside the database, and the
  managed Postgres the official deployment uses already sets it.
- **A bound on the wait for a lock** did nothing for the shape without a
  lock, and no measurement says how long a legitimate lock wait is.

## Decision

**The shared pool bounds the wait for a connection at ten seconds.** A caller
the pool cannot serve in that time is rejected with the library's own error —
one text for a caller that queued, another for one whose new connection did
not open.
The number is one named constant beside the pool, the same for every process,
and no environment variable changes it. Ten seconds because the healthy wait
is close to nothing — the worker's concurrency is half the pool, and a request
reads a handful of short queries — while the time to open a first connection
to a managed database that had been suspended is unmeasured and must fit
inside the same bound; a shorter bound risks failing that first caller, a
longer one only lengthens the stop.

Nothing is added for the caller: the rejection is an unexpected error like any
other and travels the paths those already take. A page answers with its error
face and a 500, a tool call with its generic failure, and a job fails its
attempt and is retried on the queue's schedule.

**Work inside a transaction reads through the transaction's handle.** A
function that can be called inside a transaction takes the handle it is given;
it does not reach for the pool. The bound is what keeps a path that breaks
this rule from stopping the process for good; it does not make such a path
correct. The rule crosses the `@matchwire/edition` seam the same way: where
the core asks a registered module a question from inside a transaction — the
organization relationship gate, the Bearer key's publication question, the
hooks before a person is swept — the question carries the transaction, and
the module answers through it.

**The integration lanes refuse the shape itself.** In the six public
integration lanes the shared pool and the two pools of a test's cloned
database carry a guard: a connection asked of a pool from inside a
transaction its handle opened on that same pool is rejected with `PoolReentryError` before it queues, so a path that breaks the
rule turns its own PR's lane red — provided a test of the lane walks it. One
switch in the lanes' shared environment definition turns the guard on, and
where the switch is not set — production, development, a self-hosted
deployment, the unit lanes — nothing is added to the pool or its handle. The
mark is per pool and nothing lifts it: a test that plays a second party while
a transaction it opened is still open plays it on the second pool the harness
lends, which is what another process is.

## Alternatives considered

- **No bound; fix every path instead.** The paths are found one at a time —
  they run through functions a caller hands in or a module registers, which
  reading call names does not find — and some need a product ruling to fix. Until the last one, a single path is enough to stop
  the process for good.
- **A server-side idle-in-transaction bound set by the application.** Measured
  not to restore the process alone. A session `SET` does not survive a
  transaction-mode pooler, a startup parameter is not known to pass one, and a
  `SET LOCAL` costs every transaction a round trip.
- **A lock-wait or statement bound.** Leaves the lock-free shape standing and
  can turn a legitimate wait into an error.
- **A way to run a piece of work outside the mark, or a list of known paths
  the guard lets through.** Either is an entrance product code can call, and
  then something has to watch that it does not; a list invites the next path
  to be entered rather than fixed. A second pool needs neither.
- **An environment variable for the bound, or for the pool's size.** A knob
  with no number behind it and nobody to turn it; when a deployment shows a
  number, the constant changes with that number in hand.

## Consequences

- A used-up pool answers within ten seconds and recovers without a restart.
  The stop is still an incident: the errors name the pool's timeout, and the
  cause is whichever path held the connections.
- A caller that would have waited longer than ten seconds for a legitimate
  reason — none is known — now fails. If a first connection after a suspension
  proves slower than the bound, the first caller sees an error and the next
  succeeds; that measurement decides the number again. The worker reads the
  database while it starts and does not catch that error: a database that
  gives it no connection in ten seconds ends the process, and the platform
  starts it again, where it used to wait.
- Migrations, the job queue's own pool and every script or test-harness pool
  built apart from `getDb()` are untouched.
- A new path that takes a second connection inside a transaction is red in
  the lane whose tests walk it; a path no integration test walks is still
  held only by the bound.
- Work started inside a transaction's callback and left running keeps the
  mark after the commit: the lanes refuse a pool connection asked from there
  too, and the answer is to start that work after the commit.
