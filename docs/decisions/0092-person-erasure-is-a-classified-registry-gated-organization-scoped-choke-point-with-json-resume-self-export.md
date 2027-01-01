# 0092 — Person erasure is a classified-registry-gated, organization-scoped choke point, with JSON Resume self-export

Status: Accepted (2026-07-04, revised 2026-08-05)

## Context

Person data spans mutable content, foreign-key cascades, explicit sweep rows,
and pseudonymous capture — and it does not stop at the database: the import
tray stores resume documents as S3 objects. A deletion implementation
inferred only from the existing schema can silently miss the next table,
person-referencing column, or DB-external write path.
The deletion right (GDPR Art. 17 / APPI), the data-portability surface (Art.
20), and the last-admin invariant therefore need one organization-scoped
application
boundary backed by an exhaustive structural classification. The
coverage-gate pattern: a DB-free test diffs a complete
declaration against `listSchemaTables()` and generated migrations, making an
unclassified table unmergeable.

## Decision

- **Every `schema.ts` table carries an erasure posture** in the central,
  exhaustive registry `PERSON_ERASURE_CLASSIFICATION`
  (`packages/db/src/erasure-coverage.ts`), from the LOCKED six-value
  vocabulary: `identity_root` (persons itself), `erased_cascade` (FK ON
  DELETE CASCADE — directly to `persons`, or transitively via another
  `erased_cascade` table, e.g. `interview_slots` → `candidacies`),
  `erased_set_null`, `erased_in_sweep` (no FK, deleted explicitly by the
  sweep — `chunks` uses this posture, and so does
  `organization_source_connections`: of that table the sweep deletes, tokens
  included, each Google Drive row whose account address is proved to be the
  erased person's, as ADR-0148 defines that proof, and no other row; the
  table declares the `staff` account (ADR-0219), so closing the candidate account of a
  person who keeps a seat deletes none; the sweep also explicitly
  clears `org_staff_invitations` rows addressed to the erased person's
  email — that table's posture stays `erased_cascade` via its
  inviter FK, the invitee email having no FK to carry one; and it sets to
  NULL, on the delivery rows that stay, the ids that open the mail and SMS
  services' own records of the person's notifications —
  `email_deliveries.message_id` and `smtp_response`,
  `sms_deliveries.provider_message_id` — because such a record shows the
  address or the number, so a row that kept its id would lead back to the
  person; each SMS id is read into the job that deletes the provider's
  record before it is set to NULL; those tables' posture stays
  `no_person_data`),
  `pseudonymous_survivor` (opaque token
  columns, survives unlinkably — the ADR-0064/0067 capture posture), and
  `no_person_data`. Each entry declares its person-referencing column(s).
- **The DB-free coverage test is the PR gate** (`pnpm test`): an
  unclassified or stale table fails; a declared CASCADE / SET NULL FK must
  exist in `drizzle/*.sql` (and a transitive target must itself be
  `erased_cascade`); survivor / no-person tables must have NO FK to
  `persons`; a column matching the person-reference naming pattern
  (`person_id`-like, `*_token`) that is not declared fails — a new table
  OR a new person-referencing column cannot merge unclassified. The
  behavioral counterpart is the full-fixture real-DB sweep test
  (`erase-person.integration.test.ts`), keyed to the same registry so the
  fixture must grow with it; it too is a PR gate — the `db-int` CI job
  runs the full `@matchwire/db` integration suite against a real
  ParadeDB on every PR.
- **Erasure goes through ONE transport-facing choke point**:
  `erasePerson(db, context, personId, edges)` in `@matchwire/db` — one
  `withTransaction` transaction, person row `FOR UPDATE`,
  typed refusals with zero writes (`person_not_found` for nonexistent /
  cross-organization / garbage ids — no existence oracle; `last_admin` via
  `guardLastAdmin`, so CASCADE cannot bypass the `LastAdminError`
  invariant), then credential revocation (`revokeApiCredentialsForSubject`: every `api_credentials` row under the
  person's `subject_token` under the erasing organization is revoked BEFORE
  the
  sweep destroys the token ↔ person mapping — the rows survive as
  `pseudonymous_survivor` audit residue), then the non-DB erasure edge,
  then the original sweep in ADR-0064.
  Synchronous and immediate for the database and the object store, no grace
  period, no undo; the one thing left to a queue is the record an external
  provider holds (below). `deletePerson` stays the internal sweep
  primitive (tests, internal callers); it is wrapped, never forked.
  The synchronous ruling is scoped to a scale envelope: it holds while
  per-person CASCADE row counts stay small enough for one transaction; the
  observable triggers that end the envelope, and the split direction to take
  then, are recorded in Consequences.
- **Erasure preserves counts of selection openings per seat.** A new
  selection has no transition (ADR-0089). Without a transition, both
  erasure paths add one to the seat's activity count. They also add one to
  its job funnel count unless a confirmed interview already carries that
  opening. A transition carries both counts on its own. The activity window
  continues to use the first transition when the opening itself has gone.
  Earlier erasures leave gaps where no history survives. Neither an expression
  of interest nor a confirmation establishes the time of opening.

  Keep the counts on the requisition's clock. Recording each selection ID
  would create a lasting link to another record. Keep no such link and no
  erasure time. The rolling window requires finer precision than calendar
  days allow. The sorted deadlines in `erased_selection_counts` let someone
  with outside knowledge infer an opening time, especially on a small seat.
  Keep them internal. Discard each deadline after 720 hours from the opening,
  with equality still counting. Reads exclude it immediately after expiry.
  Writes prune the seat and the hourly sharing sweep prunes all overdue
  seats, even after a missed run. An outage delays physical removal until
  the next successful sweep.

- **Erasure reaches DB-external stores through a REQUIRED injected edge**
  : `NonDbErasureEdges` is the choke point's third, non-optional
  parameter — `deleteStoredObjects` (the S3 objects named by the person's
  `profile_import_sources.ref` keys and avatar refs). The edge runs INSIDE
  the erasure transaction, after credential revocation and BEFORE the
  sweep (which would destroy the refs it is collected from), and is
  fail-closed: an edge error rolls the whole erasure back — DB intact,
  retryable — never "rows gone, object refs lost, orphans forever"; the
  edge is idempotent so a partial external delete before a failure is
  harmless. Sessions need no edge: a session is read from its login row in
  Postgres and nowhere else (ADR-0031), so the sweep ends them. The db
  package takes the edge by injection (no dependency on
  `@matchwire/storage`); the production implementation is the web tier's
  `createNonDbErasureEdges`, which also refuses to erase when stored refs
  exist but S3 is unconfigured (no silent orphaning).
- **A nightly run deletes the stored files that nothing names**
  (`storage:sweep_unnamed_files`, 00:45 JST). The edge deletes the files that
  the rows name when the erasure runs. A file whose row was never written, or
  whose own delete failed earlier, is on no row, so the edge cannot reach it.
  A company's document is on no row either after a failed save, after a failed
  delete or after its job draft was deleted, and the same run removes it.
  The run lists `imports/` and `avatars/`, then reads
  `profile_import_sources.ref` and `thumbnail_ref`, `persons.avatar_ref` and
  `avatar_display_ref`, and `organization_import_sources.ref`. It deletes each
  file that was stored more than 24 hours ago and that none of the five names,
  whether or not its owner still exists. It deletes for good, so it keeps
  whatever it cannot judge: a key that has no known shape, a file without a
  time, and every file when a read fails or `persons` is empty. It runs only
  with `NODE_ENV=production`, which the shipped images set, because
  development checkouts share one bucket and may use different databases. A
  failed delete is counted and tried again the next night; a run whose every
  delete failed fails. Its log carries counts, never a key.
- **A column that names a stored file cannot be left out of that run
  unnoticed.** The run deletes the files of a column that it does not read, one
  day after their upload. `STORED_FILE_COLUMNS` in `@matchwire/storage` is the
  one list of those columns, and the run builds its lookup from it.
  `organization_import_sources.ref` named stored files for months before any
  cleanup read it, and no check failed. So `stored-file-columns.test.ts` in
  `@matchwire/jobs` walks the schema and fails on a text or JSON column whose
  name has a word for a file or a reference, until the column is declared or
  the test says what else it holds. A column with another name is caught at the
  upload: `uploadFile` requires a declared column, so an upload into any other
  does not compile. One gap stays: code that names a wrong declared column, or
  copies a key into a second column with an unusual name. Listing every
  free-text column was rejected, because authors would add lines without
  thinking; searching every text column each night was rejected, because it
  would read whole tables, protected attributes included. The test goes when
  the nightly run goes.
- **The SMS provider's record of a message is deleted by a job that the
  erasure enqueues** (`sms:delete_provider_record`, one per message). A sent
  SMS leaves the destination number and the body in the provider's log, and
  the provider's API deletes one message by the id that the send came back
  with. The erasure transaction reads the ids from the person's own
  `sms_deliveries` and `sms_code_sends` rows — never by number, never by
  listing at the provider, because a deletion there cannot be undone —
  inserts the jobs, sets the surviving ids to NULL and deletes the rest with
  the person, so all of it commits or rolls back together. The worker
  deletes after the commit, from a minute later, over about four days.
  The call cannot run inside the transaction as the object-store edge does.
  The provider refuses to delete a message it has not finished processing
  (Twilio's error 20009; its documentation, read 2026-12-15, asks for at
  least a minute and allows for rare cases of 14 days), so a person who has
  just received a code could not leave; and a credential that may send but
  not delete would keep everyone who ever received an SMS from leaving. What
  this costs is stated, not hidden: when the erasure answers, the provider
  still holds the records, for minutes as a rule. The request itself is not
  lost. Every failure is thrown and tried again, a missing permission
  included, and a job whose attempts are spent stays in the queue, where
  `queue:exhausted_jobs` counts it every morning until an operator fixes the
  cause and reschedules it. Closing a candidate account (ADR-0219) enqueues
  the same jobs, because it deletes the rows that hold the ids of the codes.
  Out of reach: the provider's backups, up to 30 days; a message the
  recipient sent back, whose id never came here; and a sent message whose id
  is on no row when the erasure reads them — accepted just as the erasure
  committed, or its answer or its receipt lost.
- **The delivery rows keep what the mail and SMS services answered, and an
  operator reads it in the database when a person says that a notification mail
  or an SMS did not arrive.** No screen, tool or job shows these columns. The
  only code that uses one of them is the write that stores a report: it compares
  `provider_status`, so that a late report does not move it back.
  - On `email_deliveries`, `smtp_response` is the mail service's reply to the
    mail that it accepted. When the reply carries the service's reference, as
    Resend's does, the reference opens the service's record of that mail, which
    says whether the receiving server took it. `message_id` names the same mail
    in the receiving server's log.
  - On `sms_deliveries` and `sms_code_sends`, `provider_status` is the furthest
    status that the SMS provider reported, `provider_error_code` is the
    provider's code for the reason beside `undelivered` or `failed`, and
    `provider_status_at` is when that report came.
  - The operator finds a notification's row by the person's `subject_token`
    (`notification_deliveries.recipient_token`) and a code's row by
    `person_id`. `purpose` on `sms_code_sends` says which code the row is
    about: the one that verifies a phone number, or the one for the second
    factor. No code uses `purpose` either.
  - The columns answer only for a message that the service accepted. A
    notification that was refused has its reason in `last_error`. A refused
    code leaves no row, and neither does an accepted code when its answer or
    the write of its row was lost.
  - An account mail, such as a sign-in link, a password reset or an invitation,
    has no row. When the mail service accepts one, the web server writes the
    Message-ID and the reply to its log (ADR-0247).
  - An empty `provider_status` means that no report was recorded, not that the
    SMS did not arrive. The mail service keeps its own record only for as long
    as its retention allows.
  - After an erasure the columns no longer answer for that person: both mail
    columns are NULL, the code rows are gone, and the status that stays on
    `sms_deliveries` leads back to nobody. Closing a candidate account deletes
    the code rows too.
- **DB-external PII stores carry the same registry + gate discipline**:
  `NON_DB_PII_STORE_CLASSIFICATION`
  (`packages/db/src/non-db-erasure-coverage.ts`) classifies every store
  that can hold person data outside `schema.ts` — S3 import objects,
  Redis rate-limit counters, Langfuse/OTLP traces,
  Sentry events, the Anthropic Messages API, the OpenAI embeddings API,
  the SMS provider's message log, the mail service's delivery log, the
  browser vendors' push relays, Postgres backups — from the
  LOCKED six-value vocabulary `erased_in_erase_person` /
  `erased_by_queued_job` / `ttl_bounded_residual` / `unwired_no_writes` /
  `operational_retention` / `no_person_data`, each entry declaring its writer files and rationale. A
  DB-free repo-scan test (the PR gate) fails any source file that imports
  a store client (`@matchwire/storage`, `@matchwire/cache`,
  `@upstash/redis` directly — the bypass is scanned too — the
  LLM-provider clients `@ai-sdk/anthropic`, so a second direct provider
  import cannot bypass the `modelFor` choke, and
  `@ai-sdk/openai`, or the clients that carry a message to a
  person: `@matchwire/sms`, `nodemailer` and `web-push`) without being a
  declared writer, and fails stale declarations — a new DB-external write
  path cannot merge without its posture argued in review, and the first
  production wiring of an `unwired_no_writes` store forces its
  reclassification. The self-hosted TEI client (`packages/rag/src/tei.ts`,
  ADR-0024) has zero production callers. The registry therefore classifies
  `tei_self_hosted_inference` as `unwired_no_writes`.
  The first PR to use the client in production must assess retention.
  Reviewers can then check the actual send path to determine whether
  any external service retains the text. Until then, a new category for
  self-hosted inference without external retention would rest on an
  unverified assumption.
- **Self-service surfaces are the person's own act; export has MCP parity,
  deletion is human-UI-only**:
  `GET /profile/export` serves `toJsonResume` of the session's own
  canonical profile as a download (`matchwire-resume.json`) — provided data
  only, round-trip identity asserted on the stored document (ADR-0065). CandidateProfile itself contains no
  email: this authenticated self-export alone passes the current candidate
  session email as a separate `toJsonResume` boundary argument, which may
  project it to the standard `basics.email` slot. Export never consults a
  saved profile email or `persons.email`, and JSON Resume import always drops
  that field, so neither profile editing nor import can mutate the auth
  identity. The candidate data tab states the honest consequences (what is
  erased AND what survives pseudonymously) before the verb, nudges export
  first, and uses the two-step confirmation. Success destroys the
  session. The tab's verb is the candidate door `deleteCandidateAccount`
  (ADR-0219): for a person who also holds an organization seat it CLOSES
  the candidate account along the classification's account axis and leaves
  the person standing; for everyone else it is this choke point's erasure.
  The export is the person's own act, and UI/MCP parity applies to it as to
  every such act. Account deletion (account deletion)
  is the one exception on this surface — with accepting the terms of
  service, one of the two acts only the person in the web UI performs — so
  no MCP tool reaches `deleteCandidateAccount` or `erasePerson`. That
  sentence has a machine face: `ERASURE_DOOR_CALLERS`
  (`packages/db/src/erasure-door-callers.ts`) pins the execution sources
  referencing the two doors and the inner sweep `deletePerson` by identity
  across apps and packages, and the MCP governance wall's import ledger
  carries both doors as rows.

## Alternatives considered

- **Extend `deletePerson` in place with context + guards** — ~10 test
  files call the raw sweep, and the guardless primitive stays useful; a
  separate transport-facing choke point mirrors the repo's discipline
  (`postMessage`, `recordInterest`). Rejected.
- **Per-table annotations colocated in `schema.ts`** — a per-table
  declaration is table-local; erasure
  posture is a cross-cutting claim ABOUT FKs that needs one central
  artifact to diff for exhaustiveness. Rejected.
- **Async deletion queue** — adds a window where a "deleted" person still
  matches; the sweep is already synchronous and transactional, and the
  converge-to-zero reindex handles the only real race. Rejected. The
  rejection is valid within the scale envelope stated in the Decision; the
  scale triggers in Consequences define when to re-argue it.
- **Post-commit deletes (best effort, or an outbox/retry) for a store
  matchwire itself owns** — reports "erased" while S3 copies may survive,
  and buys nothing: the object store deletes an object whenever it is asked,
  with the credential that wrote it. The in-transaction fail-closed edge
  keeps the DB retryable on failure. Rejected for such stores. A record that
  an external provider holds is not one: the provider decides when it may be
  deleted, so there the job is the decision (above).
- **Deleting the SMS provider's records inside the erasure transaction** —
  the erasure could then say the records are gone, but one message still
  being processed, one missing permission or one provider outage would stop
  the whole erasure and leave all of the person's data standing. Rejected.
- **Dropping the columns that only an operator reads** — no feature would
  change, but the database would then say only that a service accepted a
  message. For a mail, the operator would have to search the service's own log
  by the person's address. For an SMS, `provider_message_id` would still name
  the provider's record, but the operator would have to open each record there,
  and no row would say which code it was about. Rejected.
- **Leaving the SMS provider's records to its own retention** — the log
  lists them for 13 months and an export reaches them afterwards, so they
  never expire in a way this product can state, while an API that deletes
  them exists. Rejected.
- **`packages/db` importing `@matchwire/storage` directly** — inverts
  layering (the data package would depend on object storage); the
  required DI parameter keeps the choke
  structural without the dependency. Rejected.
- **Blocking deletion while candidacies are active** — Art. 17 has no
  "mid-funnel" exception; CASCADE + surviving pseudonymous transitions
  already model it. Rejected.
- **Allowing last-admin self-deletion** — silently voids the last-admin
  structural invariant and strands the organization; guidance-to-transfer is
  the honest UX. Rejected. The candidate door no longer reaches the guard
  for a seat holder at all — it closes the candidate account and leaves the
  seat (ADR-0219); the guard stands where the seat is given up.

## Consequences

- A new table must be classified (with its posture argued in review)
  before it can merge; a new person-referencing column on an existing
  table likewise; a new DB-external store-client import likewise (the
  non-DB registry's writer gate). Erasure completeness is structural.
- A new column that names a stored file must join `STORED_FILE_COLUMNS` in the
  change that adds it, or the nightly run deletes that file a day after its
  upload. One bucket serves one database: a second deployment on the same
  bucket would have its files deleted.
- Every UI/API deletion path calls `erasePerson` — never `deletePerson`,
  never raw deletes — or the account-scoped verbs that compose it
  (`deleteCandidateAccount`, `leaveOrganization`; ADR-0219). New erasure-adjacent behavior (e.g. a
  disclosure-log export) extends these surfaces, not the sweep.
- The vocabulary grows additively only; reclassifying a table is a
  reviewed registry edit backed by a migration that changes the FK
  reality first.
- **Scale triggers for revisiting the synchronous sweep** — start the
  rework when ANY of these holds (re-verified against `origin/main`
  2026-07-26):
  - (a) the erasure action's wall-clock p95 exceeds ~5 seconds, or any
    single request reaches the platform HTTP timeout — observable on the
    Sentry auto-instrumented transaction for the privacy-settings delete
    action (no bespoke metric needed);
  - (b) the largest per-person `messages` row count exceeds 10^4 — one
    query: `SELECT sender_person_id, count(*) FROM messages GROUP BY 1
ORDER BY 2 DESC LIMIT 1`;
  - (c) one real erasure failure caused by lock contention or lock waits.

  Direction when triggered: split `erasePerson` INTERNALS into a
  synchronous transaction (refusal checks + credential revocation +
  non-DB edge + marking the person row immediately invisible and
  unmatchable) and an asynchronous idempotent batch sweep enqueued via
  `enqueueJobInTx` (graphile-worker, ADR-0082), following the existing
  `reindexPerson` task pattern. The external contract (signature, typed
  refusals) stays unchanged — a two-way door. That work starts by
  re-arguing and revising this ADR's Async-deletion-queue rejection, not
  by flipping behavior first. Basis for the thresholds: the `messages`
  sender/participant indexes are in place, so the CASCADE is
  index-driven and linear in row count; the ~20 remaining unindexed
  person-FK columns (e.g. `api_credentials.person_id`,
  `evaluation_requests.evaluator_person_id`) all carry per-person row counts far below
  the `messages` scale.
