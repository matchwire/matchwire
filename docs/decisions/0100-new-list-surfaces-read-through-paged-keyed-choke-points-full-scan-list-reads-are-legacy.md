# 0100 — New list surfaces read through paged/keyed choke points; full-scan list reads are legacy

Status: Accepted (2026-07-08, revised 2026-07-20, 2026-09-27, 2026-12-27)

## Context

The standard hot read for tenant entity lists was "fetch the WHOLE tenant,
Zod-parse every row, fold in JS": `listCandidateProfiles` (7 call sites) and
`listJobPostings` (9 call sites) both `SELECT` with no cap and parse every
JSONB document per request. At 10k candidates that is 10k rows transferred and
parsed per search — and the shape was multiplying, because every new surface
copied the established pattern (architecture audit, finding H5). No paged or keyset read pattern existed anywhere in `@matchwire/db`
to copy instead, and no index supported the `(organization_id, updated_at, id)` list
order.

## Decision

`@matchwire/db` owns four canonical read shapes, established in
`packages/db/src/candidate-profile.ts` and mirrored per entity as
surfaces migrate:

- **Paged list** — `listCandidateProfilesPage`: keyset pagination in the same
  `(updated_at DESC, id ASC)` order as the legacy list, `LIMIT` (1..100) and
  all predicates in SQL, only fetched rows Zod-parsed. The cursor is an opaque
  base64url token carrying the boundary row's `updated_at::text` (Postgres
  text form — µs precision a JS `Date` would truncate) plus `id`; the
  continuation predicate is the OR form
  `updated_at < $u OR (updated_at = $u AND id > $id)` (mixed-direction sort).
  A malformed token is the typed `InvalidCursorError`; a stale/foreign token
  just selects from that position inside the caller's organization. `filter` is a
  named, extensible predicate object (`openToWork` first), so facet pushdown
  grows without breaking callers. A page position has two spellings, each
  for one kind of reader: offset is the shape behind a person's numbered
  pager (the candidate's browse page and their own bounded lists, D-155, and
  company staff's lists — the organization's members and
  pending invitations, a job's ended candidacies, the message inbox and the
  evaluation requests, D-180, D-181 and D-182 — and the anonymous job index,
  D-183), and
  keyset the shape of an agent's walk (`list_jobs_in_frame`, the scan),
  which must stay stable under concurrent writes and constant in depth. A
  read only people page through carries offset alone.

  Both Decisions pages let people reach every counted item (D-180).
  `listCandidateDecisionsPage` and `listEmployerDecisionsPage` accept an
  offset for one kind at a time. Each query skips rows in arrival order
  before the app loads details. The candidate's frame, fact and match cards
  come from other reads. The app slices those cards in their existing order,
  as it does for matched candidates on the staff side. Mixed queues still
  read from the start because derived cards can fall between SQL rows.
  `listDecidedRecordsPage` and `listEmployerDecidedRecordsPage` page the
  combined history, newest first. Each bounded query feeding that history
  must supply up to offset plus limit rows in the same order.

  The Jobs page is an exception. `listJobLedgerRows` returns all visible
  jobs. The route needs them to build the owner choices and count the jobs
  in each tab for the selected owner. It slices the selected tab in memory.

  A new list that people page through uses offset. A choke point both
  kinds of reader use serves both from one predicate set and refuses both
  spellings at once, so the two readers never disagree about what matches
  (`listPublishedJobsInFrame`, `listEmployerThreadsPage`,
  `listEvaluationRequestsPage`).
  `listEmployerThreadsPage` is the entity-mirrored instance whose
  sort key is COMPUTED — `COALESCE(latest message created_at, thread
created_at)` via a `LEFT JOIN LATERAL` latest-1 probe, DESC/DESC row-value
  continuation — the precedent for paging an order no stored column carries.

- **Keyed fetch** — `getCandidateProfilesByIds`: exactly
  `WHERE id IN (…) AND organization_id = ?`, bounded (≤500 ids, `RangeError`
  beyond), unknown and cross-organization ids silently omitted (the fail-closed
  `getPersonToken` posture — no existence oracle), same order as the list.
  `getCandidateProfilesByTokens` is its `subject_token`-keyed
  sibling, same contract verbatim.
- **Selector projection** — `listJobPostingSelectors`: the
  title-only selector read — `SELECT` of plain columns only (`id`, the
  denormalized ADR-0082 `title`, `published_at`, `updated_at`), never the
  JSONB document (no transfer, no Zod parse, no `job_versions` join), with
  the named extensible `filter` shape (`published` first) as SQL predicates,
  same `(updated_at DESC, id ASC)` order. Its row count is deliberately
  uncapped: the per-ROW cost is bounded by construction (plain columns), and
  its consumers are selector surfaces that must render the complete option
  set — a silently truncating cap would drop options. This exception is
  confined to selector-shaped projections; it is never a precedent for
  document-shaped reads, which stay paged or keyed.
- **Bounded aggregate projection** — `countCandidateFacets` (the F5
  histogram) and `countCandidateProfiles` (the filter-match total):
  ONE aggregate statement (`GROUP BY` histogram / `SELECT count(*)`)
  computed in SQL — O(matching set), no row transfer, no Zod parse. A count
  read shares its predicates with the paged read via
  `candidateProfileFilterConditions`, so the total and the page are
  structurally unable to disagree about what matches. Because a total
  shares the page's predicates, a numbered pager sizes itself from it (the
  page count and the range line “x–y of N”, §6 count display); keyset
  cursors still never carry counts. `countEmployerThreadsByStatus` is the entity-mirrored
  instance: one zero-filling `GROUP BY COALESCE(ws.status, 'open')` whose
  key expression IS the paged read's status filter predicate.
- **Index** — each paged entity carries a btree supporting the page order
  and the continuation predicate: `(organization_id, <sort keys>)` on
  org-scoped entities, scope-free `persons_updated_at_id_idx` on the
  service-global persons list.

**Policy: a NEW list-shaped read goes through a paged or keyed choke point —
never a new uncapped full scan.** `listCandidateProfiles` and
`listJobPostings` remain as documented legacy for their existing callers
(doc comments carry the notice); they gain no new callers. The hottest
surface — RAG candidate search's per-search profile load — moved to a
keyed fetch first. The remaining six steps covered keyed reads, SQL
filters, `INSERT … SELECT` pool rules, histograms and projections for
published jobs. All six shipped.

- F1 moved RAG job search to `getJobPostingsByIds`.
- F2 paged the MCP browse results and added the five SQL facet predicates
  and their indexes.
- F3 pushed down the rising-talent predicate and used `listRisingTalent`
  with `getCandidateProfilesByTokens`. The first function has since retired
  with its only consumer tool (ADR-0139).
- F4 expressed pool rules in one `INSERT … SELECT` statement.
- F5 used `countCandidateFacets` to compute the facet histograms behind
  `/candidates` and `/pools` in one `GROUP BY` statement.
- F6 moved the 7 web consumers that need only published job selectors
  to `listJobPostingSelectors`.

`listCandidateProfiles` has had ZERO production callers
since a separate follow-up moved the web
candidate-discovery loader (browse cards / match map / verified-counts) to
the paged and token-keyed choke points; the export remains as the
parity-test oracle only — the executable specification of the legacy
order/parse semantics the pushdown reads must reproduce — kept caller-free
by its doc notice and this reviewer policy (the web discovery loader and
its source-guard test retired with the employer search surface,
ADR-0134). The residual legacy caller is documented in place:
`listJobPostings` in the MCP `list_job_postings` tool (a genuine full-record
consumer; its future is a paged full read, same family). The `/search`
browse loader reads `listJobsInFrameForBrowse` — one offset page over the
frame choke point `listPublishedJobsInFrame`, sized by the same-predicate
total and logging exactly the rows it shows — while the MCP
`list_jobs_in_frame` tool walks the same choke point by keyset cursor.

## Consequences

- Hot reads become O(result set) instead of O(organization); Zod parsing applies
  only to rows a caller actually receives — an unparseable row in the corpus
  no longer breaks unrelated pages (it still fails loud on the page or keyed
  set that fetches it).
- Consumers keep `CandidateProfileListEntry` unchanged, so downstream folds
  (facets, intent projection) migrate without reshaping.
- The migration ledger is closed. Residual documented legacy readers may
  remain for their named full-record consumers, but reviewers reject every
  new caller; new list surfaces use the paged, keyed, selector, or aggregate
  shapes defined here.
