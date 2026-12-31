# 0170 — Credential realm is a mandatory field decided by the resolution path, orthogonal to persona binding

Status: Accepted (2026-08-14); revised 2026-08-14 — the registration-loop gate this field made expressible went into ADR-0171, and the memo prerequisite below is discharged (the memo is keyed by realm)

## Context

Two credential stores resolve to the same shape at the MCP seam (ADR-0073):
Bearer `mw_sk_*` keys through `resolve_api_credential`, and candidate-realm
OAuth 2.1 access tokens through `resolveOAuthAccessToken`. ADR-0098 separated
the two realms at the WEB session layer and explicitly declined to create a
staff counterpart — employer agents keep Bearer keys — so past the point of
token issuance nothing recorded which face a caller speaks for.

Handlers that needed the distinction reached for the only signal present on
the resolved credential: its persona binding. `personId === null` was read as
"an organization is asking" and `personId !== null` as "the person's own
agent". That approximation holds only while every person-bound credential is a
candidate's. It is not: an organization can mint a Bearer key bound to one of
its own staff members, and a person can be both a company's employee and a
job-seeker with a profile. For such a key the guess inverts — an employer
credential was served the candidate arm at every fork, losing the organization
narrowing that ADR-0067 rule 1 and ADR-0070 depend on, and in one case handing
a raw candidate document to a key that should have received the organization's
projection, walking past the sections that organization hides (ADR-0121).

A credential's realm and its persona binding answer different questions, and
conflating them made the wrong answer the default.

## Decision

- **Realm is a first-class, MANDATORY field** on the resolved credential —
  `ResolvedApiCredential`, `ResolvedViewer`, and `ToolCredential` — typed
  `"candidate" | "employer"`. Mandatory is the substance of the decision: an
  optional field with a default would reintroduce a value that is silently
  wrong for one of the two stores, which is precisely the failure being
  retired. No code path can produce a credential without stating its realm,
  because the type does not permit one.
- **The resolution path decides it, as a literal.** `resolveApiCredential`
  returns `realm: "employer"`; `resolveOAuthAccessToken` returns
  `realm: "candidate"`. Neither reads a column and neither branches. A stored
  realm can disagree with the path that produced it; a literal cannot. A third
  credential store must state its own realm to compile.
- **Realm and persona binding are two orthogonal axes.** Realm is WHICH FACE
  the caller speaks for; `personId` is WHO the caller acts as. A handler
  choosing between a candidate-side and an employer-side read asks `realm`.
  The persona check in the tool registry — a bound credential acts only as its
  own person — asks `personId`, is correct in both realms, and is unchanged.
  Neither axis substitutes for the other, and no code may re-derive one from
  the other.
- **Bearer keys are the employer face.** Issuing one is gated on organization
  membership, and the candidate face reaches MCP only through the OAuth
  consent flow. This is a standing product ruling, not a new one: staff
  issuance of candidate-bound keys and a candidate-facing issuance UI were
  both adjudicated away when the connections surfaces were specified.

## Alternatives considered

- **A `realm` column on `api_credentials`, stamped at mint time** — rejected.
  `resolve_api_credential` is a SECURITY DEFINER function whose `RETURNS TABLE`
  would need a rebuild migration; a NOT NULL column needs a default, and the
  default is exactly the "quietly wrong answer" this decision removes; and a
  stored value can drift from the path that resolved it. A future
  candidate-facing issuance path may introduce the column then, with a real
  choice to store.
- **Deriving realm at the seam that merges the two stores** — rejected. Realm
  would come from a local variable rather than from the resolver, so a third
  store added later would compile without stating one and inherit whichever
  branch it fell into.
- **Deriving realm by reading organization membership at resolution** —
  rejected. It costs a database read per resolution and still cannot answer
  the case that motivated the decision, where one person is both staff and
  candidate.
- **Keeping the binding axis and treating bound as candidate** — rejected;
  that is the defect itself.

## Consequences

- A person-bound employer key now takes the employer arm everywhere: the
  organization's record viewer, its decision queue, its own postings when
  counting a frame, its own interests, the organization projection of a
  profile, and the employer first voice.
- Every one of those is a tightening. The notification delivery list was the
  exception for one release: removing the personal pin from the employer arm
  is right — a personal delivery pin is a candidate-face concept, and applying
  it to an employer credential is exactly the cross-realm bleed being closed —
  but the delivery table carried no organization axis to narrow to instead, so
  that arm landed on the unpinned read an unbound employer key already had.
  `notification_deliveries` now records that axis (the organization a
  notification belongs to, see ADR-0068/0070), and the employer arm now
  narrows by it, so this fork tightens like the other seven. The candidate
  arm spans every employer. It requires the person's token and the recorded
  recipient role `candidate` (ADR-0068), because the same token also
  identifies that person when they receive a notice as staff.
- Realm is available to the tool registration loop, which is what a structural
  cross-realm gate needs; declaring which realm a tool serves, and refusing to
  register it outside that realm, is a separate decision that this field makes
  expressible — taken in ADR-0171. That gate carried a prerequisite: with a
  viewer-independent registered set, one process-wide memo served every server
  instance's `tools/list`, and a realm-dependent set falsifies that premise
  (the first caller's realm would decide every later caller's listing). The
  memo is keyed by realm, discharging it.
- The scope vocabulary remains shared across realms, so scope alone still does
  not confine a caller to one face.
- `ViewerContext` is deliberately untouched: realm stays on the MCP-side
  credential types rather than propagating to every disclosure consumer.

**Revised 2026-10-08 — the Bearer store moved to the EE module.**
The realm field is unchanged and still decided by the resolution path, but
`api_credentials` is retired and `resolveApiCredential` is retired. Both live
on in the EE package (`@matchwire/ee`); the public side holds only
`bearerKeyExtensionSlot`, and the core's reader sets
the `employer` realm on every answer that slot gives, beside the two OAuth
stores that set their own.
