# 0202 — A legal revision is announced by changing env configuration, a post-sign-in interstitial delivers notice and re-consent, and both ceremonies are recorded in the one append-only ledger distinguished by entrance

Status: Accepted (2026-08-30)

## Context

ADR-0201 made the legal documents an env contract — URL plus opaque version
identifier per document, equality-only comparison, acceptances captured in an
append-only ledger whose fold answers "which configured documents has this
person accepted, at which identifier" — and deliberately left the revision
path open: how a version change REACHES existing users, and whether/when it
demands renewed consent, was "a separate decision".

The constraints that decision inherits: the operator's terms promise to
publicize a revision and its effective date before it takes effect, and
Japanese law (Civil Code Article 548-4) makes pre-effective-date publicity an efficacy
requirement for adverse standard-terms changes, with genuinely
consent-requiring changes needing actual consent. Meanwhile the notification
taxonomy (ADR-0147) structurally keeps announcement-class messages off the
human channels, and in-app notification rows are open-at-will — neither can
CLAIM delivery. IdP-provisioned staff (JIT/SCIM) never pass an
account-creation consent surface at all, so a population with zero ledger
rows exists by construction.

## Decision

- **Announcing a revision IS changing the env configuration.** The operator
  updates the document at its URL, changes `MW_LEGAL_<KIND>_VERSION`, and
  optionally sets `MW_LEGAL_<KIND>_RECONSENT` (strict `"true"` = the change
  requires explicit consent), `MW_LEGAL_<KIND>_EFFECTIVE_DATE` (display-only
  string, shown verbatim, never parsed — the opaque-identifier posture
  extended to the date), and `MW_LEGAL_REVISION_SUMMARY` (operator free
  text, verbatim, not i18n material). No admin surface, no document state in
  the database.
- **Delivery is a post-sign-in interstitial at the session chokes.** Both
  realm session gates redirect any request whose person has a stale
  configured document to a shell-less notice face (one per realm). Reaching
  ANY gated surface therefore means having confirmed — arrival is
  structural, not claimed; the ledger row is the delivery evidence. Each
  face is its own completion surface (the only surface that skips this
  gate); the staff face also skips the two account-state gates, because
  the legal gate stands ahead of them — a person who has not consented is
  sent from the account-state onboarding face to the consent face, never
  the other way round, so the two interstitials never redirect at each
  other. The gate costs unconfigured deployments exactly nothing — it returns
  before any database read.
- **Acknowledgement and consent are one ledger, distinguished by entrance.**
  The ceremony appends ordinary `legal_acceptances` rows through the one
  existing choke writer with two new entrance values — `revision_consent`
  (explicit agreement: legally consent-requiring revisions, and every
  first consent, the JIT/SCIM population included — notice-of-change never
  substitutes for a missing initial agreement) and `revision_notice`
  (acknowledgement). A mixed stale set is governed by the strict side. No
  mutable "seen" flag exists anywhere; the gate is the fold re-read.

## Alternatives considered

- **Notification-infrastructure delivery (mail/push/in-app rows)** — the
  taxonomy keeps announcements off human channels for good reason, and an
  open-at-will row cannot evidence publicity; a new notification kind would
  re-fight ADR-0147 to end up undeliverable anyway.
- **A separate acknowledgement table** — keeps the "acceptances" name pure,
  but doubles the fold, adds a second choke and erasure surface, and the
  receipt semantics are identical row shapes anyway; the entrance axis
  already exists to carry exactly this distinction.
- **A mutable per-person "notified" flag** — cheaper reads, but it is
  derived state that can contradict its source; ADR-0201 already rejected
  mutable consent state, and an appended receipt row is itself the
  publicity evidence a flag cannot be.
- **Admin UI for announcing** — a form over five env values, on an app that
  has no instance-settings surface; rejected with ADR-0201's document
  management.

## Consequences

- Operators announce revisions with a deploy, the same motion as
  configuring the documents; the effective-date promise is displayable
  before effect without the app ever reading a clock out of it.
- Every gated request in a configured deployment costs one ledger read
  (person-resolution included) — the same cost shape the staff two-factor
  gate already established; self-host default stays zero-cost.
- Auditability: who was shown what, when, and under which ceremony is one
  query over the existing ledger; erasure behavior is inherited unchanged.
- The gate widens the meaning of the ledger's rows: a row now evidences
  either creation-time consent, revision re-consent, or acknowledgement —
  readers that treat every row as "consent" must consult the entrance.
