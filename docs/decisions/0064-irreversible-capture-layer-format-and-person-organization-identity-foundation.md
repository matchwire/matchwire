# 0064 — Irreversible capture-layer format and person/organization identity foundation

Status: Accepted (2026-07-02, revised 2026-07-20, 2026-07-25, 2026-07-26,
2026-08-17)

## Context

Four independent research deep-dives on architecture, identity, matching and verification converged on one principle: **the irreversible part
of a data platform is the verbatim capture format; algorithms and mechanisms
stay reversible.** Signals that are not captured at exposure time (who was
shown what, by which ranker, at which rank) are unrecoverable, and a
PII/tenancy model retrofitted after launch means ALTERing every row plus
tenant-leak risk. Before the capture migration the schema had 4 tables,
a **globally** unique
`candidates.email`, no `tenant_id` anywhere, no person/PII boundary, and no
interaction or verification tables — and every Stage1 feature was blocked on
this shape. At the time, no production deployment existed, so a destructive
change was still cheap. The original identity migration fixed the choices in this ADR.
[The initial schema](../../packages/db/drizzle/0000_initial_schema.sql)
now creates the surviving objects directly.

Revised 2026-07-20: the multitenancy model this foundation served
was retired — matchwire is a single shared marketplace and `organizations`
is the employer entity, not an isolation boundary (ADR-0070). The capture
format lock below is untouched by that pivot. Each `tenant_id` column's
fate (rename to `organization_id` for employer-owned rows, drop for
candidate/person-owned rows) was decided table by table during that revision.

Revised 2026-07-25: the DROP side of that adjudication is
executed — the person-owned tables (persons and its satellites, the
candidate auth anchor, subscriptions/preferences, the delivery/dedupe log,
and the person-owned capture tables including `consent_records` /
`disclosure_events`) carry NO organization axis at all; `persons` is
globally unique on `email`; `person_link` is retired. Employer-owned rows
still carried `tenant_id` at that point.

Revised 2026-07-25: the RENAME side is executed too — every
employer-owned `tenant_id` column (44 tables) is now `organization_id`,
`grantee_tenant_id` is `grantee_organization_id`, and the `jobs` /
`employments` interim duplicate collapsed onto `organization_id` (the
agency / sub-organization split never diverged). No `tenant_id` column,
index, or constraint name remains in the database.

Revised 2026-07-26: the redaction-escape-hatch consequence is made precise —
it now names the full family of free-input columns that survive erasure
pseudonymously, and a request that pseudonymization cannot satisfy triggers further review. No behavior change.

Revised 2026-08-17: that checklist item settled without counsel —
pseudonymous survival stands as the retention posture (APPI's correction and
stop/erase rights are conditional, and Art. 35(6) explicitly permits an
alternative measure where erasure is difficult; the pseudonymous unlink is
that measure). The redaction escape hatch stays designed-but-unbuilt; its
trigger is a real request pseudonymization cannot satisfy. No behavior
change.

## Decision

1. **Organization was locked as the tenant boundary — now the employer
   entity (2026-07-20 revision), with a two-sided attribution ruling
   (2026-07-25 revision).** `companies` became `organizations`. Org-owned
   tables carry the organization axis — a direct
   `organization_id uuid NOT NULL REFERENCES organizations(id)` column
   (named `tenant_id` until the 2026-07-25 rename executed), or a NOT NULL FK
   chain to an org-bearing anchor (ADR-0098's staff better-auth child
   tables). PERSON-owned tables carry no organization axis at all: a
   candidate belongs to the shared marketplace, not to a hiring
   organization. `persons.email` is globally unique
   (`persons_email_unique`): one email identifies at most one person,
   service-wide, and both auth realms anchor the same person row via
   `person_id`. The former `person_link` table (a consent-backed link
   between two per-tenant person rows) is retired — with one global person
   row per human there is nothing left to link; a future entity-resolution
   need re-enters through a new design. `*_auth_verifications` remains the
   sanctioned linkage-free token store (ADR-0098).
2. **Person is the single owner of PII, and `subject_token` ≠ `persons.id`.**
   `candidates` became `persons` (name/email/resume/embedding). The capture
   layer may reference humans **only** through the opaque, unique
   `subject_token`. Erasure (`deletePerson()` in `@matchwire/db`) deletes the
   person row and its PII satellites (`profile_versions`,
   `restricted.protected_attributes`, retrieval chunks) in one transaction,
   destroying the token↔person mapping — capture rows survive as unlinkable
   pseudonymous events.
3. **Jobs carried `organization_id` in addition to `tenant_id`.** Both were
   set from the old `company_id` and stayed equal until the attribution
   rename collapsed the duplicate onto `organization_id` (2026-07-25): the
   agency / sub-organization posting split never diverged them, and
   reintroducing it is an additive column.
4. **Five append-only, PII-free, provenance-tagged capture tables** lock the
   format: `impressions` (exposure with `rank`, `set_hash`,
   `ranker_version` — the one unrecoverable signal), `interests`
   (bidirectional, negatives first-class, `rationale` and `note` as the only
   free text — the counterpart never reads the one and always the other),
   `availability_signals` (separate from interest), `match_outcomes`
   (`kind`, `detail`; the utility columns of the retired
   negotiation eval were dropped once ADR-0046 settled that no such eval
   exists), and `verification_annotations` (verification orthogonal
   to provenance, 0..n per claim. State transitions are new rows). Enum-like
   columns are `text`: the **columns** are the lock, value sets extend
   additively without a migration and are validated at the boundary by Zod.
5. **Append-only is enforced by a shared `forbid_mutation()` trigger** that
   raises on UPDATE and DELETE (TRUNCATE deliberately allowed for test
   resets). Capture tables have **no FK to `persons`** — erasure must neither
   cascade into nor be blocked by the event log. Org-owned capture tables
   keep their organization FK ON DELETE NO ACTION, so an organization cannot
   be deleted out from under its history; person-owned capture tables
   (`availability_signals`, `verification_annotations`,
   `notification_deliveries`, `consent_records`,
   `disclosure_events`) carry no organization FK at all — only
   `grantee_organization_id` (né `grantee_tenant_id`) on the
   consent/disclosure pair names an organization (the marketplace
   counterparty, NO ACTION).
6. **Protected attributes live in a dedicated Postgres schema `restricted`**
   (`restricted.protected_attributes`, mutable, values empty until Stage2+
   consent-based collection). A separate schema is a structural boundary:
   nothing in `public` joins it. The table is the vessel the legal line
   (docs/product-canon.md §4) needs, so it stays even with zero writers. Its
   only intended writer is the person's own consent-backed self-declaration
   through one choke function in `@matchwire/db` (UI and MCP with the same
   scope; the person's connected AI is the person's means), each row citing
   the authorizing `consent_records.id` in `consent_ref`; the AI coordinator
   never infers or proxies a value. No row-level reader in `public` exists or
   ever will — protected attributes enter no matching, ordering, disclosure
   or summary. The only row readers are the person (view, correct, withdraw,
   through the same choke function) and erasure (ON DELETE CASCADE from
   `persons`); a fairness audit reads aggregates only. Mutable rather than
   append-only because the person may correct or withdraw. Collection is
   regulation-asymmetric per `kind` (in Japan gender and nationality are
   ordinary PII; the APPI Art. 20(2) categories need explicit opt-in consent).
   The table's TSDoc in `packages/db/src/schema.ts` carries the same design,
   and the choke-write registry seats it with an empty owner list until the
   writer module exists.
7. **The pre-launch destructive rename is a one-time exception.** With no
   deployment, one clean cut beats carrying dead-name compatibility forever
   (the identity model prescribes expand-contract once data is live). This must
   not be treated as precedent after anything is deployed.

## Alternatives considered

- **One wide `events` table (kind + jsonb payload)** instead of five typed
  tables — rejected: the EAV/polymorphic anti-pattern; typed NOT NULL columns
  (`rank`, `ranker_version`, `rationale`) _are_ the format lock, jsonb would
  defer the irreversible decision instead of making it.
- **`subject_token` = `persons.id`** — rejected: erasure must break linkage;
  reusing the PK keeps capture rows trivially joinable to any restored or
  logged id and invites accidental FKs.
- **Collapse `jobs.company_id` into `tenant_id` only** — rejected at the spec
  gate: re-splitting a collapsed column for agency/sub-org posting would be a
  second irreversible wave; a redundant-today column is cheap.
- **Grant-based (REVOKE UPDATE/DELETE) append-only enforcement** — rejected:
  self-host commonly runs a single DB role, so grants are
  environment-dependent; a trigger travels with the schema.
- **DB CHECK constraints on enum values** — rejected: value sets must extend
  additively without a migration (e.g. a future `vc_verified` method);
  columns are the lock, Zod is the gate.
- **Protected attributes as a `public` table + code convention** — rejected:
  the compartment boundary is the one thing the matching design says to lock now; a
  schema survives future authors and enables schema-level grants/RLS.
- **Zod-only format lock, tables created when writers appear** (the initial design
  §2's YAGNI line) — rejected because empty tables cost nothing, a
  second "irreversible" migration wave is exactly what this decision exists to
  avoid, and the DB shape is the anchor the Zod layer conforms to.

## Consequences

- Every Stage1 feature (interest capture, impression logging,
  Zod boundaries in ADR-0065) builds on a stable shape; no future
  ALTER of capture history is expected.
- Writers must resolve an organization id for every org-owned row and
  reference humans only via `subject_token`; person-owned rows carry no
  organization axis to resolve.
- Append-only means corrections are new rows. A redaction escape hatch — an
  additive `forbid_mutation()` trigger change — is the sanctioned path for
  every free-input column that survives erasure pseudonymously (each a
  PII-smuggling risk under the accepted pseudonymous posture):
  `interests.rationale` (nullable, boundary-restricted to decline/pass
  contexts — the one free text the counterpart never reads) and
  `interests.note` (nullable, boundary-restricted to the candidate's own
  `interested` — the one free text the counterpart reads, before mutual
  interest and as the chat's first bubble). The same risk applies to
  the jsonb columns `impressions.context`,
  `match_outcomes.detail` and `verification_annotations.evidence_ref`. Only
  the Zod boundary contracts restrict PII in these columns. Pseudonymity
  stands as the retention basis (settled 2026-08-17): APPI's correction and
  stop/erase rights are conditional, and Art. 35(6) explicitly permits an
  alternative measure where erasure is difficult — the pseudonymous unlink
  is that measure. The hatch stays designed-but-unbuilt; its trigger is a
  real request pseudonymization cannot satisfy under the erasure policy.
- `match_outcomes` no longer carries the eval contract's utility columns
  (`company_utility`/`candidate_utility` were dropped once ADR-0046 settled
  that no negotiation eval exists); the outcome vocabulary lives in `kind`
  and extends additively.
- The org-owned capture tables' NO-ACTION organization FK makes deleting an
  organization with history impossible by design; organization offboarding
  needs an explicit policy later (Stage2+).
