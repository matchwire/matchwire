# 0234 — Public job lifecycle flows through one face judgement and a versioned publication outbox with no FK to jobs whose events are hints and whose truth is the current read

Status: Accepted (2026-09-14)

## Context

ADR-0082 made market publication (`jobs.published_at`) and explicit external
permission (`job_external_publications`) separate facts and reserved the
delivery instants and the lifecycle producers for a later unit. Meanwhile the
requisition seat (ADR-0066: `open` / `on_hold` / `filled` / `closed`), the
listing deadline (`valid_through`) and the withdrawal of permission each moved
on their own, and nothing folded them into what an anonymous reader — a
person arriving from a search engine, or the search engine itself — should be
told about one job URL. The public page answered 200 or 404 from the eligible
model alone; the candidate's own Express interest read only `published_at`; and the
search engines that will index these URLs (Google's Indexing API, IndexNow)
need to be told, in order, when a URL becomes public and when it stops being
public — without a stale "public" notice ever overtaking a later "removed".

Three properties had to hold at once. The same close, deadline or withdrawal
must change the anonymous answer on the very next request, with no worker or
cache between. Only the actual recruitment stop may gate a new job-specific
action inside the market — a withdrawn or expired external listing is an
external fact and never a market refusal. And the delivery adapters must read
one ledger with a total per-job order, yet never trust an event over the
current state at the moment they act.

## Decision

1. **One judgement, four arms.** `getPublicJobFace` (`@matchwire/db`) is the
   ONE anonymous judgement of a job URL, decided top-down on the DB clock and
   the current seat: `absent` (malformed or unknown id, no or withdrawn
   permission, short content — one 404 and no oracle), `closed` (the seat
   `filled` / `closed`, or `valid_through` reached — 410), `paused` (a
   permitted job taken off the market, or the seat `on_hold` — 200 with
   `noindex`), `public` (the eligible model). The eligible-model read is the
   `public` arm and nothing else. The two stated arms carry exactly the
   posting's title and the recruiting entity's name, pinned by identity and
   projected by one schema function — no body, wage, contact, address,
   deadline, organization id or version. Staff confidentiality
   (`assignee_only`, ADR-0149) enters no arm. The page, the outbox writer and
   the sitemap read this and never the tables.
2. **The current read is the truth; the worker is not in the path.** The
   deadline is judged by `statement_timestamp()` inside the read, the seat
   by the row as committed; READ COMMITTED means a close, a withdrawal or a
   reached deadline is the new arm on the next request. No cache stands
   between (`Cache-Control: no-store` on the public page), so nothing needs
   invalidating.
3. **Only the actual recruitment stop gates a new relationship inside the
   market.** It gates both sides. While the requisition is `on_hold` /
   `filled` / `closed`, matching serves the job to nobody (ADR-0136), its
   unanswered match cards and proposals stop standing (ADR-0235), the
   candidate's search, its counts and its options leave the job out, and the
   company's proposal of it is refused with `not_accepting`, which names the
   stopped jobs because their state is the company's own knowledge. The
   candidate's Express interest (the application) reads the requisition seat in its
   own transaction, inside the pair lock, and refuses `on_hold` / `filled` /
   `closed` typed (`job_not_accepting`), writing nothing. A reached listing
   deadline, a withdrawn permission or its absence never refuse it — the
   market's job has no deadline — and `saved` / `dismissed` / `withdrawn`
   pass a stopped seat (a withdrawal must reach a closed job too). Nothing is
   deleted at a stop, so reopening the job needs no repair.
4. **A versioned publication outbox with no FK to jobs.** `job_publication_outbox`
   holds, per event, the job id, the organization id, a per-job monotone
   `public_version` (UNIQUE per job), a `kind` that states what the URL IS at
   that instant — `updated` (public now) or `removed` (not public now), never
   a state name — and a DB-clock `occurred_at`; a global identity `id` orders the
   events across jobs and is never a cursor. No FK to `jobs` on purpose: the
   deletion tombstone must survive its job. The organization FK cascades, like every other
   org-attributed table's (the organization ruling admits no third category, and a
   ledger exception would weaken a guard that exists to be universal): a
   organization's deletion takes its URLs' history with it, which is that
   organization's own erasure and not a job's. No person, body, contact or attribution, so the
   erasure posture is `no_person_data` and a tombstone contains no private
   content.
5. **Producers are the chokes, in their own transactions.** Every choke that
   changes an input of the judgement — market publish / unpublish / save,
   external grant / withdraw, the requisition transition — appends one event
   at the end of its transaction by re-reading the SAME judgement, so the
   event and the page cannot disagree at the instant of the write; a
   stateless expiry sweep appends the reached deadlines; the tombstone
   trigger appends the last word after `jobs` loses a row. Transport layers
   never append. A series starts with the `updated` that announced the URL:
   a never-granted job writes nothing, and a `removed` is written only over
   a standing `updated` (a URL never announced is never withdrawn, and a
   `removed` after a `removed` is no change); an `updated` is written every
   time, and it is the ONLY writer of the delivery instants
   `first_published_at` / `content_updated_at`.
6. **Events are hints; the newest version is what is delivered.** The
   delivery side reads each job's newest `public_version` and reconciles it
   with what each destination already holds (ADR-0251); it does not page the
   ledger by its identity id. The per-job total order makes a stale `updated`
   structurally unable to overtake a later `removed`: an older version is
   never read. An event is a hint that the URL changed, and whoever acts on
   one re-reads `getPublicJobFace` first, so the state acted on is the
   current one even when the ledger lags.
7. **One lock order for every producer.** The writer's first statement takes
   the job's `job_external_publications` row `FOR UPDATE` — the row the
   grant/withdraw choke already holds when it calls in — and assigns the
   version under it; a seat transition, a save or the sweep that reaches the
   writer queues behind an in-flight permission change instead of meeting it
   from the other side. No advisory lock, no second order to deadlock against.
8. **Reopening keeps the URL.** A seat reopened or a deadline extended is an
   `updated` on the same job id with the same original listing date the grant
   choke retains; a different recruitment is a different `jobs.id`.

## Alternatives considered

- **State in the eligible model** (`null | { …, state }`): breaks the
  five-key model contract every reader pins and the sitemap's membership
  simplicity; a discriminated union with the old read as its `public` arm
  keeps every existing caller unchanged.
- **A four-state outbox kind** (`public` / `paused` / `closed` / `absent`):
  every adapter maps onto one verb pair (update / remove) and re-reads the
  state anyway; two kinds keep the ledger honest about what it is for.
- **An `AFTER UPDATE` trigger as the one producer**: readiness is a pure
  TypeScript judgement (ADR-0082 keeps it in one home), and SQL would
  re-derive it. Only deletion, which has no TypeScript entrance, takes a
  trigger.
- **Folding events into `job_external_publication_changes`**: that history
  is the permission's version series with attribution; mixing seat, content
  and deadline events would give one version column two meanings.
- **A cache with invalidation** (ETag, CDN purge): there is no cache to
  invalidate; keeping `no-store` is the faithful form of "reflected on the
  next request".
- **Expiry as `paused` (200 `noindex`)**: search engines treat a passed
  `validThrough` as expired and ask for removal; 410 says the same thing in
  HTTP. The employer-side "Posting paused" wording is the staff reader's, not
  the anonymous answer.
- **An outbox with no FK at all, exempted from the organization ruling by a
  ledger entry**: the ruling's worth is that it admits no third category; the
  tombstone needs only to outlive its JOB, and the organization FK's cascade
  is the organization's own erasure.
- **Deadline or withdrawal as a market refusal**: contradicts the ruling
  that only the actual recruitment stop gates new job-specific actions, and
  the market's job carries no deadline.

## Consequences

- The four consumers of the lifecycle — the anonymous page, the candidate's
  own job page, the interest writer and the outbox — share one judgement, so
  adding a lifecycle input means one function change and one producer.
- A producer that forgets to append leaves the ledger behind but never
  makes the page wrong; the adapters' re-read and the sweep converge it.
- The outbox grows monotonically and is never rewritten; what each
  destination was told, the retries and the given-up notices are the
  delivery receipts' (ADR-0251).
- The tombstone is written by the database, so a deletion by any path
  (operator SQL, a future product verb) leaves the material for a removal
  notice; a job never granted leaves nothing, by design.
