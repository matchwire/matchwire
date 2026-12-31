# 0214 — Contact channels are account attributes by deliberate PII-minimization exception, and contact sharing is a grant-only value-free ledger beside the disclosure-policy stream

Status: Accepted (2026-09-02; revised 2026-09-02 — contacts are exempt from the sharing-end clock; revised 2026-09-03 — the ledger gains a second writer, the person's explicit answer to a per-item share request, `grant_trigger='request'`)

## Context

Interview-stage practice needs a direct channel to the candidate — same-day
contact, no-show handling — so the earlier stance that "the chat receives all
contact, so contact details are never handed over" was withdrawn (D-004). That collides with two standing disciplines. First, ADR-0064's PII
minimization: the `persons` row deliberately carries almost no protected
attributes, and contact details are exactly the kind of data it avoids.
Second, non-retroactivity (ADR-0200's revision): a person's standing
answer must never open anything toward pairs that already passed a stage —
and contact channels, once delivered, cannot be taken back at all.

The phone columns (`persons.phone` / `phone_contact_use`) shipped with the
verification lane (D-008 — only a completed SMS verification writes a
number; D-011 — one number per account; D-012 — the entry lane declares the
purpose) without a decision record. This ADR is that record too.

## Decision

**Contacts are account attributes, as a named exception to PII
minimization.** The sign-in email doubles as the contact email — no second
concept, no confirmation flow (D-005: sign-in already verified it). The
phone number lives on `persons` as the account's ONE verified number with a
contact-use bit; it is a setting, never profile-document content (the
profile is a document that can reach employers; the account row is not).
The exception is narrow by structure: one email that also identifies the
account, one phone that exists only in verified form, and nothing else —
a new channel is a new decision against this ADR, not a new column beside
these.

**Sharing goes through a grant-only, value-free ledger
(`contact_share_records`) beside the person-level policy stream.** Email and
phone are separate shareables with separate answer lines (D-006: a
shareable's content never grows — a number added later must not ride an
email-only past share). Both default to opening at scheduling start (D-007).
The one milestone auto-open seam grows a contact arm: at the instant a pair
reaches a stage that satisfies the person's folded policy for a subject the
person is ELIGIBLE to share — email whenever one exists, phone only when the
stored number is contact-use (D-008/D-014: an unconsented number does not
exist in the sharing world) — it appends one
`(person_token, grantee, subject)` row stamped with the reach that fired it.
The row carries WHICH channel opened and WHY, never the address or number:
readers resolve the current value on `persons`, so value rotation flows as
the same channel's current state and never re-shares. Grant-only means no
withdrawal verb exists (D-010: a delivered contact does not come back — the
UI says so once, when the pair's engagement ends, and nowhere else), and a
UNIQUE over the triple makes the seam's idempotence structural. The
sharing-end clock does not reach this ledger for the same reason: when a pair's
engagements all end and the clock closes the grant, the materials, and the
chat, `contact_share_records` stays untouched — a delivered contact is out
of the system's hands, and pretending to close it would forge a promise the
model cannot keep. Non-retroactivity stays
structural: the ledger has ONE writer file (`contact-share.ts`) with two
arms — the seam arm at the reach's own instant, and the answer arm
(`recordContactGrantByAnswer`) at the person's own act — so loosening a
policy, registering a number, or promoting an auth-only number writes
nothing toward already-reached pairs. Their only door is the person's
explicit answer to a per-item share request (ADR-0163's contact subjects): the row it appends is stamped `grant_trigger='request'` — the
column is NOT NULL and the record rail derives every sentence from it, so
the explicit answer names itself rather than riding a NULL — and the
answer reads no policy and writes none (“Share” passes under `private`
and is not a settings change). A person who cannot share the channel yet
(no email; no number, or an auth-only one) is refused with zero writes —
the row's home is the account settings, never the card.

## Alternatives considered

- **Ride `consent_records` with a subject column** — that stream's rows
  speak the name = whole-profile vocabulary (`granted`/`full`), its
  idempotence guard is pair-scoped with no subject axis, and every
  `activeLevel` reader would need re-auditing. A shareable on a different
  axis gets its own ledger — the same call `material_consent_records` made.
- **One bundled "contact" shareable** — bundles grow, and a number added
  later would ride a past email-only share (rejected by D-006).
- **Read-time composition (evaluate policy × reach on read)** — a loosened
  policy would open already-reached pairs retroactively, reversing the decision in ADR-0200
  that policy changes have no retroactive effect. Contacts stand on the recorded-fire side.
- **Backfill on registration (auto-share to already-reached pairs the moment
  a number is verified)** — collection is never anticipatory, and neither is
  catch-up; the explicit-answer card owns that path.
- **Keep contacts off the account (chat-relayed contact only)** — withdrawn:
  interview-stage practice needs the direct channel, and a relay recreates
  the channel with worse failure modes on the day.

## Consequences

- The `persons` row now holds two contact channels; erasure and export
  surfaces treat them as account attributes, and the ledger they share
  through survives erasure unlinkably with nothing to scrub (value-free by
  structure).
- The privacy surface can answer "what did this company get, and why" from
  the ledger's reason column without ever storing a shared value twice.
- A shared contact cannot be revoked in-product; the promise the UI makes is
  honest because the model makes the opposite unrepresentable.
- The employer-facing read is the ledger row composed with the
  person's CURRENT value through the writers' own eligibility gate
  (`getSharedContactsForOrganization`): a row names a channel, `persons`
  holds the value, so a number deleted or demoted to auth-only after the
  grant reads as nothing and a rotated value reads in its current form. The
  read writes no record — the grant row is the demonstrable record — and
  the ledger sits outside the sharing-end clock, so the value stays readable
  after the pair's engagement ends. Where a company sees it is a surface
  ruling (D-045); this ADR ends at the read.
