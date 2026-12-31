# 0070 — Multitenancy retired: the single shared marketplace drops the POOL+RLS isolation mechanism

Status: Accepted (2026-07-02, revised 2026-07-20, revised 2026-08-15)

## Context

This ADR originally decided the opposite of what it decides now; per repo
convention it is revised in place (git keeps the original text).

The original decision (2026-07-02) prepared a dual-mode multitenancy for a
future per-company SaaS: POOL model (shared schema + `tenant_id` +
row-level security), RLS objects created unconditionally in every deployment
(`ENABLE` + `FORCE ROW LEVEL SECURITY` and a
`<table>_tenant_isolation`/`<table>_single_mode` policy pair on every
application table), two cluster-wide group roles (`matchwire_app` for the
RLS-subject SaaS session, `matchwire_single` as the managed-Postgres
single-mode fallback), a `MW_TENANCY_MODE` env switch, a startup guard
(`assertTenancySession`) refusing mode/session mismatches, the `withTenant`
GUC-binding transaction choke point, and two merge-blocking coverage sweeps
(a DB-free ENABLE/FORCE/policy check and a db-int GRANT sweep).

The multi mode was never operated. On 2026-07-20 the maintainer decided
at Gate 1 that matchwire is a **single shared
marketplace** — candidates are one shared pool that companies meet through
the disclosure gate, not per-company workspaces. The "dedicated workspace
isolation" track is withdrawn entirely, so the dormant isolation machinery is
pure tax: every new table pays RLS DDL + grants + sweep registration, and the
schema keeps asserting a tenancy model the product has rejected.

## Decision

- **Remove the isolation mechanism entirely** (migration 0074): drop all
  tenant-isolation/single-mode policies, `NO FORCE` + `DISABLE ROW LEVEL
SECURITY` on every table, revoke the group roles' grants and drop the
  roles. Existing migrations stay append-only — a fresh database still
  creates the objects in 0006–0073 and removes them in 0074.
- Roles are cluster-wide, so 0074 drops them tolerantly: on a shared dev
  cluster where other databases have not migrated yet, the drop downgrades
  to a warning and succeeds with the last migrated database. Single-database
  clusters (CI, prod, self-host) drop them at 0074.
- **The absence is a permanent gate**: the db-int sweep
  (`rls-absence.integration.test.ts`) fails any PR that reintroduces
  policies, RLS-enabled/forced tables, the group roles, or `pgPolicy`/
  `pgRole` declarations in `src/schema.ts` — the exact inversion of the
  retired coverage sweeps.
- `MW_TENANCY_MODE`, `tenancyMode`, and `assertTenancySession` are deleted;
  backend server/worker boot unconditionally (a plain `DATABASE_URL`
  session, no session-shape requirements).
- `withTenant` is transitional: with no policy reading the GUC it binds, it
  is behaviorally a plain transaction wrapper; call sites migrate to
  `withTransaction(db, fn)` and the GUC binding disappears with them.
- **What stays, deliberately**: the disclosure gate (ADR-0067) remains THE
  product boundary between organizations — it always was the semantic layer,
  with RLS as defense in depth under it. `organizations` remains the
  employer entity. We applied the `tenant_id` decision to every table. Candidate/person-owned rows dropped the column
  and employer-owned rows renamed it to `organization_id`.
- **A CREDENTIAL does not demand an organization either**. "What
  stays" was written about ROWS, and the row inventory alone left one place
  still asserting the retired model: `ResolvedApiCredential.organizationId`
  was non-optional, so the candidate-realm MCP OAuth path had to produce SOME
  employer for every caller — it derived one from the person's own activity
  (their latest conversation's employer, else the install's oldest
  organization). A candidate belongs to no organization, so that value was a
  guess that the system used to attribute exposures. The field is
  optional: the employer face resolves the credential row's own column, and
  the candidate face resolves with none. Reads that narrow by organization
  reach it only through a named choke that refuses an absent one, so the
  absence is a compile error at every site rather than a silent widening. An
  install with zero organizations therefore authenticates the candidate face
  normally — the same "zero is a normal state" posture ADR-0120 states for
  the web session.
- **One table was later re-adjudicated: `notification_deliveries`**.
  We first classified it as person-owned, on the reasoning that staff-addressed
  rows could be derived through `org_memberships` when needed. That holds for
  attribution and not for READS: once a credential's realm has to narrow a
  read (ADR-0170), the employer face needs an organization predicate on the
  row itself, and a membership join cannot supply one — it reaches no
  candidate-addressed row, and it re-links a table whose erasure posture
  keeps `recipient_token` FK-less on purpose. The table therefore carries
  `organization_id`: the organization the notification BELONGS to, never the
  recipient's own membership (a candidate recipient has none). A
  classification change, not a revival of the mechanism — no RLS, no roles,
  no `tenant_id`, and the disclosure gate stays the product boundary.
- **A CHECK cannot outlive the column it read**. Dropping
  `persons.organization_id` also retired every predicate that would
  have read it, and one refusal name kept claiming one anyway:
  `openThreadCore`'s participant pre-check refused with
  `participant_not_in_organization` while querying existence alone. The
  predicate is not missing but IMPOSSIBLE — a thread's participants are one
  candidate + one employer, and a candidate belongs to no organization, so
  re-deriving it through `org_memberships` would reject every legitimate
  thread. The conclusion the name defended stays true and its mechanism is
  structural: `openThreadCore` writes ONE `organizationId` into `threads` and
  into every `thread_participants` row, so a cross-organization thread is
  unrepresentable rather than denied — this ADR's posture, in a seam. The
  emitter is now `participant_not_found`, a caller-misuse guard that turns an
  FK violation into a typed refusal (the `thread_not_found` sibling's role).
  When a tenancy column goes, audit the NAMES that read it, not only the
  reads; the old wire reason stays in the MCP catalog forever, because error
  reasons are additive-only (ADR-0073) and ADR-0172's one-time break licence
  does not reach them.

## Alternatives considered

- **Keep the machinery dormant** (status quo) — rejected: a per-table DDL +
  sweep tax for a withdrawn product direction, and schema/docs that keep
  teaching every reader a false tenancy model.
- **Keep RLS as generic defense in depth without the mode switch** —
  rejected: the policies' predicate (`tenant_id = GUC`) IS the per-company
  isolation semantics; without that product intent there is no meaningful
  predicate to keep, and the disclosure gate already carries the real
  visibility rules.
- **Silo/bridge revival for "enterprise isolation" demands** — out of scope:
  any future isolation offering would be a new decision on top of the
  marketplace model, not a revival of this mechanism.

## Consequences

- New tables ship without RLS DDL, grants, or sweep registration — the
  absence sweep replaces the coverage sweeps as the permanent, inverted
  gate.
- Deployment surface shrinks: no `MW_TENANCY_MODE`, no session-shape
  requirements, no managed-Postgres `GRANT matchwire_single` bootstrap step.
- Enforcement was already dormant in every real deployment (superuser /
  BYPASSRLS or `matchwire_single`-member sessions), so removing it changes
  no observable behavior anywhere.
- The `tenant_id` column inventory, first reclassified as debt with a
  written decision for each table, is paid off — the vocabulary is
  extinct in the schema and a db-int sweep keeps it that way.
