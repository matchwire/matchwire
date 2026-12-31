# 0161 — Candidate auth is one experience portfolio: mode-neutral method vocabulary, explicit new-account landing, shared send-completion grammar, and optional never-enforced SMS 2FA and passkeys

Status: Accepted (2026-08-08; second-factor method revised to SMS 2026-09-02; onboarding-tail skippable offer added 2026-09-02)

## Context

Candidate authentication accreted mechanism by mechanism — email+password,
env-gated OAuth, SMTP-gated magic link, MCP OAuth — with the server-side
posture precisely adjudicated (realm separation ADR-0098, no-enumeration and
the single creation choke ADR-0127) but no designed experience over it. The
representative symptoms: the magic-link form spoke login-only while
the mechanism serves both modes and silently creates an account on first
verify — a typo'd address became an invisible empty-account accident; the
send-completion state was one fixed sentence with no addressee, no recovery
guidance, and no non-JS visibility; and a candidate had no way to harden
their own account while the staff realm had enforced TOTP plus passkeys.
Job-search data is among the most sensitive personal data an employed person
holds, so the blank was out of proportion with the product's posture.

A survey of career-B2C entrances (LinkedIn, Indeed, Wantedly) and
high-completion passwordless products (Notion, Slack, Medium, Figma),
reduced to principles rather than transcribed, informed the choices below.

## Decision

The candidate authentication experience is governed as ONE portfolio, not
per-mechanism copy. Its rulings:

- **Mode-neutral method vocabulary at the entrance; the mail names the
  act.** A method that serves both sign-in and first registration (OAuth,
  magic link) never carries a single-mode name where the person chooses
  it. Magic link appears on both arms of the two-arm entrance as a
  "continue with an email link" method, its note says honestly that a
  first-time address gets a new account (no password needed), and the
  `/welcome` landing keeps the same neutral telling. The mail that method
  sends is a different surface: its reader has already passed the
  entrance, and "continue" carries no meaning in an inbox, so the
  magic-link mail's subject and body name the act —
  "log in with your email link", opening the link logs the person in —
  while the body keeps saying that a first-time address gets a new account
  when the link is opened. The two-arm structure itself (receipt and alternative entry) is reaffirmed, not replaced by a unified single
  face.
- **First-time creation lands explicitly.** A sign-in-shaped method that
  creates an account says so at the landing: the new-user callback lands on
  a surface that states a new account was created for the echoed address and
  offers an exit (sign out / delete) for "this wasn't me" — turning the
  typo accident into a noticeable one. Verification failures land back on
  the entrance with known error codes mapped to catalog copy (including the
  invalid/consumed-token case); raw codes are never rendered. Legal
  consent is not an entrance concern: the registration form carries no
  consent box, creation never refuses for want of one, and the person
  meets the consent face at the first gated GET of the new session
  (ADR-0201) — the `/welcome` receipt stays outside that gate and
  its "continue" is where the gate first stands.
- **Send-completion grammar, shared by every mail-sending surface.** After
  any auth mail submission: echo the exact address the person typed, offer
  resend (within the plugin's rate limit), guide non-delivery (spam folder,
  check the address), and collapse the form via PRG so success is visible
  without JavaScript. The rendering derives ONLY from what the person
  typed — never from account existence.
- **Optional SMS 2FA and passkeys on the candidate realm — never
  enforced.** Two-factor (SMS to the account's verified number; the
  authenticator app is the employer realm's method — D-017) and
  passkeys are candidate-chosen, offered from the settings security
  surface with recovery codes issued one time at activation; sign-in gains
  the SMS challenge stage (destination masked to its last 4 digits),
  backup-code fallback, and a passkey button. None of it is
  SMTP-dependent; the SMS leg degrades honestly with the tap
  (`isSmsConfigured()` false hides enrollment and steers an enabled
  account's challenge to backup codes — never a lockout). The staff
  realm's enforced-by-default posture is deliberately NOT mirrored — B2C
  hardening is opt-in (the asymmetry the surveyed market itself
  practices). No 2FA solicitation at the entrance or inside registration
  itself: provision lives in the settings security surface, plus ONE
  skippable sheet at the tail of candidate onboarding (between the
  conditions step and the ready step) — an offer on equal footing with its
  skip, not a nudge, rendered from the same enrollment contract as
  settings (rulings D-019/D-020). Requirement and
  enforcement stay rejected.
- **Email ownership never bypasses an enabled second factor.** A
  magic-link verification for a 2FA-enabled account still requires the
  challenge stage (proof of mailbox access must not defeat the protection
  the person enabled against mailbox compromise). Send-side behavior stays
  uniform regardless.
- **Long rolling candidate sessions stay, compensated.** The candidate
  realm keeps its long rolling session (ADR-0098): re-sign-in is a rare
  exception event for candidates, and shortening sessions is friction, not
  protection. The compensating controls are the optional hardening above
  plus other-session revocation on password change.
- **No-enumeration is the cross-cutting invariant.** No ruling here
  introduces an account-existence branch in any send-time response, copy,
  or shape; existence becomes visible only to someone who proved mailbox
  ownership by opening the link. ADR-0127's three self-serve registration
  paths and single creation choke are unchanged; that choke enforces the
  subaddress ban and the person anchor only, never consent (ADR-0201).

## Alternatives considered

- **Unified single-face entrance (Indeed/Wantedly shape)** — the market's
  convergence point, but email-first identify needs an existence oracle
  (conflicts with the no-enumeration posture) unless passwords are removed
  entirely, and the SMTP-optional self-host floor keeps email+password as
  the base method; it would also erase the register arm's receipt line,
  the deliberate optimization for the converted first-time visitor.
  Rejected; two arms stand.
- **Login-only magic link (`disableSignUp`)** — the send still goes to
  unregistered addresses (no existence check by design), so first-timers
  would receive a mail that fails when opened; it also kills the shipped
  passwordless first-registration path and would force an ADR-0127
  revision. Rejected. No mail fails when opened on account of consent any
  more: creation asks for none, so the first-time open lands on `/welcome`
  and the consent face stands at the next gated GET (ADR-0201).
- **A consent box on the login arm too** — a required box adds a step to
  every existing user's social one-click and magic-link send; an optional
  box is missed by the very first-timer it exists for. Rejected,
  and since then the register arm's boxes and the refused landing that
  moved between the arms have retired with the creation-time consent:
  `legalConsentLandingRedirect` and `carryLegalConsentRefusal` no longer
  exist.
- **Per-arm distinct naming for one mechanism** — two names for one
  behavior contradicts the mode-neutral OAuth vocabulary and keeps the
  login-arm lie. Rejected; absorbed into the mode-neutral ruling. The
  mail's log-in vocabulary is not this rejected class (two names on the
  entrance's two arms): it is one name on one surface downstream of the
  entrance.
- **Replacing the link with an emailed OTP code** — the industry's answer
  to the cross-device weakness, but a mechanism swap beyond this
  portfolio's scope; the explicit new-account landing plus address echo
  mitigates the main confusion class. Revisit as its own decision if
  link-caused strandings persist in practice.
- **SMS second factor** — originally rejected here: it stood up new
  telephony infrastructure and collected one more piece of sensitive data,
  and authenticator-app-only matched the staff implementation. Both
  premises later dissolved — ADR-0213 stood up the one SMS tap
  and the account phone number ships with its own verification lane
  — and the design review ruled the opposite for the B2C
  persona: an authenticator app is unfamiliar to individual candidates in
  this market, and offering two methods side by side is itself confusing
  (D-017). Adopted 2026-09-02 as the candidate method; TOTP
  stays employer-side only — the candidate surface never discloses
  enrollment material, and the cutover kills the candidate realm's TOTP
  endpoints outright.
- **Authenticator-app (TOTP) second factor for candidates** — the original
  ruling above, withdrawn with the SMS adoption: the QR/manual-secret
  enrollment surface asks a B2C persona to install and understand a
  dedicated app for an opt-in feature, and the method vocabulary would
  fork from the number the account already verifies for contact. Rejected
  (employer realm keeps it).
- **2FA nudges at registration or sensitive-data entry** — no surveyed
  B2C product solicits at registration, and an entry-time nudge reads as
  surveillance to the employed-candidate persona. Rejected in favor of a
  permanent settings surface whose discoverability is walk-tested. The
  onboarding-tail sheet is not this rejected class: it
  sits after the account and profile already exist, skips on equal
  footing, never re-solicits, and disappears entirely on unconfigured
  deployments — registration-time and entry-time nudges stay rejected.
- **Enforcing candidate 2FA / shortening candidate sessions** — both
  invert the realm's reader asymmetry and trade growth-side friction for
  protection the person did not choose. Rejected.

## Consequences

- The magic-link story and behavior finally match: what the UI promises is
  what the verify does, and the accidental-account class of incidents
  becomes self-evident and self-recoverable at the landing.
- Every auth mail surface (magic link, and the reset/verification surfaces
  as they are reworked) converges on one send-completion component instead
  of divergent fixed sentences; non-JS users see success.
- Candidates who carry high-sensitivity data get real, self-chosen
  hardening; support cost of "I can't receive the SMS" is bounded by the
  backup codes issued once at activation.
- The second-factor gating of every sign-in path (password, OAuth, magic
  link, MCP OAuth) must be proven by tests in whatever method ships —
  today the SMS challenge; if the auth library cannot gate a
  path natively, the fallback ruling is a required challenge continuation
  at that path's verify — never a send-side difference.
- Session length stays a candidate-friendly default; anyone needing
  stricter guarantees opts into 2FA/passkeys rather than the platform
  imposing staff-style expiry on everyone.
- Which URL each realm's home and landings live at — candidate at the root,
  company staff under `/org` — is ADR-0240; this ADR decides how the
  candidate entrance behaves, not where it lives.
