# 0067 — Disclosure gate as code: staged visibility, append-only consent, deny-by-default cross-organization

Status: Accepted (2026-07-02, revised 2026-07-20, 2026-07-25, 2026-08-28; revised 2026-09-02 — a new rule limits a grant's lifetime to the selection relationship plus a grace period: the sharing-end clock appends the closing `withdrawn` row; revised 2026-12-27 — a selection on agreed terms counts as an engagement of the pair, and either side can end it before an interview; revised 2026-12-28 — a consent record no longer stores a legal basis; the names of the visibility levels stay a one-way door)

## Context

matchwire runs as a (joint) data controller: "organization B can now see
this person" is a legal boundary crossing (APPI Article 27 third-party disclosure / GDPR
disclosure), not a UI preference. The 2026-07-20 marketplace adjudication
(ADR-0070) retired the multitenancy isolation mechanism and made
this gate THE boundary between organizations — the pivot's core, revised
here only in vocabulary (tenant → organization).
ADR-0064 locked the person/organization identity and
append-only capture format but deliberately left disclosure/consent open;
the legal analysis says the disclosure gate, the visibility model (progressive disclosure),
and the `person_link` shape must be locked into the data structure **now**,
before any read path or UI ships on top of them. The visibility names are
stored in rows from day one, so they are a one-way door (gate decision,
2026-07-02): `none | anonymous | full`. The same decision locked three names of
a legal basis. On 2026-12-28 the maintainer decided to drop the stored legal
basis: every writer stored `consent`, and nothing read it. The consent record
itself remains. Nobody counted the values in production, so the migration
checks them and stops without a change if one is not `consent`.

## Decision

Lock five durable rules (contracts in
`packages/schema/src/disclosure.ts`, tables in migration 0003):

1. **The disclosure gate is application code at the read seam.** Every reader
   of person/job/capture data takes a mandatory `DisclosureContext` (the
   viewer's organization) — the compiler makes an unscoped read unwritable —
   and any
   cross-organization surfacing of person data flows through the pure gate
   `canDisclose`, which returns `{ allowed, consentRef? }` — the
   consent stream it reads is the crossing's own record, so the caller writes
   no receipt row. `disclosure_events` carries material disclosures only
   (ADR-0159: which organization opened, viewed or downloaded which material,
   when). Same-organization reads are not logged (Stage1 obvious; per-item
   exposure is `impressions`' job). This gate is the primary — and since the
   isolation mechanism's retirement (ADR-0070), the only — boundary layer.
2. **Consent is an append-only event stream, never a mutable flag.**
   `consent_records` rows (capture discipline: `forbid_mutation()` trigger,
   PII-free tokens, no FK to `persons`) carry `granted`/`withdrawn` events per
   `(person_token, grantee_organization_id)`; the current state is the pure,
   permutation-invariant fold `resolveConsentState` (GDPR Art. 7 demonstrable
   consent). A grant does not live forever (2026-09-02 revision):
   its lifetime is purpose-bound to the selection relationship — when every
   engagement of the pair has ended and `SHARING_END_GRACE_DAYS` has elapsed,
   the sharing-end clock's sweep appends the closing `withdrawn` row
   (`end_trigger = 'engagement_ended'`), through this same stream and fold,
   never a mutation. A selection on agreed terms is an engagement of the
   pair like one on a job (2026-12-27 revision): it starts when the person
   answers the terms with `proceed` and ends when every candidacy on the
   terms' seat is terminal. Before the first interview proposal there is no
   candidacy; the grant then lives for as long as the terms' chat is open,
   because the company can still propose that interview there. Either side
   can end the terms in that time: the person withdraws, or the company
   passes with a reason, and that act opens the candidacy at the instant of
   the `proceed` answer and ends it at once (`endSelection`), so the
   end is read from the candidacy like any other. The company can pass on a
   job with mutual interest before an interview in the same way, and the clock
   counts from that pass. Agreed terms that never
   got a candidacy and whose chat is closed can no longer run and count for
   nothing. The person's own withdrawal is the only OTHER closing
   act. No page and no tool calls that operation (`withdrawConsent`) today,
   so in practice only the clock closes a grant. The operation stays, and so
   does `end_trigger`, because it tells the two acts apart: the clock's row
   carries a trigger and the person's does not. The automatic opening reads
   the difference in the latest row. When the clock closed the grant, the
   automatic opening can open the name again. When the person closed it, only
   the person or their AI can.
3. **Cross-organization visibility is deny-by-default and downward-closed.** Levels
   are strictly ordered `none < anonymous < full`; with no active grant even
   `anonymous` (existence) is blocked; a grant at a level allows every lower
   level. `level` stays on the row although every grant that the product
   writes today is `full`: `grantConsent` also accepts `anonymous`, and the
   gate reads the column to tell the two apart. The `anonymous` surface is
   the snapshot-guarded `anonymousCandidateProfileSchema` — the canonical
   profile minus its `basics` PII block (whole-profile stages;
   per-claim-path disclosure stays a future additive layer). The GATE SEAT
   on employer-facing candidate reads (2026-08-28 revision, ADR-0200):
   under ADR-0134's constitution a person
   is meant to reach an employer surface only out of a match to one of the
   organization's jobs or the person's own interest in one; a pool add, like
   every other record an employer surface holds on a person, is written only
   after one of the two (both pool adds enforce this through
   `isPersonSurfacedToOrganization`; the candidate room's loader and every
   one of its hands, and the evaluation's save, its read and an evaluation
   request's candidates on every face, through `isPersonSurfacedToStaff`,
   which counts the same records only on jobs the staff member can see, and
   the organization's proposal of such a job (ADR-0149)), so PRESENCE there is the
   surface's own precondition and
   those reads render the consent fold's answer floored at `anonymous` —
   the `full` question is still `canDisclose`'s to answer (owner seat
   `PERSON_RECORD_OWNER`), the opening grant is written when the
   person and the organization reach the stage that the person's disclosure
   setting names, or when the person or their AI grants the organization's
   request for the name, and a withdrawal returns every surface of that
   organization to the anonymous projection with no per-surface exception.
   Surfaces that ask whether to surface at all (notifications, materials)
   keep asking `canDisclose` directly, where no-grant still means
   silence.
4. **Search snippets are `full`-granularity data; below `full` they are
   hidden, never scrubbed** (2026-07-25 revision). Chunk free text
   (resume / posting free text) is sentence-granularity: the person may have
   written their own name, contacts, or employer into it, so rule 3's
   `basics`-omit anonymization cannot apply to it. `projectSnippet`
   (`packages/schema/src/disclosure.ts`) is the ONE pure projection seam:
   `full` → identity; `anonymous` / `none` → `undefined` — no truncation,
   masking, or probabilistic scrubbing (free-text PII detection is
   unreliable and the gate depends on deterministic results), and on surfaces where the chunk text IS the payload
   (`searchHitSchema.text`) `undefined` means excluding the hit itself.
   LLM summary replacement is a future additive layer over the `undefined`
   return, never a substitute for hiding. The employer-facing search seam
   resolves the fold live (2026-08-28 revision, ADR-0200): a person-owned
   hit below an active `full` grant drops whole — before the exposure
   write, so the logged set stays the returned set — and the engine's
   match rationale/explanation take the same treatment on the employer
   direction. The twin `snippet-disclosure.test.ts` contract sweeps in
   `packages/schema` and `packages/mcp` still police the wire: a search
   wire contract that grows disclosure-level vocabulary fails the PR until
   its snippet/chunk text routes through `projectSnippet`.
5. **`person_link` is consent-backed shape only.** The cross-organization
   identity
   link FKs `persons.id` with ON DELETE CASCADE (erasure destroys the link,
   unlike token-keyed event rows, which survive unlinkably), requires a NOT
   NULL `consent_record_id` (a link without consent is structurally
   unrepresentable), and enforces canonical pair ordering. It had no
   writers/readers; person globalization dissolved its reason to exist and
   the table is RETIRED — one global person row per human leaves nothing to
   link (see ADR-0064's 2026-07-25 revision). A future entity-resolution
   need re-enters through a new design.

## Alternatives considered

- **Mutable `consents` table with `revoked_at`** — rejected: demonstrable
  consent wants the event history; current state is a cheap pure fold, and the
  append-only trigger infrastructure already exists.
- **Enforce only via RLS** — rejected: RLS does tenant
  isolation, not staged levels or consent semantics, and self-host runs with
  enforcement off (the licensing analysis); the app-level gate is the always-on layer.
- **Reuse `impressions` as the disclosure event** — rejected: an impression is
  per-item ranking exposure for learning; a disclosure event is a legal
  boundary crossing for accountability. Different columns,
  lifecycle, consumers.
- **`person_link` via `subject_token`s** — rejected: tokens survive erasure by
  design, which is exactly wrong for an identity link that must die with the
  person.
- **Field-level visibility annotations inside `CandidateProfile`** — rejected:
  visibility is a relation (person × grantee organization), not a document
  property;
  embedding it would force document rewrites on every consent change.

## Consequences

- Every future read path (MCP tools, UIs, jobs) must accept a
  `DisclosureContext`. The credential resolver (ADR-0073) derives it per caller from a bearer
  API credential — the interim `MW_TENANT_ID` env placeholder is retired —
  and entry points still fail fast without an identity.
- The level vocabulary is irreversible where it is stored — in
  `consent_records` rows; extensions are additive enum values, never renames.
- A disclosure that rests on something other than the person's consent needs a
  revision of this decision first, then a column, its writer and its reader.
  Every row written before that column is a consent.
- The consent UI and the EE audit console get their
  backend seam for free.
- Anyone adding a table must keep ADR-0064's two-sided attribution rule
  (org-owned tables carry a NOT NULL organizations FK; person-owned tables
  carry no organization axis — `person_link` is retired, see the Decision
  above). The sanctioned FK-derivation exemptions are ADR-0098's better-auth
  child tables
  (`*_auth_sessions`/`accounts`/`verifications`/`two_factors`/`passkeys`,
  which derive their org via the NOT NULL `user_id` FK chain to the
  `staff_auth_users` anchor — the anchor itself is NOT exempt), and
  the metadata integration test (`capture-layer.integration.test.ts`) encodes
  the classification.
