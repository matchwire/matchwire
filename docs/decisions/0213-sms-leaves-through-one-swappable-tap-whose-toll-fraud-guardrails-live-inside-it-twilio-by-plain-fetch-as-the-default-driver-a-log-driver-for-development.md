# 0213 — SMS leaves through one swappable tap whose toll-fraud guardrails live inside it — Twilio by plain fetch as the default driver, a log driver for development

Status: Accepted (2026-09-01)

## Context

Three product capabilities need to send an SMS to a person: phone-number
verification, an SMS second factor, and same-day interview reminders. Email
delivery grew without a shared transport seam — the SMTP call ended up
duplicated across delivery, auth and billing surfaces — and SMS gets the
chance to start as ONE seam instead of repeating that shape.

SMS also carries a risk email does not: every accepted send bills money, and
SMS pumping (artificially inflated traffic to premium routes) is an industry
standard fraud against exactly the "send a code to any number you type in"
endpoints these capabilities create. A self-hostable product additionally
cannot assume a provider account exists: no-SMS deployments must run
untouched, and development must not need real credentials.

## Decision

- **One tap.** `@matchwire/sms` exposes a single send function taking an
  E.164 destination, a body, a purpose (`verification | two_factor |
reminder`) and a `personId`, returning a structured outcome. Message
  wording belongs to the consuming feature; the tap only delivers.
- **The tap also deletes what a send left at the provider.** A second
  function, `deleteSmsRecord`, takes the provider's message id and deletes
  that one message's record, with the configuration and the credential that
  send. The worker calls it for each message of an erased person (ADR-0092).
  It returns when the record is gone, an already missing one included, and
  throws on everything else, so the queue tries again; a deployment whose
  provider is unset or `log` throws too, because the record still stands at
  the provider that sent the message. What it throws carries the HTTP status
  and the provider's error code, never the message id or the provider's
  words. A driver is written with both halves: the choice of driver is a
  `switch` that fails the type check when a provider has no branch.
- **Guardrails live INSIDE the tap**, in front of whichever driver is
  selected, so a driver swap can never shed them:
  - a destination-country allowlist (ISO 3166-1 alpha-2, default `JP`,
    resolved against a static ISO → E.164 calling-code table; an unknown
    code fails loudly rather than silently allowing or denying);
  - a per-person daily attempt cap (default 10, `0` = deliberate stop-all),
    counted on ATTEMPTS because failed sends still bill — charged BEFORE the
    driver runs, so a ledger failure can only refuse a send, never turn an
    accepted message into a caller-side retry (a double send) — in a
    Postgres ledger keyed `(budget day, person)` on the same 07:00 JST day
    boundary as the LLM spend ledger (ADR-0199) — fail-closed, atomic
    upsert increments (ADR-0101 choke), holding no numbers and no bodies.
    Provider-side console protections (geo permissions, spend alerts/limits)
    are the third layer, recorded as deployment guidance in the env examples.
- **Swappable drivers behind an env contract.** `MW_SMS_PROVIDER` selects
  `twilio` or `log`. Unset means the capability is quietly absent
  (`isSmsConfigured()` = false, sends refuse without throwing — the
  storage/cache/connectors posture); a named-but-broken configuration fails
  loudly. The `log` driver prints the full send to the log and succeeds —
  development and tests never touch a real provider.
- **Twilio as the default real driver, by plain fetch.** One resource, the
  Messages API, with two calls — create a message, delete its record — Basic
  auth, form-encoded body, Zod-validated response — no SDK
  (the supply-chain-minimal stance, ADR-0059/ADR-0148). Twilio wins on
  self-host precedent: bring-your-own-credentials Twilio is the default in
  the major self-hostable products, so operator documentation cost is
  lowest, and its geo permissions default closed.
- **A send's outcome bands per ADR-0106.** Transient trouble (network, timeout, 429,
  408, 5xx) THROWS so the caller's retry machinery owns the schedule; any
  other 4xx returns a structured permanent failure; refusals return reasons.
  Permanent failures also pass through an injected `onSendFailure` seam —
  the tracker binding stays with the caller, the package imports none.
- **The database depends on the tap, not the reverse.** `@matchwire/sms`
  defines the `SmsSpendStore` seam and stays database-free;
  `@matchwire/db` implements it over `sms_spend_ledger`.

## Alternatives considered

- **AWS End User Messaging** — cheapest Japan-bound unit price observed at
  decision time, sender-ID sends with no fixed fee, and country rules are
  enforceable as API-managed configuration. Lost on self-hoster friction:
  production sending requires a sandbox-exit request per account, a first-run
  hurdle bring-your-own-Twilio does not have. Recorded as the strongest
  second driver candidate.
- **Plivo** — pumping protection enabled by default at no charge, but its
  adoption footprint is a fraction of Twilio's; too thin a precedent for the
  default driver of a self-hostable product.
- **Vonage** — Japan-bound pricing not publicly reproducible at decision
  time; a selection that cannot be re-derived from public information was
  excluded.
- **Domestic direct-connection providers (KDDI Message Cast etc.)** — better
  Japan deliverability than international routes, but contracts assume a
  Japanese corporate counterparty, so a self-hoster abroad cannot bring
  their own credentials. Unfit as the default; the swappable driver seam
  exists so one can be added when reminder volume justifies it.
- **Managed verify APIs (Twilio Verify etc.)** — bundle code generation,
  attempt limits and fraud protection, but are OTP-only: reminders cannot
  leave through them, so the "one tap for all three capabilities" premise
  fails. Code lifecycle management is owned by the verification feature
  instead.
- **Provider SDK** — two calls on one resource do not justify a dependency tree with
  standing to run code at send time; plain fetch with Zod response
  validation keeps the supply chain at zero added packages.
- **Redis rate limiter for the daily cap** — the existing rate-limit
  machinery fails OPEN, which is correct for API throttling and wrong for a
  billing guardrail; the LLM daily-budget ledger's fail-closed Postgres
  shape is the precedent copied instead.

## Consequences

- Consumers call one function to send and inherit every guardrail; a new
  provider is a driver file plus registry/classification edits, not a
  product change.
- The credential must be allowed to delete messages as well as to send them.
  Twilio's Standard key is, by its documentation; a Restricted key narrowed
  to sending is not, and every deletion then fails until the key is widened.
- Self-hosts without SMS run untouched; development sees every "sent"
  message in the log with zero external accounts.
- No phone number is stored anywhere in this layer — the ledger holds
  `(day, person, count)` only. Send content leaves the system exclusively at
  the provider (classified in the non-DB PII store ledger as
  `erased_by_queued_job`).
- Twilio's messaging-level pumping protection does not cover raw Messages
  API sends, so the in-app allowlist + cap and the provider-console settings
  are the whole defence — the env examples state the console half.
- Japan-bound sends CAN use alphanumeric senders over international routes
  with no pre-registration (re-measured against Twilio's JP guidelines
  2026-09-02, correcting this record); the rented number stands instead on
  the maintainer's ruling (2026-09-02) and on what a number buys — a real,
  reply-able sender — so it remains the one fixed-cost exception; the code
  stays neutral (the sender is an env value).
- The cap check is read-then-act: concurrent sends for one person can
  overshoot the cap by up to the concurrency — a bounded soft bound,
  accepted over reservation locking.
- A 2xx whose body fails validation throws (transient): the rare provider
  anomaly is retried — and charged again — rather than silently accepted
  without a provider message id.
