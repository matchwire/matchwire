# 0117 — Intent visibility is a viewer-scoped projection: same-employer auto-blind and an org deny list narrow under the disclosure gate

Status: Accepted (2026-07-20)

## Context

intent signal (the derived intent: the ordered `MOBILITY_LEVELS` job search intent,
`sideJobDesire`, `availability`, and the mobility-derived `openToWork` flag —
ADR-0084) is more sensitive than the profile it rides on: a candidate can
tolerate their profile being seen while being harmed by their _job-search
intent_ being seen — above all by their current employer (exposure to the current employer). Field
evidence: YouTrust auto-hides intent from users of the candidate's own
company and lets the candidate hide it from named companies; LinkedIn scopes
Open To Work by audience. matchwire's gate (`disclosedIntent`, the ONE
projection per ADR-0084) is a pure function of the candidate's own
`openToWork` alone — it cannot distinguish the current employer from a
stranger, so the Stage2/3 external marketplace has no way to promise "your
employer never learns you are looking". Without that promise candidates will
not raise intent, and matching supply starves.

Two structural facts constrain the design:

- Person-level disclosure is already decided by `canDisclose` (ADR-0067):
  per-org, consent-folded, deny-by-default cross-tenant, ordered levels
  `none < anonymous < full`, same-tenant always allowed.
- The `anonymous` level is pseudonymous, not k-anonymous: the work history in
  `anonymousCandidateProfileSchema` is a quasi-identifier, and for exactly one
  viewer class — the candidate's own employer — re-identification is trivial
  (k=1: the employer recognizes its own employee's career). Consent to
  anonymous disclosure therefore cannot protect intent from the employer.

Distinguish two blinds that sound alike (revised premise): **manager blindness**
(ADR-0098) is intra-realm shielding — a boss must never _casually_ see an
employee's job-search intent, enforced by the two disjoint auth realms and
role gates. **same-organization blindness** (this ADR) is cross-tenant preventing exposure to the current employer —
the employer org, acting as a _marketplace viewer_, must not see the intent of
its own employees. They are different mechanisms at different layers.

## Decision

**Intent visibility is a second, narrower axis than person-level disclosure,
evaluated after `canDisclose` and only ever narrowing it.** `canDisclose` and
the consent vocabulary (ADR-0067) are unchanged. Whether the _person_ surfaces,
and at what level, remains a per-org consent question; whether the _intent
fields_ ride a surfaced person is decided by the viewer-scoped intent gate.
The gate never widens: a viewer denied at person level sees no intent
regardless of intent settings.

1. **The ONE projection becomes viewer-scoped.** `disclosedIntent` (and its
   card wrapper `candidateCardFields`) takes a **required** viewer scope — a
   closed discriminated union:
   - `{ kind: "self" }` is not a scope: self surfaces read the raw profile and
     never call the gate (unchanged).
   - `{ kind: "intra_tenant" }` — a same-tenant surface. Behavior is
     ADR-0084's: intent shows iff the derived `openToWork` is true.
   - `{ kind: "cross_tenant", viewerOrgId, employerOrgIds, deniedOrgIds }` —
     intent shows iff the derived `openToWork` is true AND `viewerOrgId` is in
     neither set.

   The parameter is required, not defaulted: a forgotten scope on a future
   cross-tenant surface must be a compile error, never an open default
   (deny-by-default, ADR-0067's discipline). Making the scope an input keeps
   the gate pure and keeps the "one implementation, never re-implement"
   invariant intact.

2. **Same-employer auto-blind (same-organization blindness) is structural, not a
   preference.** A cross-tenant viewer whose org is one of the candidate's
   `employerOrgIds` never sees intent, at every disclosure level including
   `anonymous` (the k=1 re-identification above), with no opt-out and no
   configuration. Employment facts come only from structure: the orgs where
   the person holds an `org_memberships` row, later extended by Stage3 entity resolution
   (`person_link`) and employment verification — never from the free-text `work[]` employer
   names (unverifiable, spoofable via import).
3. **The org deny set is supplied by the unified “Companies excluded from matching”
   entity** (revised 2026-08-30, ADR-0205). The standalone deny
   list this section originally created (`intent_visibility_exclusions`, its
   own choke verbs, its own settings section) is RETIRED: a candidate's
   "avoid this company" intent is ONE entity, stored as `candidate_refusals`
   and written only through `packages/db/src/candidate-refusals.ts`, whose
   effect is a full matching block at the eligibility seam (ADR-0136/0137)
   — with this section's projection narrowing surviving as the residual
   protection: `deniedOrgIds` derives from the unified entity's active rows,
   so a designated org sees no intent fields on any surface the pair still
   reaches. The row grammar this section defined (active while
   `revoked_at IS NULL`, partial-unique, one-shot revoke, history kept,
   person FK CASCADE `erased_cascade`) carried over to the unified entity
   unchanged. The write regime is ADR-0137's: adding is the person's act
   performed on the screen or by the person's own AI over MCP
   (`add_refusal`); removing is the person's own screen act only
   (ADR-0205).
4. **Intent fields never ride embedded in a projected document.** A profile
   document served to any non-self viewer (e.g.
   `projectCandidateProfile(…, "anonymous")` on a cross-tenant panel) is
   stripped of the intent fields (`mobility`, `sideJobDesire`, `availability`,
   `openToWork`); intent reaches a viewer only as the gate's separate output.
   One gate, one path — an embedded copy that bypasses the projection is the
   disclosure-drift hazard that a single implementation prevents. Desired _conditions_
   (`desiredSalary`, `desiredLocations`, …) are not intent and are unaffected
   (ADR-0084).
5. **Intra-tenant visibility posture is affirmed, and its residue is named.**
   Inside one tenant (Stage1 internal recruitment), a member's derived `openToWork` _is_
   the deliberate internal-mobility signal to the org operating the
   marketplace (the agent design F-11); blinding it intra-tenant would delete the
   product, so the same tenant stays a full pass at person level and the
   intra-tenant intent gate stays `openToWork`-only. The org deny list cannot
   name the candidate's own tenant. Revised 2026-08-10 (ADR-0165):
   the side-job disclosure axis added there takes the OPPOSITE intra posture —
   telling a person's own employer they want side work is hazard without
   product upside, so the side-job arm opens only when the caller proves the
   viewer is none of the person's employer orgs (fail-closed); the
   `openToWork` arm keeps this section's posture bit-for-bit. Need-to-know _within_ the org — which
   staff see engagement data (the org-shared inbox reads whole chats by
   design; an evaluator seat is already role-gated) — is role/segment design
   (ADR-0098's realms, staff roles, internal recruitment segmentation), not
   this axis; a per-org deny list is the wrong tool for it.
6. **The viewer-category axis is reserved vocabulary, not a column.** Audience
   categories (YouTrust's Connections+Recruiter, LinkedIn's recruiters-only)
   presuppose graphs matchwire does not have (no connections graph, no
   recruiter badge). The axis enters, when real, as additive members of the
   viewer scope (anticipated: `engaged_only` — orgs with an active ADR-0084
   engagement pair; `connections_only` — the referral network) under one
   composition law: **every audience value narrows, never widens**. Behavior-
   linked implicit signals (LinkedIn's share-on-apply) need no toggles here:
   in matchwire every engagement verb is already an explicit act whose
   reveal is designed (ADR-0084/0085) — an Express interest toward a denied org
   still reveals _itself_, never the ambient intent fields. Aggregate intent
   surfaces (segment counts), when they arrive, inherit the k-anonymity
   suppression floor the market aggregates already use (ADR-0130)
   and exclude blinded viewers' subjects from their own aggregates.

Blinding is a non-event: `disclosure_events` records person-level disclosure
(ADR-0067); an intent field _not_ shown is recorded nowhere, mirroring
ADR-0084's negatives-never-surface posture.

## Alternatives considered

- **Extend `canDisclose` with an intent level (e.g. `none < anonymous < full <
intent`)** — rejected: intent is not a superset of `full` (a candidate may
  show intent to an org they only allow anonymously, and hide it from one they
  allow fully); forcing one ordered scale collapses the two axes the issue
  exists to separate, and edits a locked one-way-door vocabulary (ADR-0067).
- **Store the deny list as consent events in `consent_records`** — rejected:
  consent grants _widen_ visibility and record the person's consent to it; an
  exclusion narrows it and needs no consent. Overloading the append-only legal
  stream with a preference corrupts both semantics (ADR-0067).
- **Store the deny list inside the profile jsonb** — rejected: the profile is
  the portable canonical document (ADR-0065) — platform org UUIDs would leak
  into exports/projections, get no FK integrity, and become writable via
  profile import.
- **Hide the person entirely from the employer org (person-level blind)** —
  rejected: person-level visibility is already consent-gated deny-by-default
  per org, so the candidate simply never grants the employer; the field
  evidence (YouTrust/LinkedIn) and the harm model both point at the _intent_
  fields. A person-level auto-deny is redundant where consent is absent and
  wrong where the candidate deliberately engages their employer.
- **Optional viewer scope defaulting to today's behavior** — rejected: an
  optional parameter makes the leak path (a new cross-tenant surface that
  forgets the scope) the path of least resistance; deny-by-default demands
  the compiler refuse an unscoped call.
- **A per-person audience enum column now** — rejected (YAGNI with a one-way
  cost): no real category source exists yet; a single-value enum locks
  vocabulary before any consumer, while the composition law above already
  fixes the growth direction.

## Consequences

- Every `disclosedIntent`/`candidateCardFields` call site declares its viewer
  geometry explicitly; same-tenant surfaces pass `intra_tenant` and keep
  today's behavior bit-for-bit.
- New table `intent_visibility_exclusions` joins the registries
  (`CHOKE_WRITE_PROTECTION` owner `packages/db/src/intent-visibility.ts`,
  `PERSON_ERASURE_CLASSIFICATION` `erased_cascade`, RLS DDL + grants in its
  migration). Revised 2026-08-30: the table and its registrations
  are retired — active rows migrated into the unified `candidate_refusals`
  entity, `packages/db/src/intent-visibility.ts` reduced to the viewer-scope
  resolvers (ADR-0205).
- The cross-tenant interest panel (`listJobInterests`) resolves the viewer
  scope and serves intent-stripped documents — the one live cross-tenant
  surface enforces the composition immediately; the same-employer arm becomes
  observable once Stage3 employment links exist, and is meanwhile locked by
  pure-function tests.
- Revised 2026-08-30 to reflect the deployed behavior. The move to global
  candidate profiles (#1311) removed the `listJobInterests` scope-resolver wiring,
  and the employer-facing read surfaces that grew afterwards copied the
  `intra_organization` + `sideJobAudience` shape — so between 2026-07-25 and
  2026-08-30 no production surface enforced the deny list. The fix rewired
  the employer-facing intent reads (job interest panel, talent-pool
  members, decision queue, candidate detail page) to
  `cross_organization` scopes batch-resolved through the deny-list seam
  (`resolveIntentViewerScopes`), which also made the same-employer blind
  effective on the openToWork axis (the promise the settings screen's
  `sameEmployerNote` already made). §5's intra posture stands for a future
  true intra-org surface (internal recruitment has no live surface today); no production
  caller passes the `intra_organization` arm any more. Deny-list evaluation
  lives in the row projection only — row selection, counts, ordering and
  paging never read it, so a denied org's render is indistinguishable from an
  openToWork-off render.
- The candidate-realm UI for the deny list (hiding intent) is a follow-up
  surface; until it ships the deny list is writable only through the choke
  module (Stage2/3 groundwork, same posture as `person_link`).
- ADR-0067 (person-level gate), ADR-0084 (intent derivation + the ONE
  projection), ADR-0098 (manager blindness realms) are unchanged and now
  explicitly composed; ADR-0084
  gains an "extended by ADR-0117" note.
