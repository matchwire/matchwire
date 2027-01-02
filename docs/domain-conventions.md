# Domain conventions

Part of the canonical agent instruction set, split out of `AGENTS.md`
§Conventions so the root file stays inside every runtime's instruction
injection budget (ADR-0003). This file has the same standing and the same
editing conventions as `AGENTS.md` — it is canon, not commentary. Read it
BEFORE touching product/domain code; the pointer bullet in `AGENTS.md`
§Conventions is the contract that brings you here.

- Pre-launch data posture: the product is unlaunched — schema/behavior changes
  need no retroactive migration of existing rows, and a spec may adjudicate a
  destructive reset instead under the standing decision. Delete
  this bullet at launch. The vocabulary side of the same posture is
  docs/decisions/0172, which spends a one-time licence to break the three
  self-declared additive-only vocabularies across four families (notification
  kinds, API scope members, MCP tool names inside v1, and persisted enum members
  and reference prefixes) — bounded to those and, for every family but the MCP
  tool names, not precedent for a second break. Deleting a further
  notification kind before launch takes a decision of the maintainer that covers
  that kind, recorded in docs/decisions/0172. MCP tool contracts follow
  docs/decisions/0073's pre-launch posture instead: a removal or rename passes
  on the issue's ruling and the PR body's breaking-change declaration until the
  first deployment.
- Legal posture: Stage1 builds on the interim legal working assumptions in
  docs/decisions/0093 (pending counsel verification) — employer-side
  active placement is retired for good (ADR-0134/0135), no
  protected-attribute/proxy facets, candidates are never charged, Stage1 is
  single-country, consent grant and withdrawal are the person's acts —
  performed by the person on the screen or by the person's own
  MCP-connected AI with the required scope. Both paths have the same
  meaning — and the only human-UI-only acts are accepting the terms of
  service and account deletion; matchwire's LLM issues no
  counterpart-effective judgment (assumption 8). Downstream specs inherit
  these as Constraints; relaxing any of them starts with revising that ADR,
  not flipping a flag. See docs/decisions/0093.
  Legal documents (terms / privacy) are env-configured URL + opaque
  version-identifier pairs — unconfigured (the self-host default) means the
  consent step does not exist; configured means both realm session gates
  hold every person with no ledger row at the shell-less consent face on the
  first gated GET of their first session — the staff gate ahead of the
  account-state gates (forced password change, TOTP registration) —
  creation asks for no consent in either realm and no registration form
  (candidate sign-up, org signup completion, invitation acceptance) carries
  a box, and each acceptance is appended through the ONE writer
  `recordLegalAcceptance` into the `legal_acceptances` capture stream (no
  row = not accepted; human-UI-only, never an MCP tool).
  See docs/decisions/0201.
  A revision is announced by changing that env configuration: both realm
  session gates then hold stale persons at a shell-less notice
  interstitial, and the acknowledgement or re-consent appends to the SAME
  ledger through the same writer, distinguished only by entrance
  (`revision_notice` / `revision_consent`) — no mutable "seen" state, no
  notification-channel delivery. See docs/decisions/0202.
- Contracts: `@matchwire/schema`'s canonical Zod contracts (`CandidateProfile`,
  `JobPosting` — strict, versioned, JP terms fields first-class) are the
  only shapes stored, and the shapes the parties talk over; `parse` them at
  every boundary (DB
  writes, queue payloads, MCP inputs). JSON Resume / schema.org are boundary
  projections, never the contract; matchwire data exports under the single
  `x_matchwire` namespace. CandidateProfile contains no email; candidate auth's
  verified email is the contact source, profile writes never mutate identity,
  JSON Resume import drops `basics.email`, and only authenticated self-export
  may project the current session email through a separate boundary argument.
  See docs/decisions/0065 and 0092. Candidacy / requisition /
  employment lifecycles are locked there too: one candidacy
  machine (`canTransitionCandidacy`) plus the candidacy→capture mapping table —
  writers enforce them at every boundary, never invent states or edges. See
  docs/decisions/0066.
- String ceilings: every boundary `z.string()` / `z.email()` / `z.url()`
  taking user, AI, or import input carries a `.max()` — tier defaults live in
  `@matchwire/schema` (`string-limits.ts`); a field that cannot fit a tier
  gets a documented `<FIELD>_MAX_LENGTH`. Frozen read contracts are never
  tightened — ceilings ride the write-boundary schemas
  (`candidateProfileWriteSchema` / `jobPostingWriteSchema`). Keystone identity
  columns (email, currency, locale, time zone) carry DB `char_length` CHECKs;
  free-text columns do not. AI lanes regenerate once then fail — never
  truncate. Guard: `pnpm strings:check` (annotation escape
  `// unbounded-string: <reason>`, shrink-only baseline), wired into
  `pnpm check` and CI. See docs/decisions/0153.
- Vocabulary columns: an enum-like column is `text` — the column is the
  format lock, the value set lives in the boundary Zod contract and extends
  additively without a migration. A vocabulary column carries a DB CHECK only
  when it has writers on more than one side of a boundary; a column with a
  single choke point is bound by Zod alone. The CHECKs that already exist
  stay (a migration that drops them buys nothing), and sibling vocabulary
  columns never split inside one table: a table that CHECKs one of its
  vocabulary columns CHECKs all of them (`interview_slots.status` set the
  precedent; `consent_records` and the two import-source trays follow it).
  The line is drawn in the capture banner of `packages/db/src/schema.ts`.
- Data layer: person/organization identity + the append-only capture layer
  are format-locked (a deliberate one-way door). Org-owned domain tables
  carry a NOT NULL `organization_id` FK; person-owned tables carry no
  organization axis at all — persons are service-global with a global
  `UNIQUE(email)`; capture tables are append-only (trigger-enforced) and PII-free —
  humans appear only as `subject_token`s, never FK'd to `persons`; protected
  attributes live in the dedicated `restricted` Postgres schema. See
  docs/decisions/0064. Every capture row carries `provenance`
  (`observed` / `provided` / `inferred`) — the record of how the event entered
  the system is a contract column of the capture layer and is kept even where
  no reader exists today; it is never dropped as a zero-reader column. Row
  clocks: a table whose rows mutate spreads `...timestamps` (`created_at` and
  `updated_at`); an insert-only, upsert-only or delete+insert table, and every
  append-only table (`APPEND_ONLY_TABLES`), spreads `...createdAtOnly`;
  capture tables take `captureColumns` (`occurred_at` and `created_at`).
  `updated_at` is advanced by every UPDATE that changes the row's content,
  written as `` updatedAt: sql`now()` `` (the database clock) — no `$onUpdate`
  on the helper (a helper-level hook cannot express a deliberate hold such as
  `persons.onboarded_at`, and drizzle never applies it to an upsert's `set`),
  no `new Date()` outside tests, and an UPDATE that deliberately leaves
  `updated_at` alone says why at the call site. An `updated_at` nobody reads
  is not carried on an insert-only, upsert-only or delete+insert table — the
  column comes back when a reader appears; a table that a plain UPDATE changes
  keeps its `updated_at` without a reader, as its row clock; the DB-free
  registry test holds every `APPEND_ONLY_TABLES` member to `created_at`
  alone. ON DELETE for FKs to `organizations`: capture is NO ACTION (an
  organization cannot be deleted out from under its history); an
  organization-owned mutable row CASCADEs; the three conversation tables
  (`threads`, `thread_participants`, `messages`) hold people's own words, so
  their erasure is the sweep's job and they stay NO ACTION;
  `candidacy_decision_records` is choke-guarded append-only and stays CASCADE
  (the same posture as a person's erasure). No organization deletion path
  exists today; the known departures (`trusted_issuers` on NO ACTION,
  `thread_workstates` on CASCADE; the EE journal's own departures are the EE
  side's census) are aligned when that path is designed, not before. An EE
  table never lands in the core journal, and what an EE table's FKs do on
  organization departure is declared on the EE side, one posture per table,
  beside the journal that hand-writes them. FK indexes: Postgres builds no index on a foreign key's referencing
  column. A table that grows person × job (`DELETE_PATH_GROWTH_TABLES` in
  `packages/db/src/fk-index-coverage.ts`) carries, on every FK column to
  `persons` or `jobs`, a non-partial index led by that column, so a person's
  erasure (`erasePerson`) and a job's deletion CASCADE through it without a
  sequential scan (a partial index leads nothing for the rows its predicate
  excludes) — the DB-free coverage test fails the PR on a gap. Every
  other FK column is served by the organization-led composite its
  organization-scoped reads use, and the erasure walk accepts a bounded scan
  there; which tables grow is a judgement recorded in the set, not derived. A
  single-column index that is a strict prefix of another btree index on the
  same table is not carried (the wider index serves the same equality),
  except where every wider index is partial — a partial index holds only the
  rows its predicate admits; the same test holds the prefix class to its
  declared residue. Capture growth is controlled structurally: high-volume
  capture tables are monthly RANGE(`occurred_at`) partitioned parents
  (children are parent-access-only), retention — when a table ever sets one —
  is DETACH, never DROP/DELETE, and every capture table MUST be classified in
  `CAPTURE_PARTITION_REGISTRY`
  (`packages/db/src/capture-partition-registry.ts`) — the DB-free coverage
  test fails the PR on an unclassified table. See docs/decisions/0114. A new choke-point
  system's tables MUST be registered
  in `CHOKE_WRITE_PROTECTION` (`packages/db/src/choke-write-coverage.ts`) —
  the DB-free sweep fails the PR on a direct `.insert/.update/.delete`
  outside the owning module (docs/decisions/0101). A NEW TABLE's census
  counts every registry and standing sweep that enumerates tables — the
  coverage ledgers above, the erasure classification, the test harness's
  truncation list, the tenancy walk's person-owned list, the module-level
  visibility ledgers, and the `.tbls.yml` viewpoint — BEFORE the first gate
  run: each is a deliberate seat, and reading its red as "table missing"
  diagnoses the wrong layer (as happened for SMS delivery and contact sharing). Every one of those
  registries keys on the ONE table-name form `listSchemaTables()` emits —
  `public` bare, other schemas `schema.table` — produced only by
  `qualifiedTableName` (`packages/db/src/schema-tables.ts`); a DB-free
  fixed-point test holds each registry to it, and `.tbls.yml` alone keeps
  tbls's `public.`-prefixed form, normalised by its gate on read
  (docs/decisions/0225).
  An EE table is outside every core registry by construction — the core
  reflects its own schema file and journal, and cannot import the EE package
  (docs/decisions/0037) — so its census is the EE side's own mirror, one
  declared posture per core registry, pinned DB-free from the EE reflection
  and journal. The core states only the rules it relies on. An EE table never
  lands in the core journal. Person data in an EE table sits only in a
  DECLARED seat, carried by a hand-written `persons` FK with ON DELETE
  cascade — the core erasure sweep never walks an EE table, so erasure
  reaches the row through the database or not at all (a column that
  outlives the person is the core's `pseudonymous_survivor` posture: an
  opaque token with no person FK, declared as such). A person's preference
  table (one row per person, no organization axis) carries the `persons` FK
  ALONE and no `organizations` FK: a subscriber who leaves an organization
  keeps the opt-in, and delivery resolves recipients from live memberships.
  An organization-owned EE table carries the `organizations` FK with the ON
  DELETE the EE side declares for it, and a job-keyed EE table carries the
  owner FK `(job_id, organization_id) → jobs` ON DELETE cascade, so the
  row's organization can never disagree with its job's. Choke-write is the
  core registry's shape, declared on the EE side; capture is NOT taken (no
  `forbid_mutation` trigger, no `occurred_at`). The harness `APP_TABLES`
  cannot hold an EE table (the core-only template has none), so the reset
  reaches through the `organizations` and `persons` FKs — Postgres cascades
  TRUNCATE across every referencing table, whatever its ON DELETE — with each
  FK's existence and action pinned DB-free from the EE journal and the reach
  proven once in the EE integration lane. An EE table takes no seat in
  `.tbls.yml`: the community `docs/db` is rendered from the core journal
  alone, and the EE repository renders its own tables; every EE key is the
  `qualifiedTableName` fixed point.
- Schema docs: `docs/db/` (table pages, per-viewpoint ER diagrams) is rendered
  from the migration chain by `just db-docs`; never hand-edit it, and a PR that
  changes the schema regenerates and commits it — the drift guard is the
  `db:docs --check` step of CI's `db-int` job, the one generated-artifact
  gate `pnpm check` cannot cover (it needs a live Postgres and the pinned tbls); check locally with
  `just db-docs --check`. Read it first when you need the shape of the data; the
  canonical schema stays `packages/db/src/schema.ts` plus the migrations. The
  descriptions come from that module: the comment block directly above a table
  or column is applied as its SQL comment at render time, so prose is edited
  there and never in the rendered pages or in `.tbls.yml`. See
  docs/decisions/0166.
- Tenancy: matchwire is a SINGLE SHARED MARKETPLACE — one candidate
  pool that every company meets through the disclosure gate; `organizations`
  is the employer entity, not an isolation boundary. The former POOL+RLS
  isolation mechanism (per-table policies, FORCE RLS, the two group roles,
  the tenancy-mode env switch, the startup guard, the coverage sweeps) is
  REMOVED and must not come back: the db-int
  absence sweep (`rls-absence.integration.test.ts` in `@matchwire/db`) fails
  the PR on any policy, RLS-enabled table, group role, or `pgPolicy`/`pgRole`
  schema declaration. A new table ships with NO RLS DDL and no role grants.
  Organization-level visibility is the disclosure gate's job — it was
  always the semantic layer. The per-table `tenant_id` adjudication
  is fully executed on both sides: person-owned tables carry no
  tenant-family column and org-owned tables carry `organization_id` — the
  db-int tenancy sweep pins both sides and keeps the tenant vocabulary
  extinct. See docs/decisions/0070.
- Organization known names: `organization_known_names` holds the names a
  company is known by (brand/common/English/former names), declared by the
  organization itself, optionally and at any time — written ONLY by the
  `org-known-names.ts` choke (per-org cap, spelling-key folding). A
  declaration is passive SUPPLY for the surfaces that already match names
  lexically — the bounded name search (official name always primary, the
  declared name a quiet “as [name]” attribution), the refusal add-time
  certain match, and the job search's company-name lane
  (`searchJobsForViewer`, which reads the same certain-match name resolution
  as the binding — the whole query IS a company's name up to spelling and
  legal-form variance, never a word merely contained in one — and puts the
  matched companies' published postings first, newest first, the declared
  name carried as the hit's `matchedName`) — and is consulted only
  at those moments: adding or removing one re-matches nothing
  (non-retroactive; the organization's own registration and rename re-run
  the certain match, and the person can review near matches as suggestions). It is
  never a display name and never fuel for the matching engine: the job
  search consumes it as a RETRIEVAL KEY (which postings to fetch), never as a
  ranking feature. See docs/decisions/0203.
- Disclosure: every reader of person/job/capture data takes a mandatory
  `DisclosureContext` (the viewer's organization, from `@matchwire/schema`) — never
  write an unscoped read. Cross-organization surfacing of person data goes through
  the pure gate `canDisclose`, whose consent-stream read is the crossing's own
  record (no receipt row is written; `disclosure_events` carries material
  disclosures only, ADR-0159); consent is an append-only event stream folded by
  `resolveConsentState`; cross-organization visibility is deny-by-default over the
  ordered levels `none < anonymous < full`. Every `consent_records` write lives in
  `consent.ts` and nowhere else — never insert rows directly. Only the
  person's verbs in that module take an actor: the person's
  own `grantConsent` / `withdrawConsent` (grant levels `anonymous`/`full`
  only, every call appends — the fold absorbs
  redundancy) require actor = subject (`actorPersonId === personId`, typed
  `not_self` refusal before any DB access). `grantConsent` runs when an
  organization's request for the person's name is granted: by the person on
  the web, or by the person's own MCP-connected AI with `material:write`.
  The two paths have the same meaning (ADR-0093: the AI is
  the person's means, so consent given through it is the person's consent).
  The actor check binds both to the subject. Today no page and no tool
  calls `grantConsent` without such a request, and none calls `withdrawConsent`:
  only the sharing-end clock closes a grant, and the operation stays as the
  counterpart of the grant. The two COORDINATOR arms take no actor because
  none exists:
  `recordIdentityAutoOpen` executes the person's own standing policy at a
  milestone, and `recordSharingEndConsentClosure` is the sharing-end clock;
  both ride the caller's transaction under the pair lock, and
  their provenance is the row's `grant_trigger` / `end_trigger`, never a
  claimed hand. Stage2+ protected-attribute collection must store its
  authorizing `consent_records.id` in
  `restricted.protected_attributes.consent_ref` (collect nothing without
  it). Search snippets / chunk text are `full`-granularity free text —
  below `full` the ONE projection `projectSnippet` (`@matchwire/schema`)
  hides them entirely (never scrub, never truncate), and the twin
  `snippet-disclosure.test.ts` sweeps fail any search wire contract that
  grows disclosure-level vocabulary without wiring it (the registries
  enumerate the candidate-side search wire only since the employer search
  surface retired, ADR-0134). See
  docs/decisions/0067.
- Person-level disclosure policy (revised ADR-0200): the
  person has ONE response policy per SUBJECT — `identity` (the name,
  defaulting `on_match`) and the contact subjects `email`/`phone` (separate
  shareables with separate lines, both defaulting `on_scheduling`;
  ADR-0214) — the ADR-0159 material enum verbatim, held as the append-only
  `disclosure_policy_records` stream, written ONLY through the
  `disclosure-policy.ts` choke `setDisclosurePolicy` — the setter appends
  its row and writes nothing else, so a policy change is never retroactive
  and never appears on the record rail. Grants that follow the policy are
  written only by the ONE milestone auto-open seam
  (`recordMaterialAutoOpens`): its identity arm
  (`recordIdentityAutoOpen` in `consent.ts`) fires only while the pair's
  consent stream is ARMED — empty, or its latest event a clock-written
  withdrawal (`end_trigger` set; a post-grace reunion is a new epoch)
  — which keeps idempotence and the rule that the AI coordinator's
  automatic opening never overrides the person's explicit act (ADR-0163)
  in one condition, and stamps
  `consent_records.grant_trigger` so the rail can name the reason; its
  contact arm (`recordContactAutoOpens` in `contact-share.ts`, the ONLY
  writer FILE of `contact_share_records`) evaluates each ELIGIBLE contact
  subject independently — email whenever one exists, phone only when
  contact-use — and appends grant-only, value-free rows whose idempotence
  is the `(person, grantee, subject)` UNIQUE (no withdrawal verb exists — a
  delivered contact does not come back, ADR-0214). The same file's second
  arm, `recordContactGrantByAnswer`, is the person's explicit answer to a
  per-item share request (`grant_trigger='request'`) — the one
  door for a pair the fire points already passed; it reads the same
  eligibility gate, no policy, and refuses with zero writes when the
  channel is not registered. The employer-facing reader
  (`getSharedContactsForOrganization`) composes the row with the
  person's CURRENT value through that same gate — a deleted or auth-only
  number reads as nothing — writes no record, and ignores the clock. The
  policy setter and the person's answer to a share request are the
  person's own acts, and the person's own MCP-connected AI performs them
  with `disclosure:write` for the policy and `material:write` for the
  answer (ADR-0093 assumption 6). The employer sees only that
  disclosure follows the person's setting. The chosen stage stays private.
- Sharing-end clock: when EVERY engagement of a (person, org)
  pair has ended — the engagement ledger's own reading, dissolved
  candidacy-less mutuals included, and a selection on agreed terms
  (ADR-0229) counted beside the jobs — and `SHARING_END_GRACE_DAYS` has
  elapsed, the hourly sweep (`sweepEndedSharing` in `sharing-end.ts`)
  closes the pair in ONE transaction: the `full` grant (a `withdrawn`
  consent row stamped `end_trigger`), every living material share
  (`company_withdrawn` rows, same stamp), and the chat
  (`threads.closed_at`, written only by the messaging seam's
  `closeThreadsForSharingEnd` arm) with every agreement record it held still
  awaiting its answer (`lapsed`, the agreement seam's
  `lapseAgreementsOfClosedChats`, ADR-0229), under the pair's conversation
  lock taken before the consent lock. The composing module writes no table
  itself; each leg is the owning module's transaction handler.
  `contact_share_records` is exempt (grant-only, ADR-0214). A closed chat
  refuses `postMessage` on both realms (`thread_closed`), and
  reach/epoch derivations window to history after the pair's last closure
  (`pairSharingClockClosedAt` in `sharing-clock.ts`). Manual "make private
  again" UI does not exist — the clock is the closer, the screens read
  `shareEndsAt`. `resolvePairSharingClock` is the one reading of the pair,
  for the sweep, the Privacy row and both chat kinds. Agreed terms count from
  the person's `proceed`: they are alive while a candidacy on their seat is
  active, ended at the latest `state_changed_at` once every candidacy on the
  seat is terminal, and — with no candidacy yet — alive for as long as their
  chat is open, also after the chat turned to a job, because an interview can
  still be proposed on an earlier topic. Unanswered, declined and lapsed
  records are no selection, and agreed terms without a candidacy whose chat is
  closed count for nothing. Either side can end agreed terms before an
  interview: the person withdraws, or the company passes, with a reason on the
  web and with none through MCP (ADR-0137).
  The company can pass on a job with mutual interest before an interview in
  the same way. `endSelection` is the one entrance for both; its arm for the
  person on a job has no page and no tool that calls it. It takes the pair lock, then
  the seat row, ends the person's running candidacy when the seat has one, and
  otherwise opens a candidacy at the instant of the `proceed` answer, or on a
  job at the instant the interest became mutual (`mutualSince`), and ends
  it in the same transaction; it refuses terms whose chat is closed, a job
  without mutual interest and a seat on which the person's every candidacy is terminal, and it sends nothing for the
  opening. A candidacy it opens needs no open recruitment, no published job
  and no answer to the required screening questions, because nothing starts;
  the company's pass on a candidacy that runs at `applied` still asks for those answers. The clock
  reads that end like any other. A slot proposal takes the seat row before the candidacy too, so it and an end never deadlock. Both
  lock the seat `FOR NO KEY UPDATE`. That lock is enough, because no writer of
  the seat changes its key, and recording a hire locks the candidacy and takes
  no lock on the seat. A proposal
  that read no candidacy before the withdrawal committed reads again under
  the seat lock and is refused. When the person withdrew and then showed
  interest in the job again, `listWithdrawnSelections` (`renewed-interest.ts`) says so from the
  `mutual_interest` outcome later than the withdrawal. The clock then reads
  the job as alive, both sides' lists read it as mutual interest without a
  record, and `endSelection` opens the record it ends at the instant of that
  renewed interest. A later record speaks for the job again. A candidacy that was opened only to be ended
  has no interview slot, and its step from `applied` to the end carries the
  candidacy's own `created_at` (`openedOnlyToBeEndedSql`, the one condition). No
  selection took place on it, so the person's decision log, both reports, the
  person's engagement page and the selection's own page show its end and no
  start. The candidate and employer MCP lists and details expose this same
  condition as `endedBeforeStart`. When true, `appliedAt` dates mutual interest
  in the job or the person's agreement to the terms. The transition from
  `applied` records the end alone. It adds no application or selection start.
  Once the person is erased the rows no longer say it, and the
  company's report shows a start for it. See docs/decisions/0067, 0159, 0200, 0214, 0229.
- Import materials: a candidate's import sources (`profile_import_sources` —
  the original, its owner-only shelf thumbnail, and any extracted full text)
  are never matching fuel: they must not be fed to matching, embeddings, RAG,
  or judge inputs — the matching input is the profile alone, and import-time
  extraction only proposes drafts for human review (the `draft` stays off every
  disclosure path). The material-disclosure kind set is the ONE closed
  `MATERIAL_DISCLOSURE_SOURCE_KINDS` vocabulary in `@matchwire/schema`:
  `file_json_resume`, `file_document`, and `pasted_text`. Only these
  candidate-held originals may pass the ADR-0159 per-material gate, and of
  them only a row with something to hand over — `isDeliverableMaterial` (same
  module): a stored original for the two file kinds, a body for a paste. That
  ONE judgement, on `kind`, `ref` and `content` alone (never the status, never
  whether storage is reachable), is read by the response-policy and grant
  gates, the request-answer gate, the milestone auto-open (policy opens and
  deferred receipts alike), the person's summaries, the employer list and the
  "already shared" reads, and the recorded access; `packages/db`'s
  `material-deliverability.ts` is the read they share. No UPDATE of
  `profile-import-sources.ts` writes those three columns
  (`profile-import-sources-writes.test.ts` reads the `.set(...)` keys with the
  TypeScript parser), so the answer never moves while a row exists.
  Withdrawal and the sharing-end clock alone do not ask: a share already on
  record stays the person's to close, and such a row stays in the person's own
  views only as that record. A URL is a public coordinate, not a gated
  original: registration immediately proposes it as `basics:url`, its snapshot
  remains owner-only shelf decoration, and its only cross-organization path is
  the reviewed profile link. Legacy `lapras` rows are inventory-only. Historical
  append-only consent/access events remain readable. A row with nothing to
  hand over, re-run or not, is neither offered nor accepted by any of those
  gates (`material_not_found`, zero writes), on the screen and over MCP alike.
  Lifecycle is object-first and fail-closed: deleting a material deletes its
  stored objects (original + thumbnail) BEFORE the row and surfaces object
  failures as retryable errors; `erasePerson`'s edge collects `thumbnail_ref`
  beside `ref`. See docs/decisions/0154.
- Material shelf MCP surface: the candidate face carries a shelf read plus
  the two byteless private writes (`list_materials`, `register_material`,
  `retry_material_import`), the per-material policy write
  (`set_material_disclosure_policy`), and the two per-company verbs
  (`grant_material_share`, `withdraw_material_share` — the room's
  "share now" and the shelf's "stop sharing" on the same chokes, the grantee
  resolved from the person's own conversation and never taken as input), and
  what is missing is decided, not pending.
  **The original bytes and any presigned URL have NO tool name**, and absence
  is the refusal: ADR-0171's registration skip makes an unregistered name
  byte-indistinguishable from one that never existed, whereas ANY shipped tool
  would have to distinguish "your material, forbidden" from "not your
  material" and so be an existence oracle. The shelf read answers
  `hasStoredOriginal` about the OWNER'S OWN materials instead — no oracle,
  because `subject: required` pins the subject to the caller — and says the
  bytes open in a browser. Never soften the absence into a stub that refuses
  per call. The company face carries a material the same way for both seats:
  the hiring team's reads (`disclosedMaterials`) and the evaluator's
  (`materials` on `get_evaluation_request_candidate`) hold a row — id, kind,
  label, registration time — and the file opens in a browser on the recorded
  route.
  **Material deletion has no tool name either**: account deletion is one of
  the two human-UI-only acts and the material delete is its object-first
  fail-closed sibling in the web tier (`packages/db` never imports
  `@matchwire/storage`; see §Erasure) — the self-export itself has MCP
  parity (ADR-0092), and what the OUT direction of the bytes rule below
  withholds is the zip's bytes, not the export.
  **Registering BINARY material has no tool name either**: the general
  "No MCP tool takes bytes" rule below applies here unchanged — URL
  and paste carry no bytes, so they need none of it. **File registration
  therefore lives only in the person's own UI (a bytes limitation, not an
  authority line), and the URL and paste arms are NOT a substitute for it**.
  Both arms keep shipping and stay right for their own job —
  either one still reaches the same drafts through the worker's extraction
  lane — so what they cannot stand in for is narrow and OUTWARD: an original
  the employer opens at a milestone. Measured, not asserted.
  `linkOrTextMaterialSpec` is the single generator both arms pass through, and
  it returns the URL itself as the `ref` on one arm and `""` on the other, so
  `hasStoredImportOriginal`'s `imports/` prefix test is permanently false for
  both — an agent-registered material can never HAVE a stored original. Of the
  two arms only `pasted_text` is even in the `MATERIAL_DISCLOSURE_SOURCE_KINDS`
  vocabulary above (a `url` one is refused `material_not_found`), and that sole
  intersection IS served: `materialDeliveryRoute` — the one judgement both the
  chat's materials card and the open route ask — sends a paste to its body inline from
  Postgres, so it needs no object store, and the route appends the
  `viewed`/`downloaded` row BEFORE the body leaves, exactly as the presigned
  arm does. A stored original was never the only deliverable thing; it was only
  the only IMPLEMENTED one. The vocabulary and the delivery path are one set in
  both directions, and `packages/db/src/material-delivery-parity.test.ts` runs
  that judgement over a representative row of every kind rather than trusting
  the upstream `inArray` to keep the two aligned.
  A scanned PDF has no way in at all: there is no OCR here, so an image-only
  document fails permanently with `no_extractable_content`, and a local file
  satisfies no public https URL. The paste arm IS as large as it claims, but
  only since the MCP routes got their own parser. The paste limit counts
  CHARACTERS while the transport counts
  BYTES, and under the 102,400-byte default of the parser that then read
  every route's body a CJK
  paste was refused by the TRANSPORT at 34,078 characters — 56.8% of the
  nominal ceiling — as a `text/html` 413 arriving in front of the named
  `paste_too_long`. `/mcp` and `/mcp/org` now carry their own parser
  (`MCP_JSON_BODY_LIMIT_BYTES`,
  `apps/backend/src/body-limits.ts`), sized on the worst a JSON string can
  cost — 6 bytes per UTF-16 code unit, not the 3 a CJK reading reaches for — so
  a paste at the ceiling arrives whatever the script and the refusal comes back
  BY NAME. **The remaining gap is named, not closed**: nothing here adds a
  file arm, the one-touch upload stays in the person's own UI with the agent
  doing the rest, and closing THAT later means revisiting the division of
  labour itself — not decided here. The avatar's
  proxy-attribute ground does not travel here either, so nothing in that rule
  speaks to a byteless shelf arm. The zip export is not subordinate to
  either: those adjudicate getting bytes IN, and the no-tool-name rule above
  closes the OUT direction whichever way they land.
  Registering a material or retrying its import requires `material:write`.
  A new material follows the
  private policy default, writes no consent event, and notifies nobody.
  Disclosing it afterwards is the person's own act with MCP parity: the
  per-material policy, the grant, and the withdrawal are ADR-0159's three
  consent verbs. The person's own AI needs `material:write` for
  `set_material_disclosure_policy`, `grant_material_share` and
  `withdraw_material_share`. The same scope allows `share_material`
  to answer a request with an ordinary `company_granted` grant.
  The disclosure filter still excludes `url` materials (`material_not_found`).
  **The import-review lane has no tool name either**. The person's
  import tray is six `_action` intents — `apply-import-entries`,
  `apply-import-summary`, `apply-import-label`, `apply-import-name`,
  `apply-import-url`, `dismiss-import-entries` — plus four seams riding on
  shared intents (`importSourceId`/`importEntryKey` on `upsert-entry`, the
  three `import*SourceIds` fields on `update-basics`). All ten are absent by
  name on the same ADR-0171 footing as the bytes, never softened into a
  per-call refusal — that would distinguish "your source, forbidden" from "not
  your source" and be an existence oracle over `profile_import_sources`.
  Three independent grounds, each sufficient alone: (1) **the drafts never
  cross MCP** — the shelf read carries `draftCount` / `resolvedCount` for the
  drafts and no entry CONTENT at all (no fragment, no extracted text, no
  bytes), so every one of the ten would be a blind write or a blind discard of
  an entry the agent cannot read, and making it readable revises
  ADR-0154's trust boundary first; (2) **a tool face adds no capability** —
  the applying verbs run through `saveCandidateProfileSections`, the very
  seam `update_candidate_profile` already writes those sections through with
  `profile:write` (ADR-0081), leaving the face a weak
  alias; (3) **they are not private bookkeeping** — against ADR-0085's
  weak/strong visibility split the five applying verbs pass one of three
  privacy conditions: they write `persons.resume` and `profile_versions`
  (strong state), and `getCandidateProfileForOrganization` returns the LIVE
  resume rather than an application-time snapshot (surfaces to the
  counterpart); only "never notify" holds. `dismiss-import-entries`
  **passes all three** and is recorded as passing — it is excluded on
  ground (1) instead, because discarding an unread entry is irreversible and
  its only value is emptying a human's tray.
  `packages/mcp/src/import-review-absence.test.ts` sweeps the registry, so any
  of the SIX intent names, or an archive/zip export verb, fails `pnpm check`.
  The four seams are FIELD names on web-only intents and are therefore outside
  a tool-name sweep's reach — they stay closed because no tool carries them,
  not because the guard watches them.
  **Precedence when an ADR and an archived spec disagree: the ADR wins, and a
  spec's non-goal never narrows an ADR's enumeration.** The standing instance:
  the archived source materials plan's claim that "materials are human-UI-only" loses to ADR-0159, which
  names the three consent verbs (per-material policy change, grant,
  withdraw) as the person's own acts with MCP parity beside the
  employer-side read — the only human-UI-only acts anywhere are accepting
  the terms of service and account deletion. Reopening this starts with
  revising ADR-0159, not with citing the archived spec.
- Per-material disclosure (revised ADR-0159): the material gate
  (`canDiscloseMaterial`) opens on the fold's recorded `company_granted`
  under whole-profile `full` and reads NOTHING else — the policy and the
  pair's reach are never gate inputs. The setter
  (`setMaterialDisclosurePolicy`) appends its one `policy_set` row and
  writes nothing else, so a policy change is never retroactive in either
  direction: loosening opens nothing toward already-reached pairs (the
  request grammar is their door), narrowing closes nothing already opened
  (`withdrawMaterialShare` — `withdraw_material_share` over MCP — and
  material deletion are the closing verbs).
  Automatic grants are written only by the ONE milestone auto-open seam's material arm
  (`recordAutoOpensCore` in `material-disclosure.ts`) — firing only while
  the material×organization share axis is EMPTY (idempotence and the rule
  that the AI coordinator's automatic opening never overrides the person's
  explicit act, ADR-0163, in one condition) and stamping
  `material_consent_records.grant_trigger` with the reach — and by the
  person's own explicit grant. The same wiring as the identity and contact
  engines above: state is the ledger's fold, writers are the fire points and
  the person's verbs, the policy stream is settings only.
- Share requests (revised ADR-0163): an ask is a TRANSACTION on
  the (organization, job, person) pair axis, never a consent verb —
  `material_requests` is written ONLY through the `material-requests.ts`
  choke in `@matchwire/db` (five origins: `declaration`, `adhoc` — filed
  by a staff member or their own AI from the candidate detail page or the
  chat — `offer` — a code name kept for the row: the AI coordinator's own
  identity ask when a candidacy reaches `offered` while the name is still
  closed — `interview` — the AI coordinator's contact asks, filed by
  `fileInterviewContactRequests` inside the slot choke's confirm
  transaction, one contact ask per channel the ledger does
  not hold, once per pair × job × channel — and `company_stage` — the
  AI coordinator's asks for the name and for each contact channel at the stage
  the organization set, filed by `fileCompanyStageRequests` as the last arm
  of `recordMaterialAutoOpens`; one
  `open → fulfilled | declined` machine). The organization's two stages are
  `organizations.name_request_stage` and `contact_request_stage`, written
  only by `setSharingRequestStages` in `org.ts`, which refuses an actor who
  is not an administrator of that organization. The setting only files a
  request: a `company_stage` ask is filed when the item's record is closed
  and the organization has no open or declined ask for that item to the
  person, from any origin, on any seat
  (`material_requests_company_stage_unique` decides a race). Saving the
  setting files nothing; the next reach of a milestone reads it. At the
  reach of `offered` the name is left to the `offer` ask. The setting opens
  nothing, and no transition, eligibility rule or posting reads the setting
  or the row. An `adhoc` ask names its
  requester, and `fileMaterialRequest` reads that person's
  `org_memberships` row in the asking organization before it reads the job
  (ADR-0185): without the row it refuses `person_not_found` and writes
  nothing, and any role on the roster may ask. The asked
  `kind` is a material kind or a subject kind (`MATERIAL_REQUEST_KINDS` =
  `JOB_MATERIAL_KINDS` ∪ `MATERIAL_REQUEST_SUBJECT_KINDS` — `identity`,
  `email`, `phone`); a subject row carries no detail, stage, or resolved
  material (`material_requests_subject_kind_check`), and
  `JOB_MATERIAL_KINDS` never grows a subject — a posting cannot declare a
  name or a channel. Answering by share lands as the ordinary grant on the
  asked subject's own stream through its existing choke —
  `company_granted` (`fulfillMaterialRequestByGrant`) for a material, the
  person's explicit `granted`/`full` with `grant_trigger` NULL
  (`fulfillIdentityRequestByGrant` → `grantConsent`) for the name, a
  `grant_trigger='request'` ledger row (`fulfillContactRequestByGrant` →
  `recordContactGrantByAnswer`; `contact_not_registered` with zero writes
  while the channel is unregistered) for a contact channel — appended even
  over the person's own standing withdrawal (an explicit act), reading and
  writing no policy; declining writes NO consent event, and a declined
  declaration never regenerates (ADR-0109). Asks are windless (no open row
  / born-fulfilled `delegation`) exactly when the asked subject's RECORD
  already answers — a material open toward the asking organization, the
  pair's consent fold at `full` (`pairWholeProfileLevel`), or the (pair,
  subject) row in the contact-share ledger (`contactRecordOpen`) — never a
  policy × reach synthesis, and never for a reason the ask can
  see; declaration
  evaluation rides the ONE `recordMaterialAutoOpens` seam — never a second
  enforcement point. Over MCP, answering a request needs `material:write`.
  The candidate's AI can use `share_material` to grant access or
  `decline_material_request` to decline. The staff member's AI also
  needs that scope within its role to call `request_material`. It can
  request only kinds of materials. The AI coordinator asks for a name or
  contact details at the configured stage. See docs/decisions/0163.
- Notifications: every notification flows through the ONE choke point
  `publishNotification` in `@matchwire/db` — never write `notification_deliveries`
  (or its `notification_dedupe` lock ledger) directly.
  Delivery rows are append-only, PII-free capture with no payload column:
  render content at read time through the disclosure gate. A row is attributed
  to the organization the notification BELONGS to (the employer side of the
  event) — the axis an employer-face read narrows by, never the recipient's
  membership. A candidate's connection reads rows across organizations
  where `recipient_token` matches the person and `addressed_to` is
  `candidate`. It skips staff notices and older rows with no recorded side
  before pagination. Every event states the side it is addressed
  to (`addressedTo`: `candidate` or `staff`) where the code picks the
  recipient, the row keeps it in `addressed_to`, and nothing works it out
  from the token, a membership or the kind (ADR-0068). Email and push to staff
  use only the sign-in at the row's organization, never one at another. An employer-face read of the rows
  also names the staff member who reads (`listNotificationDeliveriesPage`
  takes `reader` with `organizationId`, or neither) and returns the rows
  whose job, chat line or seat that reader can read (ADR-0149); a
  credential bound to no staff member reads as nobody. A row about a line of
  a chat is returned only when the line its key names is a line of that
  reader's own page of the chat at the read, read on the line's own stamp
  and never on the row's `occurred_at`: a message (`message_received`,
  `messageNoticeOnPageSql`), an answer to agreed terms whose record and
  answer are both of periods the reader reads (`agreement_answered`,
  `agreementAnswerNoticeOnPageSql`), a request for another job that is a
  request line of the page (`proposal_requested`,
  `proposalRequestNoticeOnPageSql`, ADR-0231). A fire point of those kinds
  therefore always writes the key. A row that names the
  organization or an endpoint keeps the one seat its fire point handed over
  (`seat_job_id` or `seat_agreement_id`, never `job_id`), a kind marked
  `seatScoped` is refused without one, and a row about an endpoint that
  names none — a person's own endpoint's — is returned to no staff reader. That anchor is a CONTRACT, not a
  default: `notificationEventSchema` requires the `organizationId`, the
  shared `organization_id` capture column is NOT NULL, and the disclosure
  gate reads it as the viewer — three faces of one invariant. A person-only
  event (one with no employer side anywhere) never rides the notification
  spine: it surfaces where the event lives — ADR-0202's session
  interstitial is the standing ruling. The first person-only event that
  needs a human channel (email/push) is a NEW adjudication made with that
  live consumer — a person-anchored publish path or a spine revision — never
  a quiet loosening of the anchor. The dedupe ledger does not follow:
  its lock is service-global. Channels implement the
  `NotificationChannel` seam (the five core channels, and the `webhook`
  channel the EE module registers for `notificationChannelBundleSlot`;
  further channels are additive enum values); a notification
  preference is not a core table — the one opt-in that exists, the
  market-benchmark subscription, is the EE journal's person-owned preference
  row (the EE posture above), and the employer search surface's
  `saved_search` kind left with its columns (ADR-0134) — and the
  `new_candidate` notification kind is DORMANT: its issuer — the
  candidate-side application door's full-staff fan-out — retired, the record
  opens on the employer's own proposal, and the member stays in the enum
  only so already-delivered rows keep reading. The kinds written in
  `@matchwire/schema` are the core ones; a loaded module adds kinds beside
  them only through `installNotificationKinds`, once, before the vocabulary
  is first read — every boot that loads the edition calls it as its next
  statement (`scripts/edition-boot-points.test.mjs`) — and an added kind is always addressed to staff, never about a
  person, and ungated — what a candidate can receive is derived from the core
  kinds alone. An added kind goes out by email and push only when its entry
  has `send`, and email or push never joins a key of such a kind that is
  already recorded. Ask `externalNotificationSettingFor` what decides email
  and push for a kind, never the core list of preference kinds. Read a kind's spec with `notificationKindSpec` and the list
  with `notificationKinds()`, never from module scope: the additions are
  fixed from the first read on. The page read of the log
  (`listNotificationDeliveriesPage`) leaves out a row whose kind is not in
  that list — a kind that left the vocabulary, or one of a module that is not
  loaded — in its `WHERE`, ahead of the `LIMIT`, and never deletes the row; a
  new read of stored kinds that answers through the closed list does the same.
  See docs/decisions/0068.
  Every core kind carries a work classification in the exhaustive
  `NOTIFICATION_WORK_CLASS` canon (`@matchwire/schema`, ADR-0147) — four
  work classes plus `announcement`, arm-mapped for the two sub-event kinds —
  and an added kind declares its one class in its entry.
  An announcement kind (or arm) never rides the human channels (email/push):
  the preference rows admit only work-armed kinds, and arm-split kinds
  select channels at the fire point. The one exception is an added
  announcement whose recipient asked for it on another screen
  (`send.control.askedFor`); machine channels (webhook/in_app/MCP
  reads) carry every class.
  Human settings surfaces are realm projections of those rows, never the
  global list verbatim: the candidate API and UI admit only
  `CANDIDATE_NOTIFICATION_PREFERENCE_KINDS`, excluding dormant or
  hiring-side-only kinds that the signed-in candidate cannot receive.
  Publish seams default their `channels` parameter to `defaultChannels()`
  (`packages/db/src/notification-channels.ts`: the core channels, then the
  channels a loaded EE module registered for `notificationChannelBundleSlot`,
  read at each publish) — an in_app-only publish is an
  intentional exception documented at the fire point (currently only
  `webhook_endpoint_disabled`).
  Outbound webhooks push each delivery as a THIN signed event —
  ids/refs only, `Matchwire-Signature` HMAC, at-least-once, unordered, bounded
  retries with auto-disable; endpoint CRUD goes through the EE module's
  endpoint choke points (server-minted show-once
  `mw_whsec_*` secret, every URL through `assertFetchableUrl`). See
  docs/decisions/0106. An endpoint belongs to ONE job (`webhook_endpoints.job_id`
  in the EE journal, identified by URL within the job; the human face is the
  EE web bundle's Webhook panel on the job settings tab), every verb composes
  the actor's `jobStaffVisibilitySql`,
  and the event's job axis is resolved ONCE in `publishNotification`
  (`resolveNotificationJobId` → `notification_deliveries.job_id`: a job
  subject's ref, a candidacy's requisition, a person or thread subject's
  fire-point `subject.jobId` — for a thread, the job of the period the line
  the event is about was written in, none for a period on agreed terms; the
  resolver reads no chat row) — the EE module's webhook channel
  selects per job × kind on that column, an event with no job never fans out,
  a row reaches the job's endpoint only when the delivery log serves it to
  every reader of the job (`notificationDeliveryServedToEveryJobReader`,
  asked from `deliver` on the publish's own handle; docs/decisions/0149),
  the delivered and stored kinds are the derived `jobScopedNotificationKinds()`,
  and a new subscription picks from `subscribableJobScopedNotificationKinds()` —
  the same set minus the kinds whose fire points retired (the spec's `dormant`
  mark; docs/decisions/0187; the community edition has no job webhook channel,
  task, tool or panel). The person-axis mirror `person_webhook_endpoints` —
  a candidate's OWN egress configuration, dying with its person (CASCADE) —
  goes through the `packages/db/src/person-webhook-endpoints.ts` choke
  points with the same show-once `mw_whsec_*` and `assertFetchableUrl`
  discipline, and its subscribable kinds are the derived
  `CANDIDATE_NOTIFICATION_RECIPIENT_KINDS`. Its delivery is the additive
  `person_webhook` channel (`packages/db/src/person-webhook-channel.ts`, a
  core channel of `defaultChannels()`): participation resolves the event's `recipient_token`
  to a person and selects THAT person's active endpoints per the row's
  `kinds[]` filter (NULL = all candidate-receivable kinds) — the recipient
  pin is the predicate itself, so no other person's endpoints are ever in
  the search set, and no preference-matrix row gates it (a machine channel,
  like the organization axis). The worker
  (`packages/jobs/src/deliver-person-webhook.ts`) mirrors the job-axis one —
  shared HMAC signing, send-time `assertFetchableUrl` re-guard, transient
  throw/permanent fast-fail — over the `person_webhook_deliveries` attempt
  log (UNIQUE `(endpoint_id, notification_delivery_id)` idempotency anchor)
  with the SAME counter breaker threshold, tripping into an in_app-only
  `webhook_endpoint_disabled` alert to the owner person; the payload is the
  independent `personWebhookEventPayloadSchema` 1.0.0 — the thin event
  WITHOUT a `jobId` (a person's event stream has no job axis). The worker
  re-reads only the endpoint at send time — its state, its URL and its list
  of kinds — never the notification's subject:
  the event copies the `notification_deliveries` row, so an
  `interview_reminder` or `interview_slot_response_nudge` queued before the
  interview was cancelled or the slot answered is still posted, and the
  receiver reads current state itself. The channels that land in front of
  the person (`deliver-email`, `deliver-sms`, `deliver-push`) re-read the
  slot through one shared read
  (`packages/jobs/src/notification-slot-eligibility.ts`) and drop the send
  once the slot left the state the notification is about — a reminder needs
  a confirmed interview that has not begun — because a person cannot read
  current state before a mail, a text or a device notification reaches
  them; the channels that copy the notification row (the in-app list,
  webhooks) do not drop. The same three workers also re-read the person's
  setting for the kind and the channel through one shared read
  (`packages/jobs/src/notification-preference-recheck.ts`) and drop the send
  once the person has turned it off. The push worker also drops the send
  once the browser is registered to another person or the recipient has no
  sign-in that can receive the notification on the addressed side (ADR-0068).
  The agent
  management face is the six candidate-realm MCP tools
  (`packages/mcp/src/person-webhook-tools.ts`): endpoint CRUD +
  rotate over the same choke points — each write requires `notification:write`
  and is bound to the caller (`subject: required`, ADR-0081),
  its containment structural rather than ceremonial (the SSRF guard on
  every URL write, the breaker, rotation, the list of delivery endpoints
  on the person's own Settings › AI agents, where the person deletes an
  endpoint they do not want, and the revocation of a connection, which
  deletes the endpoints that connection registered) — and
  the person-pinned attempt-log read `list_person_webhook_deliveries`
  (`listPersonWebhookDeliveriesPage`: an endpoints-join recipient pin, so a
  foreign endpointId filter yields an empty page, never an oracle).
- Transactional mail: every mail the product sends — auth mail on the SMTP
  seam (`sendAuthMail`, catalog `auth:email.*`) and notification mail on the
  jobs queue (`deliver-email`) — obeys ONE body grammar: receipt of whose
  action, one action with exactly one link, expiry plus how to restart, the
  request to discard if unexpected, signature.
  The subject carries the errand and never a brand prefix (the sender display
  name carries the brand) nor urgency vocabulary; a proper name enters a
  subject only as a trust anchor (the inviting organization), and candidate
  notification mail never puts a company or job name in a subject or preview.
  The text body is authored first and always shipped: any HTML is a multipart
  layer over that exact text — one shared layout, no images, no external
  assets, no open/click tracking, and the literal URL printed under the
  button. Copy that states behavior (an expiry, a restart path) is written
  only after that behavior is confirmed in code, is authored in all four
  locales, and its PR walks mailpit before merge. Mail copy, in every locale,
  uses a dash, a parenthesis, a colon and an arrow only as
  `docs/design/README.md` §11 says, except that in English and Chinese a colon
  may introduce the link on the next line, and a notification mail carries no
  dash.
  See docs/decisions/0164.
- Messaging: ONE thread/message spine (`threads`/`thread_participants`/`messages`)
  shared by every inbox; every message write goes through `postMessage` in
  `@matchwire/db` — never insert `messages` rows directly. Every writer
  DECLARES which side it writes as (`senderSide`, a mandatory argument with no
  default) and the seam proves the sender's VOICE on that side: the candidate
  side against the sender's own `thread_participants` row (`not_participant` /
  `not_candidate`), the employer side against the company's voice predicate
  `threadEmployerVoiceSql` in the ADR-0149 seam — the chat's routing job's
  assigned staff (owners and interviewers) and the admins for whom that job
  is visible, or the agreement's recorder and the admins on a chat that
  never had a job topic — refusing `not_thread_staff`, and the candidate seat
  declaring the employer side `not_employer_participant`, all with zero rows
  written, so a new carrier that omits its side does not compile.
  The `thread_participants` employer row records the first employer participant
  when the chat is created. For a job, `openThreadOnMutual` selects the person
  who matches the actor token on the winning company proposal event. When a
  candidate answers Interested to proposed terms, `answerProposalTermsCore`
  selects the staff member who recorded those terms (`recordedByPersonId`).
  Both functions delegate the insert to `openThreadCore`. Later topic changes
  leave this opening record unchanged. `threadEmployerVoiceSql` tests current
  reply authority, and `recordAgreement` uses the same predicate. Job staffing
  through `saveJobPeople` changes job-based authority. A carrier declaring the side its
  surface actually serves stays the carrier's own responsibility. Side is
  orthogonal to `origin`: `origin` is the hand that wrote, side is the seat the
  sender holds; never derive one from the other. Thread opening is
  the same discipline: `openThread`/`openThreadCore` is the single
  thread/participant writer, and production composes it only where the pair
  has no open chat (`findOpenThreadForPair`): from the mutual transition in
  `recordInterestCore` (mutual opens the pair's ONE chat, empty, with the
  job as its first topic, or re-topics the open one; ADR-0142) and from the
  candidate's “Interested” to proposed terms in `answerProposalTermsCore`
  (the agreement is the first topic, or the open chat turns to it; “Pass”
  returns before any chat write; ADR-0229). No human holds a
  thread-opening verb. A thread's
  single-organization property is STRUCTURAL, never verified: the one
  `organizationId` is written to `threads` AND to every `thread_participants`
  row, so crossing organizations is unrepresentable rather than denied
  (ADR-0070). The participant pre-check is therefore a caller-misuse guard —
  it turns a `thread_participants.person_id` FK violation into the typed
  `participant_not_found`, the `thread_not_found` role — and never an
  organization test: `persons` has no organization column and a candidate
  belongs to none, so such a test would refuse every legitimate thread.
  Reachability is pinned by a walk
  (`open-thread-reachability.test.ts`): only the files in its
  `PERMITTED_REFERRERS` list may call, import or export the seam — the
  module that defines it, the composers named above and the package's
  `index.ts`, which exports `openThread` — so an existence-claiming refusal
  reaches no transport. Every message notifies as
  `message_received` with the thread as subject, addressed and given its
  job by the period the message was written in (`threadLinePeriod`; the
  same for `agreement_answered` and `proposal_requested`, ADR-0149) and
  never by the chat's topic when the notification is issued — `scout_received` is a
  dormant kind with zero issuers and retires outright rather than being renamed
  into a conversation-opened kind (ADR-0172: `mutual_interest` already fires at
  that instant and ADR-0142 decided no kind is added for it); never re-grow a
  first-message classification. Message bodies are
  erasable content, deliberately NOT capture: `persons.id` CASCADE FKs, no
  append-only trigger — never copy bodies into capture tables. Thread/message
  reads take the mandatory `DisclosureContext`. See docs/decisions/0069.
  Employer-side thread reads (list, counts, detail, and the `isEmployerThreadMine`
  membership probe) are organization-wide BY DESIGN: `thread_participants` is
  joined for display labels, never as a fence, and the ONE staff narrowing they
  compose is `jobs.assignee_only` (ADR-0149) — put to the thread's topic job,
  or, on a chat whose topic is the agreed terms, to the job it last had as a
  topic (`threadVisibilityJobSql`, ADR-0229); the seat those terms open is
  read by the staff whose page of that chat holds the terms and their answer
  — both written in periods of the chat they read — and by the seat's own
  staff, read over the period the answer was given in (`readAgreementSeatAs`),
  so a later turn of the chat moves neither,
  a record kept on that seat — an evaluation, a decline, a decision staff
  recorded — is read by whoever the seat exists for (`seatRecordVisibleSql`,
  which a list read composes into its `WHERE`),
  and the faces that show a pair's standing terms — the proposal picker's
  terms row and the job page's proposal ledger — read the newest record
  whose seat exists for their reader through that one rule
  (`latestAgreementSeatByPerson`); a chat's agreement line reads a record
  made in another chat of the pair through it as well
  (`agreementRowSeatVisibleSql` inside `latestAgreementForPair`, which
  takes its reader as a required argument).
  A chat is read PERIOD BY PERIOD: the list, the counts and the record read
  (`readEmployerThreadRecord`) serve what was written while the chat was on
  a job the viewer can see (`staffThreadPeriodsSql` over the one cut,
  `threadTopicPeriodsSql`) and nothing of the other periods; the reads that
  act on a chat (`getEmployerThread` — the one a write checks first — and the
  membership probe) ask about the current topic alone, so a viewer of
  earlier periods only holds a record: closed and unassigned in the list,
  refused by every write as a thread that does not exist.
  The periods are cut by instants, so every writer of a chat's row takes the
  pair's lock first and stamps the row with the instant `lockInterestPair`
  returns — the database's clock, read after the lock: `postMessageCore`,
  `switchThreadTopicCore`, `openThreadCore`, the agreement seam's records and
  answers, `requestProposal` and the interest row of `recordInterestCore`. A
  transaction writes with one instant, and one that turns a chat again moves
  it on first (`advanceConversationInstant`), before the rows of the later
  turn. A column a page reads as the database's time never takes `now()`, the
  app's clock or a caller's instant (ADR-0149).
  Each read composes its gate through a
  private scope helper that carries the organization clause with it, so a read
  cannot hold the scope and forget the gate. The company's voice is the WRITE
  fence only (the detail's `viewerCanReply` is that predicate evaluated for
  the viewer — a display fact, never a narrowing), every refusal ground
  collapses to one indistinguishable `null` (`false` for the probe), and a
  read's viewer argument is an ADR-0149 visibility subject — never proof of
  who is asking. Never add a participant or staffing condition to an employer
  read without first revising docs/decisions/0177.
  Read stamps are RETIRED (ADR-0196, which adjudicated ADR-0118's surviving
  half): `thread_participants.first_read_at`, its one writer
  `markThreadRead`, and the mandatory read stamp on body-rendering
  surfaces are deleted — the fact class kept permanently zero readers after
  the recall gate retired, and a read fact nobody reads has no specifiable
  purpose. Body-rendering surfaces owe no read bookkeeping; never rebuild a
  read fact (read receipts, unread badges, reminder suppression) without
  revisiting ADR-0118 first and shipping the reader with it.
  Employer-initiated active outreach — the
  scout send/compose lane, its send quota, and the recall write path — is
  REMOVED and must not come back (ADR-0135; contact starts with the
  candidate, and the retired tool names plus the send vocabulary are held
  absent by the `retired-outreach-vocab` sweep in `@matchwire/mcp`).
  The recall capture table and its shared exclusion predicate are DELETED —
  the table had zero writers and its exclusion was permanently vacuous, so the
  table, the predicate, and its candidate-side call sites retired together
  (ADR-0172, which withdraws ADR-0118's read-side canon in place). Never
  rebuild a recall read path without revisiting ADR-0118;
  the scout vocabulary itself retires to `conversation` — the TECHNICAL
  name (identifiers, keys, contracts); the screen word is en `chat`
  / ja チャット / zh-Hans `聊天` / zh-Hant `聊天` — and no unit may pick a
  different successor word than ADR-0172's mapping table gives it.
  All three stages are complete — internal identifiers, file names, and i18n
  key names; the database and persisted-string vocabulary;
  and the public contracts — tool names, scope members, URLs, the
  deleted notification kind. The `retired-scout-vocab.test.ts`
  sweep in `@matchwire/mcp` (retired-tenant-vocab posture) fails the PR on
  ANY retired name walked back, the committed MCP contract JSONs included.
- Matching: person↔job matching is the reversible content-RRF engine in
  `@matchwire/rag` (`matchJobsForPerson`/`matchPersonsForJob`), served from
  the precomputed forward rankings in `match_rankings` (the precompute engine
  and its triggers over the `chunks` projection) —
  reciprocal two-sided combination is the DEFAULT (the source's stored
  forward table joined with the counterparts' stored standings +
  harmonic-mean combine over every row; the serve retrieves nothing and
  writes only impressions; an un-computed table is the `precompute_pending`
  degradation), and the ranker id is the composed grammar
  `matchRankerVersion` (base segment per retrieve mode plus one suffix per
  active optional stage — never hand-assemble a version string; serving-time
  ranking features stay retrieval-derived only, behavioral signals enter
  ranking solely as offline training labels). See docs/decisions/0129.
  pg_search is an optional accelerator,
  never a hard dependency: the BM25 leg is capability-gated (one cached probe,
  probe-first — never try/catch around `@@@`), falling back to dense-only
  under the distinct `MATCH_RANKER_VERSION_DENSE` (docs/decisions/0103).
  Every shown result is logged through the
  ONE choke point `recordImpressions` in `@matchwire/db` — never write
  `impressions` directly, never return match results without their impressions
  (exposure-or-fail). See docs/decisions/0072. The default fairness definition
  is qualified-pool equal opportunity of exposure — any fairness intervention
  is a deterministic re-rank at the reserved rerank seam, off by default,
  never a protected-attribute ranking feature (docs/decisions/0107).
  Retrieval quality is gated on
  every PR by the deterministic golden retrieval suite in `@matchwire/rag`
  (committed baseline ledger, both capability modes); a change that bumps
  `MATCH_RANKER_VERSION` must clear ADR-0021's +5% NDCG adoption gate on the
  golden dataset or re-anchor the baseline with justification
  (`pnpm --filter @matchwire/rag golden:update` — the diff is the reviewed
  ledger). See docs/decisions/0104.
  Engine eligibility (docs/decisions/0136): engine-origin matching is one
  active pair per organization × candidate — while a person holds an ACTIVE
  candidacy with an organization, the engine serves none of that
  organization's OTHER jobs in either direction (the employer may still
  propose another of its published jobs inside the pair's one chat, and
  a proposal answered “Interested” there is the parties' move, not the
  engine's); any terminal transition
  releases the pair immediately. The predicate is the ONE
  `matchEligibilitySql` seam in `@matchwire/db`, composed into both
  counterpart loads engine-internally — default-on, never a caller
  parameter, dropped BEFORE the impressions write (eligibility is not a
  ranking stage, and it never enters `CandidateProfileListFilter` — pool
  rules and fit counts must not inherit it). A new eligibility rule
  composes into that same seam, never a second enforcement point.
  A candidate's recommendations also leave out the jobs that take no new
  interest (docs/decisions/0133). The caller passes `isOrganizationExcluded`
  to `matchJobsForPerson`, which asks it once per owner in the stored ranking,
  inside the read's transaction. These jobs, and jobs that are unpublished or
  not recruiting, leave before `limit` applies, without changing the order or
  scores of the rest. A caller that serves recommendations to a candidate must
  pass it. What the
  comparison table and the exclusions READ is registered conditions only.
  Read TODAY on the CONDITION axis (the exclusions carry more rules than
  conditions — see the list that follows): the posting's structured fields
  and the candidate's desired conditions, plus the candidate's private
  conditions: a LIVE compiled `reject` rule (`candidate_private_conditions`,
  docs/decisions/0167) whose every predicate is definitely true of the served
  posting drops the pair at this seam in BOTH directions, read in SQL
  (`privateConditionRejectSql`, the twin of `rejectRuleOutcome`, pinned
  equivalent by the db-int matrix and property suites; an undisclosed posting
  axis never fires), uncounted and invisible on the employer side.
  And the job's registered conditions, read the same way from the other
  side: a LIVE compiled `reject` rule of the served job
  (`job_conditions`, `@matchwire/db` `job-conditions.ts` — the employer-side
  twin of the candidate's private conditions, compiled once at save time,
  `reject` only, docs/decisions/0167; written and read over MCP by the
  employer's agent through `get_job_conditions` / `add_job_conditions` /
  `delete_job_condition` / `set_job_condition_enabled`, `posting` scope,
  the same choke as the screen, and by the staff on the Posting tab
  through `apps/web/app/job-conditions.server.ts`) whose every
  predicate is definitely
  true of the person's REGISTERED preferences drops the pair at this seam in
  the job→persons direction ONLY, read in SQL (`jobConditionRejectSql`, the
  twin of `judgeCandidateAgainstJobConditions === "reject"`, pinned
  equivalent by its own db-int matrix and property suites; an unregistered
  preference never fires), and — because it is the staff's own condition —
  COUNTED on the employer side (`job_rule_hit`). The TS reads of that lane
  (`enabledJobConditionRules`, `judgeCandidateAgainstJobConditions`) are not
  on the engine's path. The first omits the condition text and the
  second combines results across rules. Staff see the original text of
  each condition they may read in the comparison table. For each enabled
  automatic rule, `judgeJobConditionRule` distinguishes a match from a
  miss and reports `unknown` when information is missing and no predicate
  definitely fails. A definite miss returns `false`. The table marks
  disabled automatic rules as paused and other conditions without an
  automatic rule as outside automatic processing.
  Both twins' `occupation` predicate reads the reference
  by its NUMBER (docs/decisions/0237): the SQL
  (`occupationSurfacesContainTermSql`) inner-joins `occupations` on the
  reference's `id` and matches the rule's terms against the row's four display
  names (`name_en` / `name_ja` / `name_zh_hans` / `name_zh_hant`, any one), and
  the TS twin (`occupationNamesContainTerm`) reads the same four columns from
  the `getOccupationNames(db, { ids, locale: "all" })` map the caller hands
  in — REQUIRED, never defaulted. A reference's stored `name` is never a
  predicate input, and the save chokes (`normalizeResumeForWrite`,
  `createJobPosting` / `saveJobPosting`) drop it — a stored reference is the
  number alone (`occupationNumbersOnly`), and the same chokes refuse a number
  that names no row (`requireOccupationRows`, one `SELECT` inside the save's
  transaction, `OccupationUnknownError` listing the numbers; the agent tools
  answer `refused` / `occupation_unknown`, the web routes an invalid
  submission) — and every reader that shows a name
  (web loaders, the agent tools' answers and the EE edition's REST mirror)
  fills it from
  the row's column in the reader's language through `displayOccupationRefs`.
  One write of a stored number deliberately bypasses the save chokes: the
  nightly near-duplicate merge's repoint (`repointOccupationReferences` in
  `occupations.ts`, docs/decisions/0237 Decision 5) rewrites a merged-away
  user-added number to the surviving row's number inside every person's
  `desiredOccupations` and every posting's `occupations` by raw SQL, then
  deletes the emptied row in the same transaction — the same occupation under
  a new number is no edit, so no version, no reindex, no lapse and no
  `updated_at`, and the surviving row's columns are never touched. Which
  pair merges is the judgement's, never the choke's: the nightly
  tidy's task body (`runOccupationMerge` in `@matchwire/jobs`, after the
  tidy) reads `findOccupationMergeCandidates` — among the tidied user-added
  rows the running embedder embedded, every row whose nearest OLDER row lies
  at cosine `OCCUPATION_MERGE_THRESHOLD` (0.975, one constant) or above — and
  folds each pair through `mergeOccupationPair`, the repoint plus one
  `occupation_merges` ledger row (the counts, the similarity, the embedder,
  the folded row's four names) in one transaction; a row folds at most once a
  night (a chain advances one step per night), ESCO rows are on neither side,
  and a pair below the threshold is left alone — nobody approves and nothing
  undoes automatically.
  The person's own JSON Resume export (`renderProfileExport` in `apps/web`)
  fills each reference's display name in the person's saved locale
  (`persons.locale`, the request's language only for a value outside the
  vocabulary) through the same display rule, and the round-trip is defined
  on the stored document: the export, imported and passed through the save
  choke's strip (`withOccupationNumbersOnly` in `@matchwire/schema`, the one
  function `normalizeResumeForWrite` applies), equals `persons.resume`
  (docs/decisions/0065). A number without a row (a deleted row, an unknown number)
  is `unknown` in TS and drops out of the SQL join: the rule stays open and
  never fires — the same "not registered" side, never a definite miss. An
  untidied user-added row carries the typed word in all four columns, so a
  term in another language misses it (`false`) until the 05:00 JST tidy
  rewrites the columns. The same predicates decide a candidate's `relax` rule: the scan,
  the publication fan-out and the market count on Home and in the report
  loosen a condition only for a job that
  definitely meets the rule's whole scope, tested per job in the frame query
  (`framePredicates` in `packages/db/src/job-frame.ts`), and an unknown
  leaves the job to the normal conditions (ADR-0167, ADR-0241). What is ruled OUT in
  either tense is the other lane: the brief-derived criteria and fit
  reports (`job_brief_criteria` / `job_fit_reports`) are a summary the
  staff reads and never enter this path, and the DB-free walk
  `matching-reads-registered-conditions.test.ts` in `@matchwire/db` holds
  the sources it SCANS free of that lane, of its prompts and of the model
  seams — the lane's modules by import specifier, and every name those
  modules export, derived from the modules themselves so the package
  barrel is no way around it. What it scans is a set, not the whole path:
  ten named modules (the two assessment folds, the facet fold, the
  eligibility/frame/profile SQL, the comparison-row builder, the room's
  four-axis row builder and its renderer, the verdict labels) plus every
  `packages/rag/src` module by directory walk. Two hand-written lists
  scope it, so the same file carries a standing `readdirSync` census over
  every non-test module in the repo — but the census is a rule about
  SPELLING, not about meaning: a module that DECLARES or re-exports a name
  spelled with one of the lane's words, or that writes one of the lane's
  table names, must be on the right list or carry an argued line in a
  ledger. A module that reaches the lane under names of its own choosing
  is outside what either instrument can see; one level of indirection
  (a proxy module beside a scanned one) defeats the ban by construction,
  and closing that would need a transitive-import census the package
  barrels make useless.
  More rules live there: the job's recruitment state (docs/decisions/0136;
  `jobRecruitingSql` in `job-recruitment.ts`) gates BOTH directions while the
  job's requisition is `on_hold` / `filled` / `closed` (a job with no
  requisition row counts as `open`), and the standing match cards, the open
  job proposals, job search and the list and counts of jobs in a frame ask the
  same predicate beside “published”; the candidate refusal (docs/decisions/0137;
  `candidate_refusals` — the unified “Companies you don't match with” entity
  in docs/decisions/0205) gates BOTH directions while
  active and BOUND to a registered org (a name-only row — `refused_org_id`
  NULL — is the person's words only and gates nothing until it
  binds); the derived current employer (docs/decisions/0205) gates
  BOTH directions while a work-history entry with `current: true` certainly
  matches the org's official or declared known name (ADR-0203 ruling 3,
  completed in SQL by the `mw_company_name_*` twins) — derived from the
  resume at every evaluation, never stored, lifted only by editing the work
  history, with past tenures and legacy no-`current` entries deriving
  nothing; the candidate's private-condition `reject`
  (docs/decisions/0167; `candidate_private_conditions`) gates BOTH directions
  while a LIVE `auto` row's rule definitely matches the served posting —
  read in SQL at every evaluation, never stored per pair, lifted by pausing
  or deleting the row, with an undisclosed posting axis never firing; and
  the reasoned employer decline (docs/decisions/0137;
  `match_declines`, closed
  3-kind vocabulary with per-kind release physics — org-wide
  `company_unfit` until explicit release, job-scoped `requirements_unmet`
  until a write-time matching-relevant projection change, job-scoped
  `timing_not_now` until its serve-time `resume_at`) gates the
  job→persons direction ONLY — the candidate-facing serve is never gated
  by a decline (non-perception outranks symmetry), and a re-entering pair
  always carries its one-line prior-reason annotation; and the job's own
  compiled `reject` (docs/decisions/0167; `job_conditions`) gates
  the job→persons direction ONLY as well, while a LIVE `auto` row's rule
  definitely matches the person's registered preferences — read in SQL at
  every evaluation, never stored per pair, lifted by pausing or deleting
  the row, with an unregistered preference never firing, and with the
  same non-perception reason for its one direction (a job vanishing from
  the candidate's serve would reveal the organization's private
  condition). A rule composed
  into the seam must be mirrored BY HAND in `countMatchExclusions`
  (`MATCH_EXCLUSION_REASONS` — the job page's match-results footer's
  counted arms), as the job-condition reject is (`job_rule_hit`, the
  staff's own rule). The mirror is a staff face and the seam is not
  (docs/decisions/0149): the seam takes no viewer, while the count is read
  as the required staff viewer and its two arms that speak of another job
  — the candidacy and the decline — count only what happened on jobs that
  viewer can see, so a person withheld by a job kept to its assignees
  alone is, to everyone else, a person the content never matched; the
  refusal, the derived current-employer exclusion and the private-condition
  reject are DELIBERATELY uncounted and unmirrored — those people are
  indistinguishable from content that never matched, pinned by the
  eligibility unit suite. The recruitment state is uncounted too, because it is
  a fact of the job and of no person. A number of matches that a company reads
  must keep that silence too: the report's stage and trend `considered` count
  the recorded draws (the `decisions:match-round` rows of `impressions`, one
  per person and job at the earliest row) and never the `frame_matched` ledger,
  which holds the hidden people as well, pinned by
  `employer-report.integration.test.ts`.
  When a candidate expresses interest in a job (`recordInterest`) or
  answers “Interested” to proposed terms (`answerProposal`), check
  `activeOrgRefusal` inside the transaction under the pair lock (ADR-0137).
  If the candidate has an active, explicit exclusion bound to that company,
  return `refused_organization` without writing anything. Tell only the
  candidate how to remove the exclusion. They can still save, pass or
  withdraw. Neither an unbound name nor the automatic exclusion of a
  current employer blocks interest. A job proposal still goes through
  `matchEligibilitySql` after an application. That check excludes a
  recognized current employer, so the application cannot lead to mutual
  interest on that job.
  For proposed terms, check whether the company has paused new relationships
  before checking the exclusion. Check both before looking up the agreement.
  Leave the proposal open if either check blocks interest. A pass skips both checks.
  For a job, check recruitment after the exclusion. Read the requisition
  in the same transaction under the pair lock. Treat a missing requisition
  as `open`. For `on_hold`, `filled` or `closed`, return
  `job_not_accepting` without writing anything. A listing deadline or
  missing or withdrawn external permission does not stop recruitment
  (the market's job has no deadline). A candidate can still save, dismiss
  or withdraw, even after the job closes. The same stop
  refuses the company's proposal of the job in `proposeJobs`
  (`not_accepting`). A chat and a selection already in progress go on, but
  `proposeConversationInterviewSlot`, the proposal of a slot from the chat,
  refuses `not_accepting` until the job reopens. The only employer-facing
  trace of a same-organization parallel (the employer's own proposals opened
  both records) is the single context line on the candidate detail page's
  match card — never a cross-job history panel.
- Employer candidate lists: employer-side candidate search is RETIRED and
  must not come back (ADR-0134) — employers meet candidates in exactly
  three lists: per-job match results (rendered on the job page, where a
  candidate who sent “Interested” from search is told apart from an engine
  match; exposure-or-fail), talent pools, and the decision queue; people appear
  only out of matches, never out of an employer-composed query. The retired
  lane (the web search/browse surface, employer-side NL query
  interpretation, employer saved searches, and the search/list/similar
  candidate MCP tools) is enforced absent: the MCP tool-surface census
  name-bans the retired tool names, and the repo absence sweep
  (`retired-search-vocab.test.ts` in `@matchwire/mcp`,
  retired-tenant-vocab posture) fails the PR on reintroduced
  employer-search vocabulary. The last two candidate lists outside the
  three — the pool-wide open-to-work browse and rising-talent MCP reads —
  are retired too, with no successor and no merge into match results
  (ADR-0139): their names sit in the same census name-ban, and the
  `retired-listing-vocab.test.ts` sweep holds the listing vocabulary
  absent. Talent-pool auto rules — the last standing employer-composed
  query over the market — are retired too; pools are the human's own shelf
  of manual adds plus the watchlist (ADR-0141), and the
  `retired-pool-rule-vocab.test.ts` sweep holds that rule vocabulary
  absent. Whether a person has surfaced to an organization has ONE
  definition (`packages/db/src/surfaced-person.ts`): a match card of the
  organization, an exposure stamped with one of its jobs, or the person's
  own `interested` on one of its jobs — never a pool membership. Two reads
  count those records. `isPersonSurfacedToOrganization` counts them per
  organization: both pool adds (`addTalentPoolMember`, `addToWatchlist`)
  pass through it, because the pool is the organization's shared shelf, and
  refuse an unsurfaced person with the same `person_not_found` as an unknown
  id. `isPersonSurfacedToStaff` counts a record only when its job is one the
  staff member can see, and counts the organization's proposal of such a job
  too (ADR-0149): the candidate room's loader and every one
  of its hands pass through it, and answer every person but the viewer
  themself who never surfaced to that staff member with the same not-found
  as an unknown id, before the matching-pause read and before any hand
  writes. The evaluation entrances that name a person by id pass through it
  too, on the web and over MCP alike: `saveCandidateEvaluation` and
  `getCandidateEvaluation` refuse such a person with the same
  `person_not_found` as an unknown id, even when the organization's row
  already stands, and `requestEvaluation` refuses the whole request when one
  of its candidates is such a person, after the job and the evaluator are
  judged. The read runs with the acting staff member, or, for a service key
  bound to nobody, with the jobs open to every staff member. The
  candidate facet schema (`candidate-facets.ts`) survives
  ONLY as the internal predicate for the job's fit count — a bare count
  over the structured conditions the employer registered on the job, never
  anything derived from the job's text — and engine internals — never
  again a user-facing search grammar.
  A new employer-facing candidate list must be one of the three or
  supersede ADR-0134 first.
- Job postings: every posting read/write goes through the `@matchwire/db`
  choke points (`get/list/create/save/publish/unpublishJobPosting`) — never
  touch `jobs.posting`, `jobs.published_at`, or `job_versions` directly.
  For public listings, the staff preview and jobs shown to candidates or
  their AI, use the owning organization's current name as
  `hiringOrganization.name` and keep the posting's address, website and
  contact details. Use the saved posting for editing, version comparisons
  and publication readiness (ADR-0216). A rename changes only the displayed
  name and leaves the publication decision and event history intact.
  Only the trigger `jobs_first_publication` writes the first publication of a
  job and of an organization (`first_published_at`, `first_publication_at`,
  `first_publication_job_id`). Read a row whose `publication_history_known` is
  false as unknown, and never fill its dates.
  The anonymous face (the public job page, the publication outbox, the
  jobs sitemap and the anonymous job index `/public/jobs`) reads ONLY the
  one judgement `getPublicJobFace`
  (`job-public-publication.ts`; `getPublicJobPublication` is its `public`
  arm) — never `jobs`, `job_external_publications` or `requisitions`
  directly. The sitemap's set reads (`listPublicJobSitemapBoundaries`,
  `listPublicJobSitemapPage`) and the index's page read
  (`listPublicJobIndexPage`, an offset page in listing order —
  `original_published_at` then `jobs.id`, both descending — whose total and
  pages are cut from the judged rows, never counted in SQL) hand every row to the same pure judgement `faceOfRow`, so the index, the sitemap and the
  page can never disagree about membership; the sitemap's `lastmod` is
  `content_updated_at` — written by the
  outbox writer alone; a read, a deploy, a confidentiality flip or a brief
  edit never moves it. The face is four arms decided top-down on the DB clock and the
  current seat state, no worker between: `absent` (malformed or unknown id,
  no or withdrawn permission, short content — one 404, no oracle), `closed`
  (the seat `filled` / `closed`, or `valid_through` reached — 410), `paused`
  (a permitted job taken off the market, or the seat `on_hold` — 200 with
  `X-Robots-Tag: noindex` in the response and `<meta name="robots"
content="noindex">` in the head), `public` (the eligible
  `PublicJobPublication`). The two stated arms carry no canonical, OG or
  JSON-LD and a `<title>` of the heading alone (D-084). The two stated
  arms carry only the posting's title and the recruiting entity's name
  (`PUBLIC_JOB_FACE_STATE_FIELDS`, projected by `publicJobFaceState`); a
  `null` from the model read is one 404 (ADR-0082). The producer rule
  (ADR-0234): every choke that changes an input of that judgement — market
  publish / unpublish / save, external grant / withdraw, the requisition
  transition — appends one `job_publication_outbox` event at the end of its
  OWN transaction through `appendJobPublicationEvent` (which re-reads the
  same judgement under a per-job lock and writes `updated` / `removed`);
  the `publication:expiry_sweep` cron appends the reached deadlines and the
  deletion tombstone trigger the last word. Transport layers never append,
  and the anonymous page never waits for the sweep: its 410 is the DB clock
  on read. Events are hints — whoever acts on one re-reads
  `getPublicJobFace` first. What each destination was told is the delivery
  receipts' (`job_publication_deliveries`, ADR-0251): one row per destination,
  job and `public_version`, written only by `job-publication-delivery.ts`,
  never read by the product. What a destination is owed is each job's NEWEST
  version without a settled receipt — a reconciliation, never a cursor over
  the outbox — and a receipt records acceptance, never indexing.
  A delivery says what the job's face is at that moment (`public` →
  `updated`, anything else → `removed`), sends only after one anonymous GET
  of the public page showed that state (200 without `noindex`; 404, 410 or
  200 with `noindex`), names only `<MW_PUBLIC_WEB_URL origin>/public/jobs/<id>`,
  and does nothing at all off production or without a public https origin.
  The `publication:deliver` cron runs it every five minutes. IndexNow is the
  registered destination: its key is `MW_INDEXNOW_KEY`, a value treated as a
  secret, which the production web app serves only in the root file named
  after it (`/<key>.txt`; `/indexnow-key.txt` is 404 whatever is set) and the
  worker names in every submission; without it there is no key file and the
  destination is dark, and a value no host may serve (`indexnow-key` among
  them) is a misconfiguration.
  Google's Indexing API is the second, dark without
  `MW_GOOGLE_INDEXING_CREDENTIALS`: it hears `URL_UPDATED` only for a public
  job whose page carries JobPosting markup (`toGoogleJobPosting` non-null —
  the page head's own function) and `URL_DELETED` for a job that stopped
  being public, within `MW_GOOGLE_INDEXING_DAILY_QUOTA` a Pacific day. The product
  never waits on it and never reads its receipts (a standing walk pins the
  readers by identity).
  Published ⇔ `published_at` non-null (a visibility fact, NEVER a status
  enum — state-machine vocabulary is reserved for ADR-0066 requisitions); the
  statutory publish gate `jobPostingPublishReadiness` (Employment Security Act, Article 5-3) is
  enforced in the choke points, and drafts converge to zero chunks in the
  reindex pipeline. Every successful posting write enqueues `rag:reindex_job`
  inside the choke point's own transaction (raw SQL `graphile_worker.add_job`)
  — atomic with the write; transport callers never enqueue. See
  docs/decisions/0082. Staff-side confidentiality (ADR-0149):
  `jobs.assignee_only` hides a job's EXISTENCE from every staff face except
  its own assignees — admins included; no role bypass, with the
  assignee-orphan escheat (active-admin visibility only while zero
  active-member assignees remain) as the one recovery door. The ONLY
  judgment is the `jobStaffVisibilitySql` predicate
  (`packages/db/src/job-visibility.ts`), composed CHOKE-INTERNALLY behind
  the required `JobPostingViewer` axis — `{ side: "staff", personId }`
  composes it, `CANDIDATE_OR_ENGINE_VIEWER` marks the candidate/engine
  paths where the axis structurally does not exist (`published_at` stays
  the market's only visibility fact; matching/reindex/billing-capture never
  consult the flag). Every `packages/db/src` module reading the `jobs`
  table MUST be classified in `JOB_STAFF_VISIBILITY_COVERAGE`
  (`packages/db/src/job-staff-visibility-coverage.ts`) — the DB-free sweep
  fails the PR on an unclassified reader. The flag's ONE writer is
  `setJobAssigneeOnly` (typed zero-write refusals `job_not_found` /
  `not_assignee` / `no_active_owner`; human web UI only — no MCP tool in
  either direction); `saveJobPeople` is the one sharing verb and composes
  the ACTOR's own visibility. Non-assignee direct references are
  not-found-equivalent on every surface — never an existence oracle. The
  employer-realm MCP tools are held to it as a set: a census of the registry
  (`packages/mcp/src/staff-entrance-classification.test.ts`) requires every
  tool to be classified in `STAFF_ENTRANCES`, and the walk
  (`packages/mcp/src/staff-entrance-walk.integration.test.ts`) calls each one
  that takes a job, or a record hanging off one, as a staff caller who cannot
  see the job — except the classes the census pins by name; of those, a tool
  that takes an evaluation request is called as a staff member the request's
  own rule leaves out. The census also requires every job reference a walked
  tool's input defines to be passed by one of the row's inputs, so an arm of
  a tool cannot go unwalked behind the tool's row; and a second walk
  (`packages/mcp/src/staff-entrance-chat-walk.integration.test.ts`) calls the
  rows that take a chat, agreed terms, their seat or its slot on the chats a
  pair's history leaves behind — terms agreed in a chat, and a chat whose
  topic turned. The tools that take a person and serve that person's
  own records (pairs, selection records and slots, chats) are the candidate's
  connection's alone (ADR-0171) and sit on no staff entrance. The reads of the
  person's pairs and chats under them, and of one selection record's detail,
  take no viewer: they serve the person alone. The list of their selection
  records and a slot's parent also accept the organization-only viewer
  (`staffRecordViewer`), which names no staff member: the entrance that uses
  it reads the record, or the job it names, as the acting one before it
  answers or writes. On the web,
  the wrappers over the selection record's and the interview slot's writers
  (`apps/web/app/pipeline.server.ts`, `messages.server.ts`) take the
  session's staff member as a required argument and read the record as that
  person (`readRecordAsStaff`) before they write; a standing walk
  (`apps/web/app/staff-record-writers.test.ts`) pins by name the web sources
  that import those writers, and goes red when one of them exports a writer
  again under its own name. The staff-side web entrances are held to it as a
  set as well: a census (`apps/web/app/staff-web-entrance-classification.test.ts`)
  requires every staff-side route's loader and every branch of its action to
  be classified in `STAFF_WEB_ENTRANCES`, and the walk
  (`apps/web/app/staff-web-entrance-walk.integration.test.ts`) calls each
  `reference` row as a staff caller who cannot see the job, paired with one
  who can wherever its world can tell the two apart — the rows it cannot
  tell apart, and the rows it does not call, are pinned by name; the rows
  that name a chat or a seat are asked again on terms agreed in the job's
  chat. What the
  pages such a caller can open answer is held as a set too: the sweep
  (`apps/web/app/staff-web-page-sweep.integration.test.ts`) reads every
  `set_read` row, and every `reference` row that is a read naming a job the
  caller sees, before and after an `assignee_only` job and its records
  exist, and holds the caller's two answers equal — the places an answer may
  differ in are pinned by name.
- Job briefs: the per-job PRIVATE brief (four free-text fields — meeting criteria /
  decline criteria / salary latitude / talking points; the fifth outreach-guidance field
  retired with no successor, ADR-0195) is read/written ONLY
  through the `@matchwire/db` choke pair (`getJobBrief` / `saveJobBrief`,
  ADR-0101); it is read only by the organization's staff and their own
  MCP-connected AI — never published, never shown to candidates, and never
  matching fuel (matching runs over the conditions the employer registered
  in the structured shape). The ONE LLM lane that reads it is the staff's
  own summary: `deriveJobCriteria` derives a criteria list from the job's
  EFFECTIVE brief and `judgeJobFit` writes a per-pair fit report against
  it (`job_brief_criteria` / `job_fit_reports`), on the nightly
  `agent:job_fit_scan` floor and on the `agent:job_fit_rejudge` task the
  pair-creating writes enqueue atomically; on the brief side only
  `adoptOrgBriefDefaults` and `approveBriefRevisionProposal` enqueue it
  inside their own transaction (the asymmetry — an authored
  `saveJobBrief` mints a version and leaves the stored criteria stale
  until the next judgment run — the daily scan, or a rejudge another
  pair-creating write enqueues for that job — re-derives them for that
  version). Only the organization's staff read that report (a canon §4
  summary), it is never sent to the candidate, and it never feeds ranking,
  exclusion,
  notification or any act toward the other party —
  `matching-reads-registered-conditions.test.ts` (`@matchwire/db`) holds
  the matching path shut against this lane. `saveJobBrief` runs the
  deterministic
  prohibited-criteria lint (`lintJobBrief` over
  `JOB_BRIEF_PROHIBITED_ENTRIES`, `@matchwire/schema`) on the document it
  is about to store — BEFORE its transaction for a whole document handed
  in, inside it for a document made by editing the one read under the job's
  row lock (the import apply): a document containing a prohibited criterion
  (protected attributes and their near proxies, all five fields) refuses
  typed with the violations and writes NOTHING, so every entry path — tell form, import
  apply, duplication, MCP, seeds — passes the same gate. There is NO runtime
  bypass; false-positive relief is pattern shape (must-pass pins), rewrite
  guidance, and counsel-driven lexicon relaxation only. See
  docs/decisions/0146. Brief-revision proposals
  (`job_brief_revision_proposals`) are drafts for the staff
  member to read, written ONLY by their own choke module (fed by
  `proposeBriefRevision` on the `agent:brief_revision_scan` walk that
  follows the fit scan); approval or dismissal is the staff member's act,
  on the job room's screen or through the employer MCP's
  `get_job_brief_revision_proposal` / `apply_job_brief_revision_proposal`
  / `dismiss_job_brief_revision_proposal` (canon §5: UI and MCP have the
  same scope) — the revision vocabulary appears in NO tool
  contract outside those three (`brief-invisibility.test.ts`,
  `@matchwire/mcp`, pins it) — and an approval names the job it stands on,
  composes through `saveJobBrief` in the same transaction and enqueues the
  job's `agent:job_fit_rejudge` — nothing is ever applied automatically.
  A writer that locks more than one of a job's row, its brief row and its
  pending proposal row takes the jobs row first, the approval included, so
  two of them arriving together queue instead of deadlocking; a dismissal
  locks the proposal row alone.
  Org-wide brief defaults
  are ONE versioned row document per organization
  (`organization_brief_defaults` + its snapshot table), written ONLY by
  their own choke module (`org-brief-defaults.ts`) behind the SAME
  lexicon, from the `/company/tell` editor and from the employer MCP's
  `get_org_brief_defaults` / `save_org_brief_defaults` (canon §5:
  UI and MCP have the same scope); their category vocabulary appears in no
  tool contract outside the five org-defaults tools and their storage
  coordinates in none at all (`org-defaults-invisibility.test.ts`,
  `@matchwire/mcp`, pins it). A job composes its EFFECTIVE brief from
  the org version it CONFIRMED (`job_briefs.org_defaults_version`) plus
  its deviation-only overrides — an org-side save moves NO job's
  effective document until that job's own `adoptOrgBriefDefaults` (the
  workspace panel and the MCP's `adopt_org_brief_defaults`, with
  `get_job_brief_org_defaults` reading the inheritance and
  `save_job_brief_org_override` writing one row's deviation; one
  transaction: orphan prune → compose → lint → version bump + version row →
  atomic `agent:job_fit_rejudge` enqueue; the composed document is what
  the staff's fit lane derives its criteria from). Every job-side save verb
  lints the COMPOSED
  document, so an override can never bypass the gate; the composed view
  is derived, never persisted, and stays inside the brief's disclosure
  boundary (never chunks, matching, or candidate-facing contracts —
  pinned by the org-defaults invisibility sweeps).
- List reads: a NEW list-shaped read of organization entities goes through a paged
  or keyed choke point in `@matchwire/db` — never a new uncapped full-organization
  scan. The canonical shapes are `listCandidateProfilesPage` (keyset cursor,
  `LIMIT` + predicates in SQL, only fetched rows Zod-parsed) and
  `getCandidateProfilesByIds` / its token-keyed sibling
  `getCandidateProfilesByTokens` / its job-side twin `getJobPostingsByIds`
  (bounded IN-fetch; fail-closed cross-organization for a STAFF viewer — the
  candidate/engine viewer reads the whole market, since a candidate belongs to
  no organization, ADR-0070/0149), plus the title-only selector
  projection `listJobPostingSelectors` (plain columns only, no JSONB)
  for selector-shaped surfaces; entity mirrors follow the same shapes —
  `listEmployerThreadsPage` + `countEmployerThreadsByStatus` page
  the employer inbox on a computed LATERAL activity key with a zero-filling
  status aggregate. `listCandidateProfiles` / `listJobPostings`
  stay as documented legacy for their existing callers only — the pagination
  follow-up ledger is closed. The browse composition
  (`listCandidatesForBrowse`) retired with the employer search surface
  (ADR-0134), and the tool-only reads `listOpenToWorkPersons` /
  `listRisingTalent` retired with their MCP tools (ADR-0139); the
  paged/keyed shapes above are the surviving canon. An employer-context
  bulk read of candidate profiles takes the same bounded keyed fetch as every
  other reader (`getCandidateProfilesByIds`): the per-organization
  hidden-section projection retired with the field-settings mechanism
  (ADR-0183), so there is no organization-projected variant to reach for. See
  docs/decisions/0100.
- Intent/interest: every interest or intent expression flows through the ONE
  choke-point pair `recordInterest` / `saveIntent` in `@matchwire/db` — never
  write `interests` / `availability_signals` / mutual `match_outcomes` rows
  directly. Pair state is the pure fold `resolveInterestState`
  (`@matchwire/schema`): latest strong verb wins per side, weak verbs never
  change strong state, mutual interest ⇔ the candidate's “Interested”
  (`person_to_job` × `interested` — the application) and the employer's
  proposal (`job_to_person` × `offered`; rows written as `interested` on
  that direction before the vocabulary landed fold as `offered`), in either
  order. The proposal is the employer's ONLY move inside a match
  (ADR-0135): the employer proposes one or several of its PUBLISHED jobs to
  a candidate through `proposeJobs` (all or none — the one composer of the
  employer's `offered` rows over the interests writer), with no message
  attached and no quota — its web face is the proposal picker on the
  candidate detail page and, once the pair's chat exists, inside that chat
  (never on list rows), its MCP face is `propose_jobs` (under the staff
  member's own inherited permissions) — it writes the interest rows and
  nothing else, and mutual formation rides the same fold and the
  `proposal_received` (one per proposal) / `mutual_interest` publishers; a
  proposed job reaches the candidate as that pair's match card, one per job
  (`personMatchCardsInTx`: the standing round card carries the proposal, and
  a job with no standing round card stands as a card outside the round,
  read from the open `offered` row and never written to `match_cards` —
  ADR-0235 §2, §5), answered “Interested” through the one interest writer
  (mutual on the spot) or “Pass” through `passMatchCard` (`person_to_job` ×
  `passed`; the MCP faces are `express_interest` and `pass_match_card` — the
  tool for terms independent of a job is `answer_proposal`). A pass on a job
  proposal appears in `list_person_interests`. The company can propose
  again. The candidate cannot undo that pass. Without an open proposal,
  a pass closes only the card and the candidate can reopen it. Neither
  pass adds a line to decision history or sends a notification
  (`isProposalOpen` is the one definition of an open proposal, and
  `openJobOffersInTx` its one SQL transcription). The `proposal` seat, one
  item per company keyed by organization, holds only a proposal of terms
  independent of any posting. Terms agreed independently of any
  posting are a record of their own (`agreements`, ADR-0229): the company
  records the fact in the pair's chat (`recordAgreement`; MCP
  `record_agreement`), the candidate receives one `agreement` decision item
  per record and answers “Proceed with this agreement” or “Do not proceed” (`answerAgreement`; MCP
  `answer_agreement`) — “Proceed with this agreement” re-topics the chat to the agreement in the
  same transaction and notifies the company (`agreement_recorded` /
  `agreement_answered`). “Do not proceed” adds nothing to history and
  notifies nobody. Neither answer stores the terms themselves.
  The same record carries the jobless proposal (`origin = 'proposal'`).
  `proposeJobs` with `terms` composes the seam's
  `recordProposalTermsCore` (`thread_id` NULL even with an open chat) under the
  pair lock, the candidate answers it as the terms row of the company's
  ONE `proposal` decision item (`answerProposal` with the record's id; MCP
  `answer_proposal` with `agreementId`). If neither a pause nor an exclusion
  blocks interest, “Interested” writes `proceed`, opens the chat or changes
  its topic to the agreement, and fills `thread_id`. “Pass” writes only
  `decline`. If the recorder is gone,
  the question disappears and the candidate cannot answer it. A new
  proposal reuses the row. The interest writer itself writes the chat
  only on the mutual TRANSITION: `recordInterestCore` calls
  `openThreadOnMutual` in the same transaction, under the pair's lock. The
  chat is one per candidate–company and jobs are topics inside it, so when
  the pair's open chat exists (`findOpenThreadForPair`) the thread write
  skips and the newly mutual job becomes that chat's current topic (a job
  that is already the topic switches nothing); otherwise `openThreadCore`
  opens the pair's ONE chat, EMPTY, with the job as its first topic. A
  closed chat is no open chat, so a pair that becomes mutual again beside
  one gets a fresh chat. The person's “Interested” after they withdrew from the
  job's selection runs the same steps once per withdrawal, with a new
  `mutual_interest` outcome, although the pair was mutual all along. It
  notifies only the staff member who made the proposal, and neither the edition's stop on
  new relationships nor its milestone hooks are asked. A candidacy, in ANY state, decides nothing here:
  the lookup reads chats only (ADR-0142: a candidacy claims no separate
  home). Where no open chat exists, the opening skips, and nothing is
  re-topiced, when the employer counterpart cannot resolve as a distinct
  person (the interest write never dies for messaging bookkeeping). When
  the winning “Interested” carries the candidate's note, the caller posts
  it as the candidate's own message in the opened or re-topiced chat — the
  first message of a chat that just opened — with no message notification,
  and posts nothing where the opening skipped; no new notification kind
  rides the opening (ADR-0142). The proposal additionally
  requires a candidate its staff member MAY SEE (ADR-0143), evaluated on
  the candidate axis against the organization's jobs the proposing staff
  viewer can see (ADR-0149): the engine exposed the person to any of those
  jobs (an exposure row stamping a job as serving context), the
  candidate's side currently says `interested` toward one of them (“Interested”
  from search), or the organization's proposal stands on one of them
  (`offered` on the employer side, waiting, mutual or passed — the rows the
  job page lists) — enforced inside `recordInterestCore` on every
  `offered` row via the ONE predicate, which takes the viewer as a required
  argument (`proposalPremiseJobIds` non-empty; typed refusal
  `pair_not_formed`, one message for every refused case — no refusal
  oracle; a pair formed, or a proposal standing, only on a job the viewer
  cannot see reads and refuses as no pair at all, while a
  real name disclosed to the organization stays the organization's; inside
  the premise the picker and ledger use the newest agreement record
  whose seat exists for the reading staff member. When selection on that
  record ends, neither view shows standing terms). The
  proposed job is
  any of the organization's published jobs, except one the engine's own
  eligibility predicate (`matchEligibilitySql`) excludes for this person,
  which shows “Cannot propose” with no reason and refuses the whole batch
  with nothing written. A job on hold, filled or closed refuses first and
  with its own word (`not_accepting`, naming the job ids), even when the
  person already said “Interested” to it, because its state is the company's
  own knowledge. Every other excluded job refuses `cannot_propose`, naming
  only the job ids and never the cause, whether or not the proposal includes
  terms. A pending or mutual job refuses `already_proposed`. A passed job
  can be proposed again. Terms refuse `already_proposed` while a question
  awaits an answer or selection on the current terms has not ended.
  A pass alone does not prevent another proposal. Both the proposal and
  chat writers still check the current topic under the pair lock. If it
  names an agreement, the candidate must have proceeded on those terms,
  at least one selection on them must exist and all must have ended.
  Terms proposed alone
  refuse `cannot_propose` after that, naming the terms, when the candidate has
  refused the organization, or is outside matching and did not come to the
  organization themselves. The picker's terms row does not say so in advance
  (ADR-0143). The candidate detail
  page's picker derives its options from the same predicate, while `?job=`
  reads stay unrestricted. Negative answers and
  private marks never notify the other party. A company can see that it
  may propose a job again after the candidate passes on its proposal
  (ADR-0084). Private marks stay private. `openToWork` is an
  uncaptured stored boolean DERIVED from mobility (`deriveOpenToWork` in
  `@matchwire/schema`: true iff `open_to_move` and above — the
  profile write chokes normalize it on every write, never an independent
  preference or UI control). The intent gate opens on TWO axes (ADR-0165):
  `openToWork`, or the side-job sibling `deriveOpenToSideJob`
  (`sideJobDesire = open`, never stored) — the side-job arm only with the
  caller-supplied audience proof that the viewer is not one of the person's
  employer orgs (`sideJobAudience` on the intra scope; absent facts keep
  that arm closed, fail-closed). The gating projection is the ONE pure
  function `disclosedIntent` in `@matchwire/schema` (card surfaces spread
  the shared `candidateCardFields` helper); never re-implement it.
  See docs/decisions/0084. The projection is viewer-scoped (ADR-0117).
  Every call passes a REQUIRED `IntentViewerScope` — same-organization
  surfaces pass `intra_organization` (openToWork arm: ADR-0084 behavior
  bit-for-bit); a
  cross-organization surface resolves `cross_organization` via
  `resolveIntentViewerScope` in `@matchwire/db` (never hand-assembled), and
  intent additionally hides from the candidate's employer orgs
  (same-organization exclusion — structural, no opt-out) and the orgs the person
  designated “Companies you don't match with”. That deny set is supplied by the ONE
  unified entity `candidate_refusals` (ADR-0137/0205 — the former
  standalone `intent_visibility_exclusions` deny list is retired, its
  active rows migrated): a mutable, erasable preference written ONLY by
  `packages/db/src/candidate-refusals.ts`, candidate realm only, whose
  primary effect is a full BOTH-direction block at the eligibility seam —
  the projection hide is the designation's residual protection on surfaces
  the pair still reaches, never its mechanism. The choke's add takes a
  registered org OR a name in the person's own words (ADR-0203):
  a typed name binds to a registration exactly when the certain-match fold
  (`@matchwire/schema`'s company-name fold — spelling and legal-form
  variance only, never kana readings or containment) finds exactly one;
  anything less certain stays a NAME-ONLY row (`refused_org_id` NULL) that
  blocks nothing until it binds. The silent
  binding is the same certain match at exactly three moments — the person's
  add, and an organization's registration and rename (the latter
  re-resolving the old name too) — each inside the writing transaction and
  never notified; a rename never unbinds. What the certain match leaves
  unbound is the SUGGESTION LANE: the registrations NEAR a
  name-only row's words — same core with the legal form free to differ, or
  a lexical containment — are derived at read time, never stored, and
  offered on the person's own list only; “Yes” binds with a pick's
  weight, “No” records the (person, organization) PAIR in
  `candidate_refusal_suggestion_dismissals` (the same erasable-preference
  posture, written only by the refusal choke) so that organization is never
  offered again on any of the person's rows and the machine's late certain
  match yields to it — the person's own add never does.
  `company_name` is the person's own words — on a pick, the official name
  they chose at that moment — and a bound row's LIVE official name is
  joined at read time; the block follows the org id, so a rename never
  lifts it. The same-company folds are the choke's (a certain re-add
  no-ops; a pick or unique-resolving name add binds an existing
  certainly-matching name-only row instead of adding a second), with a
  partial-unique spelling-key backstop for name-only rows. Removal is by
  ROW id — a name-only row leaves by the same door. The ③ section's rows
  lead with the person's words; a bound row whose live official name reads
  differently carries it as a quiet annotation, and a name-only row carries
  none. The list OPENS with the derived current-employer rows:
  the person's `current: true` work-entry names, computed per load, folded
  by spelling key and key-ordered — name only, no annotation, no delete
  control, because nothing is stored and ending the tenure in the work
  history is the one way out; one derived row alone already suppresses the
  empty state. Whether a derived name certainly matches a registration
  never changes its display — the words are the list's honesty, the seam's
  gate is its own business. The person's own ledger (records on `/privacy`) reads
  the designations through `listCandidateRefusalHistoryForPerson` — every
  row, revoked ones included, newest first, in `company_name`'s words: a
  designation is a fact that happened, a revocation adds no row (the ③ list
  tells the present), and a re-designation is a row of its own.
  Candidates can add and remove entries on the privacy page or through
  their own AI (ADR-0205). The web page asks for confirmation before
  removal. The candidate's AI needs a connection bound to that person
  with `disclosure:read` to call `list_refusals` and `disclosure:write` to
  call `add_refusal`, `remove_refusal` or `set_disclosure_policy`. The AI
  needs no further confirmation. The tool passes the selected row's ID
  and the person's ID to `revokeCandidateRefusal`. It reports only
  whether it removed an active entry. An unknown ID, another person's
  entry and a repeated removal all return `{ removed: false }`.
  “allow disclosure but refuse matching” stays expressible because the designation
  and consent never conflate. A profile document served to any
  non-self viewer is stripped of the intent fields (`stripIntentFields` in
  `@matchwire/schema`) — intent reaches a viewer only as the gate's
  separate output, never embedded. The intent gate always NARROWS under
  `canDisclose` (ADR-0067), never widens. See docs/decisions/0117.
- Activity of a job: the staff home's “No activity” and the job list's “Last
  activity” read ONE time per job (`lastActivityByJob` in
  `packages/db/src/job-board.ts`), the latest step that either side took
  towards the other, as far as the company may see that step. These count: a
  change of stage, the opening of a selection, a candidate's message in the
  period when the chat was on the job, the company's proposal of the job (a
  later pass, withdrawal or erasure does not take it back), and each recorded
  step of an interview — proposed, answered by the candidate, confirmed,
  cancelled, the result of each side, and the start of a confirmed interview
  while its selection is active. A candidate's “Interested” counts
  only while the company can see it, because the time would otherwise reveal
  an interest that the matched candidates hide: it is the candidate's latest
  strong verb on the job, `INTEREST_DELIVERY_HOLD_MS` has passed, the job is
  published, no live decline takes the person out of the job
  (`liveDeclineOnJobSql`, the condition that the matched candidates read too)
  and the person still exists. These never count: a match that matchwire drew,
  a private mark (`saved` / `dismissed`), a candidate's pass or withdrawn
  interest, a pass of the company that ends no selection, the release of a pass,
  a message from the company, and
  a proposed interview that lapses or that the company only takes back.
- Standing requests: the request engines (candidate requests for you /
  employer Next moves) are deterministic read-time rule tables whose every card
  must stand on a citable fact of a problem — never a near-tautological proxy
  condition; matchwire's draft features never file a request to revise
  their own output absent new information; card presence is never an
  acceptance criterion (the empty
  request section over a complete profile is the designed quiet state); and
  honoring a card's primary action must settle its rule, never re-arm it.
  See docs/decisions/0160.
- Evaluations: an evaluation asked for through a request lives on the
  request ITEM (`evaluation_request_items` — the request's seat × evaluator ×
  candidate, the seat being a job or the agreed terms: overall grade, the
  TYPED aspect answers as snapshots of a job's form — the agreed terms declare
  none — the comment, `evaluated_at`),
  written only by `saveEvaluationRequestItem`, and that item's `evaluated_at`
  is the ONE completion fact every reader spells (`resolveEvaluationRequestStatus`,
  the queue's evaluate arm, `openEvaluationRequestsFor`). The
  organization-level `candidate_evaluations` row is the hand's quick grade and
  never completes a request — the two are different facts, never merged.
  Every seam of the request ledger that is run for a named person
  — the request read, the lists and their count, cancel, the item save, the
  filing — reads that person's `org_memberships` row inside the seam first
  (ADR-0185): without the row the request does not exist, a list is empty,
  and a write refuses before it writes. The decision queue's evaluate arm,
  its counts and the decision detail, which show the same requests as
  decisions, resolve their reader from the roster the same way, as does the
  decided log; an evaluator seat reads there the open requests addressed to
  it and none of the log. The MCP write face of the item is `save_evaluation_request_item`:
  aspects are answered as `{type, answer}` entries in the order of
  `get_evaluation_request`'s `aspects`, beside the names of those aspects
  (`aspectLabels`; the evaluation page and the doc-decision card post the
  same names as hidden `aspect-label:<i>` fields). A name is only the key
  that holds an answer to its aspect: the save pairs each answer with the
  aspect of that name in the request lane's CURRENT form, so a lane
  reordered after the sender read it keeps every answer under its own
  aspect, and the recorded aspect text is always the server's own reading —
  a forged or oversized name never reaches a row. When the lane no
  longer has an answered name, or holds a required aspect the sender did not
  name, the save refuses `aspects_changed` and writes nothing. A sender that
  names nothing is paired by index (overflow dropped). Either way a missing
  answer is unanswered and an unanswered aspect saves NO entry. That pairing
  and the definition checks (`aspect_type_mismatch`, `option_unknown`,
  `required_unanswered` — each a no-write refusal) live once, in
  `holdAnswersToAspects`, which `saveEvaluationRequestItemAnswers` (the
  evaluation page's save and the tool) and the doc-decision choke in
  `transitionCandidacy` both call, so the recording surfaces never drift. A
  full-staff surface that lists ONE person's saved item evaluations across
  requests reads them through `listItemEvaluationsForPerson` (person-keyed,
  evaluated + non-canceled only, the viewer's `seatRecordVisibleSql` composed
  choke-internally, ≤ 50 rows) and shows them BESIDE the organization row —
  never merged into it. A full-staff surface that says a person
  has an OPEN request reads it through `openEvaluationRequestsFor`
  (person-keyed, unevaluated + non-canceled only, the newest per person among
  the requests the viewer may be told of): a request answers a
  viewer its seat exists for and an organization admin — the ledger's admin
  read, carried to the one fact returned, which names the request, its
  evaluator and its instant and never the job — and nobody as the requester
  or the evaluator; a newer request hidden from the viewer never masks an
  older one they can see. The MCP face of the saved rollup is
  `get_candidate_evaluation`'s additive `requestEvaluations` (the same seam,
  never a new tool): the viewer is the bound credential's own person, an
  unbound service key names a member of its own roster in the optional
  `viewerPersonId` (`ifBoundElseMember`), and nobody named reads `[]`.
  The aspect DEFINITION is the two-lane document
  `job_evaluation_forms.aspects` — `{doc, interview}`, each lane an ordered
  array of typed aspects (choice/multi/text × required), order = array order,
  addressed by lane + index through the choke verbs add/update/remove/move.
  A request reads ONE lane, derived from its origin and never a
  column (`evaluationStageForOrigin`: manual = `doc`, workflow-filed =
  `interview`), through `aspectsForEvaluationRequest`. The
  post-interview workflow files its `origin = 'interview'` requests to the
  ATTENDEE set — every person assigned `owner` OR `interviewer` on the job,
  deduped, the `evaluator` seat included (`interviewEvaluationAddresseesByJob`;
  the full-staff exclusion in `staffAddresseesByJob` stays for every other
  consumer) — because the assignment is the schema's only proxy of attendance
  and the decision-maker's own record is the one this exists to collect.
  What a STAFF DECISION recorded lives in the append-only ledger
  `candidacy_decision_records`: the stage's aspect answers as
  snapshots plus the two notes (deciding factor `deciding_note` / what to check in the interview
  `handoff_note`), written at most one row per decision INSIDE the deciding
  verb's own transaction (an all-blank recording writes none), never updated
  or deleted — a re-decision appends. Two deciding chokes compose the owner
  module's one append core: `transitionCandidacy` writes the `doc` rows,
  and `recordInterviewVerdict` writes the `interview` rows
  — deciding factor only, `aspect_answers` always `[]` and `handoff_note`
  always NULL, because the interview answers' originals live in the
  evaluation items (per-evaluator snapshots, never copied into the ledger)
  and what follows a pass takes place outside the platform. A first-interview pass moves NO candidacy state
  (the stage stays the same): the slot verdict and the optional record row are the whole
  write. The required
  block is STRUCTURAL and sits in the candidacy choke: on the document-stage
  arm (`applied → screening_passed | declined`) the doc lane's definitions
  are read and the answers held to them — by the names its caller sends,
  else by index — with the SAME refusals
  (`holdAnswersToAspects` — the one home `saveEvaluationRequestItemAnswers`
  shares), so no caller — web, MCP, the job page — decides past a required
  doc aspect; the interview decision carries NO required block (the
  interview lane's requireds gate the evaluation SAVE, and the decision may
  come before collection completes). The handoff reader is
  `latestDocDecisionHandoffs(jobId, personIds)`: per (job, person) the
  LATEST non-null `handoff_note`, consumed by the evaluation-request socket
  under the request's own disclosure; the decision surfaces read their own
  latest row through `latestDecisionRecordForCandidacy(candidacyId, stage?)`
  (stage omitted = the settled face's any-stage latest). The decision's
  read-and-compare board is SLOT-axis — `interviewEvaluationsForSlot` returns
  every attendee's turn on THIS completed interview (unsubmitted included),
  and `interviewEvaluationProgressBySlot` (package-private in the owner
  module, off the package surface — its one consumer is the decision
  queue's post-interview advance leg) supplies the queue card's N/M with
  the FILED request count as the denominator (the only figure later
  assignment changes cannot falsify). Org-internal, never candidate-visible.
  matchwire collects these automatically. There is no manual reminder button on
  any surface — `remindOpenEvaluationRequests` (in the owner module, because
  the stamp writes `evaluation_requests`) is the 15-minute
  `notifications:evaluation_reminder` scan that re-pins the evaluator of a
  still-open request past its cadence instant, first at
  `EVALUATION_REMINDER_INITIAL_DAYS` (1) after filing, then every
  `EVALUATION_REMINDER_REPEAT_DAYS` (2), at most
  `EVALUATION_REMINDER_MAX_COUNT` (3) times — origin-blind and indifferent
  to a decided slot (a late evaluation is still ledger material). The
  `evaluation_reminder` kind rides the `evaluation_requested` preference row
  (`NOTIFICATION_PREFERENCE_KIND_FOLDS` — one switch mutes both). The
  permanent record is the `notification_deliveries` capture row per send
  (dedupe key `evaluation_reminder:<requestId>:<ordinal>`); the request's
  `last_reminded_at`/`reminder_count` are that ledger's read-side fold,
  stamped in the SAME transaction as the publish, and the decision rail's
  pending evaluation fact line reads them as the ONE-sentence
  “Evaluation requested from {name} {days} days ago and reminded {reminded}.” extension.
  A résumé row of the evaluation page's details panel opens inside
  the evaluation surface, at
  `/evaluation-requests/:requestId/candidates/:personId/materials/:sourceId/open`
  — never at the room's hiring-team address, which the evaluator seat cannot
  enter (ADR-0091). Its entrance is the panel's own, one function shared with
  the panel's read and its résumé ask (`visibleEvaluationRequestOfCandidate` in
  `@matchwire/db`: the request is visible to the session — its requester, its
  evaluator, an admin — and the person is among its items), so a row is drawn
  and a row opens under one condition; the disclosure gate, the `viewed`/`downloaded` row and the
  delivery stay `recordAndResolveRoomMaterialTarget`, and every refusal is one
  identical 404 with nothing recorded.
  The evaluator's AI passes the same entrance: `get_evaluation_request_candidate`
  returns the panel's projection through `readEvaluationRequestCandidate`
  (one impression per call, surface `mcp:evaluation-request-candidate`) with
  the materials as rows. Whether a résumé can be asked for from an evaluation
  request is decided once, in that module: the read answers it (`resumeAsk` —
  `available`, `not_you`, `not_now`), the panel draws “Request a résumé”
  on `available` alone, and the page's send and `request_evaluation_resume`
  file through `fileEvaluationResumeRequest`, which writes exactly when the
  read says `available`. WHO: a viewer who sees the request's job as a staff
  member, or the evaluator the request names while it is not canceled — on a
  job kept to its assignees the request is the disclosure and the ask rides
  it (ADR-0149); an admin who only reads such a request is told the
  requester can ask, while the requester still sees the job, and the tool
  answers them with the request's own not-found. WHEN: only the first résumé ask between the job and the
  candidate, and only while the candidate's record opens no material to the
  organization — an ask still waiting, a declined one or a shared one whose
  record closed again, an open record, and a candidate with no selection
  record on the job each refuse and write nothing (`already_open`,
  `already_resolved`, `already_shared`, `no_relationship`), so a declined ask is not asked again from this side
  (ADR-0163; asking again stays the hiring team's hand, `request_material`
  and the candidate page, which the seam `fileMaterialRequest` serves
  unchanged). The tool also keeps the employer face's published-job rule.
- Candidacies: `candidacies.ts` in `@matchwire/db` has two internal core
  writers. `ensureCandidacyCore` opens the selection record.
  `transitionCandidacyCore` writes transitions.
  `proposeConversationInterviewSlot` calls `ensureCandidacyCore` when the
  employer proposes the first interview slot on a mutual pair with an open
  conversation. That proposal is separate from the candidate's earlier
  expression of interest. The earlier expression of interest is the
  application. Where no interview proposal opened a record, `endSelection`
  opens one and ends it in the same transaction. `transitionCandidacy` and
  `endSelection` each call `transitionCandidacyCore` directly. The seed
  fixture `seed-acceptance.ts` calls `ensureCandidacyCore` directly. Tests can
  use `openCandidacyForTest` or insert fixtures directly. Production code must
  never write `requisitions`, `candidacies` or `candidacy_transitions` rows
  directly. The one exception is `transitionRequisition`, the audited second
  writer for `requisitions`. `canTransitionCandidacy` validates edges. Only
  the typed `CANDIDACY_CAPTURE_MAP` drives capture emissions. The map sets the
  `applied` capture to none. Opening a candidacy creates no new `interests`
  row or transition (ADR-0089). Every candidacy transition appends its
  `candidacy_transitions` history row in the same transaction.
  Only `erased-selection-counts.ts` writes `erased_selection_counts`
  (ADR-0092). Both erasure paths lock the person's selections before
  deletion and count missing openings in the same transaction afterward.
  The hourly sharing sweep asks this module to prune expired deadlines in
  a separate transaction. Staff reads in `analytics.ts` apply the same seat
  visibility rules to these counts as to the records they replace.
  Staff control publication in advance. The history row stores the
  `actorToken` supplied by the caller, or `null` if the caller omits it.
  The same write path enforces identity before acceptance (revised ADR-0200).
  After the milestone step, `fileOfferIdentityRequest` runs when a candidacy
  reaches `offered`. It skips a candidate whose name is already disclosed.
  Otherwise it attempts to insert the AI coordinator's identity share request
  with `origin='offer'`. The function may attempt the insert repeatedly. The
  database stores at most one offer request per candidate-company pair per
  seat. `material_requests_offer_unique` enforces this for a job, and
  `material_requests_agreement_offer_unique` enforces it for agreed terms. A
  conflicting open ask prevents the insert. An `accepted` transition with a
  pair fold below `full` refuses with `identity_closed`, and the whole
  transition rolls back. Web (`pipeline:refusal.identity_closed`) and MCP
  (`refused/identity_closed`) report that reason. `converted` does not check
  identity again. The conversion nudge scan shares `conversionNudgeConditions`
  in `decision-queue.ts` with the decision queue. That predicate matches an
  `offered` or `accepted` candidacy at or past the threshold with no confirmed
  slot lacking an employer verdict. Every
  POST-INTERVIEW reader — the completion scan
  (`publishInterviewCompletionNotifications`), the candidate's continue
  card (`continueArmCore`), the debrief re-ask below, and the advance arm's
  post-interview leg — keys on the interview FACT (INTERVIEW_DONE ∧ the
  relevant verdict unrecorded) and the pre-offer state gate
  `PRE_OFFER_CANDIDACY_STATES` (`applied`/`screening_passed`/`interviewing`,
  `@matchwire/schema`), never on `state = 'interviewing'`: the
  first interview runs on the record the room opened at `applied`, and
  `interviewing` is only the employer's optional stamp — the machine never
  advances `applied → interviewing` on its own. The employer report and the
  job funnel therefore count a candidacy as `interviewing` from its first
  confirmed interview (`interview_confirmations`) or from that stamp,
  whichever came first, and a later cancellation takes nothing back; the
  current-state lists show the stamp alone. The bound for post-interview readers is `PRE_OFFER_CANDIDACY_STATES`. The
  bound stops before `offered` because `transitionCandidacyCore` in
  `candidacies.ts` records employer verdicts at that point. On entry to
  `offered` or `accepted`, that function records `passed` on every completed
  confirmed slot for that candidacy that still lacks an employer verdict. The
  function writes these verdicts in the same transaction as the transition.
  It leaves existing verdicts unchanged. The advance arm's pre-offer legs are
  therefore the slot fact: `applied` WITHOUT a completed,
  employer-unverdicted slot is document screening (`doneSlot: null`,
  `waiting_since = state_changed_at`); any pre-offer state WITH one is the
  post-interview decision (`doneSlot` set,
  `waiting_since = done.starts_at`); with the stalled `offered`/`accepted`
  leg above, one candidacy rides exactly one leg. A decision in the arm and a
  `candidacy_advance_pending` notification are separate facts. Document
  screening publishes none: a record is in that leg from the moment it
  opens at `applied`, and returns to it when the employer records `passed`
  on its completed interview and the state stays `applied`. Two periodic
  scans publish the notification, each re-asserting its predicate before it
  writes: the completion scan for a completed slot of a pre-offer candidacy
  while that slot has no employer verdict (dedupe `advance:<slotId>`), and
  `publishConversionNudgeNotifications` for a candidacy that
  `conversionNudgeConditions` holds — at or past the threshold, with no
  confirmed slot awaiting an employer verdict (dedupe
  `advance:<candidacyId>:<state>`). A `notification_dedupe` row is unique by
  `recipientToken`, `kind`, `channel` and `dedupeKey` together. A repeated
  scan of the same stalled `offered` candidacy resolves the current owners
  again and does not duplicate a delivery row whose recipient, kind, channel
  and key are unchanged. An eligible job owner added since, with no previous
  delivery, can therefore get a first `in_app` delivery on the next scan while
  the candidacy stays in `offered`. A later `accepted` stall has a different
  key. `publishCandidacyTransitionNotifications`
  publishes none. Both scans address the seat's owners
  (`seatStaffAddressees`), while the queue routes the arm to the job's
  assigned owners (`ownerRouting`): a candidacy on agreed terms has no job,
  so it can notify its forward set and stand in nobody's queue, and that
  notification links to the pair's chat. The mirror on
  the candidate side is the debrief re-ask: a continue decision
  left unanswered after a completed interview (the `continueArmCore` seat —
  a pre-offer candidacy's latest completed, candidate-unverdicted
  slot) is re-pinned by the 15-minute
  `notifications:interview_debrief_reminder` scan
  (`publishInterviewDebriefReminders` in
  `packages/db/src/interview-debrief-reminders.ts`), candidate-only, first
  at `INTERVIEW_DEBRIEF_REMINDER_INITIAL_DAYS` (1) after the interview's
  effective end, once more after
  `INTERVIEW_DEBRIEF_REMINDER_REPEAT_DAYS` (2), at most
  `INTERVIEW_DEBRIEF_REMINDER_MAX_COUNT` (2) times — silence past the cap
  stays a valid answer, and the seat itself remains open. The kind rides
  the `interview_completed` preference row
  (`NOTIFICATION_PREFERENCE_KIND_FOLDS` — one switch mutes the question and
  its re-asks). The permanent record is the `notification_deliveries`
  capture row per send (dedupe key
  `interview_debrief_reminder:<slotId>:<ordinal>`); the slot's
  `debrief_reminder_count`/`debrief_last_reminded_at` are that ledger's
  read-side fold, stamped in the SAME transaction through the
  `interview_slots` choke owner's `stampInterviewDebriefReminder` — a next
  interview's new slot takes the seat with a fresh count.
  Stage1 requisitions are implicit. A job has at most one seat under
  `UNIQUE(organization_id, job_id)`. An agreed-terms record (`agreement_id`)
  has at most one under the partial unique `(organization_id, agreement_id)`.
  Both limits apply in any seat state. A job or agreement may have no seat. A
  CHECK rule requires exactly one of `job_id` and `agreement_id` on each row,
  and readers resolve the seat through `seatOf()` (ADR-0229). When
  `ensureCandidacyCore` opens a selection record, it inserts the implicit seat
  as `open` only if the seat is absent. It then selects and locks the
  requisition row. When the seat state is anything other than `open`, it
  refuses with `not_accepting`. The single exception is `onlyToBeEnded` set
  to true, which covers a record opened solely to end it. A new record never
  reopens a closed seat. `requisitions` has one audited second writer,
  `transitionRequisition` in `packages/db/src/pipeline.ts`. That function acts
  on job seats only. It ensures the job seat before it changes the seat state.
  `CHOKE_WRITE_PROTECTION` registers that writer alongside `candidacies.ts`.
  See docs/decisions/0089.
- Org membership: the organization's team model is `org_memberships` + the locked
  flat role vocabulary `ORG_MEMBER_ROLES` (`admin`/`member`/`evaluator` —
  the last is the limited evaluation seat, route-gated by
  `requireFullStaff` in apps/web) in
  `@matchwire/schema` — additive-only growth, `orgMemberRoleSchema` at the
  choke points is the only validator (text column, never a PG enum). Every
  membership/org-profile read/write goes through the `@matchwire/db` choke
  points (`get/renameOrganization`, `listOrgMembers`, `add/changeOrgMemberRole/
removeOrgMember`, `getOrgMembership`) — never touch `org_memberships` rows
  directly; role-gate a surface with the ONE lookup `getOrgMembership`.
  The MCP surface is gated by the same lookup for an employer credential
  bound to a person: `seatRefusal` (`packages/mcp/src/tool.ts`) reads that
  person's row on every call, inside `registerProductTool` and at the
  bundle's bearer REST entrance — no row refuses every tool
  (`subject_not_member`), and the `evaluator` seat reaches only the tools
  that declare `evaluatorSeat: true` (`seat_restricted`), the six tools
  `tool-scope.test.ts` pins by name: the evaluation request's four and the
  two on one of its candidates.
  `seat-walk.integration.test.ts` calls every employer-realm tool of the
  registry with each seat, so a new tool is walked the day it is added
  (ADR-0105).
  What the seat is SHOWN reads the same row and gates nothing: an entrance
  asks `readSeatSurface` and hands the answer to `createMcpServer`, which
  lists an evaluator the `evaluatorSeat` tools and greets it with
  `EVALUATOR_INSTRUCTIONS`, every tool staying registered. The staff consent
  screen asks it too (`staffConsentSeat`, apps/web): an evaluator is shown
  and granted `CORE_EVALUATOR_SEAT_OAUTH_SCOPES` among what the client asked
  for, the narrower of the seat at the draw and at the acceptance —
  `consentDecisionForSeat` stands in front of the consent endpoint on every
  way in (ADR-0175 R3).
  `withJobExternalPublicationAuthority` composes that lookup after locking the
  acting person's membership, retaining current full-staff authority through
  its writer callback and enclosing transaction (see the DB README).
  (`org_memberships` has ONE audited second writer: invitation acceptance in
  `packages/db/src/staff-invitations.ts` — additive-only,
  `onConflictDoNothing`, never touches the LastAdmin invariant — registered
  alongside `org.ts` in `CHOKE_WRITE_PROTECTION`.)
  A staff login stands only on a roster row (ADR-0185): a path that writes
  one holds the person's `org_memberships` row under a lock a removal waits
  on — `mintStaffCredentialAccount` in the transaction that writes it,
  `keepStaffLoginOnlyWithRosterRow` right after a write the auth library
  made — `removeOrgMember` deletes the row before the login, and an accepted
  invitation is single-use.
  Membership is a mutable, erasable relation (person FK CASCADE, ADR-0068
  reasoning), never capture; seat removal (every path composes
  `removeOrgMember`) deliberately KEEPS `job_staff_assignments` rows
  (ADR-0149): they are routing hints, every reader gates on
  `org_memberships`, a re-granted seat gets them back intact (SCIM
  deactivate→reactivate included), and erasure sweeps them via the person
  FK CASCADE; the organization's last admin can be neither demoted
  nor removed (`LastAdminError`, FOR UPDATE race-safe).
  Bootstrap the first admin with
  `pnpm --filter @matchwire/db grant-member`. See docs/decisions/0091.
- Verification: claim verification is the append-only `verification_annotations`
  stream folded by `resolveVerificationState`; every application write
  composes the ONE shared insert core in `packages/db/src/verification.ts` —
  the human path is `recordVerification`, the platform path is
  `verifyExternalCredential` (external SD-JWT VC / VC-JWT), and nothing else
  INSERTs the table. External credentials are deny-by-default: promotion
  requires the issuer to be in the organization's `trusted_issuers` registry
  (admin-gated choke points in `packages/db/src/trusted-issuers.ts`), checked
  BEFORE any network fetch; the `@matchwire/vc` engine is stateless with one
  injected fetch seam and a https-only/no-private-address URL guard.
  Verify-and-discard: the credential body is never persisted — `evidence_ref`
  is the strict `vcEvidenceRefSchema` (digest + references only). Machine
  verifications carry the nil-UUID `PLATFORM_VERIFIER_SUBJECT_TOKEN`; the
  daily `verification:recheck_revocation` task degrades revoked claims by
  appending `expired` rows and never touches earned state on transient status
  failures. See docs/decisions/0096.
- Erasure: every transport-facing person deletion goes through the ONE choke
  point `erasePerson` in `@matchwire/db` (one transaction over the
  service-global person, typed refusals with zero writes —
  `person_not_found` with no
  existence oracle, `last_admin` preventing removal of an organization's sole administrator
  — synchronous,
  no grace period); `deletePerson` stays the internal sweep it wraps. Every
  `schema.ts` table MUST be classified in `PERSON_ERASURE_CLASSIFICATION`
  (`packages/db/src/erasure-coverage.ts`, six locked postures) — the DB-free
  coverage test fails the PR on an unclassified table or an undeclared
  person-referencing column, and the full-fixture erasure test must seed any
  newly `erased_*` table. On the email and SMS delivery rows, which stay,
  the sweep sets the provider's ids to NULL, since each opens a record that
  shows the address or the number. The SMS ids are read first, with the code
  sends' ids: the erasure, and the closing of a candidate account, enqueue
  one `sms:delete_provider_record` job per message in their own transaction
  (`enqueueSmsRecordDeletions`), and the worker deletes the provider's
  record after the commit, in up to 25 attempts; a job that spent them stays in
  the queue and is counted every morning. A new place that
  stores the id of a message at the SMS provider joins that function. Erasure also reaches DB-EXTERNAL stores:
  `erasePerson` takes a REQUIRED `NonDbErasureEdges` argument (S3 import
  objects by `profile_import_sources.ref`, the avatar objects by
  `persons.avatar_ref` + `avatar_display_ref` — the self-display original
  and the ADR-0158 employer-display raster), run inside the transaction
  before the sweep and fail-closed. The worker's nightly
  `storage:sweep_unnamed_files` deletes a file of a person or a company that no
  column of `STORED_FILE_COLUMNS` (`packages/storage/src/stored-file-columns.ts`)
  names 24 hours after its upload: those four (`ref`, `thumbnail_ref`,
  `avatar_ref`, `avatar_display_ref`) and `organization_import_sources.ref`. A
  new column that names a stored file joins that list in the change that adds
  it, and a person's file joins the erasure's collection too. The list feeds
  the run's lookup, `uploadFile` takes no column outside it, and
  `packages/jobs/src/stored-file-columns.test.ts` fails on a new column whose
  name suggests a file and that nobody has declared or explained;
  every DB-external store is classified in
  `NON_DB_PII_STORE_CLASSIFICATION`
  (`packages/db/src/non-db-erasure-coverage.ts`, six locked postures), and
  a repo-scan test fails any file importing a store client (the packages
  that file's `SCANNED_CLIENT_MODULE_PATTERN` names) that is not a declared
  writer. Self-export is the `toJsonResume` projection at
  `/profile/export` (provided profile with each occupation reference's
  display name filled in the person's saved locale, plus the separately
  supplied current candidate-session email), plus the materials-inclusive
  zip at `/profile/export/archive` — the same rendered body byte for byte
  beside the stored material originals and a manifest; thumbnails and drafts
  stay out (ADR-0159); import never writes auth identity, and the export's
  import strips back to the stored document (ADR-0065). An account is realm-scoped and the
  person is erased by whichever account closes last (ADR-0219): the
  classification carries an `account` axis (`candidate` / `staff` /
  `person` / `thread_role`, required on every erased posture), and the
  candidate door `deleteCandidateAccount` derives its close sweep from the
  `candidate` entries — a seat holder's candidate account closes and the
  person stands; a person without a seat erases whole. The deletion UI is
  the settings modal's data tab, at most ONE execution surface per realm:
  the candidate tab (`/api/settings-data`) for anyone with a candidate
  account, and the staff tab (`/api/org-settings-data`,
  `_action=erase-person`) for org-only staff — no `candidate_auth_users`
  row, the canonical predicate — with dual-account holders told to close the
  candidate account first. Deletion has no MCP tool —
  account deletion is, with accepting the terms of service, one of
  the two acts only the person in the web UI performs, so no tool reaches
  `deleteCandidateAccount` or `erasePerson`; the export is the person's
  own act with MCP parity (the zip's bytes excepted under the bytes rule
  below). The machine face of the deletion rule is the caller seat
  `ERASURE_DOOR_CALLERS` in `packages/db/src/erasure-door-callers.ts` — a
  walk over every apps+packages execution source that pins the referrers
  of `erasePerson`, `deleteCandidateAccount` and the inner sweep
  `deletePerson` to the declared set BY IDENTITY, parsed rather than
  grepped so prose never counts — and, on the MCP side, the two doors' rows in the
  governance wall's import ledger. See docs/decisions/0092.
- MCP surface: every product MCP/REST caller authenticates with a bearer
  token — an OAuth 2.1 access token from the core's two stores, or a Bearer
  key the edition's one slot resolves (`bearerKeyExtensionSlot`; the
  community edition answers null, the EE module keeps the hashed, scoped,
  optionally person-bound, expirable key store behind it) — resolved to a
  per-caller `CallerContext` + permission model through the ONE pre-viewer
  choke point `resolveViewerContext`. The caller's organization is
  OPTIONAL on that shape — it is a property of the employer face, and a
  candidate belongs to none (ADR-0070) — so a read that narrows by
  organization is reachable only through the named `employerViewer` choke,
  which refuses an absent one as a server bug. Register
  tools ONLY through the `defineTool` registry in `@matchwire/mcp` (never
  `server.registerTool` directly): outputSchema from `@matchwire/schema` is
  mandatory, errors map to stable non-leaky messages PLUS the machine-readable
  code envelope, JSON in the last `content` block and never `structuredContent`
  (`{ error: { code, reason?, scope?, details? } }`, read with `toolErrorEnvelopeOf`
  — closed additive-only vocabulary, `toolErrorEnvelopeSchema`;
  the text is never the contract, and db typed errors map through the ONE
  shared `toolErrorPayloadFromDbError`), and a `kind: "write"`
  tool requires write access in its category. The registry checks
  the credential for the scope derived from that category and verb,
  whether the person approved an OAuth grant or the organization
  issued a lane-B key. A missing scope returns `forbidden` with
  `insufficient_scope`. For a known tool the HTTP host can return
  the corresponding `403` challenge first (ADR-0073, ADR-0080). Every tool
  also declares its `scope` category (compile-forced; required scope =
  `<scope>:<kind>` over the scope vocabulary — the closed core list
  `CORE_API_SCOPES` and, in a process that loaded an EE module, the scopes
  that module added at boot, ADR-0105; every boot that loads the edition
  installs them right after the notification kinds,
  `scripts/edition-boot-points.test.mjs`), every tool
  declares its `subject` axis (compile-forced: candidate-subject
  tools `{ of, binding: "required" }`, the `realm: "both"` tools whose face
  an input field picks (`express_interest`, `annotate_interest`, `match`),
  whose input names a person and which an unbound key may call too,
  `{ of, binding: "ifBound" }`, and — for the employer-realm tools whose
  actor is a STAFF member — `{ of, binding: "ifBoundElseMember" }`, which
  additionally holds an unbound service key to its OWN organization's
  `org_memberships` roster (`subject_not_member`); the acting-as
  person only, never targets — while a tool with no acting-person axis
  declares the explicit `NO_SUBJECT` (`binding: "none"`, the single grep
  point); an absent or
  unrecognized declaration is refused as `internal` rather than skipping the
  check, and `tool-scope.test.ts` holds every `"none"` to a named entry
  rule and pins the four values as a partition), and the wrapper refuses in the
  order scope → binding → seat → handler with the `forbidden` code, filing
  nothing on a forbidden call; the EE edition's bearer REST mirrors enforce
  the same scopes with 403. Every `list_` read tool speaks the ONE
  cursor+limit pagination convention in `packages/mcp/src/pagination.ts`
  — the exemption set is EMPTY since the last ranked limit-only
  read retired (ADR-0139); a future ranked read reintroduces the
  enumerated exemption deliberately under ADR-0072's rationale (see
  docs/decisions/0073's list-tool pagination section). The tool surface is
  edition-aware (docs/decisions/0131): `productTools` is the core-only census,
  an EE-only tool is defined on the module's side and added through its tool
  bundle (`mcpToolBundleSlot`), and the ONE composition point is
  `createMcpServer`'s registration loop — in community nothing is added, so
  the name is indistinguishable from one that never existed (no upsell, no
  dedicated error, no DB work). Every MCP-serving process awaits
  `loadEdition()` before constructing the server; the core scope vocabulary is
  the same in every edition, and a loaded module's own scopes are added beside
  it at that boot (ADR-0105). The
  served discovery
  surface (tool name/title/description, schema `.describe()` text, prompts,
  instructions, and the EE edition's REST/OpenAPI mirrors built from the same
  schemas)
  is English-only and speaks the schema's own vocabulary — field names,
  enum values, route paths; no locale's product nouns, CJK, or non-ASCII
  example values — with human-locale rendering confined to the UI catalogs
  and MCP's localized error/display layer. Enforced absolutely (no
  baseline) by the wire-level sweep
  `packages/mcp/src/discovery-language.test.ts`. A tool's title and
  description, a prompt and the `instructions` carry no dash that inserts an
  explanation (write two sentences, a colon before a list or a definition, or
  a parenthesis or a comma for a condition on one noun); the descriptions of
  a tool's input and output fields are outside this rule, and the same test
  file enforces it on the core tools, the prompts and the `instructions` (not
  on the EE edition's own tools) by failing on `—`, `―` and `–`.
  Every resolved credential carries a MANDATORY `realm`
  (`"candidate" | "employer"`) set as a literal by the store that resolved it
  — a candidate credential is the person's own MCP OAuth token; an employer
  credential is either the staff member's own OAuth token (the employer's
  connected AI acts under the staff member's own authorization and
  inherits their permissions — ADR-0175 R4, no administrator-configured
  agent scope) or a lane-B Bearer key the EE edition issues, the
  organization's own-systems lane.
  Realm is WHICH FACE the caller speaks for and the persona binding is WHO it
  acts as: a handler picking between a candidate-side and an employer-side
  read asks `realm`, the registry's acting-as check asks `personId`, and
  neither is ever derived from the other (a person-bound employer key is an
  employer). Every tool answers that axis with a MANDATORY
  `realm: "candidate" | "employer" | "both"` declaration — omitting it does not
  compile: no default, no optionality, because an omitted face would mean
  "serve both", the unsafe direction. The realm gate rides the registration
  loop over core and bundle tools alike and carries the posture of a bundle a
  community process never registers: a tool the
  caller's realm does not admit is not registered, so its name is
  indistinguishable from one that never existed, and there is deliberately no
  call-time counterpart (a refusal there would speak different words and give
  the name away). `"both"` is EARNED, not asserted — admissible only for a tool
  that is realm-independent, or that forks on `ctx.credential.realm` so each
  face is narrowed to its own subject. The tools over a person's own interest
  list, chats, selection records and interview slots declare `"candidate"`: a
  company's AI does nothing its staff member cannot do (ADR-0171). The
  census test `tool-scope.test.ts` pins every declaration and each `"both"`
  tool's entry rule. A rule-(B) fork binds the WHOLE output, not just the
  primary record: a ride-along field resolved from `ctx.viewer`'s organization
  is a SECOND, unforked arm, and it hands the candidate face exactly the
  organization the first arm was written to keep out (as measured on
  a since-retired `get_candidate_profile` ride-along field; the rule outlives
  the example).
  **No MCP tool takes bytes** — neither direction, either realm. The IN
  direction bars binary inputs. The OUT direction mirrors that rule
  — it withholds bytes, not the structured self-export, which has MCP
  parity (§Erasure, ADR-0092). So no tool INPUT carries a file body in any encoding (base64, data
  URI, raw buffer), and no tool OUTPUT hands back bytes or an upload capability
  (a presigned PUT/POST). Three measured
  grounds, each sufficient alone: (1) **the transport was never built to that
  size** — `/mcp` and `/mcp/org` carry a deliberate 393,216-byte seat
  (`MCP_JSON_BODY_LIMIT_BYTES`, `apps/backend/src/body-limits.ts`), while a
  5 MiB avatar base64s to ≈6.99 MB, some 18× over. Read that ground at its
  CURRENT strength. Giving the MCP routes their own parser both shrank the multiple (it was
  68× against the 102,400-byte default the routes used to inherit) and removed
  the sharper half of the argument, since a base64 arm would now raise the MCP
  seat alone rather than a ceiling every route shares. It is recorded as it
  stands rather than restated at its old force — the ruling does not turn on
  it, the three grounds being each sufficient alone; (2) **the capability does not
  exist** — `packages/mcp` does not depend on `@matchwire/storage` and
  presigning is GET-only, so an upload arm is a NEW capability plus a new
  writer in `NON_DB_PII_STORE_CLASSIFICATION`, and a presigned URL is an
  unauthenticated bearer capability no disclosure or recording gate reaches
  once it sits in an agent transcript; (3) **the neighbouring norm is settled**
  — the source materials spec rejected bytes in rows. The material shelf spec
  called both forms one-way doors and deferred them to this rule.
  The measured precedent for bytes over MCP is zero in,
  zero out. The candidate avatar has no byteless arm either, on a SEPARATE
  standing ruling rather than as a consequence of this one: `basics.image` is
  deliberately unmodeled because a face-photo URL proxies protected attributes,
  and ADR-0157 records modelling it as a rejected alternative. That ground is
  avatar-specific and does not travel — grounds (1) and (2) bite on BYTES only,
  so this rule decides nothing about whether a URL or paste arm suffices where
  one already ships. The guard is the registry sweep
  `packages/mcp/src/binary-absence.test.ts`, deliberately not a pin on this
  paragraph: a pattern built from a rule's own words matches its negation too.
  A tool whose face comes from an INPUT field instead
  (`express_interest` / `annotate_interest` by `direction`, `match` by
  `personId`/`jobId`) declares `"both"`, and each ARM serves its own realm
  alone: `assertRealmServesArm` refuses a candidate credential the employer
  arm and an employer credential the candidate arm, in-band — an input refusal
  that reads no stored data, so names still disappear only at composition.
  The EE edition's bearer REST mirror of a gated arm carries the SAME gate
  (403 with the same
  `forbidden` payload): the mirrors resolve credentials through the same seam,
  so a face closed on the tool and open on its mirror is not closed. The
  `tools/list` memo is keyed by realm accordingly, with a slot of its own for
  the employer face as the evaluator seat is listed it (ADR-0105).
  **Credential self-management, the UI drafting assists, and the
  bootstrap/consent ceremonies have NO tool name** — three deliberate
  exclusions, decided on a different axis than the bytes rule above: each is
  a circularity ruling, not a transport or capability one. (a) Credential and
  connection management — the five `api-settings-security.tsx` intents
  (`change-password` / `enable-2fa` / `activate-2fa` / `disable-2fa` /
  `delete-passkey`), `api-settings-ai.tsx`'s `revoke` / `revoke-oauth`, and
  `api-settings-connections.tsx`'s `calendar-disconnect` — is the person's
  own screen: these ARE the connection settings, the second of the two
  controls authority is decided by (§Authority), and the session or token
  an agent authenticates with IS a credential, so managing credentials from
  a credential is circular — one leaked token would carry the human
  recovery path away with it. (b) The UI drafting assist
  `rewrite-field` (`rewrite-action.server.ts`) is scaffolding for the HUMAN
  editing loop, not a capability an agent lacks: a candidate's agent drafts
  with its own model and writes the result through the existing write verbs
  (`update_candidate_profile`, `express_interest`), while the assist's
  output is transient UI form state that never crosses MCP (the
  application-text draft assist retired with the application door). The one assist
  lane that depends on shelf material — the import-review tray — is codified
  in §Material shelf MCP surface and its ruling lives there, on
  ADR-0154's trust boundary that drafts never cross. (c) The bootstrap
  ceremonies — the `/ready` completion POST (`markPersonOnboarded`) and
  `/oauth/consent`'s accept/deny, org twins included — are the person's
  own screen acts: the OAuth authorization IS the act that CREATES the
  agent's authority, and an agent cannot perform it (§Authority). This is a
  circularity ruling, not a "consent is human" ruling — disclosure consent
  has full MCP parity (ADR-0093). The consent to reply assistance has
  the same parity: matchwire sends a company's messages
  in a person's chats to the model provider, to draft the reply and to find
  the profile sections those messages ask for, only while the person's row
  in `reply_assist_consents` stands for the notice in force, and the person
  consents and stops on the screen or through `set_reply_draft_setting`,
  which takes the version of the notice that `get_reply_draft_setting`
  returned (ADR-0281). The message seam, the preparation job and the reply
  box's draft request each ask `reply-assist-consent.ts` before a message
  leaves, and each fails closed. A client that lacks a scope can ask the
  person to authorize it again. Neither a refusal nor a challenge
  grants additional access (ADR-0073). PATROLLING is the agent's read-side
  entrance (`get_patrol_digest`, docs/decisions/0204): one call
  returns the since-cursor record of what the AI coordinator did for the
  person (the interview-slot auto-answers inside the registered
  availability) plus open decisions in `needs_person`, up to each kind's
  limit. The person can answer a frame card on the page or through an AI
  with permission to call the relevant tool in `answerWith`. The AI has
  no standing delegation, so `within_your_permissions` stays empty.
  The client keeps the cursor. It can schedule the read or respond to
  a notification from MCP Events. Both HTTP entrances support poll.
  The client keeps a separate position for events. Each poll checks the
  same authority and visibility as the notification feed and returns one
  in-app occurrence per notice. A poll stores nothing. The client alone
  starts a turn. The digest answers no decision for the person. It can
  draw a match round and must record the jobs on a frame card each time
  it shows them (ADR-0072, ADR-0204). The machine face of all three is the
  `FORBIDDEN_NAME_PATTERNS` ledger in
  `packages/mcp/src/governance-wall.test.ts` — a sweep over tool NAMES only,
  deliberately not a prose pin on this paragraph (a pattern built from a
  rule's own words matches its negation too). See docs/decisions/0073,
  0083, 0105, 0162, 0170 and 0171.
- Authority: Aim for parity between the UI and MCP. Give the same operation
  the same meaning on both surfaces. A missing tool or screen is a gap in
  coverage. A person chooses which permissions to grant each connection.
  Reading follows the same rule: what an API read or a webhook hands a person or the tool they
  connected is what the same person reads on the screen, and no more. A
  machine face that hands more than the screen is a bug to fix, never a
  second scope to keep; a job's endpoint, which every reader of the job
  reads, carries only what the screen shows all of them (§Notifications,
  docs/decisions/0149). Exactly two acts are the
  person's on the screen alone: accepting the terms of service
  (`recordLegalAcceptance`, above) and account deletion
  (`deleteCandidateAccount` / `erasePerson`, §Erasure). Both acts have a
  machine face: `CANON_PERSON_ONLY_ACTS` in
  `packages/mcp/src/governance-wall.test.ts` names them over the import
  wall, and `ERASURE_DOOR_CALLERS` (`packages/db/src/erasure-door-callers.ts`)
  fixes the deletion doors' callers across apps and packages.

  On both OAuth entrances the signed request limits what the person can
  grant. For staff, apply the role shown on the form and check the current
  role again on submission. Neither a promotion nor a demotion can add
  permissions to the choice. A request with both eligible reads and writes
  starts with **View and act** selected. **View only** removes every
  write, retaining eligible reads and any eligible identity and renewal
  scopes requested. Neither identity nor renewal permits a tool call.
  Other requests offer no switch. An evaluator with no usable tool scope
  can only decline (ADR-0175). Refusal grants nothing new.

  A cancellation, withdrawal or deletion requires the write scope for
  its category. For example, `application:write` lets a candidate's AI
  answer an invitation, cancel a confirmed interview before it starts
  or withdraw from selection. It gives no permission to withdraw a
  document share (`material:write`). The usual access and timing rules
  apply without another confirmation per action or counterparty.

  The staff member's role and the scopes granted to the connection both
  limit the employer's AI. Administrators set no separate permissions for
  it (ADR-0175 R4). Posting
  writes (`create/update/publish/unpublish_job_posting` — publishing is
  reachable over MCP with the same meaning as the publish button, the
  statutory gate being a property of the posting, not of the caller), the
  selection-pipeline writes (`transition_candidacy`,
  `propose/confirm/cancel_interview_slot`, `transition_requisition`,
  `convert_candidacy` — the one conversion surface), the proposal
  (`propose_jobs`), the private brief (`save_job_brief`), the
  organization's brief defaults and a job's adoption or override of them
  (`save_org_brief_defaults` / `adopt_org_brief_defaults` /
  `save_job_brief_org_override`), the
  decision on its revision proposal (`apply_job_brief_revision_proposal` /
  `dismiss_job_brief_revision_proposal`), the job's own
  condition rows (`add_job_conditions` / `delete_job_condition` /
  `set_job_condition_enabled`), the company
  profile (`save_company_profile`), and thread triage
  (`save_thread_workstate`) all require the scope for their category. Each
  resolves its posting/candidacy/slot organization-scoped BEFORE writing,
  and a miss is the read path's refusal (ADR-0083). For example, deleting a
  condition needs `posting:write` and cancelling an interview needs
  `pipeline:write`. Visibility to the other party can also differ. On the
  candidate side `express_interest` / `annotate_interest`,
  `withdraw_from_selection`, `reply_to_conversation`,
  `respond_interview_slot`, `record_interview_intent`, the profile tools
  (`update_candidate_profile` / `import_resume` / `save_intent` /
  `save_conditions` / `set_person_time_zone` /
  `set_person_interview_lead_time`, ADR-0081), the
  person-webhook endpoint writes, the consent verbs (§Disclosure,
  §Per-material disclosure, §Share requests) and the refusal verbs
  (§Intent/interest) each require their category’s write scope and are
  bound to the caller by `subject: required` — the two interest writes, which serve both
  faces, by `ifBound` and the arm guard (`person_to_job` is the candidate
  credential's alone) — the weak/strong split of ADR-0085 is a
  visibility contract (a `saved` mark reaches nobody; an application reaches
  the employer), not an authority line. Judgment-bearing moves — “Interested”,
  the proposal, the answer to a proposal, Continue after an interview —
  belong to the person or their own AI and never to the AI coordinator; the
  candidate can enable automatic interview replies under Settings → AI
  coordinator. matchwire answers only within the candidate's registered
  availability, even if they have no connected AI. The candidate or their
  own AI answers the rest. The decision seat (Decisions,
  the candidate home's `/decisions`) holds only what is addressed to the
  person — matched and proposed jobs (one card per job, answered “Interested”
  through `express_interest` or “Pass” through `pass_match_card`), proposals
  of terms independent of any posting (one item per company), interview slots
  (`respond_interview_slot`), the agreement answer, the confirmations
  the person chose, and the two consultations the AI coordinator's rule-based
  processing addresses to the person about their own side — a search
  condition hiding nearby jobs (`frame`) and a profile fact a posting asked
  for (`fact`, answered by writing it, or “No” / “Later”; every answer
  stays in the person's decision history) — and the person's own AI may
  answer each with the appropriate scope (ADR-0108). Company staff use
  the decision queue
  (`/org/decisions` — the five `EMPLOYER_DECISION_KINDS`
  schedule/reply/advance/evaluate/matched, deciding through the EXISTING
  verbs), available to the staff member's AI within its grant. Staff decide when
  to publish. The MCP tools `transition_candidacy` and `convert_candidacy`
  pass the viewer's token as `actorToken` when they move a candidacy to
  `accepted` and `converted`, respectively. The employer records
  Pass or Fail after an interview (`recordInterviewVerdict`). The
  candidate separately chooses Continue or Withdraw. Acceptance and
  conversion require no prior record of a pass (ADR-0116). The chat reply
  (`reply_to_conversation` / `reply_to_candidate`) is either party's:
  after mutual interest either AI with permission to reply may speak first.
  They may discuss terms for any number of turns, with no content gate — matchwire reads nothing, judges nothing,
  inserts nothing, and nothing in the product sends a message on its own
  (ADR-0085, ADR-0142). Approving fewer scopes leaves earlier tokens valid.
  To end earlier access, revoke the connection in **Settings → AI agents**
  before reconnecting. For a candidate, `revokeOAuthConnectionForPerson`
  invalidates the client's tokens in the same
  transaction and deletes the delivery endpoints that the client registered
  for the person (ADR-0106), client-registration deletion CASCADEs the
  tokens, and a reconnection starts on a fresh authorization screen. Every MCP write is
  attributed in its own capture row to the credential it rode — the
  person-bound token and its client, or the lane-B key — so
  “whose authority allowed this action” is readable without a separate ledger
  (ADR-0080). See docs/decisions/0073, 0080, 0081,
  0083, 0085, 0108, 0109 and 0116.

- Web tier: React Router loaders/actions are a trusted server tier and call
  the `@matchwire/db` choke points directly (the web app is a DB client, like
  `apps/backend`) — never re-implement domain writes with raw table access,
  and keep server-only code in `*.server.ts` modules (React Router empties
  them client-side). Humans authenticate with a web session cookie;
  agents/services with a bearer token (an OAuth 2.1 access token, or the EE
  edition's key through `bearerKeyExtensionSlot`; ADR-0073) — never mix the
  two. See docs/decisions/0077. Human auth is TWO disjoint better-auth
  realms — candidate (B2C sign-up) and company staff (invite-only, 2FA,
  no social OAuth) — with separate tables/cookies/secrets, anchored on
  `persons` via `person_id`; the auth library owns identity + credentials +
  sessions ONLY (org roles stay ADR-0091, MCP authority ADR-0073/0080), and
  mail-dependent flows exist only when SMTP is configured. Never share
  credential storage across realms. See docs/decisions/0098.
  Candidate-facing auth surfaces follow the ADR-0161 experience
  portfolio: mode-neutral method vocabulary at the entrance (a both-modes
  method never carries a single-mode name where the person chooses it; the
  magic-link mail, read after the entrance, names the act as logging in),
  an explicit new-account landing when a
  sign-in-shaped method creates one, the shared send-completion grammar
  (echo the typed address, guide non-delivery, PRG — rendering derives
  only from what the person typed, never from account existence), and
  optional never-enforced SMS 2FA/passkeys that mail ownership cannot
  bypass. Deployed
  environments (dev/PR/prod) sit behind the env-driven Basic-auth gate
  `MW_BASIC_AUTH` (root middleware, inert when unset) — browser verification
  against a deployed URL must supply it. The machine-called MCP OAuth
  endpoints (discovery/register/token) ride `MW_BASIC_AUTH_MCP` alone: MCP
  clients cannot answer a Basic challenge, so gated environments that want
  remote connectors leave it unset. See docs/decisions/0094.
  Missing resources / invalid input in loaders/actions are signalled with
  `throw data(t("..."), { status })`; the shared ErrorBoundaries (shell
  layouts + root, `RouteErrorContent`) render `error.data`. A loader
  returning null + in-page not-found rendering is reserved for routes that
  must not leak an existence oracle (decision-seat item links).
- i18n: UI copy is catalog-only — new user-facing strings go through `t()` +
  `apps/web/app/locales/<locale>/<ns>.json` (authored in en/ja/zh-Hans/zh-Hant —
  CI hard-fails an empty/missing value in ANY namespace for all four locales),
  never hardcoded in components. Display locale resolution is cookie `mw_locale` >
  exactly one canonical `locale` query hint (request-local, never persisted) >
  X-Facebook-Locale (FB crawler re-scrape) >
  Accept-Language > en; the fallback chain is target→en (the transitional
  ja leg is retired). Missing, empty, duplicate, alias, case-mismatched, and
  unknown query hints fall through without normalization. Candidate creation
  and org self-signup seed durable locale through the query-free chain
  cookie > X-Facebook-Locale > Accept-Language > en; existing tests stay
  ja-pinned by the harness.
  Conventions live in `docs/i18n.md`; the guard is `pnpm i18n:check`
  (defined in the root package.json and wired into `pnpm check` and CI).
  What copy may SAY about terms is the product canon's subject rule
  (`docs/product-canon.md` §7), held by `pnpm subject-rule:check`, whose test
  runs it over the real tree in `pnpm test` and in CI. A claim about terms is
  judged by its subject — a person or a representative AI passes, matchwire or
  the AI coordinator fails — across every catalog namespace in all four locales,
  the front-door code carriers, the MCP
  server instructions, the committed tool contracts, this document and its
  sibling product documents, and every docs page; a sentence the machine
  cannot read stays green only through the shrink-only ledger beside the
  instrument, which names the subject a human read into it
  (`docs/decisions/0226`).
  What a permanent document may SAY about a retirement is held by
  `pnpm absence-claims:check`, whose test runs it over the real tree in
  `pnpm test` and in CI. An ADR, this document, every README and every docs
  page that records a feature as retired or absent names its identifier — the
  function, tool, table, job id, environment variable or file base name — in a
  code span, directly in one of
  the predicate forms the guard reads ("is retired", "does not exist",
  "removed", 「は退役」「を廃止」「已移除」), and the guard reddens the claim
  while TypeScript's parser still finds that identifier as a token, a string
  literal or a file base name in the source. A sentence such as "the
  hosted agent loop no longer exists" gives the guard no identifier to
  check. A claim about a PART of an identifier stays green only through
  the shrink-only ledger, which names the part that retired
  (`docs/decisions/0230`).
  A pull request that retires a product behaviour carries the test that fails
  when the behaviour returns under another name, at the cheapest layer that
  can read it (a tool's declared shape, a loader's data, a rendered screen).
  It adds a watch on a name only for a name that left the system: a tool, a
  scope, a notification kind or a stored string (`docs/decisions/0264`).
  A retired default of the candidate's conditions screen came back that way
  (`docs/decisions/0232`), and when 12 retired behaviours were planted under
  new names, 11 passed every watch. Review reads this rule, and it ends when a
  check can read the same thing.
  Country/currency display names are checked-in generated catalog copy from
  exact-pinned locale data; runtime `Intl.DisplayNames` is forbidden in product
  UI code. After changing the supported locale/code sets or the data pin, build
  `@matchwire/schema` and run `pnpm i18n:generate` in the same PR.
  See docs/decisions/0099 and 0152.
- `pnpm i18n:check` compares literal copy in `apps/web-e2e/tests/**/*.spec.ts`
  with one catalog per assertion (ADR-0099). Use a static `test.use` locale
  for a file or suite. When a cookie or switch changes the page language,
  add `// copy-locale: en` (or another catalog tag) to that assertion.
  For seed data or composed values, explain the exception with
  `// copy-free: <reason>`. Never add to the Japanese baseline in
  `scripts/i18n-e2e-copy-baseline.json`. Its entries get no drift detection.
  The check accepts a substring of any value in the selected catalog.
  A different key can still contain retired wording. Keep the grep in
  `AGENTS.md` §Conventions (Testing). See `docs/i18n.md` for the scan limits.
- Japanese orthography in canonical prose. Two rules, and they do not share a
  scope; `specs/archive/` history is exempt from both. In `docs/` and `prd/`,
  write the quantity/degree suffix as kanji 分 (採用1人分, never 採用1人ぶん) —
  shipped product vocabulary (「書けたぶんだけ」 etc.) is exempt. In `docs/`,
  `prd/` and `specs/` root, set ASCII tight against kana and kanji
  (採用PRの発信, never 採用 PR の発信) in a sentence whose MATRIX is Japanese:
  where the matrix is English and the Japanese is a borrowed term
  (`the 募集情報等提供 notification regime`), those spaces are that sentence's
  own word spacing and stay. Many of the spaced boundaries are
  that case, which is why nothing
  machine-checks the tight rule and why the existing corpus is converted one
  boundary at a time rather than by replace-all — the part still unconverted is
  named in the ADR, so a spaced boundary in an older file is residue, not
  licence. `docs/design/README.md` §11 states the tight rule for UI
  copy, without the matrix condition. See docs/decisions/0210.
- Background scheduling: every recurring or event-driven worker task is
  classified into ADR-0198's four freshness classes — reaction (event-driven
  enqueue, per-subject job key; the AI coordinator's owner-keyed match
  recompute `match:recompute_owner`, enqueued on the writes that change
  what matches, and the notification delivery for an event a person is
  waiting on are the instances, and the daily catch-all walks are its
  idempotent maintenance floor) / follow-up (minute-family
  cron) / rhythm (JST morning anchor) / maintenance (deep-night JST) — and the CLASS,
  never the individual task, picks the scheduling shape: classify first, then
  take the class's shape, never an hour chosen by scanning the crontab for a
  free slot. Notification timing follows the same axis (orthogonal to
  ADR-0147's work classes): reaction-class work notifies immediately;
  walk-produced notifications hold to the 07:30 JST morning floor (the
  walks' own morning-anchored passes are the floor). See
  docs/decisions/0198.
- Observability: trace LLM calls with `@matchwire/observability` (OTel `gen_ai.*`
  seam — Langfuse by default, or any OTLP backend like Phoenix via
  `OTEL_EXPORTER_OTLP_ENDPOINT`). Pass `telemetrySettings()` to AI SDK calls; off
  until a backend is configured. PII posture: prompt/output recording
  is opt-in via `MW_TELEMETRY_RECORD_IO=true` (local-only — never prod while
  the backend is third-party), a redacting span processor scrubs content
  attributes on export as backstop and leaves only the type name of an error
  on a span (the message, stack trace and status message of a failed model
  call are the provider's wording) — what the provider answered is one closed
  word, written where the call is made: `modelFor` puts it on the failed
  attempt's span (`mw.provider_failure`, through
  `@matchwire/observability/provider-failure`) and in one `model_call_failed`
  log line, so a call site adds nothing, and a job that rethrows a failed
  model call in its own sentence puts the word there and never the SDK's
  message (`toImportFailure`), as it names a failed fetch by the runtime's
  error code and an unreadable stored file by the storage package's word —
  `@matchwire/storage` throws the operation and a closed word, never its
  client's message; the thumbnail job likewise names a failed render in its
  own words, never Playwright's or the browser's, whose errors carry the
  browser's stderr with a page's console lines and URL — and Sentry inits
  wire the hooks the browser-safe `@matchwire/observability/scrub-hooks`
  subpath returns as
  `beforeSend` and `beforeSendTransaction` and register its `beforeEnvelope`
  (which also gives the event scrub to the SDK's own substitute event when its
  processing of an event throws outside the hooks), which run
  `scrubSentryEvent` and `scrubSentryEnvelope` and fail closed — an event the
  scrub throws on is dropped, an envelope it throws on is emptied, and one
  report of constants goes out in its place, never the SDK's unscrubbed
  substitute. The scrub
  pattern-scrubs text, drops the arguments from a failed statement's error
  text and ends the exceptions chained to it at their first quote that names
  no part of the schema, ends the string the browser SDK writes for an element
  of the page at its first attribute (the tag, id and classes stay, so no
  person's text goes into an id or a class), reduces request-derived content
  to an allow-list and
  every URL to scheme, host and path — of the path, a segment that carries a
  secret (`SECRET_PATH_PATTERNS`: the invitation and password reset tokens,
  and the IndexNow key in the name of its key file, read by shape)
  becomes its name in the route pattern and ids stay; a route that puts a
  secret in its path joins that list, which a test walking the route table and
  the auth endpoints holds complete — and the record of a call the process
  made to another host (a breadcrumb under `http`/`fetch`/`xhr`, a span of op
  `http.client`) to the destination's scheme and host with nothing of its
  path, since the path is the destination's to name (a customer's webhook
  receiver, a push subscription, a stored file, a person's document at a
  provider); a call to the event's own request host keeps its path. Each
  server init seats Sentry's context manager in the OpenTelemetry API, so an
  event's tags, breadcrumbs and request are its own request's; the backend
  init seats that and nothing else, starting no transaction. Each server init
  also passes the hook of `@matchwire/observability/fetch-breadcrumb-scope` as
  `beforeBreadcrumb`, which puts the record of a `fetch` call on the scope of
  the request or job that made it — the SDK by itself adds it to the scope of
  whichever opened the connection. The worker runs
  each job on a scope of its own, started with no breadcrumbs, and reports the
  job's failure on it, so a failed job's event carries that job's tags and
  log lines and no other job's.
  See docs/decisions/0020. Degradation
  alerts come from a scheduled workflow in a private operations repository that reads Langfuse,
  the nightly eval-score write-back included (`environment: "ci"`, non-fatal by
  design), and files issues there —
  monitor inventory and the method for choosing thresholds live in
  `docs/llm-ops-runbook.md`. See
  docs/decisions/0086. Of the LLM failures only a model call the provider
  refused for good alerts: from `modelFor`'s wrapper, once per word per hour
  per process, and a caller that holds the typed reason and acts on it may
  report it too; live schema smoke: docs/decisions/0168.
- An id has one spelling inside the app: the lower case Postgres hands back.
  A uuid is the same id in either case, so a caller's spelling that passed a
  query can still differ from the row's as a string, and a JavaScript
  comparison between the two would tell an id apart from itself. Each entrance
  settles the spelling before anything reads the id: the MCP registration
  wrapper lowers every field a tool's input contract declares as a uuid
  (`packages/mcp/src/uuid-input.ts`), and the web app sends a request whose
  path holds a uuid segment with a capital to the lower-case address before a
  route runs (`apps/web/app/id-path-casing.server.ts`). An upper-case id is
  never refused for its case — it names the same person and the same thing.
  Two places take no entrance rule: an id a web route reads from the query or
  from a form reaches it as written (the query also carries values other
  services hand back, and a body is not rewritten in one place), and so does
  whatever a seam is handed by a caller that is neither. So the seams hold the
  rule themselves: in `@matchwire/db` and `@matchwire/rag`, a comparison
  between a caller's id and a row's goes through `sameUuid`, a `Map` or record
  keyed by row ids is read with the caller's id lowered after the shape check,
  and what a seam stores or announces is the row's spelling, never the
  caller's (`packages/db/src/ids.ts`).
