# 0068 — Notification delivery log as capture: render-at-read, channel abstraction, mutable subscriptions

Status: Accepted (2026-07-02, revised 2026-07-20)

## Context

Stage1 grows several notification surfaces at once. Without a shared seam each UI grows its own
ad-hoc delivery path (loose collection), and "who sent what to whom and when" — an exposure, the one signal
that is unrecoverable after the fact (the matching design) — is lost. The ground this
composes with is already locked: the append-only, PII-free capture layer with
`impressions` (ADR-0064), enum gates over loose text columns (ADR-0065), and the
deny-by-default disclosure gate `canDisclose` with append-only consent (ADR-0067).
A notification is also where person data most easily leaks across organizations:
"you have a new candidate" IS a disclosure.

## Decision

- **The delivery log is capture, and stores no content.** `notification_deliveries`
  shares the capture discipline (ADR-0064: `orgCaptureColumns`, `forbid_mutation()`
  trigger, tokens never person FKs) and deliberately has **no payload/body column**
  — rows carry `kind`/`subject_kind`/`subject_ref` and tokens only, plus two
  ids resolved at publish: the job the event belongs to (ADR-0187) and, on a
  row that names the organization or an endpoint, the one seat the event is
  about (ADR-0149). Content is
  **rendered at read time** through the disclosure gate, so consent withdrawal
  retroactively hides content and rows survive `deletePerson` as unlinkable
  pseudonymous events. A delivery is a kind of impression — recipient × channel ×
  dedupe fact — and the log is a sibling of `impressions`, never a replacement.
  No column joins the two. An impression that a notification causes has the
  surface `notification:<kind>`.
  A row is attributed to the organization the notification **belongs to** —
  the employer side of the event, the same value the gate reads as the viewer
  — never to the recipient's own membership, because a candidate recipient
  belongs to no organization (ADR-0070). That axis is what an employer-face
  read narrows by — and, inside it, by what the staff member who
  reads can see: a row about a job, a chat or a seat is returned to a reader
  that record exists for (ADR-0149). The recipient axis stays
  `recipient_token`, and the two are read separately, never one derived from
  the other.
- **The event states the side it is addressed to, and the row keeps it.** A
  company's read of the log returns the notifications sent to its staff and
  the ones sent to candidates about its records, and several kinds reach both
  sides, so neither the kind nor the organization axis tells a reader which
  one a row is. Every event therefore carries `addressedTo`: `candidate`, the
  person whom the record is about, addressed as that person; or `staff`, a
  member of the organization the notification belongs to, addressed as staff.
  The code that picks the recipient token states it, the TypeScript type
  requires it, and the schema refuses a kind that a module added when it is
  addressed to a candidate. `publishNotification` writes the value to
  `addressed_to` on every row, and the page read of the log returns it. It is a role
  and no person data, so a row stays unlinkable after the person is erased.
  It is never worked out from `recipient_token`, from a membership or from
  the kind, at publish or at read: a membership join would link a table that
  keeps the token without a foreign key on purpose (ADR-0070), and a
  membership changes after the notification was sent. On a candidate's
  connection, the log requires both the person's token and
  `addressed_to = 'candidate'` before pagination. The same person may also
  receive notifications as staff. An older row with no recorded side could
  belong to either role, so the candidate never receives it. A company
  reader who can see the record still receives that row with a null side.
- **One choke point, gate inside.** Every notification flows through
  `publishNotification` (`@matchwire/db`): gated kinds (person subjects, from the
  kind's spec) fold `consent_records` and ask `canDisclose`
  per recipient; a deny writes nothing anywhere (no trace in the recipient organization);
  an allowed cross-organization delivery records its `disclosure_events` row. Dedupe is
  `(recipient, kind, channel, dedupe_key)` — service-global, and deliberately
  NOT following the delivery row's organization axis — **time-independent** (the same
  key delivers once, regardless of `occurred_at` — never month- or
  window-scoped), and publish is idempotent and safe for job retries. The lock
  is the composite PK of the dedicated `notification_dedupe` ledger:
  when `notification_deliveries` became a monthly-partitioned parent
  (ADR-0114), the original partial UNIQUE could not survive on the parent (a
  partitioned UNIQUE must include the partition key, which would weaken dedupe
  to month scope), so `publishNotification` now grabs one ledger row per
  channel `onConflictDoNothing` in the SAME transaction as the delivery row —
  an all-channel loss rolls the whole publish back (`DeduplicatedError`,
  nothing written, no stranded disclosure event). The ledger is append-only
  (`forbid_mutation` — a deleted lock row would re-deliver) and written only
  inside the choke point; the delivery table keeps a non-unique partial
  lookup index for the fast-path skip check.
- **Channels are an abstraction; the row comes first.** The `NotificationChannel`
  interface (`in_app` only in Stage1; its `deliver` is a no-op — the row is the
  inbox item, read models belong to the UIs) is dispatched **after** the delivery
  row commits: a channel failure surfaces but never unwrites the log (row-first,
  at-least-once). External channels are enum additions behind the same
  interface — `webhook` (ADR-0106) and then `email`/`push` used
  this reserved additive path. Slack stays a reserved
  future value. External-channel CONTENT is **rendered at send time**
  (render-at-send): the delivery row stays body-free, the worker re-resolves
  the recipient and renders subject/body from the code-side catalog at the
  moment of dispatch, so erasure and preference changes apply up to the last
  possible instant and nothing personal ever rides a queue payload. Email and
  push workers also re-resolve the owning person's latest `persons.locale` in
  the same organization-scoped send attempt and render the jobs-owned five-locale
  catalog from that value (`en` on a defensive unsupported-value anomaly).
  Locale is never copied onto the delivery/attempt rows or queue payload, so a
  switch after enqueue or between retries takes effect on the next attempt.
- **A staff notice goes out only to the sign-in at its own company.** Email and
  push use the account on the side that the row states. For staff, that is the
  recipient's sign-in at the company that the row belongs to. Email also needs
  the address to be verified and not suppressed. When that sign-in is missing
  or cannot receive, nothing goes out, and no address of a seat at another
  company takes its place. That mailbox is the other company's, and the person could
  not open the link with that sign-in. A row with no recorded side tries only
  the accounts that can receive that kind, candidate first.
  A person who closes their candidate account can keep a staff seat and
  the same browser subscription (ADR-0219). On every attempt, even for a
  notification that only candidates receive, the push worker checks that
  the recipient can still sign in on the addressed side. It skips a queued
  proposal after the account closes and leaves the subscription available
  for staff notices. Staff get one message digest per company, and a
  candidate gets one over all companies.
- **Per-kind channel preferences are a dedicated override table.**
  `notification_preferences` is the per-kind×channel preference center this
  ADR's `subscriptions` deliberately did not become (its docstring reserved a
  "later additive layer"): one row per EXPLICIT departure from the pure-data
  default matrix `NOTIFICATION_PREFERENCE_DEFAULTS` (`@matchwire/schema`) —
  **absence of a row means the default**, so default changes take effect
  without a migration and never override an explicit user choice. Same
  posture as `subscriptions`: mutable, erasable (`person_id` CASCADE), never
  capture; ONE writer `setNotificationPreference`
  (`notification-preferences.ts`, ADR-0101). External channels consult the
  fold in `participates`, BEFORE any delivery row is written — an opted-out
  kind leaves no dead rows. The email, SMS and push workers read the fold again
  at the moment of dispatch. A kind turned off since is a permanent skip,
  recorded on the attempt.
  The candidate-realm settings surface is a narrower, explicit projection:
  `CANDIDATE_NOTIFICATION_PREFERENCE_KINDS` contains only kinds a candidate can
  currently receive. It excludes dormant `scout_received` (zero issuers after
  the scout flow retired) and hiring-side-only
  `interview_slot_confirmation_nudge`; its API rejects either rather than
  persisting an override that cannot affect the signed-in candidate.
- **A kind that a module adds says itself how it goes out.** The core list of
  preference kinds and the core copy catalog know core kinds only. An added
  kind goes out by email and push when its entry has `send`: the subject and
  the body in every language, the page that the link opens, and one way to
  stop the notice. Without `send` the kind stays in the log. The way to stop
  it is one of two. `settingsRow` is a line in the staff notification
  settings, on by default, which several kinds can share. Its choices are
  rows of `notification_preferences` under the line's own key, written by
  `setNotificationPreference`. `askedFor` is for a notice that the person
  asked for on another screen: no setting is read, and the email ends with
  the sentence that says how to stop it (ADR-0147). `send` is plain data, so
  the core keeps the recipient check, the suppression ledger, the retries and
  the dedupe for every kind, and a module cannot send past them.
- **A recorded event of an added kind is never sent later.** A module's
  periodic work publishes the same event again under the same key, and the
  lock is per channel. Without a further rule, a kind that gains `send`, or a
  person who turns a channel on, would receive events recorded long before.
  So `publishNotification` adds no email or push to a key of such a kind that
  already has a row, and a publish that loses the record's lock to another
  one takes no lock for email or push. The rows of one publish are written in
  one transaction, so a send that stopped after its row was written is still
  picked up by the next publish. Core kinds keep the behaviour described
  under Consequences.
- **Subscriptions are a mutable preference, never capture.** `subscriptions`
  is erasable by design — `person_id` ON DELETE CASCADE —
  because a preference must die with its owner; its _effects_ (deliveries,
  impressions) are the capture. The founding consumer, employer saved
  searches, retired with the employer search surface (ADR-0134): the
  `saved_search` kind left the vocabulary together with its columns
  (`criteria`, `name`, `deleted_at`), its name lock and its stored-criteria
  contract — pre-launch there were no rows to keep parsing — and its
  machinery — the soft-delete/undo choke with the bounded in-choke purge
  and the `FOR UPDATE` cap serialization, plus the
  `notifications:evaluate_subscriptions` evaluator task — is removed
  rather than left idle. The one consumer is the market-benchmark
  subscription (its own choke module). `pool_new_arrival` is
  not part of the vocabulary: the subscription kind is a mutable preference
  outside the capture-vocabulary lock, and no creation surface requires it.
  A pool-wide arrivals opt-in can enter additively if a product surface
  needs it.

## Alternatives considered

- **Reuse `impressions` alone as the delivery log** — an impression is a per-item
  ranked exposure for learning (rank/set_hash/ranker_version); a delivery is a
  recipient × channel × dedupe fact with a disclosure linkage. Overloading one
  table corrupts the ranker signal and cannot express deliveries that expose no
  items (an interview slot). They stay siblings that no column joins.
- **Store the rendered payload on the delivery row** — PII in an append-only row
  breaks the erasure posture (ADR-0064); it would also freeze content that consent
  withdrawal should retro-hide.
- **A mutable inbox table as the source of truth** — read/unread is reversible
  mechanism (deferred to the UIs); the send fact is irreversible capture.
- **An external notification platform (Novu/Knock/Courier)** — the self-host
  single-artifact thesis keeps execution on Postgres (ADR-0016/0034); a hosted
  platform can later hide behind the channel interface as an enum addition.
- **A transactional outbox / event bus now** — mechanisms are reversible; Graphile
  Worker on Postgres suffices for Stage1 fan-out. Only the format is the one-way door.
- **Per-feature delivery tables** — exactly the loose collection this seam exists to prevent.
- **Append-only subscriptions** — a preference must be erasable; only its effects
  are capture.
- **Let the module send its own email for the kinds it adds** — no release of
  the core would be needed, but the module could offer neither push nor a
  settings line, and the retries and the suppression check would exist twice.
- **Pass functions in `send`, for example to ask the module at send time
  whether the person still wants the notice** — an entry could then no longer
  be compared, frozen and checked at boot. The cost of plain data is small: a
  notice already queued when the person stops it can still arrive.
- **Declare the side on the kind, and ask the event only for the kinds that
  reach both sides** — fewer publishers change, but a publisher of such a kind
  that forgets the field is refused only at run time, inside a publish that
  runs after commit, logs the error and drops the notification. The rule
  would also have two homes.
- **Work the side out when the log is read** — it needs the membership join
  described under Decision, and it reads the recipient axis from the
  organization axis.
- **Leave the side out of the row and explain it in the tool's text** — for a
  kind that reaches both sides no text can settle a row.

## Consequences

- Profile views query delivery rows and apply the gate at render time.
  The MCP notification reads (a party's own AI) use the same format.
  Saved searches followed this pattern too. ADR-0134 retired saved searches
  and removed the `saved_search` subscription kind with its columns. The
  `new_candidate` notification kind is dormant because its issuer, the
  application door's fan-out to the job's staff, retired with that door.
- `notificationKindSchema`, `notificationChannelSchema`, and
  `notificationSubjectKindSchema` are the exhaustive stored vocabularies.
  Values grow additively. Before launch the maintainer can decide to delete a
  notification kind that nothing sends (ADR-0172 §3). The log is append-only,
  so rows of a deleted kind stay, and rows of a kind that a module added stay
  when that module is not loaded. The page read of the log leaves out every
  row whose kind the running process does not know. The condition stands in
  the `WHERE`, ahead of the `LIMIT`, so the page still fills and the cursor
  still continues. Returning such a row would break the read's closed
  contract for the whole page. The core kinds are written in `@matchwire/schema`,
  and the compiler forces each of them to declare its subject and disclosure
  posture. A loaded EE module may add kinds, and subject kinds of its own,
  beside the core ones: plain data handed to `installNotificationKinds` once,
  before the vocabulary is first read — by the boot that loaded the module,
  as the statement after the load, in every process that loads the edition;
  it checks what the compiler checks for a core kind and fixes the additions
  from the first read on. An
  added kind has one shape — its recipient is the organization's staff, its
  subject is never a person, and it passes no disclosure gate — so nothing a
  module adds can reach a candidate, a person's own webhook endpoint, a chat's
  subject, or the gate; those are derived from the core kinds alone. The
  channel vocabulary is core only. The `recommendation` kind is
  a member with no issuer: matchwire recommends nothing, and the capture
  vocabulary is additive-only, so the value stays in the enum.
- Because content is never stored, every notification reader MUST resolve subjects
  through the disclosure read path — an unscoped renderer is the main misuse risk,
  and the missing payload column makes it structurally awkward rather than merely
  forbidden.
- Send-time locale follows the same body-free rule: browser cookies remain the
  current-request display setting, while candidate `persons.locale` is the
  erasable offline-recipient setting. in_app/MCP reads and thin webhooks remain
  raw and locale-independent.
- The primary key of `notification_dedupe` is
  `(recipient, kind, channel, dedupe_key)`. Changing only the organization
  cannot create a second delivery row. If another channel starts participating
  later, publishing the same event again can add a row for that channel.
  Email and push of an added kind are the exception described under Decision.
