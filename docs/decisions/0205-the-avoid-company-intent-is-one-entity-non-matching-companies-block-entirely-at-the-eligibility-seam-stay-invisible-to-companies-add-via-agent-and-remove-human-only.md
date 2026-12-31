# 0205 — The avoid-company intent is one entity: Companies excluded from matching block entirely at the eligibility seam, stay invisible to companies, are added via agent and removed human-only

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
- **The write regime is asymmetric: the agent adds, only the person removes.**
  Adding a designation is the person's own act, and the person's agent
  performs it through the same choke as the person's own screen: the
  candidate-realm, subject-bound `add_refusal` (scope `disclosure:write`).
  Removing one is the person's own screen act only — the privacy page's
  two-step confirmation into `revokeCandidateRefusal` — with no MCP tool
  and no scope string for it. A designation is a monotone
  narrowing whose worst failure is a lost opportunity the person can undo
  on their screen at any time; a removal widens match exposure, so the
  screen keeps its confirmation for the person and the agent never holds
  that hand. Authority for the add is the OAuth tier and the connection
  settings, authorized by the person at connection time, nothing per act.
  The refusal tool surface is pinned by identity to `add_refusal` and
  `list_refusals` (`governance-wall.test.ts`, which also walls
  `revokeCandidateRefusal` as human-UI-only), and the scope census pins
  `disclosure:write`'s candidate claimants to `add_refusal` and
  `set_disclosure_policy` (`oauth-scope-census.test.ts`).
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
- **A removal tool as the add's twin (a symmetric write regime)** — rejected:
  a removal widens match exposure. This decision opened the add to the person's
  agent and kept the removal on the person's own screen, and the two-tool
  identity pin plus the scope census hold it there. Gating a removal tool
  with a per-act confirmation would be a third authority the model does not
  have — authorization lives in the OAuth tier and the connection settings
  alone.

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
- The scope vocabulary gains `disclosure:write` (additive), billed by the
  designation add (`add_refusal`) and, in a later revision, the person-level
  disclosure setting (`set_disclosure_policy`) — census-pinned; consent
  screens render it as changing the disclosure stage and adding
  Companies excluded from matching.
- ADR-0117 (deny-list section, consequences) and ADR-0137 (refusal write
  regime) are revised in place to point at this fold; ADR-0136's seam
  composition rule is unchanged and this fold added no new seam rule.
