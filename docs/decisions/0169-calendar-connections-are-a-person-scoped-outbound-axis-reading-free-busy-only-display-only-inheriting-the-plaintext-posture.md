# 0169 — Calendar connections are a person-scoped outbound axis reading free/busy only, display-only, inheriting the plaintext posture

Status: Accepted (2026-08-14). Revised 2026-08-21 — the axis serves
BOTH realms: the staff connect surface, busy read, and settings group ship on
the same person-scoped rows; the candidate-only wording is de-scoped. Every
principle below (free/busy only forever, display-only pull-only, no automatic
writes, the plaintext posture) is unchanged.

## Context

The candidate's availability grid (`/availability`) benefits from seeing the
person's real calendar: without it, people re-type what Google already knows.
The calendar-integration research
had judged direct integration NO-GO while the product had no outbound OAuth
machinery; ADR-0148 has since paid that cost for the org-scoped import axis
(env-gated clients, pinned-host fetches, token freshness, the plaintext
posture), and the research's reopening condition — manual entry proving
insufficient — was met. Its §3 principles remain binding: read only free/busy,
show busy without acting on it, and never write `availability_slots`
automatically.

A calendar connection does not fit the existing outbound axis. ADR-0148
rejected per-person connections BECAUSE importing is organization teamwork —
the connection must survive the connecting member. A calendar is the opposite:
a personal asset of the candidate, meaningless to an organization, and a
person may legitimately hold several (personal login + work calendar).

## Decision

- **A second outbound-connection axis, person-scoped.**
  `person_calendar_connections` holds one row per
  (person, provider, external account id) — several accounts per person —
  written only by the choke module `packages/db/src/person-calendar-connections.ts`
  (`CHOKE_WRITE_PROTECTION`). `person_id` CASCADEs: connections die with their
  person (`erased_cascade`), the deliberate inverse of ADR-0148's org-owned
  row, because here the person owns the asset. The stable external
  account id (Google's `sub`) is the multi-account UNIQUE axis; the account
  email is display-only (provider emails can change).
- **Both realms connect to the one person axis** (revised 2026-08-21). The table carries no realm or organization column on purpose:
  a calendar belongs to the person, not to the seat they hold. Each realm
  ships its own gated connect surface over the same helper tier — candidate
  routes under `/settings/connections/google-calendar/{start,callback}`,
  staff routes under `/org/settings/connections/google-calendar/{start,callback}`
  (`requireFullStaff`; evaluators hold no calendar surface) — varying only in
  the callback path and the realm's own one-shot state cookie
  (`mw_calendar_state` / `mw_org_calendar_state`, so two concurrent flows in
  one browser never trip each other). ONE OAuth client serves both: the
  staff callback is a second registered redirect URI, not a new env pair.
  Deliberate consequence of the person axis: a person who is both a
  candidate and a staff member sees the same connections in both realms'
  settings and calendar overlays — connecting once serves the person
  everywhere, which is what owning the asset means.
- **Inherited from ADR-0148, unchanged:** env-gated dark per provider
  (`MW_CONNECTOR_GOOGLE_CALENDAR_CLIENT_ID/SECRET` — its own OAuth client,
  separate from both the Drive connector's and the candidate realm's sign-in
  client; unset means no lane renders and connect actions refuse),
  pinned-host fetches in `@matchwire/connectors`, plaintext replayable tokens
  recorded as a posture with token-free view projections for every UI-bound
  read, `SELECT … FOR UPDATE` refresh serialization, and `invalid_at` +
  reconnect instead of silent breakage.
- **Free/busy only, forever.** The OAuth scope requests
  `calendar.freebusy` as the ONLY calendar-data scope — an events read scope
  must never be added to this axis. `openid email` ride along solely to
  identify WHICH account connected (`sub`/`email` off the id_token); they read
  no calendar data, so "we only read whether you are busy" stays literally
  true. Consequence, recorded deliberately: Google's free/busy excludes
  declined events (they count as free) and includes tentative/unanswered ones
  indistinguishably — telling them apart would require reading events, so the
  product does not.
- **Display-only, pull-only, nothing persisted.** Busy intervals are fetched
  on demand for the visible window (each connection queries its own account's
  primary calendar only), merged across the person's connections, drawn as
  inert bands, and discarded. No webhook/watch machinery (a public HTTPS
  receiver plus channel-renewal operations for a display concern), no busy
  rows in the database, no exclusion or conflict logic, and structurally no
  write path from busy data into `availability_slots`. A connection that did
  not answer the window, and an expired one, are never answered as a calendar
  with no events: the read says so beside the union, the calendar tells the
  person in its connection status seat, and the page never fails over them.
- **Not an authentication concern.** The calendar token is a third-party API
  authorization grant, never an identity credential: it stays out of
  better-auth (ADR-0098), and connecting works identically for a person who
  signs in with email + passkey. The connect flow always offers Google's
  account chooser (`prompt=select_account`, with `consent` so reconnects keep
  yielding refresh tokens), so the connected calendar account is independent
  of any Google account used for sign-in.
- **Workspace refusal is surfaced honestly.** A Workspace whose administrator
  restricts third-party apps refuses the connect on Google's side; the product
  explains that the employer's administrator must allow it, and self-hosted
  deployments have their IT allow that deployment's own client (documented in
  the self-hosting guide).

## Alternatives considered

- **Extend `ImportConnectorProvider` / the `importConnectors` registry** —
  rejected: the import enum is wired to `organization_source_connections`'
  CHECK and the search/pick module contract; calendars have no search and a
  different owner. Only the env map's key space widens
  (`ConnectorProvider = ImportConnectorProvider | CalendarConnectorProvider`).
- **better-auth `socialProviders` for the grant** — rejected: same reasoning
  as ADR-0148 (authorization grants never mix with identity), plus the
  explicit requirement that sign-in method and calendar account stay
  independent.
- **One row per (person, provider)** — rejected: multiple accounts are a
  stated requirement; replacing the row would silently drop the other
  calendar.
- **Email as the uniqueness axis** — rejected: provider emails are mutable;
  `sub` is the stable identifier. Email is a display column.
- **userinfo endpoint for identity** — rejected: the id_token payload from
  the direct TLS token exchange carries `sub`/`email` with zero extra
  requests and zero new pinned hosts (signature verification is unnecessary
  in the direct-communication case, OIDC Core §3.1.3.7).
- **Webhook (`events.watch`) freshness** — rejected per the research: it
  requires a public HTTPS receiver and expiry-renewal operations, for a
  surface that only needs freshness at the moment it is looked at.
- **Caching busy intervals in the database** — rejected: persistence adds an
  erasure surface and staleness management for data that is cheap to re-pull
  per view.

## Consequences

- A fourth credential family exists (person-scoped outbound grants); its
  token rows must stay out of every client-bound projection — the choke's
  view type is the only UI read — and erasure is structural via the CASCADE
  classification.
- The availability grid can show busy bands and the settings modal gains a
  calendar group, both dark until the env pair is set; the hosted product
  ships dark until its OAuth client is registered and reviewed.
- The plaintext token posture gains a second table; a future envelope
  encryption unit upgrades both axes and revises ADR-0148 and this ADR
  together.
- Adding a calendar provider later means a new enum value, a provider module
  honoring the pinned-host invariant, and an env pair — no new tables.
