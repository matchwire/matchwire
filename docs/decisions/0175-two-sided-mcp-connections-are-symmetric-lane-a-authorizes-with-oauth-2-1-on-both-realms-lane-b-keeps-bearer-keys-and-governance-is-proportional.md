# 0175 — Two-sided MCP connections are symmetric: lane A authorizes with OAuth 2.1 on both realms, lane B keeps Bearer keys, and governance is proportional

Status: Accepted (2026-08-15)

## Context

The product's premise is symmetric (the agent connection design): the agents on
both sides are the parties' own MCP-connected AIs — matchwire hosts none — and
the web app and a person's own AI client are two doors with the same reach.
The brand symbol places the company's AI and the candidate's AI at
point-symmetric ends (docs/brand). The employer UI's
primary connection flow already promises "connect from a conversation with
your own AI" with per-product steps that end in "authorize in the browser on
first use" — an OAuth-shaped promise.

The doors were asymmetric. The candidate door is OAuth 2.1 one-click:
the canonical remote-MCP form the agent connection design records — add a URL, a browser
opens, sign in and approve. The employer door was Bearer-key pre-issuance and
paste — the exact form the agent connection design excludes from that style ("issuing keys in advance ·
pasting is outside this flow"), and one that mainstream header-less MCP
clients cannot use at all, so the promised door was effectively closed to the
very products the UI names.

The root cause was a category error recorded in ADR-0073: "interactive MCP
clients authorize through the candidate realm, autonomous agents keep Bearer
keys" folded the interactive/autonomous axis into the candidate/employer axis.
The employer integration design had already separated the employer side into two lanes:
**lane A** — the AI a staff member uses every day; **lane B** — the company's
own systems (webhook-driven servers calling back with their own credentials).
Bearer keys are the RIGHT mechanism for lane B, but they were conscripted for
lane A, blocking the symmetric door.
The OAuth 2.1 revision of ADR-0098 stated "the staff realm deliberately gains NO
counterpart" — a limit of that implementation, not a permanent
lane-A design.

The harm model on the employer side is leakage of candidate PII and selection
information. The controls that harm actually requires are: (1) credentials
attributable to a person (audit attribution), (2) a scope ceiling, and
(3) credentials that reliably die on offboarding and erasure. Person-bound
OAuth tokens satisfy all three — better than long-lived Bearer keys, which in
practice get shared — so symmetry does not weaken governance; it strengthens
it.

## Decision

Five rulings, fixed here as the design premises of the implementing units.

- **R1 — The lane→mechanism mapping is fixed.** Employer connections come
  in two lanes. **Lane A's mechanism is OAuth 2.1**,
  symmetric with the candidate door: add a URL, authorize in the browser.
  **Bearer keys remain lane B's permanent mechanism** — org service keys
  (`mw_sk_*`: a company's own systems, SCIM clients) and the personal
  access tokens (`mw_pat_*`: self-issued, person-binding mandatory — the
  settings modal's developer tab) for header-capable developer
  tools — and retreat from lane A guidance. ADR-0073's interactive/autonomous mapping
  is replaced (revised in place): interactive-vs-autonomous is an axis of the
  CLIENT, candidate-vs-employer an axis of the REALM, and neither implies the
  other. The "two credential stores, one seam, one uniform 401" mechanism of
  ADR-0073 is unchanged.
- **R2 — Resources split by realm.** `/mcp` stays the candidate resource;
  `/mcp/org` is the employer resource. Each resource serves its own RFC 9728
  protected resource metadata whose `authorization_servers` advertises its own
  realm's authorization server, and RFC 8707 resource validation pins each
  token's audience to its own resource. This matches the one-URL-one-connector
  constraint of MCP clients and the fact that the two realms are distinct
  authentication principals even for the same email (ADR-0098). The well-known
  layout for a path-bearing resource (path-inserted form vs. dual serving) is
  the resource layer's implementation decision; the principle fixed here is
  that each resource owns its metadata.

  Each realm's authorization server has one issuer: the web origin plus the
  realm's mount path, `<web origin>/api/auth` for the candidate realm and
  `<web origin>/api/org-auth` for the staff realm. That is the value the
  authorization server puts in the `iss` parameter of every authorization
  response (RFC 9207), so three statements are the same string per realm:
  `authorization_servers` in the resource's metadata, `issuer` in the realm's
  RFC 8414 metadata document, and `iss`. The metadata document sits at the
  RFC 8414 address of its issuer,
  `/.well-known/oauth-authorization-server/api/auth` and
  `/.well-known/oauth-authorization-server/api/org-auth`, and says that `iss`
  is sent (`authorization_response_iss_parameter_supported: true`). Nothing
  else answers as a metadata document: the address without a path suffix and
  the auth library's own document under each mount answer 404. A client that
  follows MCP revision 2026-07-28 compares the three statements and refuses a
  server whose statements differ.

- **R3 — `CORE_EMPLOYER_OAUTH_SCOPES` is derived, not transcribed.** The employer
  authorization server's consent allowlist is machine-derived from the
  category×kind of the tools whose realm declaration is `employer` or `both`
  (ADR-0171), and pinned by a census test — never a hand-maintained list.
  The derivation asks each of those tools for its scope:
  `filter(realm ∈ {employer, both}).map(requiredScopeForTool)`. A tool bills
  one category on every face it serves (ADR-0171). The
  scope VOCABULARY is one list for both realms (ADR-0105), and the messaging
  domain holds two categories in it, each billed by one face's own tools:
  `conversation` by the candidate's tools over the person's own chats,
  `thread` by the employer's tools over the company's inbox. Realm
  separation is carried by each authorization server's allowlist (what it
  may issue) and by the registration gate (ADR-0171); the two messaging
  categories add a vocabulary-level mint ceiling on top. The candidate list
  stays hand-curated but gained its own ⊆-derivation census (every member
  billed by a candidate-face tool; `thread:*` absent from list and
  derivation both). `scim:write` and the wildcard `*` are
  structurally excluded from OAuth issuance on both sides. What a person in
  the evaluator seat can be granted is a second derived list,
  `CORE_EVALUATOR_SEAT_OAUTH_SCOPES`: the scopes of the tools that declare
  `evaluatorSeat` (ADR-0105), pinned by the same census test. The staff
  consent screen shows such a person those scopes among what the client
  asked for, and accepting grants exactly those — the authorization server's
  consent endpoint takes the subset and mints the consent, the token and
  every refreshed token with it. The seat is read when the screen is drawn
  and again in front of the consent endpoint, on the page's own post and on
  a decision posted to the endpoint directly, and the narrower answer
  decides the grant. Only an admin or a member is read as a full seat.
  A connection made in the evaluator seat therefore holds that seat's scopes
  only: after a move to the member seat the hiring team's tools answer
  `insufficient_scope`, the client asks again, and the full screen is drawn.
- **R4 — Governance is proportional.** Governance is personal: issuance is
  the person's own consent; revocation is the person's own settings plus the
  offboarding cascade — employer OAuth tokens are person-bound
  (`user_id NOT NULL` FK CASCADE, the same shape as the candidate tokens), so
  member removal, SCIM deprovisioning, and erasure kill them structurally.
  There is no organization-level governance of agent connections — no
  connection approval workflow, no client allowlist, no admin forced
  revocation: a staff member's AI inherits exactly that staff member's
  permissions, and the administrator has no seat between a person and their
  own AI. Session-issuance controls (the 12h absolute staff session, SSO
  enforcement, TOTP enforcement — ADR-0098) apply to OAuth authorization
  without any additional code, because authorization rides a realm session.
- **R5 — The consent screen names the realm.** The same email can hold
  accounts in both realms, so the consent page states which face is
  connecting: a realm badge plus the organization name and the staff member's
  name (candidate side: the candidate identity). A person in the evaluator seat is
  shown the same card naming the same face, with that seat's own lines: what
  the connection reads and saves, the one group of its permissions, and what
  it cannot work with (`docs/design/decisions.md` D-353).

ADR-0073 and ADR-0098 are revised in place to remove the category error and
the scope-decision-as-design line (per the revision discipline in AGENTS.md —
no superseding ADR). ADR-0170 and ADR-0171 stand unrevised: the employer OAuth
store's resolution path becomes the third literal-realm path ADR-0170
explicitly left room for, and R3's per-server allowlist is exactly the shape
ADR-0171 chose when it rejected realm-in-vocabulary.

## Alternatives considered

- **Keep the employer side on Bearer keys (status quo)** — leaves the shipped
  UI promise ("authorize in the browser") pointing at a paste-a-key mechanism
  its named clients cannot perform, and keeps the weaker governance posture:
  a pre-issued key is organization-minted, shareable, and long-lived, failing
  attribution and offboarding-death where person-bound tokens satisfy both.
  Rejected — the asymmetry was the defect, not a posture.
- **Express the realm in the scope vocabulary** (candidate/employer-prefixed
  scopes) — re-litigates what ADR-0171 already rejected: shared verbs would
  fork into per-face duplicates, and scope alone cannot confine a face while
  mirrors and tools share the vocabulary by contract. The allowlist +
  registration gate carry realm separation with the vocabulary intact. (The
  one narrow exception, which ADR-0171 records, is the messaging domain:
  its two faces already spoke different nouns, so each has a category of its
  own, billed by that face's own tools; realm PREFIXES stay rejected.)
- **One resource and one authorization server for both realms** — a single
  `/mcp` whose metadata advertises both servers (or one server that asks the
  user to choose a face mid-flow) breaks the one-URL-one-connector model,
  forces a realm choice into a protocol flow that has no slot for it, and
  collapses the audience distinction RFC 8707 exists to pin — a token minted
  for one face could be replayed against the other's resource. Two resources
  make the face a property of the URL the user connected, decided before any
  flow begins.
- **Organization approval as an issuance gate** — imports a governance ritual
  into every staff member's first connection while the harm model's three
  controls are already satisfied by person-binding, scope ceilings, and the
  cascade. Rejected: the staff member's AI carries the staff member's own
  permissions, and no administrator setting is placed between a person and
  their own AI.

## Consequences

- The connection experience is symmetric: both faces connect with
  "sign in → consent → connected", and the employer connection copy stops
  promising a mechanism the product does not have.
- The work splits into three parts. R2 defines the `/mcp/org` resource
  with per-realm metadata and audience pinning. R3/R4/R5 cover the
  employer-realm authorization server with derived scopes, self-service
  lifecycle and realm-marked consent. R1 aligns the vocabulary for the
  two lanes across the site, docs and app.
- Bearer keys neither grow nor shrink: lane B — including SCIM and every
  header-capable server-side caller — keeps them permanently, and revoking a
  key stays independent of any OAuth grant.
- A new credential resolution path (the employer OAuth store) joins under
  ADR-0073's "reuse it or earn its own ADR" clause with its realm decided as
  a literal (ADR-0170); no shared resolver grows realm inference.
- Organization-level connection governance is a deliberate absence, not an
  implicit one: a staff member's AI carries that person's permissions and
  nothing an administrator configures separately, so a request for an
  admin-scoped agent is a dispute with this ADR, not a missing feature.

**Revised 2026-10-08 — lane B is the EE module's.** Lane A is
unchanged. Lane B's Bearer keys moved to the EE package (`@matchwire/ee`):
`api_credentials` is retired, `resolveApiCredential` is retired, and the mint
script and the issuing screens went with them; the public side holds only
`bearerKeyExtensionSlot`, so in the community edition lane B
stays declared but answers nothing and both doors accept lane A alone.
