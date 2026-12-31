# 0106 — Outbound webhooks deliver thin signed events at-least-once, with server-minted show-once endpoint secrets

Status: Accepted (2026-07-11, revised 2026-07-20, 2026-08-22 and 2026-08-23)

## Context

ADR-0068 made every notification a PII-free `notification_deliveries` capture
row behind the ONE choke point `publishNotification`, with channels as an
additive abstraction — but the only channel was pull-based `in_app`. Agents
(the product's primary callers, ADR-0073) could detect change only by
fetching everything again and comparing the results. An audit rated
this a high priority. In the commercial edition, organizations can
register HTTPS endpoints to receive signed events about their jobs.
Pushing to arbitrary URLs raises four one-way-door questions this ADR locks:
what the payload carries, how it is authenticated, what the delivery
guarantee is, and how the signing secret is stored.

## Decision

- **Thin payloads only — ids and refs, never content.** A delivery POST
  carries `{schemaVersion, deliveryId, kind, subject: {kind, ref},
recipientToken, jobId, occurredAt}` — structurally the
  `notification_deliveries` row, which has no body column BY DESIGN
  (ADR-0068 render-at-read); `jobId` (payload 1.1.0, ADR-0187) is the
  endpoint's own job, so a receiver serving several jobs routes on it. The
  consumer re-fetches detail through its authenticated MCP/REST credential,
  so the disclosure gate (ADR-0067) cannot be bypassed by a webhook: even a
  hostile endpoint receives nothing the read faces would not disclose, and
  erasure/consent-withdrawal retro-apply because content is never copied out.
  (The Stripe-style snapshot payload was rejected for exactly these reasons.)
- **Stripe-shaped HMAC signing with a RETRIEVABLE `mw_whsec_*` secret.**
  Every delivery carries `Matchwire-Signature: t=<unix>,v1=<hex(HMAC-SHA256
(secret, "<t>.<body>"))>` (`signWebhookPayload`, pure). Consumers verify by
  recomputing the MAC constant-time and rejecting timestamps outside a
  5-minute replay window (the Stripe/Slack best practice among the six
  surveyed providers). The secret is server-generated at the choke point
  (never client-supplied), stored as retrievable plaintext, and surfaced
  show-once (create/rotate responses only, with a rotate verb). Plaintext is
  deliberate: HMAC needs the plaintext on every send, so `api_credentials`'
  sha256-only posture is inapplicable; an at-rest AES-GCM layer would add a
  single env key whose loss bricks every endpoint for self-host operators,
  while defending only against an attacker with full DB read but no env
  access — and the secret grants NO inbound authority (a leak enables forging
  events AT the subscriber, not reading matchwire). At-rest encryption
  remains a future additive hardening. Defense stays show-once +
  rotate.
- **At-least-once, unordered, bounded retries.** Delivery is DB-queued
  (Graphile Worker) — never synchronous in `publishNotification`'s caller
  (waiting is DB state, the ADR-0080/0082 philosophy). 2xx = success;
  5xx/429/408/network error retry on the built-in exponential backoff up to
  10 attempts (the Ashby/SmartRecruiters band), and so does a 3xx, which is
  never followed; any other 4xx fails fast
  (permanent). Consumers must treat deliveries as at-least-once and
  unordered; the `(endpoint_id, notification_delivery_id)` UNIQUE row is the
  idempotency anchor. Ten consecutive permanent failures auto-disable the
  endpoint (a `webhook_endpoint_disabled` in_app alert to its creator);
  re-activation is an explicit human/agent update.
- **SSRF containment at every URL write AND at send time.**
  `assertFetchableUrl` (`@matchwire/vc`: https-only, no private/loopback/
  link-local address, no private-use or dotless hostname, no embedded
  credentials) guards how the URL is written at endpoint registration, every
  URL update, and the worker's send path. The send itself goes through
  `guardedFetch` (`@matchwire/vc`): it resolves the name once, just before
  the POST, puts every address the name resolved to through the same rules,
  and connects to a checked address itself, the name serving only as the TLS
  server name and `Host`. One refused address refuses the attempt before any
  connection, as a PERMANENT failure like a refused written form, so it
  feeds the breaker. Registration and update resolve nothing, because an
  answer read then is stale by the time of the send. A redirect is never
  followed. A process that sends https through an environment proxy
  delivers nothing: the proxy would choose the address, so the send fails as
  a network error would. The rule binds both axes — the job axis's
  deliveries, sent by the commercial edition's module, follow it the same
  way.
- **Staff manage job endpoints through MCP or in job settings.** An endpoint belongs to
  one job and is identified by its URL within it (ADR-0187 — no name). The
  five `*_webhook_endpoint*` tools (scope `notification`; `jobId` required
  at registration) are the machine surface — no REST CRUD. The human face is
  the job settings tab (`?panel=webhook`): the org-level
  `/org/webhooks` page (which had grown past this ADR's original "no web UI"
  line) retired to a 301 stub, because webhooks belong to the work
  they announce. To change an endpoint, the caller needs the
  `notification:write` scope or a full staff session on the settings tab.
  The caller must be able to see the job (ADR-0149). The URL guard
  limits the destination and thin payloads limit the data sent.
  Delivery discipline, signing, and SSRF posture above are
  untouched by the move.

- **Person-axis receiving endpoints WILL exist, in a separate vessel
  (adjudicated 2026-08-22).** The maintainer ruled the candidate's
  own AI gets its own push face. Four constraints apply. Store endpoints in a
  separate `person_webhook_endpoints` table (working name) — `person_id` FK
  ON DELETE CASCADE, classified `erased_cascade`, mirroring
  `push_subscriptions`, never columns on `webhook_endpoints` (whose
  `pseudonymous_survivor` classification, NOT NULL org/job FKs and
  `(job_id, url)` UNIQUE cannot carry a person row); writes are the
  person's own — the person's AI registers, updates and removes endpoints
  under the act-as-the-person OAuth tier and the connection settings.
  The shared `assertFetchableUrl` guard checks the URL at three points
  (register, update, send), with an ownership-verification handshake
  rejected — the URL guard and the tier already bound the misdirection
  surface a handshake would probe, and a handshake would add nothing to the
  send-time check of what the name resolves to — revisit only on a real
  misdirected-URL incident; and
  delivery discipline (thin payloads, HMAC
  signing, at-least-once, backoff/breaker, show-once secrets) is inherited
  from this ADR verbatim, with the person payload carrying no `jobId`.
  An endpoint records the OAuth client that registered it
  (`registered_client_id`, a plain value with no foreign key, `NULL` when no
  client was recorded). When the person revokes that connection in Settings,
  the revocation deletes the client's endpoints for that person in its own
  transaction, with their attempt rows. The reason: the endpoint is a
  standing read channel that the app set up under a consent the person has
  now withdrawn. A connection that ends another way (its tokens lapse, the
  client revokes its own token) leaves the endpoints in place, because the
  person did not act against the app. The match is on the client's
  identifier, not on its name: a client that registers itself again gets a
  new identifier, and revoking the new connection does not delete what the
  old one registered.

  When an app registers an endpoint, the server holds a shared lock on
  the token that authorized the request. It checks that the token still
  belongs to this person and client and remains live after the wait.
  A new grant to that client cannot authorize the earlier request.
  Revocation marks the tokens first, then deletes the endpoints in a
  separate statement in the same transaction. If registration gets the
  lock first, the delete sees its newly committed endpoint. If revocation
  goes first, registration sees the revoked token and refuses the request.

  The person's Settings list every endpoint the person has, whichever app registered it
  and also when no connection is left, each with a delete hand that calls
  the choke point the delete tool calls.

## Alternatives considered

- **sha256-only secret storage (the `api_credentials` posture)** — cannot
  sign: verification-only hashing is useless for HMAC generation.
- **AES-GCM at-rest encryption with an env key** — adds a key-loss failure
  mode for self-hosters against a narrow attacker model (DB-read-without-env);
  rejected for Stage1, additive later.
- **Snapshot payloads (Stripe-style full objects)** — bypasses the disclosure
  gate, exports PII, and breaks erasure; contradicts the no-body delivery row.
- **Synchronous delivery inside the channel's `deliver`** — couples caller
  latency to third-party servers and ties retries to process lifetime.
- **Append-only `webhook_deliveries`** — the attempt log is operational
  state, not exposure; the capture fact is the referenced
  `notification_deliveries` row.
- **A generic eventing/queue platform (SNS/EventBridge/Svix)** — the
  self-host single-artifact thesis keeps execution on Postgres (ADR-0016/
  0034); a hosted dispatcher can hide behind the channel seam later.

## Consequences

- Agents get push-based change detection: register an endpoint, receive
  signed thin events, re-fetch through scoped credentials. The consumer
  contract (verification steps, replay window, retry/cutoff, unordered
  at-least-once, thin-payload re-fetch pattern, auto-disable) is documented
  in the docs site and is additive-stable.
- The primary key of the `notification_dedupe` ledger includes the channel
  (ADR-0068). One event with a dedupe key can therefore have both an `in_app`
  row and a `webhook` row for the same recipient. Publishing that event again
  adds no second row on either channel. A single webhook row can still lead
  to multiple send attempts.
- The plaintext-secret posture means a full-DB compromise exposes signing
  secrets; the blast radius is event forgery at subscribers (not matchwire
  data access). Operators wanting more rotate secrets and may layer at-rest
  encryption when the additive hardening merges.
- Which events an endpoint can receive is the job's: the channel selects per
  job × kind, an event that belongs to no job never fans out, and the
  subscribable kinds are the derived job-scoped set (ADR-0187).
- Anything with an inbox can subscribe; ordering-sensitive consumers must
  reorder by `occurredAt`/`deliveryId` themselves — the platform will not
  grow ordering guarantees (locked here).
- The `email`/`push` channels inherit this ADR's delivery discipline
  verbatim: thin queue payloads (ids only, render-at-send), at-least-once
  with a per-delivery attempt-row idempotency anchor, exponential backoff
  capped at 10 attempts, and dead-destination cleanup (push subscriptions
  disable immediately on a protocol-definitive 410/404 — the counter-based
  breaker stays webhook-specific because HTTP endpoints fail ambiguously
  while Web Push expiry is definitive).

**Revised 2026-10-08 — the job axis moved to the EE module.** The
contract this ADR shaped — thin signed events, at-least-once with bounded
retries and the auto-disable breaker, show-once `mw_whsec_*` secrets — is
unchanged, but `webhook_endpoints`, `webhook_deliveries`, the `webhook`
channel, the `notifications:deliver_webhook` task, the six MCP tools and the
job settings panel moved to `packages/ee`; the public side holds the
`notificationChannelBundleSlot` the channel registers on, the
`jobSettingsPanelSeat` the panel takes, and the transport both axes share
(`packages/db/src/webhook-transport.ts`). The person-axis mirror stays the
community's.

**Revised 2026-12-24 — revoking a connection deletes the endpoints it
registered.** The paragraph on person-axis endpoints was silent on
revocation, and an endpoint kept receiving after the person revoked the app
that registered it. An endpoint now records its registering client, and the
person's revocation of that connection deletes it. An endpoint registered
before this revision has no recorded client and survives a revocation. The
person's Settings now list every endpoint with a delete hand, so the person
can see and remove those too.
