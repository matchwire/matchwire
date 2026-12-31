# 0124 — Provider bounce/complaint handling is an env-gated inbound webhook feeding a hash-only email suppression ledger

Status: Accepted (2026-07-26, revised 2026-07-27)

## Context

We enabled outbound mail (Resend over SMTP, `mail.matchwire.ai`), but
nothing listened for the provider's verdicts: hard bounces and spam
complaints. Continuing to send to dead or complaining addresses degrades
sender reputation and can end in provider-side sending suspension — a
platform-wide outage of every auth and notification mail. Constraints:

- The repo had NO inbound webhook surface (ADR-0106's webhooks are
  outbound-only). Resend signs webhooks Svix-style
  (`svix-id`/`svix-timestamp`/`svix-signature`, `whsec_` base64 secret).
- The Resend dashboard is managed by hand, not by tofu: webhook registration
  and production secret escrow are maintainer/infra work that must not block
  shipping the code path.
- Every table must carry an erasure classification (ADR-0092), and
  suppression must keep working AFTER the person is erased — the address is
  dead regardless of who owned it.
- Mail leaves through exactly two paths: auth mail (`sendAuthMail`,
  ADR-0098) and the notification email channel
  (`email-channel.ts` → `deliver-email` worker, ADR-0106).

## Decision

**One env-gated inbound receiver, canonically in apps/backend.** The ONE
inbound webhook surface is `POST /webhooks/resend` on the backend
(`api.matchwire.ai`), an Express route mounted with its own raw-body parser,
the only reader of its body, and outside the rate limiter (the signature
is the authentication: one constant-time HMAC, no DB lookup, and Svix
retries would amplify a limiter's false 429s). The pure pieces — env gate,
Svix-compatible verifier, event classifier — live in `@matchwire/db`
beside the suppression-ledger choke; the receiver owns the side effects.
Gated by `MW_RESEND_WEBHOOK_SECRET`: unset (the self-host default) the
route answers 404 — the surface does not exist until a maintainer wires
the secret (the `MW_ORG_SELF_SIGNUP` gate pattern, ADR-0120). Signature
verification is hand-rolled Svix-compatible HMAC
(`HMAC-SHA256("{id}.{timestamp}.{rawBody}")`, constant-time compare,
±5-minute replay window) — the `webhook-signature.ts` precedent, no new
dependency for ~40 lines. Invalid signatures answer 401 and write nothing;
recognized definitive events answer 200 after recording; everything else is
acked with 200 so an at-least-once sender never retries forever.

_Revision (2026-07-27)._ The receiver first shipped as an apps/web
resource route (`/api/webhooks/resend`), and we later consolidated onto
it — an execution-convenience call: web owned the SMTP env and the send
paths, and had the POST-only + env-gated-404 precedent. The design review
right after reversed the placement: a webhook URL has no protocol or
mail-deliverability meaning (SPF/DKIM/unsubscribe are unaffected; the URL
is a private contract with Resend), so placement is pure implementation
economics — and the backend is where ADR-0077's split (humans use
forms/web, machines use REST/api) puts a machine-called surface. Moving it
also retires the content-type-gate exemption the web route had carved out.
The cutover reverses the previous migration (share the pure functions,
dark-ship the backend route, switch the dashboard URL in place, then
retire the web route) so reception never goes dark.

**A hash-only suppression ledger.** `email_suppressions` stores ONE row per
(address-hash, reason) where the hash is SHA-256 hex of the trimmed,
lowercased address — the raw email is NEVER stored. Reasons are only the
definitive verdicts: `hard_bounce` (permanent bounce) and `complaint`.
Writes and reads go through the single choke module
`packages/db/src/email-suppression.ts` (`recordEmailSuppression` upserts on
the unique anchor so redelivery never grows the ledger; `isEmailSuppressed`
shares the writer's normalization) — registered in
`CHOKE_WRITE_PROTECTION` (ADR-0101).

**Erasure posture: `pseudonymous_survivor`.** Sender-reputation protection
must outlive the person, and may honestly do so because no address survives
— only its hash. `email_hash` is declared in `personColumns` even though
the detector regex would not catch it (ADR-0092 honesty rule).

**Both send paths consult the ledger.** The notification channel's
`participates` answers false for a suppressed recipient (no dead delivery
row is written), and the `deliver-email` worker re-checks at send time
(permanent skip — the erased-recipient pattern). `sendAuthMail` refuses
with a typed `EmailSuppressedError` that the sign-in surfaces convert to
one catalog message (`auth:errors.emailSuppressed`, ADR-0098) — never a
silent drop, never a raw 500, and never a detail (bounce vs complaint) that
would leak more than the existing sign-in error surface.

**Soft bounces do not suppress.** Transient bounces, `delivery_delayed`,
and generic failures are logged and acked only: notification retries stay
with Graphile's exponential backoff and the transient/permanent outcome
band (ADR-0106); auth mail has no retry machinery (the user re-requests).

**Un-suppression is a maintainer DB operation.** There is no UI: delete the
row(s) for the address hash (`DELETE FROM email_suppressions WHERE
email_hash = encode(sha256(lower(trim('<address>'))::bytea), 'hex')`).
Deliberate friction — a suppressed address should stay suppressed unless a
human decided the provider verdict no longer holds.

**Activation is manual.** Registering the webhook in the Resend dashboard
(`email.bounced`, `email.complained`, `email.delivery_delayed`,
`email.failed`) and escrowing the signing secret into the production env is
maintainer/infra work tracked in its own infra issue; until then the
receiver is a 404 and the ledger simply stays empty.

## Alternatives considered

- **Svix SDK for verification** — scheme-tracking for free, but a catalog
  dependency (strict catalog, supply-chain surface) for one small pure
  function the repo already has a tested precedent for. The multi-signature
  header (`v1,a v1,b`) is accepted, so a future scheme rotation can run
  both signatures side by side.
- **Store the raw address** — no honest erasure posture exists for it:
  `erased_in_sweep` would anonymize the row at erasure and destroy the
  suppression; a raw-email `pseudonymous_survivor` contradicts the posture.
  Hash-only loses admin-screen readability (a non-goal) and keeps the block
  alive after erasure.
- **Rely on Resend's own suppression list** — provider-locked (self-host
  thesis), does not block at the SMTP submission boundary, and cannot feed
  the sign-in UX, which needs a local answer to "can we mail this address?".
- **Poll the Resend API instead of a webhook** — needs an API key escrow
  and a standing job, spends the free-tier quota, and
  arrives late; the webhook is push, signed, and free.
- **Receiver in apps/web (React Router resource route)** — the original
  placement (retracted by the 2026-07-27 revision): web owns the SMTP env
  and the send paths, but the receiver never needed them — it composes the
  shared pure functions and writes the `@matchwire/db` ledger choke, both
  equally reachable from the backend. Keeping it in web required a
  content-type-gate exemption (an exception carved into web's request
  hygiene) and put a machine-called surface on the human origin, against
  ADR-0077's split.

## Consequences

- Dead addresses stop consuming sends the moment the provider reports them;
  reputation damage is bounded to one bounce per address instead of many.
- A suppressed candidate is TOLD at sign-in why no mail arrives, with a
  path forward (another address, social sign-in, support) — silent delivery
  loss no longer masquerades as a broken magic link.
- The ledger answers only "suppressed or not" — no address listing, no
  join back to a person after erasure. Support flows must hash an address
  to look it up (that is the point).
- Until the maintainer wires the Resend dashboard + secret, behavior is
  unchanged (receiver 404, empty ledger) — the code ships ahead of the
  infra work without a dark launch flag.
- A future provider migration reuses the ledger unchanged (`source` column)
  and only swaps the receiver's verification scheme.
