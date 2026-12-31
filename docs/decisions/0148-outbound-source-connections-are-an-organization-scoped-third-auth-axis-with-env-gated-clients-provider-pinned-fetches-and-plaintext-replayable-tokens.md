# 0148 — Outbound source connections are an organization-scoped third auth axis with env-gated clients, provider-pinned fetches, and plaintext replayable tokens

Status: Accepted (2026-08-02)

## Context

The employer import tray (ADR-0101) grows a connector lane: pick files/pages
directly from external sources (Google Drive, Notion) instead of re-uploading
or pasting. That requires the product to HOLD credentials for an external
service — a shape the repo deliberately did not have. The two existing auth
axes fit humans and callers, not this: human identity is the two better-auth
realms (ADR-0098 — the staff realm structurally has no social/OAuth path), and
agent/service callers are inbound bearer `api_credentials` (ADR-0073,
sha256-only storage). An import connection is neither — it is the
ORGANIZATION's standing authorization to read an external corpus, used by
whoever holds the org's import verbs and by the background worker.

## Decision

Outbound source connections are their own axis, organization-scoped:

- **One table, one choke module.** `organization_source_connections` holds one
  row per (organization, provider) — UNIQUE, replaced in place on reconnect —
  written only by `packages/db/src/organization-source-connections.ts`
  (`CHOKE_WRITE_PROTECTION`). The connection is an org asset: it
  does not record which staff member connected it, so a staff member who
  leaves or is removed does not kill the lane. Of the things that happen to
  a person, only their erasure ends a connection (the next item). Token refresh serializes per row with
  `SELECT … FOR UPDATE` (providers permit refresh reuse, so within one grant
  last-write-wins is consistent); a permanently failed refresh sets
  `invalid_at`, and the UI offers reconnection instead of failing silently.
  Reconnecting replaces the row in place while a provider call made on the
  old grant may still be out, and no lock is held across a provider call. So
  the two writes that come back from one — the refreshed access token and the
  invalid mark, whichever of its three verdicts raised it (a refused refresh,
  a shrunk scope, a 401 after the one retry) — name the grant they judged and
  land only while the row still holds it: the refresh token when the row has
  one, the access token when it has none. The comparison is made in process
  over the row read under its lock, never as a statement argument, so a
  failing statement cannot carry a token. A write that finds another grant
  writes nothing; the token the old grant minted is dropped, and the call
  goes on with the token the row holds now, or answers as unconnected when
  the row is gone. The statements that do write a row — the save on connect,
  the refreshed token, the invalid mark — take tokens as arguments, and the
  server's `detail` quotes the whole failing row. So a failure of one leaves
  the choke as its own error, holding the table, the SQLSTATE, the
  constraint and the statement in its `$1` shape, and nothing else: no
  argument, no server message, no `detail`, no `cause`. The rule sits at the
  entrance because the exits cannot be counted — a log line, a rethrown
  message, the queue's `last_error` and the line the queue library prints
  all copy whatever the error says. The person calendar connections
  (ADR-0169) write their rows the same way.
- **An erasure ends the Google Drive connections of the erased person's own
  account.** A Google Drive row holds the account's address in
  `account_label`, and the screen of the erasure promises that the email
  address is deleted and that what remains cannot be linked to the person. So
  the sweep (`deletePerson`, ADR-0092) deletes, in the erasure's transaction,
  every Google Drive row whose address is proved to be the person's. The
  comparison ignores letter case. The verified address of the person's
  candidate sign-in counts for the row of every organization, because the
  sign-in provider or a mail to the mailbox has proved it. What the person
  holds as staff counts only for the row of an organization where they have a
  staff sign-in at the time of the erasure: the verified address of that
  sign-in, and the Google address of a calendar that the person connected
  (ADR-0169). A staff sign-in is vouched for by its own organization alone,
  so what a person holds as staff proves nothing to another organization.
  This limit has a cost. When the connection
  of an organization that the person left before the erasure, or where they
  hold a seat but have no staff sign-in, holds their staff address or their
  calendar's address, that row stays, address and tokens included, and the
  Data tab does not name it. It ends only if the
  same address is also the person's verified candidate address. A row that
  the sweep deletes goes whole, tokens included, because a connection whose
  account nobody can name must not keep reading a person's files. matchwire
  does not ask Google to revoke the grant. `persons.email` proves nothing: a
  person can type any address there and would end a stranger's connection.
  Every other Google Drive row stays, because nothing proves to its
  organization that the address is the person's, and so does every Notion
  row, whose label names a workspace. Afterwards the organization sees Google
  Drive as not connected and can connect again, and the imports that finished
  are kept. The save on connect holds the row of the person who comes back
  from the provider and writes only while that person exists, so a consent
  that finishes after the erasure stores nothing, and an erasure that runs at
  the same time either finishes first or waits and deletes the row that the
  save wrote. The staff Data tab names the connections beforehand through the
  predicate that the sweep deletes with, so the list and the deletion cannot
  disagree (design decision D-486). Only a person without a candidate account
  sees that list, and it names connections only of organizations where the
  person has a staff sign-in.
- **Never through better-auth.** The staff realm keeps zero social paths and
  credential stores are never shared across realms (ADR-0098); linking a staff
  member's personal account would make an org capability die with a person.
- **Plaintext replayable tokens, recorded as a posture.** An outbound OAuth
  token must be replayed verbatim against the provider, so hash-only storage
  (`api_credentials`' inbound answer) is structurally unavailable. The rows
  hold the tokens as they are rather than under a one-off encryption scheme
  invented here. The account rows of the two better-auth realms are no
  precedent: matchwire never calls a sign-in provider again, so those rows
  keep no provider token at all (ADR-0098). A reversible seal with a key derivation now exists for one column
  (the staff invitation token, ADR-0245); moving these tokens onto it is its
  own unit, not this one. UI-bound reads go through a token-free view
  projection so tokens never reach loader data.
- **Provider-pinned fetches.** `@matchwire/connectors` (server-only, plain
  `fetch` + injected seam, no OAuth/SDK dependency) may only construct
  requests against its constant provider hosts, with manual redirects, a
  request timeout, and a response byte cap. The user-input SSRF guard
  (`assertFetchableUrl`) is the wrong tool on this path — nothing here is
  user-supplied, and pinning is stricter: a token can never be sent to a
  derived or redirected host.
- **Env-gated opt-in.** Each provider lights up only when its
  `MW_CONNECTOR_<PROVIDER>_CLIENT_ID/SECRET` pair is set (a separate OAuth
  client from the candidate realm's `MW_OAUTH_*`); unset means the picker lane
  does not render and connect actions refuse — the `isStorageConfigured`
  degrade family. Connections are managed on the personal settings modal's
  connections tab (the org page's admin re-gate retired with the
  page) — connect/disconnect are FULL STAFF acts, because importing is org
  teamwork, and no organization-wide admin management surface exists. The
  data stays an org asset (the tab says so in one line); operations keep the
  nonce state cookie plus a full-staff session requirement on the callback,
  whose registered `/org/connections/:provider/callback` path outlives the
  page.

## Alternatives considered

- **better-auth socialProviders/genericOAuth on the staff realm** — links a
  PERSON's account, not the organization's; breaks ADR-0098's no-social-path
  invariant and shares credential storage across concerns.
- **Hash or encrypt tokens now** — hashing is impossible for replayable
  outbound tokens; encrypting them is a key-management decision of its own,
  and the seal that later took that decision for one column (ADR-0245) is
  scoped there until a unit carries it here. Recording the plaintext posture
  honestly beats implying a protection that isn't there.
- **OAuth client library (arctic) or provider SDKs (googleapis,
  @notionhq/client)** — the repo's HTTP posture is plain `fetch` with an
  injected seam and fake-fetch tests; the flows needed are a handful of
  simple requests, and SDKs would bypass the pinned-host invariant.
- **Store fetched documents in object storage and reuse the file lane** —
  makes storage a hard dependency for self-hosters and double-keys `ref`
  (provider id + storage key); the worker extracts text directly instead.
- **Per-person connections** — importing is org teamwork; a connector lane
  that dies with its connector's departure is a support burden. An
  org-scoped connection stays when a person leaves.

- **Other answers to the account address at an erasure** — keeping the
  address breaks the promise of the erasure screen. Clearing the address and
  keeping the tokens lets the organization go on reading a person's files
  through an account that nobody can name. A masked address still points to
  the person, and the domain alone tells the organization nothing. A work
  address gets no other treatment, because it names the person too. Comparing
  with an address that the person only typed lets a person end a stranger's
  connection. Counting the staff address or the calendar's address for every
  organization takes as proof for all what only one organization vouches
  for. A new column that records proof of the mailbox needs a migration and
  says nothing about the sign-ins that exist. Recording who connected the
  account cannot tell a
  shared mailbox from a person's own account, so it answers neither whose
  address the row holds nor whether to delete it.

## Consequences

- A third credential family exists: readers must keep its rows out of every
  client-bound projection (the choke's view type is the only UI read), and
  the erasure sweep deletes only the Google Drive rows whose address is
  proved to the row's organization to be the erased person's (posture
  `erased_in_sweep`, ADR-0092). Every other row stays an org asset, untouched
  by an erasure or a departure. Among them is the row of an organization that
  the person left before their erasure, or where they hold a seat without a
  staff sign-in, when it holds their staff address or
  their calendar's address and that address is not also their verified
  candidate address: it keeps the address and the tokens.
- Self-hosters enable providers by registering their own OAuth clients and
  setting env pairs; the hosted product ships dark until its clients are
  registered — no fake buttons, no half-lit lanes.
- The plaintext posture is explicit and central: a future encryption unit has
  one table and one choke module to upgrade, a seal to reuse (ADR-0245), and
  this ADR to revise.
- Adding a provider means an enum value, a provider module inside
  `@matchwire/connectors` honoring the pinned-host invariant, and an env pair
  — no new tables or auth machinery.
