# 0105 — API credentials carry a category-verb scope model with an explicit sole-element wildcard, optional persona binding, and an expiry lifecycle enforced inside the single resolution function

Status: Accepted (2026-07-11)

The `api_credentials` table and its one writer
live in the EE journal, and matchwire-ee's ADR-0105 — the same number — holds
that private half of this decision; the core keeps only the typed slot
`bearerKeyExtensionSlot` the entrances ask and the scope vocabulary this
record shapes.

`api_credentials.person_id` is nullable — a credential may act as nobody in
particular; what is never optional is the TOOL's declaration of which person
a call acts as. A credential that is bound to a person supplies that person
to a call that leaves the person out.

## Context

ADR-0073 made every product MCP/REST caller authenticate with a DB-backed
bearer credential (`api_credentials`) resolved through the one audited
SECURITY DEFINER function, but left the credential all-or-nothing: one key
reached every tool and every REST mirror. Human-subject surfaces
(intent/application/messaging/profile) took the acting person as a free input
parameter with no check against the credential, so ADR-0098's structural
guarantee for humans (realm separation, invite-only staff) had no MCP
equivalent — any key could write any person's intent. There was no expiry
and no usage observability, and minting granted full privilege implicitly.
Industry peers (GitHub fine-grained PATs, Stripe restricted keys,
Greenhouse/Ashby/SmartRecruiters API permissions) all treat sub-full-privilege
keys as first-class. This decision defines the permission model.

## Decision

- **Scopes are `<category>:<verb>`.** The core vocabulary in
  `@matchwire/schema` (`CORE_API_SCOPES`) is closed and additive-only: a
  member is never removed or renamed, because external credentials carry the
  strings. A loaded EE module may add scopes of its own beside it, once, at
  the boot of each process that loads the edition (`installApiScopes`): an
  added scope is always a new string of the same form with the verb `read`
  or `write`, in a category of the module's own (never a core category, so
  a core category never gains a verb the core lacks), and the entry says
  whose consent can grant
  it by carrying that side's consent-screen line in every supported language
  — the candidate's, the staff member's, both, or neither (a scope only an
  API key can hold). What may be added is decided by that boot-time check,
  which refuses the whole bundle and stops the boot on one bad entry; what a
  process mints, validates and advertises is the core and the added scopes
  together (`apiScopes()`, `candidateOAuthScopes()`,
  `employerOAuthScopes()`), fixed from the first read on. A process that
  loads no module has exactly the core vocabulary, and a scope left on a
  stored credential after its module is gone opens nothing. Which consent can
  grant a CORE scope is not something an entry can state. The core
  categories mirror
  the MCP tool-file domain boundaries (nine at inception — `search` `intent`
  `application` the messaging category `profile` `posting` `pipeline` `pool`
  `analytics` — grown additively since; the messaging category was
  realm-split into `conversation` and `thread` under ADR-0172
  §3's one-time licence) × `read`/`write` derived from the tool's `kind` —
  a tool declares only its category; the verb is never declared twice. A
  CATEGORY may itself belong to one face (ADR-0171): the
  messaging pair is the one split — `conversation` is billed by the
  candidate's tools over the person's own chats, `thread` by the employer's
  tools over the company's inbox; verb derivation is unchanged. The
  vocabulary is shaped to promote verbatim to OAuth 2.1 scopes when
  ADR-0073's deferred OAuth lane opens. Categories may be one-verb by
  construction: `analytics` and `staff` are read-only (no write
  surface exists to grant), and `scim` is write-only — a category
  of the EE module's own, registered as a bundle (`apiScopeBundleSlot`) and
  held by an API key alone: it carries no consent line, so it sits on
  neither consent screen and outside OAuth discovery (ADR-0175), and the
  whole SCIM provisioning face (GET included) is the single `scim:write`
  permission. Its enforcement point is not the MCP tool registry but the EE
  web bundle's `/scim/v2/*` route, which resolves the bearer through the
  same one resolution function and requires `scim:write` (403 on a
  product-scope credential; product tools symmetrically refuse a scim-only
  credential with `insufficient_scope`) — a second scope-enforced bearer
  surface, same vocabulary, same resolver. Its credentials are minted from
  the card the EE module puts on the authentication tab, and the
  `/org/connections` scope picker deliberately does not offer the category
  — the SCIM management face stays on the authentication tab.
- **The wildcard `*` is an explicit, sole-element god-key** — the self-host
  administrator's DB-direct-access equivalent. It is valid only as the entire
  scope list (a `*` mixed into a named list refuses to mint), the dev mint
  script only produces it via a visible `--scopes all` choice, and a
  credential-management UI must not offer it at all. The migration
  grandfathers every pre-existing credential to `{*}` — no scope is taken
  from a key minted before the model existed, and which person a key may act
  as is the binding rule below — while the column DEFAULT
  is deny-all `{}`, so a row that skips the mint choke point can call
  nothing.
- **Persona binding is the MCP equivalent of the supervisor-blind
  guarantee.** `api_credentials.person_id` (nullable, CASCADE) binds a
  credential to the person it acts as; the mint derives `subject_token` from
  that person, keeping attribution and the token-keyed erasure revocation
  consistent. EVERY tool declares a mandatory `subject` axis ("the person this
  call acts as/for" — never the target person, which stays the disclosure
  layer's job) with four values: `binding: "required"`
  (tools that act as their caller — a bound credential must match, and an
  unbound one is refused whatever its scopes), `binding: "ifBound"` (the
  `realm: "both"` tools whose face an input field picks — `express_interest`,
  `annotate_interest` and `match` — whose input names a person and that an
  unbound key may call too: a bound credential must match, and the
  declaration asks an unbound one nothing about the person it names), `binding:
"ifBoundElseMember"` (the same, plus a roster fence on the unbound arm), and
  `binding: "none"`
  (`NO_SUBJECT` — the tool has no acting-person axis at all). The wildcard
  changes neither arm: `*` grants every scope and no person, so an unbound
  `*` credential is refused by the `required` arm and held to the roster
  fence like every other unbound key.
- **A bound credential supplies the person a call leaves out.** A subject
  declaration names the input field that holds the acting person
  (`subject.field`; `defineTool` holds the name to the tool's own input
  shape), so the registration wrapper can write the field as well as read it.
  When the credential is bound and the call leaves the field out, the wrapper
  writes the bound person into it (`withBoundPerson`) after ids are lower-cased
  and before the refine step and every check, so each later step reads the
  input it reads when the caller passes its own id. The reason is that the
  value is a `persons.id` that no tool returns and no screen shows: a person
  who connects an AI cannot give it the id and the AI cannot read it, while
  the server holds the answer on every connection a person can make. Naming
  the bound person's own id still passes, and naming anyone else is still
  `persona_mismatch`, whose sentence tells the caller to leave the id out.
  The listing shows a subject field that the tool's own schema requires as
  optional, with one generated sentence after its description, because the
  SDK validates a call against the listed schema before the wrapper can look
  at the credential. The listing is one schema per surface and not per
  credential, so the sentence names the condition. The tool's own schema
  keeps the field required, and the wrapper holds the filled input to it: an
  unbound key that leaves the person out of an `ifBound` or
  `ifBoundElseMember` tool gets the input validation error that names the
  field, and on a `required` tool it is refused `binding_required` as it is
  with a person named. Nothing changes for an unbound key that names a
  person. A tool on which a call without the person is not always a call for
  the caller says when the fill applies (`subject.fillWhen`): `match` fills
  the person only on a candidate connection that names no job, so an employer
  connection that passes neither id keeps its input error. The server's first
  instructions say that a person's connection acts for that person and that
  the person's id can be left out.
- **An unbound key may act for a person only as a staff member on its own
  roster, and never as a candidate**. An `ifBound` declaration asks
  nothing about the person an unbound key names, so it alone would let one
  organization's service key name ANOTHER organization's staff — or a
  nonexistent person — as the actor of a write, and the downstream seams that
  happen to catch it do so unevenly (`requestEvaluation` membership-checks the
  evaluator and existence-checks the requester, in the same function).
  `binding: "ifBoundElseMember"` states the fence in the declaration: the
  named person must hold an `org_memberships` row in the CALLER'S OWN
  organization. It is spent on exactly the tools whose subject is
  employer-side staff. The tools that read a person's whole document or
  saved conditions by naming the person (`get_candidate_profile`,
  `count_jobs_in_frame`, `list_jobs_in_frame`) are the candidate's own, `realm: "candidate"` with
  `binding: "required"`, because an employer learns of a candidate only
  through a match to its own posting or an interest the candidate sent
  (`docs/product-canon.md` §6), and a read that takes any person's id and
  answers with that person's whole document or saved conditions would skip
  that. No tool lets an employer
  credential act AS a candidate either, because the candidate's arm of a tool
  whose input picks the face refuses the employer realm (ADR-0171). The two interest writes (`express_interest`,
  `annotate_interest`) are `"both"` with an actor whose species follows
  `direction` — the candidate on one face, the hiring-side member on the
  other — so their employer arm shares the same predicate at the call site
  instead. The refusal
  (`forbidden` / `subject_not_member`) is no existence oracle: the one
  `getOrgMembership` lookup answers the same `null` for a nonexistent person,
  another organization's member, and an unaffiliated candidate, and what it
  discloses is only an absence from the caller's own roster.
  `tool-scope.test.ts` pins the four values as a partition with literal counts
  so a new tool cannot inherit either arm silently. Two scope notes, so the
  claim is not read wider than it is. (a) The fence is the CALL-time question
  about the person an unbound key NAMES; a credential BOUND to a person is
  asked the same roster question about that person on every tool, by the seat
  check below. The check at binding runs in `createApiCredential`, and
  the call-time and bind-time arms are independent on
  purpose — the wrapper does not assume the mint was careful, and the mint does
  not assume the wrapper will re-check. (b) The refused person may be a former colleague: the fence reads the
  roster as it is now, so a deprovisioned staffer's own open chats and
  proposals stop being actionable through a service key naming them —
  the same dead end the human path already has, reached by removing the
  membership rather than the login.
- **"No subject" is a declared value, not an omission**. The
  declaration was optional until the realm work, and an omitted one made the
  binding check skip itself entirely: forgetting and deciding produced the
  same tool, and the unsafe direction was the one silence bought. Mandatory
  with an explicit no-subject value is the same shape ADR-0171 gave `realm`'s
  `"both"`, and for the same reason. `"none"` is admissible only for a tool with no
  caller-person axis in its input — a target person is not a subject and
  never was declarable, so a tool carrying only those declares `"none"` too;
  `tool-scope.test.ts` holds each one to a named entry rule and pins that the
  values partition the registry. `realm` (ADR-0171), not a subject value, is
  where "which face owns this tool" is stated — recording that fact twice
  would let the two records disagree. `"ifBoundElseMember"` does not break that
  rule: it names a rule about the SUBJECT that happens to apply only where the
  realm is `employer`, and the census test derives the realm of every member of
  both buckets rather than restating it.
- **Lifecycle lives in the single resolution function.** `expires_at`
  (nullable = no expiry) is enforced inside `resolve_api_credential`;
  expired, revoked, and unknown are one indistinguishable refusal.
  `last_used_at` is touched by the same function with a coarse in-function
  write throttle — observability rides the one audited credential-resolution
  function rather than adding a second privileged writer, and the hot path
  stays cheap. The store and the function are the EE module's —
  `api_credentials` and `resolveApiCredential` live in the EE package with
  the resolution function they describe — and the public side holds only
  `bearerKeyExtensionSlot`, whose answer carries the scopes and the binding
  this ADR shapes; unregistered (community), no secret is a key and the
  OAuth stores the core keeps are the only way in. `CORE_API_SCOPES` stays
  the public vocabulary the EE module extends.
- **A bound employer credential acts with its person's seat as it is now.**
  The person a staff connection or a personal key is bound to is read from
  `org_memberships` on every call of every tool (`seatRefusal`), after the
  scope check and the persona comparison: no row in the credential's own
  organization is `forbidden` / `subject_not_member` — a person removed from
  the roster and a member of some other organization are the same `null` —
  and the `evaluator` seat is `forbidden` / `seat_restricted` on every tool
  that does not declare `evaluatorSeat`. The declaration is opt-in and its
  absence is the closed side, so a tool nobody thought about — a core one or
  one an EE module adds — is closed to the seat until it is opened by name.
  It sits on the six tools the evaluator's web surface has a counterpart
  for — the request's list, read, save an evaluation and cancel, and, on one
  of a request's candidates, the read of what the evaluation page shows and
  its résumé ask — and not on `request_evaluation`, whose web entrance
  is the hiring team's; who may read or cancel which request stays the
  ledger's rule. The résumé ask bills `material:write`, the category the
  same fact carries on the hiring team's `request_material`. The seat is read per call and never stored on the
  credential, because a credential outlives the seat it was minted under: a
  member moved to the evaluator seat keeps the connection and its granted
  scopes and loses the tools on the next call, the same connection works
  again once moved back. The stdio server checks the same roster separately
  from resolving the credential before each request. The bundle's bearer
  REST routes take the same check at the public entrance, after the scope,
  with no route open to the evaluator seat. A candidate-realm credential
  has no seat, and an unbound key is the organization's own and keeps the
  fence above; neither is read.
  The price is one indexed lookup in its own transaction — three statements —
  on each call a bound employer credential makes.
- **What a seat is shown follows the same roster, and decides nothing.** A
  connection whose person holds the evaluator seat is listed the tools that
  declare `evaluatorSeat` and no others, and is greeted with first
  instructions written for that seat; an admin, a member, an unbound key and
  the candidate face are shown what they were. Registration does not change
  with the seat: a tool the evaluator's listing leaves out is still
  registered and still answers `seat_restricted`, so the refusal above is the
  only thing that stops a call. The entrance reads the seat and hands it to
  the server it builds (`readSeatSurface`): the stateless HTTP entrance on
  the requests whose answer differs — `initialize`, `server/discover` and
  `tools/list` — one lookup each and none in front of a `tools/call`, and a stdio server
  once at start, so its listing and instructions stay as started while every
  call still asks the roster. A roster that cannot be read is shown the full
  surface: narrowing is said only of a seat that was read. The listing memo
  holds one slot per surface — the candidate face, the employer face, and
  the employer face as the evaluator is shown it.
- **Enforcement is declaration-driven at the one registration choke point**
  (`registerProductTool`): the bound person filled in where the call left the
  person out, then scope check, then binding check, then the seat
  check, then the handler — a `forbidden` refusal (reasons
  `insufficient_scope` / `persona_mismatch` / `binding_required` /
  `subject_not_member` / `seat_restricted`) never reaches the handler. On the HTTP entrances the scope half is also
  answered one step earlier, at the seam, as the MCP step-up challenge
  (ADR-0073); the registration check stays unconditional. The scope and
  binding checks are pure comparison against the resolved credential, and the
  roster is read at most once per call: a bound employer credential's own
  seat on every tool, or — for an unbound key — the person it names on an
  `ifBoundElseMember` tool. A candidate-realm call, and an unbound key on any
  other tool, gain no read. The employer arm of the two interest writes,
  fenced at the call site instead of by declaration, spends it once per
  `resolveActorAndPair`. Declaration-driven now means fail-CLOSED on
  a missing declaration: a definition reaching the wrapper whose `subject` is
  absent, or is not one of the admitted values, is refused as `internal` — a
  server bug, not the caller's missing grant, and never the pass-through it
  used to be. An object that merely LOOKS like a declaration (`{}`, a typo'd
  binding) is an absent one and refused the same way. The EE edition's bearer
  REST mirrors enforce the same scopes with HTTP 403 and the same envelope
  shape (the core guards a bundle route's scope before its handler runs).
  Authentication failures
  stay 401; authorization failures are 403.

## Alternatives considered

- **Per-tool grants (Greenhouse-style endpoint allowlists)** — maximally
  precise, but every new tool churns every mint surface, and agent operators
  face a 58-item checklist; category×verb matches the domain boundaries the
  tool files already draw, and additive vocabulary growth (e.g. a finer
  `pipeline:convert`) stays open.
- **Lane×verb (candidate/employer × read/write, 4 scopes)** — too coarse:
  the per-side engagement verbs (the candidate's Express interest, the employer's
  proposal) would share one write scope with everything else on their
  lane, and a posting bot would still reach talent pools.
- **Expanding the backfill and `--scopes all` to the 17 named scopes** — a
  new category added later would silently NOT be granted to god-keys,
  breaking the "self-host admin key keeps working" contract; the sole-element
  wildcard makes full privilege one explicit, greppable value.
- **A separate async `last_used` writer (queue job or app-side UPDATE)** — a
  second write path to the auth table; keeping the touch inside the
  one SECURITY DEFINER function preserves the single-audited-resolver
  invariant at the cost of making the function VOLATILE.
- **Refusing via the existing `refused` code** — an authorization failure
  says that this credential may not make the call as it was asked. What
  clears it is a matter of who calls and as whom: the credential, the seat,
  the person that the call names or the side of a tool that the call asks
  for (ADR-0073 lists each reason). It is not a matter of the domain state
  that a `refused` reason describes. So it gets the distinct additive
  `forbidden` code instead of overloading domain refusals.

## Consequences

- Least-privilege keys become mintable (`--scopes`, `--person`,
  `--expires-in-days` on the dev script); full privilege is a visible choice
  everywhere.
- The tools that declare `binding: "required"` are structurally unreachable
  with an unbound key, the wildcard included — the supervisor-blind property holds
  against the MCP surface without consulting any per-call human gate.
- Every tool must declare its scope category (compile-enforced), and new
  tools cannot forget authorization — the registry refuses to compile.
- The resolution function becomes VOLATILE (it may write); callers are
  unaffected, but the function can no longer be inlined as a stable SQL
  function.
- A follow-up web management UI (list/mint/revoke/expiry; bound-mint only,
  no wildcard, 90-day default expiry) is specced separately; `revokeApiCredential`
  gains its first consumer there.
- The bearer key store is the EE module's: a community build has no API
  keys at all (`bearerKeyExtensionSlot` unregistered), so this scope model
  is exercised wherever the EE module is loaded, and the core's own
  machine entrances are the two realms' MCP OAuth stores (ADR-0098).
