# 0268 — The web app's soft rate limits and auth counters record what they let through when their store cannot count, and org signup refuses

Status: Accepted (2026-12-01)

## Context

The web app applies rate limits in three families, all counted in the shared
store when one is configured (ADR-0031).

- **Soft limits** in front of features a signed-in person uses repeatedly:
  rewriting and interpreting text, the brief guide, registering imports,
  searching a connected source, fetching a favicon, uploading an avatar. Each
  is a courtesy brake, not a correctness gate.
- **The two auth realms' counters**, which the auth library asks before a
  sign-in, sign-up or reset step, a password change and a request for a
  verification or reset mail. They count with the store's own increment
  rather than through the shared limiter.
- **Org signup's two limits**, on applying and on completing. Applying sends
  one mail to an address the applicant typed, so the limit on applications is
  also the limit on that mail.

ADR-0267 decided what the backend does when the store cannot count, and left
the web app as it was. Measured on the web app's own functions with the real
store client pointed at a stand-in store, "as it was" meant four things.

- The soft limits let the request through in every failure, and left nothing
  behind: no console write, no tracker event.
- The auth counters let the request through when the store answered an error
  or refused the connection, and wrote a warning per request holding the
  store client's error as it came — which quotes the command sent, and the
  command holds the counted key: the client IP and the auth path.
- The auth counters did not stop waiting for a store that accepted the
  request and never answered. The request was neither allowed nor refused;
  it did not return.
- Org signup refused when the store answered an error or refused the
  connection, which is what its own description says. When the store did not
  answer, the shared limiter gave up after its time limit and answered
  "allowed", and org signup took that for a count and went on.

## Decision

**In the web app, a rate limit whose job is to slow a feature down lets the
request through when its store cannot count, and the process keeps one record
of that, in ADR-0267's form. Org signup does not let a request through
uncounted, a store that does not answer included. The auth counters stop
waiting for the store when the shared limiter does.**

- **The soft limits and the auth counters let the request through.** A store
  outage must not take a feature down, and must never turn the auth surface
  into errors. This holds for both ways through: the store failing, and the
  wait for it ending.
- **One record for the whole process.** Every request let through, by any
  soft limit or either auth realm, adds to one count, and the record is
  ADR-0267's: `rate limit fail-open: <cause> passed=<n>` on stderr with the
  folded error, one capture tagged `rate_limit_fail_open`, at most once per
  five minutes; then `rate limit fail-open ended passed=<n>` on stderr the
  first time any of them is answered by the store. The headlines, the causes,
  the tag and the interval are that decision's and are not restated here.
  The record does not say which limit let the request through: they all read
  one store, what failed is the store, and a record per limit would say the
  same thing once each.
- **The recorder is one, shared by the backend and the web app,** and lives
  with the shared limiter. It is handed the process's own fold of an error
  into log lines (ADR-0247) and the process's own tracker capture.
- **What the auth counters hand to the record** is the kind of failure, made
  by the same rule the shared limiter applies to its own errors (ADR-0267),
  and never the store client's error. Nothing the auth counters write holds
  the counted key.
- **The auth counters wait for each step as long as the shared limiter
  waits for its store** (ADR-0269), so every limit in the web app gives up on
  a silent store after the same time. They count on the same client the
  shared limiter counts on. When the wait for the count ends, the
  request is allowed and recorded with cause `timeout`; whatever arrives
  afterwards is dropped.
- **An auth counter that counted but could not set the counter's lifetime**
  judges the request on the count. If that allows the request, it
  is added to the record; a refusal is not. Only a request whose count and
  lifetime were both answered says the store is back.
- **Org signup refuses when the limiter gave up on its store.** It treats
  that answer as the store failure it is and ends the request with the same
  kind-only error, before anything is written, read or sent. The applicant
  sees what they see for any failed send — the form kept, the notice that the
  send did not go through — and can send again once the store answers. This
  refusal is an error the web server reports like any other; it is not a
  request let through and is not added to the record above.
- **Without a configured store none of this applies.** The soft limits count
  nothing and record nothing; org signup counts in the process; the auth
  realms count as the auth library does on its own.

## Alternatives considered

- **Leave the soft limits silent** — nobody can tell that the brakes are off,
  which is the gap ADR-0267 closed for the backend.
- **A second recorder written in the web app** — the headlines and the
  interval would live in two places, and one of them would change alone.
- **Move the recorder to the package that folds errors into log lines** — no
  fold would need handing in, but a data package would own rate-limit
  records, away from the limiter, its timeout mark and its error.
- **Make the limiter's package depend on the folding package** — one argument
  fewer, and a dependency cycle through that package's development
  dependencies.
- **One record per limit, as the backend keeps one per limiter** — the count
  would say where requests passed, and one store outage would write the same
  record once per limit every five minutes.
- **Put the limit's name on the record** — the same objection ADR-0267 has to
  the route: the one request that happened to write the record says nothing
  about the others.
- **Org signup lets the request through on a timeout and records it** — the
  applicant waits and proceeds, and the mail goes out with no limit on it for
  as long as the store stays silent. Org signup already refuses in the other
  failures; a timeout has no reason to differ.
- **A dedicated answer for org signup's refusal (503 and its own wording)** —
  the notice would stop suggesting the applicant's connection, at the cost of
  new copy and a new face decision, for a state the form already survives.
- **Turn the timeout into a thrown error inside the shared limiter, by an
  option** — one line at org signup, and a second shape beside the one
  ADR-0267 chose (mark the allowed answer) for two call sites.
- **Record the auth counters' failures and leave the wait unbounded** — a
  silent store would hold every auth request, and nothing would ever reach
  the record, because nothing would ever be let through.
- **Rely on client cancellation alone** — the client cancels each request
  after twice the allowed wait. The caller must stop waiting sooner
  (ADR-0269).
- **Do not record a lifetime that could not be set** — the count would mean
  "passed with nothing counted" exactly, and that failure would be written
  nowhere.
- **Move the auth counters onto the shared limiter** — the timeout and the
  kind-only error would come for free, and the counting the auth library's
  storage contract was fitted to (increment, then a lifetime set once) and
  every key would change.

## Consequences

- An operator greps one phrase, `rate limit fail-open`, in the backend's and
  the web app's logs alike.
- The web app's count is a total over all of its limits. Which feature was
  affected is not in the record; the store is where the cause is read.
- A web process writes at most one record of passing and one of return per
  five minutes, however many limits are failing.
- While the store does not answer, nobody can sign an organization up, as
  while it answers errors.
- An auth request in front of a silent store waits out one time limit for
  the count and then proceeds. One whose count is answered and whose lifetime
  is not waits for both steps, up to twice that.
- How long any of these waits before letting a request through, or refusing
  it, is the shared limiter's time limit, which ADR-0269 sets.
