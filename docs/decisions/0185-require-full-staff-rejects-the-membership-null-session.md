# 0185 — requireFullStaff rejects the membership-null session; the staff screen gate and the roster-consulting write seams adjudicate membership identically

Status: Accepted (2026-08-21)

## Context

Staff membership is the existence of an `org_memberships` row (ADR-0091:
role changes are in-place updates, removal is DELETE — there is no status
column). The layers disagreed on what a session without that row may do:

- The staff screen gate `requireFullStaff` passed it, carving out a
  "pre-membership bootstrap session" in its docstring and pinning that
  allowance in an integration test.
- Every roster-consulting write seam refuses it — `saveThreadWorkstate`'s
  assignee identity gate (`assignee_not_found`), `saveJobPeople`
  (`not_org_member`), `recordVerification`, the filing of a share request
  (`fileMaterialRequest`, `person_not_found`) — and the read side answers
  from the roster: notification recipients join it, and the decision queue,
  its counts, the decision detail and the decided log resolve their reader
  from it before they read anything, so a membership-null staff receives
  nothing from them. Job
  visibility reads the roster only where a job is open to its assignees
  alone; an ordinary job is visible on that axis to any reader, which is why
  the reads above ask who is reading first. The evaluation request ledger
  names its readers by person — the requester, the evaluator — so its seams
  read the acting person's row themselves rather than through a join.

The observable product shape of that disagreement: the screen renders, its
action buttons render, and the write refuses with a 400 the page reports
only as an error banner — "a button you can press that does nothing"
(first observed in an earlier draft).

The carve-out protects a state the product does not leave behind. A staff
auth user stands only on its person's membership row, and every production
path that writes one holds that row under a lock a removal's DELETE waits
on:

- The paths that write the login themselves — organization signup,
  invitation acceptance, the operator bootstrap CLI and the seeds — read the
  row under that lock in the transaction that writes the login, and write
  nothing without it. Invitation acceptance writes the person, the
  membership, the consumed invitation and the login in one transaction.
- SSO JIT provisioning lets the auth library write the login, and the
  library commits each of its writes on its own, so no lock can be held
  across them. The row is read under the same lock right after the write,
  and a login without one is deleted there, with its accounts and sessions.
- Every path that deletes the row deletes it BEFORE the staff auth user, in
  one transaction (member removal, self-leave, SCIM deactivation; erasure
  and organization delete take both by CASCADE). The order is what makes the
  lock enough: a removal either waits for the writer's commit and then finds
  the login to delete, or commits first and leaves the writer no row to
  write for.
- An accepted invitation is single-use. The link a removed person already
  used opens nothing; they come back through a new invitation.

SCIM provisioning and the grant CLI write the membership row alone. The e2e
seed helper writes the roster row by default for the same reason.
One gap is left on the library's path: the process dying between the library's
write and the read that follows it, while a removal lands in that same gap,
leaves a login without a row. The bootstrap allowance is a residue of an
older signup shape, kept alive only by its own docstring and test.

## Decision

`requireFullStaff` rejects a session whose person has no `org_memberships`
row in the session's organization, with the same 403 grammar as its
evaluator restriction, using the single membership lookup it already
performs. The screen gate and the write seams adjudicate roster membership
identically: a state the write seams refuse never renders an actionable
staff screen.

Division of labor is unchanged: role and membership gating of staff
surfaces stays in the web tier's gates, and the DB identity seams keep
refusing non-members independently — defense in depth, not a substitute in
either direction (the `saveThreadWorkstate` ruling stands, including
its asymmetry: unassign and status writes carry no assignee identity to
check).

A surface behind `requireStaffSession` has no web-tier membership gate: that
gate asks the session only, because the faces behind it must also admit the
evaluator seat or a person who is still finishing their account. What such a
face does about the roster follows from what it hands out:

- A face that hands out only the person's own things — first-run onboarding,
  the legal confirmation, the password and two-factor steps, name and time
  zone, leaving one's own seat, one's own AI connections, notification
  settings — opens on the session alone.
- The staff home, the decision list and the decision detail hand out hiring
  information, so each reads the person's roster row itself, before anything
  else, and refuses without it. The staff
  home sits inside the staff shell layout and answers the same 403 as
  `requireFullStaff`, drawn by the layout's error face. The decision list and
  the decision detail sit outside that layout and carry their own shell, so
  neither throws: a thrown 403 would fall to the root error face and take
  the shell with it. The detail answers the not-found it already answers an
  evaluator for a kind that is not theirs — for every kind, page and panel
  read alike, before the kind and the ref are looked at. The detail read
  behind it gives a reader the roster does not hold the same answer for
  every kind on its own, whoever calls it. The list has no
  not-found of its own — the page exists — so it returns the home's 403 as
  its answer, carrying the shell and the refusal alone, and draws the same
  face inside its own shell, whatever tab or page the address names. Any
  role on the roster passes all three, and what an evaluator is shown is
  unchanged.
- On the evaluation routes the seams are the only judge. Every seam of the
  evaluation request ledger that is run for a named person (the request
  read, the lists and their count, cancel, the item save, the filing) reads
  that person's row first: without it the request does not exist, a list is
  empty, and a write refuses before it writes — as if the request, or for
  the filing the requester, were not there.

The filing of a share request is a roster-consulting write seam on the same
terms: `fileMaterialRequest` reads the requester's row in the asking
organization before it reads the job and refuses `person_not_found` without
it, so the refusal tells a non-member nothing about the job either. Any role
on the roster may ask. The asks the AI coordinator files itself name no
requester and consult nothing.

Derivations that treated membership-null as benign lose their reachable
case: the staff shell's onboarding derivation drops (or explicitly
justifies) its membership-null arm, and e2e negative-space seeds
(`roster: false`) survive only where the absence itself is the behavior
under test.

## Alternatives considered

- **Hide the controls for membership-null staff (UI gating).** Link hiding
  is not access control — the repo's stated posture on every staff
  navigation surface — the loader hands the UI no membership data today,
  and the 400 path would survive underneath. Rejected.
- **Keep the gate, surface the refusal (toast).** The refusal is already
  visible in the page's error banner; a toast double-renders it and
  collides with the deliberate no-toast mapping for refused saves
  (the earlier review of save feedback also rejected this option).
- **Loosen the write seam to match the gate.** Removes the write's identity
  check and reopens the silent creation of permanently unroutable rows.
  Rejected.
- **Status quo.** Two layers keep adjudicating the same state differently,
  and every roster-less seed or manual row reproduces the silent-400 shape.
  Rejected.

## Consequences

- The "pre-membership bootstrap session" allowance is retired from
  `requireFullStaff`'s docstring, and its integration pin flips from
  "passes" to "403".
- `requireOrgAdmin` (already membership-null-rejecting) and
  `requireStaffSession` (session-only, no roster axis) are unchanged; on
  the evaluation surface behind the latter, a membership-null session meets
  the seam's 404 or empty list, never a gate's 403. On the staff home it
  meets the home's own 403 inside the shell, on the decision list the list's
  own 403 inside the list's shell, and on the decision detail the detail's
  own not-found; the shell around all three still reads the session only,
  and the count of open decisions it shows is zero because the decision
  queue's own read answers nobody the roster does not hold.
- Test fixtures that walk full-staff surfaces must seed roster rows; a
  fixture without one is declaring the 403 as its expected behavior.
- Operator repair of a genuinely rosterless staff account — a manual DB
  edit, or the one gap left on the auth library's path — is the
  bootstrap/grant CLIs, which write the membership row.
