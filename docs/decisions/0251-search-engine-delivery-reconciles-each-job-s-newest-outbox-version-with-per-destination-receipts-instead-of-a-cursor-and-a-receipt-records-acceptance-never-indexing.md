# 0251 — Search-engine delivery reconciles each job's newest outbox version with per-destination receipts instead of a cursor, and a receipt records acceptance, never indexing

Status: Accepted (2026-11-10)

## Context

ADR-0234 gave every job URL a versioned publication outbox and left the
delivery side — which destination was told what, the retries, the given-up
notices — to "their own ledgers downstream". It also sketched how a consumer
would read the outbox: page a global identity cursor, and cover the rows that
commit behind the cursor "by its own means".

That sketch does not hold up as a design. An identity value is taken when a
row is inserted and becomes visible when its transaction commits, so a cursor
can pass a row that is not yet visible. Every repair is a second mechanism —
a lag margin whose correctness is "commits are faster than the margin", or a
periodic re-sweep of recent rows — plus a cursor table per destination, and
the three have to agree. Meanwhile the property the delivery side actually
needs is narrower than "every event, in order": a search engine is told what a
URL IS, so only each job's newest state matters, and an older event has
nothing left to say once a newer one exists.

Two destinations will read the same outbox — Google's Indexing API and
IndexNow — and they fail differently: one can be rate limited, misconfigured or simply
not set up while the other works. And what a destination returns is an
acknowledgement of a notification. It is not a statement that a URL was
fetched, indexed or dropped, and a record that blurred the two would be read
as a claim the system cannot make.

## Decision

1. **Receipts, one per destination, job and version.**
   `job_publication_deliveries` holds what one destination was told about one
   `public_version` of one job URL: what the notification said (`updated` /
   `removed`), where the receipt stands, what the last attempt met, an
   attempt count and the instants. The primary key is (destination, job, version), so each
   destination keeps its own record and neither reads the other's.
2. **What is due is a reconciliation, never a cursor.** A destination is owed
   every job whose NEWEST outbox version has no receipt there, or a `pending`
   one whose time has come. The outbox writer assigns a job's versions under
   one row lock, so the newest version is a total order per job: a row that
   commits late is simply the newest version at the next read. Nothing waits
   on a margin and nothing is swept twice. An older version is never a
   candidate, so a stale `updated` cannot follow a later `removed` — it is
   never read at all.
3. **Removals first.** Candidates are ordered with the `removed` events
   first, then by the oldest event, so a full page never makes a removal wait
   behind updates. The event's kind orders the candidates and decides nothing
   else.
4. **The newest version carries what there is to say.** Recording a result
   for a version turns that destination's older `pending` and `failed`
   receipts of the same job into `superseded` in the same transaction, and a
   result that arrives for a version older than one already recorded lands
   `superseded` itself. Writers of one destination and job are serialized, so
   two versions written at once cannot each miss the other.
5. **A receipt records acceptance, never indexing.** The statuses are
   `pending`, `accepted`, `unneeded` (this version holds nothing to tell this
   destination), `superseded` and `failed` (given up; an operator can requeue
   it). `accepted` means the destination took the notification. No status,
   outcome or column names a place in search results, and the vocabulary is
   pinned against such a word arriving later. An `accepted` receipt is never
   rewritten: an acceptance is a fact about the destination, even when it
   arrives late.
6. **The receipts stand outside the product.** No FK to `jobs`, like the
   outbox they reconcile against: the receipt of a deleted job's tombstone
   must be writable. The organization FK cascades (the organization ruling).
   A receipt holds no URL, body, person, key, token or response body, so its
   erasure posture is `no_person_data`. One module writes the table; that
   module reads the outbox and is not one of its writers, and it reads no
   table of the product. Whether a job is public is never decided from a
   receipt.
7. **The reconciliation is answered from an index.** The outbox carries an
   index whose keys are exactly the columns the newest-version read selects,
   so that read does not visit the table wherever its pages are all-visible —
   and an append-only table's are, after a vacuum. The destination's receipts
   are read whole beside it. The cost still follows both tables' sizes; the
   constant is what the index buys.
8. **What is said comes from the current read.** For each candidate the
   delivery re-reads `getPublicJobFace` and announces `updated` for the
   `public` arm and `removed` for every other — whatever the event said. A job
   withdrawn after it became a candidate is announced as removed, and a
   `removed` event whose job is public again is announced as an update.
9. **Nothing is sent before the served page shows it.** The database says
   what a job's public state is; only an HTTP request says what the
   deployment serves, and a stale web release, a wrong origin or a wall in
   front of the app make the two differ. So the delivery GETs the public page
   once, anonymously, following no redirect: an update needs 200 without
   `noindex`, a removal needs 404, 410, or 200 with `noindex` (read from the
   `X-Robots-Tag` header, where the application always states it). Anything
   else sends nothing and the job stays owed. A destination that requires the
   page to be gone before it is told so is thereby never told early.
10. **A removal is told once; an update once per version.** When the last
    thing a destination accepted for a job was a removal, a further removal —
    the deadline's sweep after a close, the tombstone after a withdrawal — is
    settled `unneeded` with no call. A removal is sent even to a destination
    that never accepted an update for the URL: a crawler can know a URL from
    the sitemap, and a dead listing that lingers is the worse error.
11. **Only this deployment's public job URL.** A notice names
    `<public origin>/public/jobs/<job id>`, built from the configured origin
    and the one path builder the page and the sitemap use, and checked to be
    exactly that before it is fetched or sent. Nothing else has a way in.
12. **Dark unless told otherwise.** A deployment notifies nobody unless it is
    production — by the same rule the web application answers `noindex` by,
    so a deployment that tells crawlers to stay out never invites them — and
    states a public https origin. A destination is dark until its own
    configuration is present. Dark is silence: no request, no receipt, no log
    line. Configuration that is present and wrong is a fault and is reported.
13. **The destinations do not affect each other.** Each destination's work in
    a fire is wrapped on its own. One that is dark, misconfigured, refused,
    rate limited or throwing leaves the other's fire as it would have been.
    The served page is fetched once per job per fire and shared.
14. **Every outcome settles its receipt.** A server error or an unconfirmed
    page uses an attempt and waits out a jittered exponential backoff; the
    eighth gives up. A rejection gives up at once. A rate limit uses no
    attempt, waits at least as long as the destination asked, and holds the
    whole destination off until then — the wait is the destination's, not one
    URL's. A refused credential uses no attempt and is retried by every fire.
    A fire in which a destination was unauthorized or misconfigured, gave up
    on a notice or threw fails AFTER its receipts are written, with an error
    of destination names, vocabulary words and counts — never a URL, a key, a
    token or a response body.
15. **A fire is bounded and stateless.** The worker fires every few minutes,
    with one attempt per fire — the next fire is the retry — and on a queue of
    its own, so two fires never work the same candidates side by side. A fire
    takes a fixed number of candidates
    per destination and starts none after a fixed time; what it already
    confirmed still leaves. Everything is re-derived from the receipts, so a
    fire that died, or never ran, costs only time. The one repeat it can cause
    is a notice whose receipt was lost with the process: the destination
    hears the same state twice.
16. **IndexNow's key is treated as a secret, served by the host it speaks
    for in a file named after it.** The protocol's key proves that whoever
    submits a host's URLs controls what the host serves; anyone who can read
    it can submit that host's URLs in its place. So the web application
    serves it only in production, only at the root file `/<key>.txt` — the
    path compared with the key byte for byte, and the production server
    refusing (404) a request target that only resolves to a root
    `<name>.txt`, so the file has one spelling — and every submission names
    that file: someone who does not hold the key can read neither the key nor
    where it is served. The fixed `/indexnow-key.txt` answers 404 whatever
    value is set, and the value `indexnow-key` is never a key, so that path
    can never become one. The route is the one core path whose parameter
    carries a suffix (`:indexNowKey.txt`): it takes every root `<name>.txt`
    nothing else answers, answers a bodiless 404 for all but the key's file,
    and shares no URL with a fixed segment that does not end in `.txt` — the
    table's one-owner rule reads the suffix (`CORE_WEB_PATH_FORM`) — and the
    form-content-type gate passes its mutations through as it does the
    catch-all's, so the answer for a file that is not there is 404 whatever
    the request states. The key is
    written in the submission's body and nowhere else: the access log writes
    the route's shape, and the URL on an error-monitoring event has the
    file's name replaced by shape (ADR-0020). A key once served at the fixed
    path was public and is replaced (the maintainer's ruling of
    2026-11-13, first applied to the site host).
    The worker and the web application read the same variable; with no key
    the web answers 404 and the worker's IndexNow is dark, and with a value
    no host may serve the worker is misconfigured. A fire's confirmed
    notices leave in one request — an update and a removal are the same
    request, since the engine fetches the URL and sees which it was — and
    the answer stands for every notice in it. The wire rules live in one
    dependency-free file that another host can take as it is; a key and its
    receipts are never shared between hosts.
17. **Google hears only about JobPosting pages, within a day's allowance.**
    Google's Indexing API takes notifications for pages that carry JobPosting
    structured data, so that destination is told of an update only when the
    page's own projector yields the markup — the one function the page's head
    calls, so "is told" and "carries the markup" cannot drift — and settles
    every other public job `unneeded` without a call; the other destination
    still hears of it. A removal is told for any job that stopped being
    public. Its configuration is a service account's key: the token is
    requested from Google's token endpoint, a constant, never from an address
    the key file names, with an assertion signed by the runtime's own crypto,
    and it lives in the process's memory until it expires. The API allows a
    number of notifications per day on Pacific time; the destination counts
    what it had accepted that day from its receipts, stops updates at four
    fifths of the allowance so a removal always has room, and holds back what
    does not fit without writing anything — the next day's fires find it
    still owed. The count is of acceptances; Google's own 429 remains the
    stop above it.

## Alternatives considered

- **A global identity cursor with a lag margin or a re-sweep** (ADR-0234's
  first sketch): correctness rests on a timing assumption, and the cursor, the
  margin and the re-sweep are three mechanisms that must agree. The
  reconciliation needs none of them.
- **Enqueue a job in the outbox writer's transaction**: a notice would leave
  seconds sooner, but the writer and the deletion tombstone trigger would both
  gain an enqueue, and a sweep for what the queue lost would still be needed —
  the reconciliation is that sweep, and it is enough alone.
- **One row per destination and job, no version**: smaller, but it forgets
  what was accepted when, and "what was this destination told about this
  version" is the question an operator asks.
- **A head table of each job's newest version, kept by the writer**: makes the
  read proportional to the jobs that changed, at the price of a second truth
  the writer and the tombstone trigger must both maintain. An index over the
  ledger buys most of it and adds no writer.
- **A shared receipt for both destinations**: one destination's outage would
  then decide what the other is owed.
- **The key as a public value at the fixed `/indexnow-key.txt`** (the
  protocol's second form, named by `keyLocation`; this record's first
  decision): simpler — no variable segment at the root — and the key is
  published by the protocol's design. But a key anyone can read lets anyone
  submit the host's URLs in its place, and a fixed path tells them where to
  read it. Replaced by the file named after the key (decision 16); the
  variable segment that form was first refused for is bounded by its `.txt`
  suffix, which the route table's one-owner rule now reads.
- **A root parameter without a suffix, or a middleware outside the route
  table**: the first competes with every root path; the second leaves the one
  answer that carries a secret out of the route census, the access log's
  shapes and the secret-path walk.
- **A client library for Google's authentication**: what is needed is one
  signed assertion and one POST; the runtime's crypto covers it with no new
  dependency holding the key.
- **Google's batch endpoint**: a multipart request whose parts fail one by
  one, for an allowance that is counted per URL either way.
- **Trusting the database alone before sending**: it cannot see what the
  deployment serves, and a removal notice for a page that still answers 200
  is the one error a destination punishes.
- **An explicit on/off switch**: the presence of a destination's
  configuration and the deployment being production already say it; a switch
  would be one more state that can disagree with them.

## Consequences

- Turning a destination on for the first time makes every job with a series
  due once, with its current state. Nothing has to be backfilled.
- The outbox is read whole (from its index) at every reconciliation. Its
  growth is the thing to watch; a head table is the known next step and
  changes no contract here.
- A `failed` receipt stays visible until an operator requeues it or a newer
  version supersedes it, so "given up" is never silent and never permanent
  past the next change to the job.
- The receipts grow by one row per destination per delivered version and are
  never rewritten once accepted.
- The fires' own queue has a price: a worker killed in the middle of a fire
  leaves that queue locked until the queue library's own timeout releases it
  (hours, not minutes), and every fire waits behind it. Nothing is lost — the
  fires that follow re-derive everything — but notices pause for that long.
- Should a job be public without JobPosting markup, Google is told nothing
  about it: it is neither an update Google takes nor a removal. The rule that
  makes a job public requires what the markup needs, so no such job exists
  while that rule stands; the destination asks the projector anyway, because
  the rule is another module's to change.
- A failed call that Google counts against the day is not in the receipts'
  count; Google's 429 stops the destination when the two differ.
- The delivery is not in the path of anything a person does. A fire that
  never runs, or whose every notice fails, changes no page, no sitemap and no
  write; the page is right on the next request either way, and the notice
  only follows it.
