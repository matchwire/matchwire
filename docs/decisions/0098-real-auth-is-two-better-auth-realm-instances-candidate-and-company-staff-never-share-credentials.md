# 0098 — Real auth is two better-auth realm instances: candidate and company staff never share credentials

Status: Accepted (2026-07-06)

## Context

The web tier's only human authentication was the deliberately passwordless
dev-grade sign-in: email + display name entered the sole seeded tenant,
and a single signed cookie opened candidate surfaces (profile, applications,
intent) and employer surfaces (candidates and jobs) alike. Anyone in
the tenant could open the hiring panel by typing a URL — the product's manager
blind promise (a boss must never casually see an employee's job-search
intent) had no structural guarantee. The env-driven Basic-auth gate (ADR-0094)
is a deployment door, explicitly not application auth, and the roadmap's "real
auth" placeholder is Stage3 enterprise auth — while the open-core
boundary (the edition boundary) puts basic authentication in the AGPL core. The
reference product in the survey (YouTrust) separates the user and admin
sessions but shares the password itself; matchwire needs the stronger form.

## Decision

Human authentication is **two disjoint realms**, each its own better-auth
instance, mounted side by side in the web app:

- **Candidate realm** — B2C: open email+password sign-up into the shared
  candidate pool, optional magic link, optional OAuth (env-gated). Long rolling
  sessions. Protection hardening is **candidate-chosen, never enforced**:
  TOTP two-factor (authenticator app only — no SMS) and passkeys are
  offered from the candidate's own settings, with recovery codes issued at
  enrollment; no organization exists on this side to mandate them, and the
  staff realm's enforced-by-default posture is deliberately not mirrored
  (B2C hardening is opt-in — ADR-0161). An enabled second factor gates
  EVERY sign-in path — password, OAuth, magic link, MCP OAuth
  authorization — mail ownership never bypasses it; send-side responses
  stay uniform regardless of account state.

  The OAuth surface, in three fixed points:
  - **Canonical provider set**: `google` / `facebook` / `linkedin`
    (better-auth's bundled providers — no custom OIDC wiring; LINE is not
    among them — its email permission is application-gated and never
    reaches real operation, so no LINE Login channel exists). Each
    exists only while its `MW_OAUTH_<PROVIDER>_CLIENT_ID/SECRET` pair is
    set; with
    no pair at all `socialProviders` itself is absent. The value is
    registration-friction reduction plus name/email/picture prefill only —
    neither Facebook nor LinkedIn exposes work/education history APIs, so
    profile import stays a separate concern.
  - **Implicit-linking policy**:
    `accountLinking.trustedProviders = ["google", "linkedin"]` — the two
    whose email claim is reliably verified (Google always; LinkedIn
    supplies OIDC `email_verified`).
    Facebook stays untrusted: it can return unverified addresses (the
    Limited Login path always does) — an untrusted provider links to an
    existing same-email candidate only when the IdP reports
    `email_verified: true`. Every other linking knob stays at
    better-auth defaults; in particular `requireLocalEmailVerified` keeps
    an unverified local user from ever being implicitly linked. On an
    SMTP-less self-host, password users stay unverified forever, so
    same-email OAuth always lands on `account_not_linked` — accepted as
    the safe posture for self-hosting (enabling SMTP lifts it; hosted
    production runs SMTP-configured — `MW_SMTP_URL`/`MW_SMTP_FROM`, wired
    infra-side);
    /signin maps the known
    callback error codes to catalog copy and never renders the raw query
    value. With SMTP on, `sendOnSignIn: true` accompanies
    `requireEmailVerification`: better-auth 1.6.23 refuses an unverified
    password sign-in with 403 but only re-mails the verification link
    under that flag — without it, enabling SMTP would lock out every
    pre-SMTP unverified user with no mail (magic-link sign-in remains the
    second self-recovery path).
  - **Prompt posture**: `google` carries `prompt: "select_account"` so a
    browser's ambient Google session never signs in silently.
    facebook/linkedin have no prompt forwarding path in better-auth
    1.6.23 — account selection is deliberately left to each IdP's own
    session UI rather than hand-built authorization URLs or a fork, which
    would break the Renovate operating condition below.
  - **Origin posture**: the realms derive CSRF trust from the request
    (`requestOriginTrust`), but a provider handshake needs an
    ABSOLUTE `redirect_uri` and better-auth resolves its base URL once at
    init — so OAuth additionally requires `BETTER_AUTH_URL` to be pinned.
    Unpinned, the redirect URI degrades to a bare path and the provider
    refuses the request outright. Deployments get the pin from
    matchwire-infra; `just dev` pins the checkout's own origin as soon as a
    provider pair is set, so the pinless path stays the default only where
    it is actually sufficient. React Router runs its own origin check ahead
    of every UI-route action and compares full origins, scheme included;
    behind Railway's TLS-terminating proxy the app's own server sees
    `http://<host>` while the browser sends `https://<host>`, so the build
    lists the deployment's OWN public hosts in `allowedActionOrigins`
    (`react-router.config.ts` via `action-origin-hosts.ts`), read at build
    time from the pins it already holds: `BETTER_AUTH_URL`,
    `MW_PUBLIC_WEB_URL` and Railway's `RAILWAY_PUBLIC_DOMAIN` (the one pin a
    PR environment holds, since it clones dev's `BETTER_AUTH_URL`). The same
    host-is-the-substance posture, applied to the framework's gate — and
    never a shared platform wildcard, which would trust every tenant of that
    platform. Without a pin the list is empty and the framework keeps strict
    same-origin, which is right for a server reached directly.

  Auth mail is suppression-aware (ADR-0124): `sendAuthMail`
  pre-flights the email suppression ledger and refuses a hard-bounced or
  complaining recipient with a typed `EmailSuppressedError`, and every
  sign-in surface that sends mail — the candidate magic-link and sign-up
  pre-flights, the `refusal` mapping's backstop, the staff invitation mail —
  converts it to the single catalog message `auth:errors.emailSuppressed`: a
  suppressed address is told why no mail arrives (whether it bounced or
  complained is never disclosed), instead of a silent delivery loss
  masquerading as a broken magic link. The SMTP-less posture is untouched —
  no mail, no suppression surface.

- **Company-staff realm** — account issuance is **invitation, JIT
  provisioning through the organization's domain-verified IdP, or
  organization-founder self-serve signup** (the founder path issues the
  account inside the org-creation transaction after mandatory email
  verification — ADR-0120; shipped as `/org/signup` behind the
  `MW_ORG_SELF_SIGNUP` gate). No path signs up into an _existing_ organization —
  founding a new one is the only public entrance; email+password with TOTP
  two-factor
  (organization-enforceable, **enforced by default**. New organizations
  start with `require_staff_two_factor = true`, and an org
  admin can still opt out via the org settings toggle. The default flip
  never backfilled existing rows — the migration is `SET DEFAULT` only,
  because a stored false cannot be distinguished from an admin's
  deliberate opt-out; pre-release there were no production rows to
  migrate, so no grace period or notice machinery exists. A TOTP-less
  staff lands on the `/org/security` self-registration flow — forced
  onboarding, not a lockout) and optional passkeys, plus **organization-IdP
  SSO** — OIDC (Google Workspace / Entra ID) and SAML SP (any IdP by
  metadata paste), both via `@better-auth/sso`, admin-registered per
  organization. **Personal social OAuth stays absent
  by construction** — organization-IdP SSO is a separate,
  organization-controlled surface, not `socialProviders`. Short
  absolute-expiry sessions (12h, never extended by activity —
  harm-grounded in the defaults block below). SSO enforcement (the "IdP
  only" organization policy, EE) mounts on this realm at the
  session-issuance choke — the fifth fixed point below; SCIM (EE)
  provisions on the same realm, composing its writers — the paragraph that
  follows the fixed points.

  The SSO slice's posture, in six fixed points:
  - **JIT is one of the two exceptions to invitation-default issuance**
    (the other is the founder self-serve signup path, ADR-0120): the SSO
    callback hook verifies the IdP response, supplies the
    person/organization anchors itself, and grants `role=member` through
    the membership choke point. For OIDC that verification is
    `email_verified` true, email domain = the provider's registered domain,
    and for Google Workspace the `hd` claim as well; for SAML — which has
    no `email_verified`/`hd` equivalent — it is the signed assertion itself
    plus the exact registered-domain email match, with SP-initiated-only
    correlation enforced app-side ("domain-verified" MEANS this
    IdP-response verification — proof of DNS record ownership remains
    deferred). Anchor-less user creation stays refused on every other path.
  - **Minimal HTTP opening**: only `/sign-in/sso`, the per-provider
    callbacks (`/sso/callback/*`, the SAML ACS `/sso/saml2/sp/acs/*` and
    its alias), and SAML SP metadata serving (`/sso/saml2/sp/metadata`) are
    exposed; the plugin's management endpoints (`/sso/register`, provider
    CRUD) are closed under the realm-wide rule below, and the SAML SLO
    surfaces stay dead (`enableSingleLogout` never set) — IdP
    registration is a server-side, org-admin-only path.
  - **Two-factor**: an SSO-established session satisfies the organization's
    `require_staff_two_factor` gate — MFA is delegated to the IdP's own
    policy. Password/passkey sessions keep the TOTP requirement unchanged.
  - **Organization IdP login is core, protocol-neutral** — OIDC and SAML SP
    alike (the edition boundary puts basic login in the AGPL core, per the
    maintainer ruling on 2026-07-26); what stays EE is enforcement-grade
    governance: SSO-only organization policy, SCIM, fine-grained RBAC.
  - **Enforcement ("IdP only", EE) is a session-issuance
    choke, never a path list**: `databaseHooks.session.create.before` is
    the ONE place a staff session is issued — password, passkey, and
    TOTP/backup-code continuation all converge there, so no endpoint list
    exists to drift. Outside an SSO callback scope it resolves the staff
    user's membership and asks the staff session gate
    (`staffNonSsoSessionGateSlot`, ADR-0037 — the type in the core, the
    implementation and the per-organization policy table
    `org_staff_sso_policies` in the EE journal, default off) the one
    question with the organization alone; the EE implementation reads its
    own policy table fail-closed (a policy it cannot read is a question it
    cannot answer, and the core issues nothing), and a "no" refuses
    member/evaluator issuance with a typed FORBIDDEN whose `code` is the
    module's word verbatim, marked `relayed` (no session row, no cookie;
    the sentence is the web fragment point `org-signin.refusal`'s). Admin
    is exempted by the core BEFORE the slot is consulted (the escape hatch
    is call order, not EE good behavior — no EE code path can lock an
    admin out), and admin alone: a login whose person has no
    `org_memberships` row in the organization is asked about, and refused,
    like a member. Community — slot unregistered — passes everything
    untouched, and a stored policy row is inert there. The policy's card
    and its toggle are the
    authentication tab's EE fragment and intent bundle; enabling requires
    at least one registered IdP, and the last IdP cannot be deleted while
    the policy is on — the first check is the module's entry in that intent
    bundle, the second its before-write hook on the IdP deletion
    (`orgAuthBeforeProviderDeleteSlot`), both answered as the tab's typed
    400 with the module's own sentence, and community has neither.
    Credential management stays available through the product's own
    actions (the wall is issuance), and a policy flip never revokes existing
    sessions (the
    12h absolute cap bounds the window; immediate revocation is SCIM's
    value, realized by SCIM deprovisioning below). One deliberate
    fail-closed edge: an enforced member's IN-SESSION credential rotation
    (password change, TOTP enable/disable) re-issues its session through
    the same choke — the credential write may land, but the rotation is
    refused and the member ends signed out; the reset path stays their
    recovery.
  - **One organization on both sides of a sign-in**: an organization's IdP
    signs in the staff of that organization and nobody else. A staff login
    belongs to one organization and so does a registered IdP. Inside a
    callback the realm compares the two before it writes the account row and
    again before it writes the session row, so a sign-in method that is
    already in the table opens nothing across organizations, and a provider
    that is no longer registered signs in nobody. The comparison is the
    core's: it reads no edition and no organization policy. The entrance
    follows the same rule and sends an address to the IdP of its own
    organization. An address with a login starts at the provider that the
    login's organization registered for the domain, or at the password step
    when that organization registered none. An address without a login
    starts at the oldest provider among the organizations where its person
    holds a seat, and any other address at the oldest provider of the
    domain. One address has one login, so a seat in a second organization
    gives no sign-in there. A first sign-in writes a login only for a person
    who is new to the service or who already holds a seat in the provider's
    organization, with the role of that seat; a person who is in the service
    without a seat there is refused before any row is written and joins by
    invitation. That refusal and the refusal of a login of another
    organization send the person back to one address, where the sign-in page
    tells them to ask an administrator for an invitation.

  **SCIM provisioning (EE)** realizes that
  reserved value on the same realm. The SCIM 2.0 Users face is the EE web
  bundle's `/scim/v2/*` route: a build made without `MW_EE_WEB_MODULE` has
  no such route, so community answers every method with the catch-all's 404.
  It authenticates with Bearer API keys from the EE key store (ADR-0105)
  carrying `scim:write` — a scope the EE module registers as a
  bundle — and never a realm session. Its verbs COMPOSE this realm's
  existing writers instead of adding new ones: IdP-driven create and
  reactivate run `provisionStaffSsoIdentity` (JIT's own membership writer;
  the staff AUTH ACCOUNT still comes only from the next SSO sign-in's JIT —
  SCIM never mints credentials or auth users), and deprovisioning (PATCH
  `active=false` / DELETE) composes `removeOrgMember` (membership and the
  organization's `staff_auth_users` row die, sessions CASCADE) — a
  deprovisioned member's session is gone the moment the IdP call returns,
  because the login row is the one thing a session read trusts. The
  `org_scim_users` mirror is a table of the
  EE journal whose FKs to `organizations` and `persons` both cascade (it is
  the IdP's view of a seat: nothing to keep once either is gone); it stores
  no `active` column — membership existence is the one truth — and
  `guardLastAdmin`'s `LastAdminError` passes through unchanged as the
  `last_admin` refusal: SCIM gets no exception path around this realm's
  invariants.

  **The session and two-factor defaults, harm-first.** The 12h
  absolute session and the TOTP-enforced-by-default posture rest on the
  following grounds — precedent and "enterprise convention" are
  deliberately not among them:

  - **Harm model — what a stolen staff session yields.** Readable: the
    candidate PII already disclosed to that organization — profiles
    across the three lists (per-job match results, talent pool, decision
    queue — ADR-0134) at their disclosure level (`full` includes
    free-text work history), the full candidate–company chats, and
    org-private job briefs. The structural ceilings hold: no pool-wide
    candidate search or enumeration (employer search is retired —
    ADR-0134/0139; list reads go through the paged choke — ADR-0100),
    material originals are unreachable (ADR-0171/0154), protected
    attributes do not yet exist (their Stage-2 home is a `restricted`
    schema requiring `consent_ref`), and other organizations' data stays
    behind the fail-closed org-scoped choke. Writable: messages to
    candidates in the company's name — a first-class phishing and
    PII-harvesting lane against job seekers — plus proposals, interview
    confirmation (which bills the organization), interview evaluation (an
    unjust Fail), and job publishing; an ADMIN session further escalates
    to **persistence** (member invites, `mw_sk_*` API-key minting, SCIM
    keys — converting a 12h session into long-lived credentials), so a
    stolen session does not
    self-decay. Not harmed: manager blindness (ADR-0117) is an
    organization-level structural gate — no staff session, stolen or
    not, reveals a candidate's intent toward their own employer;
    breaking that promise takes DB/infra compromise, outside session
    defaults' remit.
  - **Externality — why TOTP defaults to on.** The risk of a weak staff
    default is borne by candidates (whose job-search intent is
    high-sensitivity PII), while the convenience accrues to staff. The
    default therefore sits on the side of the party who pays the cost,
    and relaxation is an org admin's **explicit opt-out** — an opt-in
    default would let default inertia externalize risk onto candidates.
    The friction is already proportioned: the opt-out knob, SSO
    delegation (an SSO session satisfies the gate — MFA is the IdP's
    policy), and forced onboarding instead of lockout.
  - **12h baseline and cost accounting.** NIST SP 800-63B AAL2 — the
    right classification for a session handling other people's PII at
    organization scale — requires (rev3) reauthentication every 12 hours
    regardless of activity plus a 30-minute idle timeout; rev4 relaxes
    the overall cap to ≤24h SHOULD. matchwire adopts only the periodic
    reauthentication and deliberately does NOT import the 30-minute idle
    logout, where most of the UX damage lives. 12h also keeps a
    working-hours sign-in expiring past the workday — the cut lands next
    morning, not mid-task — where a 24h absolute would drift the expiry
    into working hours day by day. The residual cost is one web-UI
    sign-in per business day: lane A (a staff member's everyday AI —
    ADR-0175) rides the staff MCP OAuth refresh token and never feels
    the 12h cap; TOTP costs one enrollment plus a per-sign-in code, and
    SSO organizations delegate it wholly to the IdP.
  - **Coupling.** The ruling that an "IdP only" policy flip never
    revokes existing sessions rests on the 12h absolute expiry bounding
    the exposure window (immediate revocation being SCIM's value). Any future session lengthening must reopen that ruling; it
    is not freestanding.
  - **Market position, recorded but not load-bearing** (surveyed
    2026-08-15). Greenhouse: 2FA is per-user opt-in behind a Site Admin
    org toggle, SSO sessions default 30 days
    (<https://support.greenhouse.io/hc/en-us/articles/207083546>,
    <https://support.greenhouse.io/hc/en-us/articles/210259723>,
    <https://support.greenhouse.io/hc/en-us/articles/13852839325083>).
    Workable: no native MFA — the official help defers to SSO
    (<https://help.workable.com/hc/en-us/articles/26806767138455>).
    HERP Hire: Sign in with Slack / password, SAML SSO a paid option,
    native TOTP unconfirmed
    (<https://guide.herp.cloud/faq/412c94f7fc5041e39926291e75c94639>).
    HRMOS (attendance line): 2FA is a system-admin opt-in
    (<https://hrmos.co/roumu-journal/two_step_verification/>); the
    recruiting line's native 2FA is unconfirmed in primary sources.
    Lever: native 2FA unconfirmed in primary sources. The field is
    uniformly laxer than matchwire, but that "standard" is partly the
    product of selling security through SSO and upper tiers — a
    different premise from matchwire's basic-protection-in-the-AGPL-core
    posture (the edition boundary). The survey fixes market position only;
    it is used neither to prove the defaults ritual nor to justify
    keeping them.

Each realm is the **MCP OAuth 2.1 authorization server** for its own
resource, and only its own. On the candidate realm the bundled
`mcp` plugin — riding better-auth's oidc-provider foundation, in the
approved plugin set under the same Renovate operating conditions — serves
the PKCE-required authorization-code flow over the candidate login session,
accepting a client in either of two forms — RFC 7591 dynamic client
registration, or a Client ID Metadata Document resolved from an HTTPS
`client_id` URL through one SSRF line (the `cimd` plugin's resolve-once
transport under matchwire's hostname policy) — with app-owned policy on
top: server-forced consent on every authorization, the ADR-0105 candidate
scope allowlist as the vocabulary, and RFC 8707 resource validation when the
canonical MCP resource is configured. Its token, consent and client tables
are `candidate_auth_oauth_*` in `packages/db` like every other better-auth
table, and tokens are always person-bound (`user_id NOT NULL` — the person
FK CASCADE chain covers erasure). The staff realm runs the symmetric
authorization server of its own for lane A, a staff member's everyday AI,
while Bearer API keys remain lane B's mechanism — a company's own systems,
not a person's assistant (ADR-0175). Each server issues only for
its own resource, and the two realms stay distinct authentication
principals.

An authorization request whose `scope` parameter names no scope — `scope=`,
or a value of spaces only — is refused in both realms with `invalid_scope`
on the client's redirect URI, before any consent page. The library reads
such a `scope` as given and checks nothing, so the person would be asked to
allow a list with nothing on it, and allowing it stores a consent and ends
in `invalid_scope` at the token endpoint. This departs from RFC 6749
§3.1 on purpose: it says that a parameter sent without a value MUST be
treated as omitted, and a request without `scope` gets the client's whole
list, so a request whose own words were "nothing" would be offered
everything. RFC 6749 §3.3 lets the server fail such a
request with `invalid_scope`. Each realm's mount lets the library answer
first and refuses only an answer that carries a query the library signed
with the realm's secret, which the library does after it has matched the
redirect URI against the client's registered ones; the refusal takes the
redirect URI and `state` from that signed query and never from the request,
carries the realm's issuer as `iss`, and leaves no consent and no
authorization code behind. Every other answer
of the library stands, its own refusals included. The `error_description`
addresses the client developer. Like the library's own error descriptions,
it uses a fixed ASCII message without a translation catalog.

A client of either form may prove itself at the token endpoint with a signed
assertion (`private_key_jwt`). Both realms accept it because the MCP
authorization specification lets a client with a metadata document use it.
That document is public, so it can hold no shared secret, and a signature is
the way such a client proves who it is. matchwire keeps only the client's
public keys, or the address they are read from. The library records every
assertion it accepts and refuses it a second time. The daily
`oauth:token_purge` deletes that record 7 days after the assertion expired.

Separation is structural, not conventional: separate credential/session/
verification tables (`candidate_auth_*` / `staff_auth_*`), separate cookie
prefixes, separate signing secrets (`MW_AUTH_SECRET_CANDIDATE` /
`MW_AUTH_SECRET_STAFF`), separate mounts (`/api/auth` / `/api/org-auth`).
The same human may hold both accounts; the shared anchor is the `persons`
row (`person_id` on each realm's user table, set server-side). Setting a
password in one realm that verifies against the same person's password in
the other realm is refused — stronger than the surveyed shared-password
model. One realm's sign-out never touches the other's session.

Neither realm keeps what a provider returns at sign-in. Google, Facebook,
LinkedIn or an organization's IdP only proves who signed in, and matchwire
never calls the provider again, so its access, refresh and id tokens would be
credentials that nobody uses. The account hooks of both realms set the token,
expiry and scope columns to null on every create and update; in the staff realm
they do so after the id token has passed the claim check. The hooks return
nulls rather than leave the fields out, because the library merges a hook's
return over its own values. The columns stay in both account tables, because
the library refuses to serve a realm whose tables lack a column it declares.

The auth library owns **identity + credentials + sessions only**. Org roles
(ADR-0091) and disclosure (ADR-0067) stay in the domain layer;
better-auth's organization/admin-style
plugins are not adopted (one role vocabulary, not two) — the SSO plugin's
organization-provisioning arm is likewise unused; membership grants go
through the matchwire choke point. Plugins stay within
the proven set (magic link, two-factor, passkey, `@better-auth/sso`, the
bundled `mcp` plugin behind each realm's MCP OAuth authorization server,
and `@better-auth/cimd`, that plugin's Client ID Metadata Document
discovery — all under the same operating conditions as the core library);
mail-dependent flows exist
only when SMTP is configured, so a self-host with no SMTP still has every
feature over email+password. Sub-domain session splitting stays optional
hosting topology — a single host must suffice for self-hosters.

An endpoint of the library answers over HTTP only while something outside
the server sends to it: the product's own page script (the passkey
ceremonies, the MCP authorization), a link in a mail the product sent, an
identity provider's return, an MCP client speaking the OAuth protocol, or a
request the product's server builds and hands to the endpoint (the MCP
consent, the magic-link send, the SSO sign-in). Sign-in, sign-up, the
session read and sign-out stay reachable too: they take what the product's
forms take, and the repository's own tests and instruments send to them. The
authorization endpoint answers a browser's navigation only: the library also
takes the authorization request as a POST with its parameters in the body,
a form nothing outside the server sends and the forced consent does not
reach, so each realm's mount answers a POST, PUT, PATCH or DELETE there with
405 and `Allow: GET, HEAD`, before the library, a session or the body is read. Every other endpoint is in the realm's `disabledPaths`, in every
configuration, and answers 404 — the account
row, the password, the session list, the second factor, passkey listing,
renaming and deletion, linked accounts, and OAuth client and consent
management among them. The product reaches those as functions
(`auth.api.*`), which the list does not gate, so what a person can do is
what the product's own actions allow. Both lists live in one file
(`apps/web/app/auth/auth-endpoints.server.ts`), the open one with a reason
per endpoint, and a census test builds each realm in every configuration
and requires every endpoint the library serves to be in exactly one of
them: a release that adds or respells an endpoint is red until someone
decides it. The list matches literal pathnames, so an unused parameterized
route cannot be listed and rests on the library's own refusal; a closed row
the library does not serve in this configuration is recorded as such.

Each realm has one `hooks.before`, one middleware shared by every step that
runs ahead of the library, and it returns nothing: a step acts by throwing
or by editing the request's body or query in place. Its steps, in order: a
request with a NUL character anywhere in its body or query is refused with
400 — PostgreSQL stores none in text, and no request the product accepts
carries one;
a passkey registration's `name` is dropped, from the query of the request
that starts it and from the body of the request that completes it — a name
at the start would replace the email address as the name of the account
the device saves, and the product tells one passkey from another by the day
it was registered and stores no name; a sign-up's or a
magic-link sign-in's `name` and `image` are dropped — the account row takes
neither from a request, and the display name a person chooses lives on
their profile; and the cross-realm password check. Dropped, never refused:
a client that sends one of those fields proceeds as before.

Library choice: **better-auth** (MIT, self-host-complete, Drizzle-native,
one codebase for self-host and hosted). The two-instance shape is the
upstream-supported multi-realm pattern. Operating conditions attached to the
adoption, and to every plugin in the set: Renovate
keeps the library and its plugins current and GitHub Security Advisories are
subscribed (its disclosure cadence is high), and major-version migrations
are planned work, not drift.

## Alternatives considered

- **One instance + a role/flag on the user** — credential storage would be
  shared, so cross-realm password reuse cannot be structurally refused, and
  cookies/TTLs/sign-in surfaces would need hand-rolled splitting. Rejected.
- **Keep extending the hand-rolled session module** (two cookies, password
  columns, reset flows, 2FA, rate limiting by hand) — reimplements a
  security-critical surface the ecosystem maintains, and fails the
  disclosure-follow-up operating condition. Rejected.
- **Auth.js / Lucia / Keycloak / Supabase Auth / SaaS IdPs (Clerk, Auth0,
  WorkOS, Stytch) / Zitadel / SuperTokens** — evaluated in the authentication
  survey. Reasons for rejecting them include maintenance mode or retirement (Auth.js, Lucia), out-of-process and
  outside the Drizzle schema (Keycloak), missing pieces (Supabase), not
  self-hostable (SaaS), license/pricing conflicts (Zitadel AGPL posture,
  SuperTokens paid multi-tenancy). Rejected there; not re-litigated here.
- **better-auth organization plugin for the staff side** — duplicates the
  ADR-0091 role vocabulary. Rejected.
- **admin.-subdomain separation as a base requirement** — breaks single-host
  self-hosting; cookie-prefix separation achieves independence on one host.
  Subdomains remain an optional hosted hardening.

## Consequences

- manager blindness gains its structural floor: employer surfaces demand a
  staff-realm session, and a candidate session cannot become one by
  navigation. The staff role checks build on this.
- Two accounts for dual-role humans is deliberate friction (the YouTrust
  precedent normalizes it); the `persons` anchor keeps them one person for
  membership and erasure — `erasePerson` sweeps both realms'
  users/sessions/accounts via the person FK CASCADE chain. Each realm's
  door closes its OWN account, and the person is erased by whichever
  account closes last (ADR-0219).
- better-auth tables live in `packages/db/src/schema.ts` like every other
  table (the erasure coverage gate applies).
- The dev-grade passwordless entrance is gone; local/dev setup gains one
  step (sign-up), self-host gains a bootstrap-admin step for the first staff
  account. SMTP stays optional.
- ADR-0094's Basic-auth gate can graduate: with real auth shipped, the outer
  door's job ends at the start of external operation (that ADR records the
  condition).
- Security posture follows upstream: fast Renovate adoption of better-auth
  (and `@better-auth/sso`) releases is an operating requirement, not a
  nicety.
- With organization-IdP SSO, part of the sign-in trust moves to the
  customer's IdP: JIT quality rests on the callback verification above, and
  the 2FA delegation means an organization's IdP MFA policy — not matchwire
  — is what
  stands behind SSO sessions. Both are deliberate; an operator who wants
  matchwire-side TOTP on top of SSO is asking for the EE enforcement tier
  .
