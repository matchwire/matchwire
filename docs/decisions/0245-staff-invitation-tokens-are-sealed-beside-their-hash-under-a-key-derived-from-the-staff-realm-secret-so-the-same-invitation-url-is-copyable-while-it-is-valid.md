# 0245 — Staff invitation tokens are sealed beside their hash under a key derived from the staff realm secret, so the same invitation URL is copyable while it is valid

Status: Accepted (2026-09-28)

## Context

A staff invitation (ADR-0098) is delivered as a URL that carries a random
token. The invitation mail goes out only when SMTP is configured, so
in a self-hosted deployment without a mailer — and in the e2e lanes — the
admin's own hand is the only way the URL reaches the invitee. The token was
stored as its sha256 alone (the `api_credentials` posture), which made the
URL a show-once artifact: the members page printed it on a card right after
creation, and "re-send" had to mint a NEW token because the original could
not be produced again. The employer-side review ruled that the URL
must not be shown on the page at all, that completion is one toast, and — in
the maintainer's words — that the same URL must be copyable from the pending
row's menu for as long as the invitation is valid. Re-issuing on every copy
was explicitly refused: a copy must not kill the URL that a mail already
delivered, and "re-send" and "copy" stay two different verbs.

That ruling needs the token to be recoverable after creation, which the
hash-only posture cannot give. The repository had no reversible encryption
in place to reuse: the outbound connector tokens (ADR-0148) are stored in
plaintext and recorded as a posture, with envelope encryption named as
future work.

## Decision

- **The invitation token is stored twice: hashed and sealed.** `token_hash`
  stays the sha256 the acceptance lookup matches and stays unique.
  `token_sealed` holds the same token sealed with AES-256-GCM (a fresh
  random IV per seal, the tag alongside), in the form
  `v1.<iv>.<ciphertext>.<tag>` (base64url). A `v2` beside `v1` is how the
  format would ever change. The seal lives in `@matchwire/db`, which reads
  no environment: `createPurposeSealer(root, purpose)` is the primitive,
  `createStaffInvitationSealer` is its invitation use, and the web tier
  hands that sealer to the write and read chokes.
- **The key is derived, not deployed.** The seal key is HKDF-SHA256 over the
  staff realm's existing secret (`MW_AUTH_SECRET_STAFF`) with a purpose
  label as `info`, so no new secret is introduced and any second purpose
  derived from the same root gets an independent key. Three reasons:
  a new secret would have to be provisioned in every environment before the
  feature worked; the invitation is the staff realm's entrance and this
  secret already signs staff sessions, so an attacker holding it can already
  forge any staff session and the seal adds no new class of exposure; and
  the rotation consequence is already defined — rotating that secret signs
  every staff member out, and now also leaves pending seals unreadable.
- **The URL is copyable only while the invitation is valid, and only at the
  moment of copying.** The row read (`readStaffInvitationUrlToken`) answers
  for a pending, unexpired row of the caller's organization and nothing else;
  expired, accepted, cross-organization and unknown ids are one refusal.
  A row whose seal is NULL (written before the column existed, or without a
  sealer) or does not open (a rotated root) is a second refusal whose one
  answer is re-sending, which writes a fresh seal. The list carries a
  `copyable` flag (seal present and in date) so the menu item appears only
  where it can work. Acceptance clears the seal — a consumed row keeps no
  secret. The URL never rides in loader data; the web tier asks for it on
  the copy itself and returns it in that one response.
- **A second use shares the root, never the key.** A value the web tier
  must hand to the browser and read back — where the plaintext must not ride
  a request body — takes the same seal under its OWN purpose label, and
  stores nothing: the staff TOTP-registration carrier
  (`sealStaffTwoFactorSetup`, label `matchwire/staff-two-factor-setup/v1`)
  seals the registration material a page was drawn from so a rejected code
  can redraw the same registration. Such a carrier binds what it seals to
  its subject inside the plaintext (there: the account, the stored
  registration row and an expiry), because nothing in a table bounds it.
- **The stored-secret posture change is scoped to this one column.** `api_credentials`,
  the self-serve signup tokens (`org_signup_requests`), the phone codes and
  every webhook endpoint secret keep their hash-only or show-once postures.
  The outbound connector tokens (ADR-0148) stay plaintext; moving them into
  this seal is its own unit, now that a seal with a key story exists.

## Alternatives considered

- **Re-issue on every copy** (the auditor's recommendation) — refused by the
  maintainer: a copy would invalidate the URL a mail had already delivered,
  and "copy" would collapse into "re-send".
- **A dedicated seal secret** (a new environment variable) — rotation would
  be independent of the auth secret, but the feature would not work anywhere
  until the maintainer had provisioned the secret in every environment, and
  a degrade that hides the copy item where the key is missing would fire in
  the hosted production first. The derivation keeps the root swappable:
  choosing a dedicated root later changes the sealer's input, not its shape.
- **Plaintext storage** (the ADR-0148 posture) — a database leak alone would
  expose URLs that create staff accounts for seven days; the maintainer asked
  for storage that must be decrypted.
- **Carrying every pending row's URL in loader data** — no round trip and no
  clipboard timing, but every page load would put every pending token into
  the HTML/JSON, against the ruling that the URL leaves the screen.
- **Binding the seal to the row id as additional authenticated data** — stops
  moving a ciphertext to another row, but an attacker who can write the
  database can rewrite the hash too, so the bound adds no protection.

## Consequences

- One reversible-encryption primitive exists in the repository, keyed per
  purpose from the staff realm's root: one table column (the invitation
  token) and one storage-less carrier (the TOTP registration) use it. A
  future repo-wide envelope-encryption unit has a precedent to generalize,
  and ADR-0148 points here.
- Exposure: a database leak alone yields hashes and ciphertexts, no URL.
  A leak of the database AND the staff auth secret yields the URLs of
  pending, unexpired invitations — an attacker who already holds that secret
  can forge staff sessions outright, so this is not a new class. The
  registration carrier is held by the browser, not the database: within its
  lifetime, whoever holds it AND a live session of its account can be shown
  once more what the registration page had shown, and nothing else.
- Rotating `MW_AUTH_SECRET_STAFF` now also makes pending invitations
  un-copyable until re-sent; the product says so in one sentence at the copy.
  A registration carrier minted under the old root no longer opens either,
  which only sends a rejected code back to the password step.
- Rows written before the column, or by a caller that hands no sealer, offer
  no copy until they are re-sent; no backfill is possible or attempted.
- The change merges in two layers that are each true alone: the database
  column, seal, choke changes and this record first (the web tier hands no
  sealer yet, so nothing changes for the user), then the web tier that
  seals, copies and retires the on-page URL.
