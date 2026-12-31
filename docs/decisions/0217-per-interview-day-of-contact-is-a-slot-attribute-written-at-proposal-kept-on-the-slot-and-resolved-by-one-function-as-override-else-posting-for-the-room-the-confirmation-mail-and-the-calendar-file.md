# 0217 — Per-interview day-of contact is a slot attribute — written at proposal, kept on the slot, and resolved by one function as override-else-posting for the chat, the confirmation mail and the calendar file

Status: Accepted (2026-09-03)

## Context

ADR-0216 made the employer's contact posting content and had the chat
mirror it by reading the posting. It named the
one thing that rule cannot express: a recruiter who wants a different
person or number for ONE interview — the interviewer's mobile for a site
visit, a different desk for a second round — while the posting keeps its
general enquiry line. Two more faces than the chat want the same value on
the day: the confirmation mail the candidate keeps, and the calendar file
they import. Without a decision each face would grow its own fallback and
the three could disagree.

## Decision

**The per-interview contact is an attribute of the interview slot.** The
employer states it, optionally, when proposing the slot — in the one lane
there is (interviews arise from the chat after a mutual) and on both
surfaces (the web form and the product's MCP verbs). It is one
`JobContact` document — the posting's own contact shape and the posting's
own ceilings, so a phone, an email and a note mean the same thing in both
places — validated at the propose choke and stored as one
nullable JSON column. Absent means "not stated for this interview". The
value is frozen with the slot: a proposal is a statement about that
interview, and a different contact is a new proposal, never an edit.

**One resolution, three faces.** The employer's day-of contact for an
interview is `slot contact ?? posting contact ?? none`, computed by one
function in the data layer. The chat, the confirmation mail and the
calendar file all show that result; none of them spells the
fallback itself. The posting side keeps ADR-0216's read-time rule: a slot
with no stated contact follows every later correction of the posting,
and a slot with one does not — that is what "for this interview" means.

**The slot's snapshot carries the raw statement, not the resolution.** An
employer's agent reading its own slots sees what it wrote (`null` when it
wrote nothing); resolving against the posting is the reader's job on the
faces that show the candidate a number. Nothing on the employer's own
slot rows displays the value.

**No disclosure mechanism**, as ADR-0216: the employer is the publishing
party of both documents. And no carriage beyond the three faces —
reminders, the cancellation mail, the structured-data shadow of the mail,
and the staff member's own calendar download stay as they are; a face
that later wants the value reads the same function.

## Alternatives considered

- **Three text columns with a CHECK** — the value is one document, and
  one JSON column lets the posting's Zod be the whole write boundary and
  the snapshot mapping one line; the CHECK mirror is the posture of columns
  that carry a vocabulary, which this one does not. Rejected.
- **Put the resolved value on the slot snapshot** — the snapshot is the
  record of the slot; an employer reading back its own proposal should see
  its own statement. Rejected.
- **Copy the posting's contact onto the slot at confirmation** — already
  rejected by ADR-0216; a correction would not reach chats whose slot is
  already confirmed.
- **Carry the contact as an ICS `CONTACT` or `LOCATION` property** — most
  calendar clients never display them; a line in `DESCRIPTION` reads
  everywhere and keeps the calendar builder's contract (the caller passes
  localized text). Rejected.
- **Let each face fall back on its own** — three `??` expressions drift
  the moment one grows a rule. Rejected.

## Consequences

- An employer can name the person to call for one interview without
  touching the posting, and the candidate sees that person in the chat,
  in the mail and in their calendar — the same value, from the same
  function.
- The propose verbs (web and MCP) gain an optional input and a typed
  refusal; the slot snapshot gains a nullable field; the calendar facts
  carry the
  resolved value beside the slot. All additive.
- Later faces (a reminder, an employer-side display) are one call to the
  resolver — and a face that spells its own fallback is the regression to
  watch for in review.
