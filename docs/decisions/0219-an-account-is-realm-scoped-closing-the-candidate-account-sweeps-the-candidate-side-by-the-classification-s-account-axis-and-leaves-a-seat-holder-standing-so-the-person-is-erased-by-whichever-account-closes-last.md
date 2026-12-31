# 0219 — An account is realm-scoped: closing the candidate account sweeps the candidate side by the classification's account axis and leaves a seat holder standing, so the person is erased by whichever account closes last

Status: Accepted (2026-09-03)

## Context

A person is service-global (ADR-0064): one `persons` row anchors both
better-auth realms (ADR-0098), so the same human may hold a candidate
account and one or more organization seats at once. Erasure was built as a
PERSON verb (ADR-0092): the candidate data tab's "delete account" ran
`erasePerson`, which sweeps every realm's rows and therefore guards the
last-admin invariant (ADR-0091) over every organization the person
administers. Two consequences fell out for a dual-account holder:

- the organization's sole admin could not delete their candidate account
  at all — the candidate door answered with an organization-side refusal
  and a pointer to member management, a screen about a different account;
- a non-sole admin who deleted the candidate account silently lost their
  staff login and seats too, because the verb was never about an account.

The staff realm already had the account-shaped verb (`leaveOrganization`,
seat only) and offered full erasure only to seat-only people,
pointing dual holders at the candidate realm — which then executed the
person verb. The asymmetry, not the guard, was the defect.

## Decision

**An account is realm-scoped; the person is erased by whichever account
closes last.** Each realm's door closes THAT realm's account. When the
closing account is the person's last one, the door erases the whole person
through `erasePerson`, unchanged. While another account remains, the person
row and everything the remaining account stands on survive.

- **The candidate door is one verb, `deleteCandidateAccount`**, forking
  server-side on whether the person holds an organization seat (a staff
  login OR a membership — either alone counts). No seat: the candidate
  account is the person, and the door erases; the last-admin guard cannot
  fire because there is no seat to guard. A seat: the candidate account
  CLOSES — the candidate side is swept, the person and the organization
  side stand, and the door never consults the last-admin invariant, which
  belongs to the seat it leaves intact.
- **The sweep's range is declared, not enumerated.** The erasure
  classification gains a second axis, `account`, required on every erased
  posture and forbidden elsewhere: `candidate` (rows the person stands on
  as a candidate — profile, matching, applications, the candidate login),
  `staff` (seats, the staff login, employer credentials), `person`
  (settings and egress either face uses: notification preferences,
  devices, calendars), and `thread_role` (conversation rows whose side is
  the participant role, decided per row). A transitive CASCADE child must
  declare its parent's account. The candidate close DERIVES its deletes
  from the `candidate` entries whose FK points straight at `persons` with
  CASCADE, letting the database carry the children exactly as full erasure
  does, and clears the `candidate` references that full erasure SET NULLs
  on a row that survives the candidate (`agreements.person_id`;
  a staff hand on the same row declares the `staff` account and stays);
  the sweep-erased chunks and the `thread_role` rows are explicit
  verbs (the messaging module deletes the candidate-role participation and
  the messages sent inside it). The coverage gate refuses an erased table
  without an account, so a new candidate-side table is swept the moment it
  is classified — the same "structural, not archaeological" stance
  ADR-0092 takes for full erasure — and the full-fixture test proves the
  partition: every `candidate` row gone, every `staff`/`person` row still
  there, the person standing.
- **The identity row is the person's.** A close leaves name, email,
  locale, time zone, and the avatar (the staff face shows it too), and
  returns the candidate-only columns to what a seat-only staff member has:
  the profile becomes the identity-only document with a fresh version 1,
  onboarding and the interview lead time clear, the verified
  phone goes through its own verb. The subject token is untouched, so
  pseudonymous capture stays LINKABLE while the person stands — an account
  closure is not an erasure, and the tab says so.
- **The non-DB edge follows the account.** The close deletes the stored
  import objects and leaves the avatar, which the staff face shows too. It
  also enqueues the deletion of every record the SMS provider holds of the
  person's messages, in its own transaction, as an erasure does (ADR-0092):
  only a candidate is sent an SMS, and the close deletes the rows that hold
  the ids of the codes, so a later erasure could not find them.
  The candidate realm's sessions end with its login row; the staff realm
  stays signed in.
- **Full erasure of a seat holder is the staff door's verb**, available
  once the candidate account is gone (the person is then seat-only, the
  population this notice addresses). The candidate tab enumerates what a
  close deletes and what stays, and points there; the staff tab's notice
  states the order. The `last_admin` refusal remains a typed contract on
  both doors for the race a seat granted mid-erasure can produce, and the
  staff door keeps its guard where the invariant lives.

## Alternatives considered

- **Relax the last-admin guard for candidate self-deletion** — strands the
  organization admin-less; rejected in ADR-0092 and still rejected. The
  guard was never the defect: the candidate door had no business reaching
  it.
- **Close only the candidate login and keep the candidate data until the
  person is erased** — the smallest diff, and dishonest: a profile,
  candidacies and messages would stay live and matchable after the person
  "deleted their account". Rejected.
- **Split the person on close (a fresh `persons` row for the staff side,
  then erase the original whole)** — this would erase the messages the
  person sent as staff. The organization needs to keep those records.
- **Hand-written per-table deletes in the close verb** — drifts from the
  classification the moment a table is added; a registry-derived range with
  a gate that refuses an undeclared account keeps completeness structural.
  Rejected.

## Consequences

- A new erased table declares its `account` or does not merge; a
  `candidate` table is swept by the close without any change to the verb.
  Classifying a table on the wrong side is the review question the axis
  makes visible — the full-fixture close test refuses the wrong answer for
  every seeded table.
- The candidate close is the one deliberate raw-SQL writer in the data
  layer: the choke-write sweep (ADR-0101) cannot see it, and the
  full-fixture close test is what proves its range. Identifiers come from
  the classification the coverage gate has verified against the schema and
  the migrations; the value is bound.
- Conversation rows are classified per row, so a table hanging off a
  message inherits `thread_role` and rides the message's CASCADE — a
  future writer that lets one person hold both roles in one thread must
  re-argue the participation sweep.
- The e2e "sole admin" journey on the candidate side is a close, not a
  refusal; the staff-side journeys are unchanged.
