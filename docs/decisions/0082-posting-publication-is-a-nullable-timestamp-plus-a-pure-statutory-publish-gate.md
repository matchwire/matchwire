# 0082 — Market publication and explicit external-publication permission are separate facts

Status: Accepted (2026-07-03)

## Context

Employers use a job-posting editor with a draft → published journey.
Two representation questions decide how every future surface (web UI,
MCP tools, matching, requisitions) sees postings:

1. **How is "published" stored?** ADR-0066 already locks a requisition
   lifecycle (`open/on_hold/filled/closed`) as the future seat state machine
   . A second stored posting-status vocabulary next to it would
   shadow or contradict that machine as soon as requisitions arrive.
2. **Where does statutory requiredness live?** Japanese law (Employment Security Act Article 5-3 · Enforcement Regulations Article 4-2, 2024-04 amendments included — the legal review) requires
   specific working-condition disclosure at recruitment time, but the
   canonical `JobPosting` contract evolves additive-only within major 1
   (ADR-0065): the statutory fields cannot become schema-required, and drafts
   must save half-finished.

## Decision

- **Publication is `jobs.published_at timestamptz NULL`** — published ⇔
  non-null. It is a _visibility fact about the posting document_, not a state
  machine: no status enum is stored, so "state machine" language stays
  reserved for the ADR-0066 requisition lifecycle, which will later wrap
  postings without competing vocabulary. The timestamp also records _when_
  the advertised conditions went live (accuracy under the Employment Security Act accountability) for
  free. Pre-feature rows are backfilled `published_at = created_at` (they
  were matching-visible; deployed behavior is preserved).
- **The first publication is a separate fact that a trigger keeps.**
  `published_at` says whether a job is live now, and a withdrawal clears it.
  `jobs.first_published_at` keeps when the job first went on the market.
  `organizations.first_publication_at` and `first_publication_job_id` keep the
  organization's first publication, also after that job is deleted. The trigger
  `jobs_first_publication` writes them when `published_at` goes from null to a
  value, because an older release can still publish during a deployment or after
  a rollback. The organization's row lock decides between two concurrent
  publications. Never sort timestamps to find the first.
- **A row older than the record stays unknown.** Its
  `publication_history_known` is false and its dates stay null, because it may
  have been published and withdrawn before. A CHECK refuses a date on such a
  row. Never fill one from `published_at`.
- **Statutory requiredness is a pure publish gate over an all-optional
  canonical contract**: `jobPostingPublishReadiness(posting)` in
  `@matchwire/schema` — deterministic, no I/O, a stable 12-item id vocabulary
  (additive to grow, never renamed). It is _enforced in the `@matchwire/db`
  choke points_ (`publishJobPosting`, and `saveJobPosting` on a published
  row — a published posting can never become statutorily incomplete), so no
  caller — web or MCP — can bypass it; the UI renders the identical items as
  the publish checklist.
- **An unpublished job leaves the index, and every read that returns job text
  from the index also checks publication.** `reindexJob` treats `published_at IS NULL`
  exactly like a missing owner (the converging sweep — chunks go to zero). The
  sweep runs in the worker, after the write commits, so the index follows
  `published_at` and does not decide it. A search or a ranking that returns
  job text therefore checks `published_at` itself. The single dense query holds that
  check for the job source, so its callers cannot forget it. The stored match
  rankings are computed without it, and the read that serves them checks when
  it loads the jobs.
- **Publish/unpublish do not append `job_versions` rows** — visibility is
  not posting content; the version ledger records advertised working
  conditions only.

- **External publication is separate, default-off permission storage.**
  `job_external_publications` contains at most one row per job. No row means
  market-only/version0; inserted rows default to the same state. Its migration
  creates an empty table without changing jobs, posting versions, market
  publication or staff visibility. The job/organization composite FK and the
  organization FK prevent crossed ownership; deletion follows the job by CASCADE.
- **Dates record independent facts.** The original employer date, first delivery,
  last content delivery and expiry have no inferred defaults. Indexable permission
  requires non-null original date, expiry and the known policy version. Delivery
  dates remain nullable. The only stored stop reason is withdrawn; null records
  no reason. Neither market publication nor job update time supplies these facts.
- **The permission vocabulary lives in the schema package.** DDL consumes its
  exported mode options and policy literal. Its default export condition points
  at the same synchronous ESM entry for Node22/Drizzle Kit loading, without
  a duplicate vocabulary or alternate build.
- **Storage does not grant permission; one choke pair changes it.**
  `grantJobExternalPublication` / `withdrawJobExternalPublication`
  (`job-external-publication.ts`) are the registered owners of both tables; the
  choke registry rejects any other canonical Drizzle write, with raw SQL and
  arbitrary aliases remaining review limitations. Permission contains no person
  reference, survives person erasure and candidate account-only closure, and
  remains deletable business data rather than capture.
- **The writer composes authority, visibility, DB time and CAS in one
  transaction.** Both verbs parse the whole input with the dedicated
  grant/withdraw schemas (unknown keys refuse first), then run inside
  `withJobExternalPublicationAuthority`: the staff UI and the staff's own
  connected AI enter the same seam with a trusted server reference.
  Administrators follow the same checks. After the authority's person →
  membership → user → credential SHARE locks, the writer locks the
  organization's `jobs` row FOR UPDATE through `jobStaffVisibilitySql`, re-reads
  the same visibility on a fresh statement after the wait, locks the permission
  row and re-asserts credential freshness. Missing, cross-organization and
  staff-invisible jobs are the one answer `job_not_found`; a person-bound
  reference cannot name another person; an unbound key sees only ordinary jobs.
  Grant compares `expectedPermissionVersion` AND `expectedPostingVersion`,
  needs market publication, judges the original employer date (not in the
  future, retained from the first grant) and the expiry (in the future) against
  `clock_timestamp()` after every wait, and treats an identical request —
  mode, policy, both instants at timestamptz precision and the last grant's
  posting version — as a no-op. Withdraw compares the permission version only:
  a changed posting, an unpublished job or a reached expiry never blocks it, and
  an unpermitted or withdrawn job at its current version is a no-op that creates
  no row. Stale versions are the typed `JobExternalPublicationConflictError`;
  every refusal writes nothing. The int4 ceiling refuses a real change and
  admits a genuine no-op. Withdrawal keeps the original date, expiry, policy
  and delivery instants and sets `stop_reason = withdrawn`; the delivery
  instants are never written here.
- **A version and its history row commit together.** A change bumps
  `version` and appends the `job_external_publication_changes` row of the SAME
  version with `changed_at = clock_timestamp()` and the authority callback's
  attribution, inside the same transaction; a failed history INSERT or an outer
  rollback returns the permission as well, and the (job, version) UNIQUE makes a
  second row for one version impossible. The result is the staff reader's own
  projection, never the attribution or credential references. Granting stores
  permission only: readiness and anonymous delivery stay downstream.

- **Staff read permission through the existing visibility boundary.**
  `getJobExternalPublication` takes trusted organization/staff read context,
  never write authority or credential material. One jobs-anchored SELECT applies
  organization and `jobStaffVisibilitySql` while joining permission; missing or
  invisible jobs return null and absent permission defaults off. The twelve-key
  record exposes permission facts and status only, without history or attribution.
  Market-only or withdrawn is not-permitted; otherwise expiry at or before
  `statement_timestamp()` is expired. Mode and dates remain stored facts.
  UTC ISO text with six fractional digits bypasses Date decoding and preserves
  finite instants in the grant input's supported ISO domain. READ COMMITTED reads
  see earlier committed facts; an outer REPEATABLE READ snapshot can retain older
  facts. Statement time advances independently of transaction start and promises
  neither future commits nor physical commit/response time. No reader writes,
  locks, worker or anonymous-readiness certification accompanies this contract.

- **Permission history is durable, pseudonymous business data.**
  `job_external_publication_changes` records each positive permission version once
  per job, with a positive posting version, known policy, grant/withdraw operation
  and DB-generated change time. The composite owner FK and organization FK enforce
  tenancy; the job's deletion removes its history. There is no capture or
  DELETE-refusal trigger.
- **Persist only the internal authority callback's attribution.** The history
  stores subject_token and UI/API/OAuth kind. UI has no credential/client reference;
  API has only the UUID credential ID; OAuth has that ID plus the nonempty bounded
  client reference. SQL enforces this closed combination. There is no FK to a
  person, user, credential or client and no token, hash, hint, contact data or job
  body. Subject, credential and client references are explicitly classified as
  indirect person references: erasure destroys the live person linkage while
  the history survives. This does not claim that every piece of credential
  metadata has been erased. Later staff actions never rewrite earlier facts.
  The actual UI/API/OAuth callback, full person erasure, candidate-only closure
  and credential/client deletion are exercised together in the integration suite.
- **Nothing beyond permission ships with the writer.** Public reading,
  delivery receipts, lifecycle producers and the outbox consumer remain
  downstream; the writer's history rows are the producer-side
  minimum those units extend on the same version series. Readiness is the
  pure schema function below, which the writer never calls.
- **External-publication readiness is a second pure gate over the same
  contract, judged at read time.** `jobExternalPublicationReadiness(posting)`
  in `@matchwire/schema` — deterministic, no I/O, no clock, a stable 7-item
  id vocabulary (`employer_name`, `employer_address`, `employer_contact`,
  `work_content`, `place_of_work`, `wage`, `japan_work_location`; additive to
  grow, never renamed): the six items a recruiting entity discloses on an
  internet posting under the Employment Security Act (MHLW notice
  001358742 — name, address, contact, work content, place of work, wages)
  plus the initial JP-cohort condition that every work location is in
  Japan. The four items the market gate also judges are READ from
  `jobPostingPublishReadiness` by the same id, so the condition for a stated
  wage or a stated place of work exists exactly once. The address is the
  posting's own `hiringOrganization.address` line and the contact its
  `contact` (ADR-0216); both stay optional in the market contract. Unlike
  the market gate, NO choke enforces this readiness: granting stores
  permission only, `saveJobPosting` reads no permission row, and a posting
  that falls short is judged short by its readers — the employer checklist
  (web and MCP calling the same function), the public job page's OFF
  decision, the sitemap's membership test — so permission, content and
  lifecycle remain independent OFF switches and a disclosure missing the six
  items never happens. Policy version 1 is the direct-display policy; an
  inquiry-response policy or another jurisdiction's mapping is a new policy
  version with its own item table.

## Alternatives considered

- **Status enum column (`draft`/`published`)** — stores a new state
  vocabulary that the ADR-0066 requisition lifecycle would later shadow or
  contradict; a nullable timestamp is the smallest additive representation
  and carries the accurate representation timestamp for free.
- **Statutory fields as schema-required** — impossible within major 1
  (additive-only, ADR-0065) and wrong for drafts; the gate encodes
  requiredness where it legally binds (publication), identically for UI and
  MCP.
- **Gate enforced in the UI / transport layer only** — every new caller
  (MCP tools, future imports) could forget it; the db choke points are
  the one place all writers already pass through.
- **Only the sweep, with no check in the queries** — the sweep runs after the
  write, so a query would answer from an index that is behind
  `published_at`.
- **Only the check, with no sweep** — drafts would stay in the index for good,
  and every walk would pass over them. The sweep keeps the check cheap.
- **Delete the chunks in the transaction that unpublishes** — a reindex that
  is running at that moment, a deleted job or a later writer could still leave
  chunks behind, so the queries would need the check all the same.
- **Auto-unpublish on a gate-breaking save** — silently taking a posting
  offline hides a legal state change from the user; the typed
  `JobPostingNotPublishableError` (listing unmet item ids) keeps the human
  in the loop.

- **Let `publishJobPosting` write the first publication** — rejected: a
  publication by an older release would leave no record, and the next one would
  falsely read as the first.
- **Derive the organization's first publication from its jobs** — rejected:
  deleting a job loses the fact, and two open transactions cannot see each
  other, so both would claim to be the first.
- **Reuse market publication as internet permission** — rejected: market
  visibility is already an established fact and cannot imply employer permission
  to external publication. A separate empty table preserves deployed jobs.
- **Infer original/delivery dates from existing timestamps** — rejected: market
  republication and editing cannot establish those independent historical facts.
- **Enforce external readiness at grant time (a mirror of the market gate's
  choke)** — rejected: permission, content and lifecycle are independent OFF
  switches, and closing the path where a later edit drops an item would need a
  second choke in `saveJobPosting` reading the permission row. Read-time
  judgement suffices: a short posting's external face is off, so nothing
  incomplete is ever disclosed.
- **Derive external readiness as a db composite read of permission,
  `published_at` and content** — rejected: the anonymous reader, the staff
  checklist and the sitemap each compose a different shape; one pure function
  keeps the web and MCP checklists identical.

## Consequences

- The MCP editor exposes the identical gate by calling the same schema function and
  db choke points; the publish-item ids are a stable public vocabulary.
- Every external face — the public job page, the sitemap, the staff and MCP
  checklists — calls `jobExternalPublicationReadiness` and never re-derives
  the items; its ids are a second stable public vocabulary beside the
  publish-item ids, and a posting may hold indexable permission while its
  content reads not-ready.
- The anonymous OFF decision has ONE home: `getPublicJobPublication`
  (`packages/db/src/job-public-publication.ts`) — no viewer, no context — is
  the only read an anonymous surface makes. It composes the four independent
  OFF switches (market publication, indexable permission without a stop
  reason, `valid_through` after DB statement time, schema readiness) and
  returns the schema's `PublicJobPublication` (the allowlisted
  `publicJobPostingView` plus the employer's stated dates) or one `null`; the
  public page answers every `null` as one 404. The Google JobPosting
  structured data is `toGoogleJobPosting` over that same model
  (`packages/schema/src/boundary/google-job-posting.ts`), a separate house
  from the lossless schema.org export, and the page's `<head>` and body are
  projected from the one model in one response, so HTML and markup cannot
  disagree. No runtime switch exists: default-off is the four switches.
- Requisitions can wrap postings later without a vocabulary
  migration; if a "scheduled publish" ever arrives, it composes as another
  timestamp rather than a state transition.
- Backfilled pre-feature postings may be published-but-gate-incomplete;
  editing them while published requires completing the statutory items (or
  unpublishing first) — the gate binds at the next write, never
  retroactively unpublishes.
- Every publish/unpublish must enqueue a reindex (visibility changes the
  index); the enqueue rides the choke point's OWN transaction via raw SQL
  `graphile_worker.add_job`: the write and its enqueue commit or roll
  back atomically, and no transport caller can forget or fork the pairing.
