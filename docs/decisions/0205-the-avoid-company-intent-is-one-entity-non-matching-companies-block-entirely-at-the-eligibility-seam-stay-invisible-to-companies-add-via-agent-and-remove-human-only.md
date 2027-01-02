# 0205 — Candidates and their authorized AI can add and remove private company exclusions from matching

Status: Accepted (2026-08-30)

## Context

A candidate's "I want nothing to do with this company" existed as TWO
entities with two different effects: the intent-visibility deny list
(`intent_visibility_exclusions`, ADR-0117 §3) hid only the intent FIELDS
through the viewer-scope projection — matching kept serving the pair — and
the refusal list (`candidate_refusals`, ADR-0137) blocked matching in both
directions at the one eligibility seam (`matchEligibilitySql`, ADR-0136).
The split violated the person's expectation in exactly one direction: a
person who hid their intent from a company still received that company's
jobs, and still appeared in that company's serves ("I only hid my intent
I still get matches"). ADR-0203 ruled the unified experience — one
“Companies excluded from matching” list — and split the rollout into six parts.
This decision covers the first part, the unified entity itself.

The projection history argued for the seam, not against it: ADR-0117's own
Consequences record that the deny list's projection narrowing was enforced by
no production surface for a month — a hide re-applied
per surface leaks each time a surface is added, while a rule composed into
the eligibility seam is inherited by every serve path by construction.

## Decision

- **One entity, and the refusal side is the storage.** `candidate_refusals`
  IS the unified entity: its blocking semantics, seam gate, choke grammar
  (idempotent add, one-shot revoke, re-add appends a new row), and
  `erased_cascade` classification were all already correct, and the fold's
  semantics are the refusal's — intent-hiding is subsumed by a full block.
  “Companies excluded from matching” is the UI display name; _refusal_ remains the
  implementation and wire name (`list_refusals` is additive-only vocabulary,
  and ADR-0172's one-time retirement licence is spent). The
  `intent_visibility_exclusions` table, its choke verbs, and the ③-adjacent
  hiding intent UI section are retired.
- **The effect is a full block at the eligibility seam — never a projection
  hide.** While a designation is active, `matchEligibilitySql` drops the
  (person, organization) pair from BOTH serve directions, before the
  impressions write (ADR-0072's seat). The seam's refusal gate itself is
  unchanged; the fold's behavioral delta is that former deny-list pairs are
  now blocked, and that `resolveIntentViewerScope(s)` derives `deniedOrgIds`
  from the unified entity's active rows — so on every surface a designated
  pair still reaches (an open chat, the candidate detail page), the
  designated org still sees no intent fields (the residual protection). The
  `IntentViewerScope` contract is unchanged; only the supply source moved.
- **Absence is the contract, unchanged** (ADR-0137): no wire field, no
  notification, no exclusion-count arm — `MATCH_EXCLUSION_REASONS` never
  grows a designation arm, and the vocabulary pin now bans the unified
  wording (Exclude from matching / blocked) alongside the implementation name.
- **The current employer derives the same block at evaluation time — no row
  is ever written** (a later revision). A work-history entry with
  `current: true` whose name is a CERTAIN match (ADR-0203 ruling 3: cores equal
  and non-empty, legal forms not disagreeing) of an organization's official
  name or one of its declared known names drops the (person, organization)
  pair from both serve directions at the same eligibility seam. The
  derivation is computed from the resume at every evaluation: adding a
  current entry blocks from the next serve, and the ONE way to lift it is
  editing the work history itself (ending the tenure) — a rewrite of the
  person's own professional truth through the existing profile write
  boundary, so no delete control exists anywhere and a job change never
  leaves a stale designation behind. `current: true` is the only signal — a
  legacy entry missing both `endDate` and `current` derives nothing (the
  write boundary's self-heal handles that shape). Past tenures (`endDate`) stay
  open by default. The certain match completes in SQL (the
  `mw_company_name_*` twins; parity with `isCertainCompanyNameMatch` is
  pinned over the documented corpus — the binding WRITE still finishes its
  verdict in TypeScript, while this READ stores nothing and self-heals at
  the next evaluation). The derived block inherits the absence contract
  above — uncounted, invisible to the employer — and, having no row, it
  neither appears in `list_refusals` nor feeds the intent projection's
  `deniedOrgIds` (structural facts stay that resolver's only source), nor
  gates the person's own application (ADR-0137 revised: only an explicit
  designation does).
- **A designation never touches a running engagement.** Designating an org
  with an active candidacy or an open chat stops FUTURE serving only: no
  candidacy transition, no chat close, not one byte written outside the
  designation row. Ending an engagement stays withdrawal — the candidate's own
  verb.
- **The candidate can manage the list on the web or through their AI.**
  With `disclosure:read`, the AI can use `list_refusals` to see the
  candidate's active entries. With `disclosure:write`, it can use
  `add_refusal` and `remove_refusal`. Both writes use the same functions
  as the privacy page and require a connection bound to the candidate.
  A candidate who wants to consider a company again can ask the same AI
  that excluded it. The usual rules for matching and visibility apply
  again. Removal grants no consent and sends no application or notice.
  The privacy page still asks the candidate to confirm removal.
- **Select one entry by its ID.** The AI passes the entry's `id` as
  `refusalId`, including when only a name is known. The writer updates
  only an active row belonging to the connected person. It returns no row
  for an unknown, revoked or other person's entry. The tool reports only
  whether it removed an entry. Retrying cannot remove a later entry.
- **Designation and removal stay on the record.** A designation is its row's
  `created_at`, a removal its one-shot `revoked_at`; rows are never
  physically deleted (short of the person's own erasure), and a
  re-designation is a NEW row, so the history stays readable. Each row also
  snapshots the org's official name at designation time (`company_name`):
  the display keeps showing what the person designated through a later
  rename, while the block follows the org id — a rename never lifts it
  (ADR-0203 §2). The records view shows each designation, including those
  the person later revoked. A removal has no separate entry.
- **Migration: active rows fold, revoked rows do not.** Every ACTIVE
  deny-list row became an active unified row — designation instant carried,
  name snapshot taken at migration time — and a pair already actively
  refused folded into that one row. Revoked deny rows were not migrated (the
  pre-launch standard posture): the unified entity's history starts with its
  own rows. For a former deny-only pair the fold is a strengthening — a
  strictly narrower exposure, self-reversible on the person's screen.

## Alternatives considered

- **A new `blocked_companies` table replacing both** — rejected: zero
  behavioral difference for pure rename churn across schema, choke, tests
  and wire, and retiring `list_refusals` for a new name would be a second
  breach of the additive-only tool vocabulary (ADR-0172's licence is spent).
- **Keep two entities and unify only the display** — rejected: two sources
  of truth preserve exactly the expectation violation the fold removes.
- **Hide at the projection instead of blocking at the seam** — rejected: ADR-0117's enforcement
  history shows projection narrowing leaks as surfaces multiply.
- **Migrate revoked deny rows to preserve their history** — rejected: this migration
  combines only ACTIVE rows. Backfilling history would violate the pre-launch
  data policy. The records view needs only the unified entity's own rows.
- **Remove by company name or ID.** Names can coincide. A name alone has
  no company ID, and neither choice identifies which entry the person
  meant after they added the same company again.
- **Require a visit to the privacy page or separate approval for each
  removal.** A company may match again after removal. The consent screen
  explains that consequence before the person grants access. A second
  approval would prevent the AI from carrying out the person's request
  within the permissions they already chose (product canon §5).

## Consequences

- `candidate_refusals` gains the `company_name` snapshot; the migration
  backfills existing rows and folds the deny list in, then
  `intent_visibility_exclusions` drops out of the schema and both registries
  (`CHOKE_WRITE_PROTECTION`, `PERSON_ERASURE_CLASSIFICATION`).
- `packages/db/src/intent-visibility.ts` keeps only the viewer-scope
  resolvers; the deny set they supply now comes from the unified entity, so
  the residual intent protection covers designated orgs everywhere the
  person still surfaces.
- The privacy page's ③Companies excluded from matching is the ONE deny section; the
  hiding intent section, its `add-exclusion`/`revoke-exclusion` verbs, its
  component and its catalog keys are retired. ADR-0203 separates the new way to add a company from the
  current-employer rule and the message for an application to one's own
  company (see the derivation above). It also covers reconciliation,
  suggestions and the names that companies declare.
- Existing and new candidate connections with `disclosure:write` can
  add and remove exclusions and change disclosure stages. A read grant
  alone allows none of these changes. The candidate can end access in
  connection settings. The tool and scope tests check the three tools
  for exclusions and the permissions they require.
- ADR-0117 (deny-list section, consequences) and ADR-0137 (refusal write
  regime) are revised in place to point at this fold; ADR-0136's seam
  composition rule is unchanged and this fold added no new seam rule.
