# 0096 — External VC verification is deny-by-default through an organization trust registry, verify-and-discard, one platform promotion choke point

Status: Accepted (2026-07-05, revised 2026-07-20)

## Context

matchwire promotes from record-keeper to verifier under this design:
externally issued Verifiable Credentials (SD-JWT VC / VC-JWT — the JOSE
family; eIDAS 2.0 mandates it, and the RDF/JSON-LD proof stack stays out per
the schema and verification designs) can now earn a `verified` / `vc_reference` annotation on the
ADR-0064 capture stream. Three tensions constrain the design: a VC's
`credentialSubject` is PII while capture must stay PII-free; verifying a
credential requires fetching issuer keys and status lists from the open
internet (an SSRF surface inside the product); and the badge logic
renders any resolved `verified` state as Verified regardless of trust level,
so who counts as a trustworthy issuer must be decided before a row exists,
not at display time.

## Decision

- **Deny-by-default via a per-organization issuer trust registry.** Each
  organization
  curates `trusted_issuers` (a mutable preference in the `subscriptions`
  posture, admin-gated writes via the one `getOrgMembership` lookup, never
  capture). A credential is promoted ONLY when its parsed issuer is
  registered — a cryptographically perfect credential from an unregistered
  issuer is refused (`untrusted_issuer`), and promotion never fetches from
  an unregistered origin. (The revocation recheck deliberately still reads
  status for ALREADY-EARNED annotations by their evidence `issuerRef`, even
  after de-registration — de-registration stops new promotions; the recheck
  is what degrades earned state.) The registry gate runs BEFORE any network I/O, so the SSRF policy
  and the trust policy collapse into one rule (plus a URL guard: https-only,
  no private/link-local targets, key fetches pinned to the issuer's origin).
  The registered trust level (`authoritative` / `trusted`) is what the
  promotion stamps onto the annotation; the static method-derived fallback
  applies only outside the registry path.
- **Verify-and-discard.** The raw credential exists in memory for the
  pipeline's duration only. The `evidence_ref` document is the strict
  `vcEvidenceRefSchema` — format, issuer, type, algorithm, a sha256
  `credentialDigest`, the status-list reference, verifier version, claim
  value snapshot — never the credential body. The digest keeps the act
  auditable without retaining PII.
- **One platform promotion choke point.** `verifyExternalCredential` in
  `@matchwire/db` is the ONLY path from credential to annotation, composing
  the existing insertion logic (never a second INSERT path) — pipeline order: person
  and claim resolution → structural parse → registry gate → proof, validity
  window, revocation → exactly one row. Every refusal is typed with zero
  writes. Machine verifications carry the locked nil-UUID sentinel
  `PLATFORM_VERIFIER_SUBJECT_TOKEN`
  as `verifiedByToken` — the platform never invents a person. The engine
  itself (`@matchwire/vc`) is stateless, DB-free, and reaches the network
  only through one injected fetch seam.
- **Fail-closed for promotion, fail-open for earned state.** A credential
  whose Bitstring Status List cannot be read is never promoted
  (`status_unavailable`); but the recurring revocation recheck leaves
  already-earned state untouched when a status list is unreachable — a
  transient outage must not silently expire claims. A flipped bit appends
  one `expired` row (append-only supersession through the existing fold);
  re-verification after a lifted suspension is a fresh promotion call.

## Alternatives considered

- **Record unknown-issuer-but-valid credentials with `unknown` trust level**
  instead of refusing — preserves evidence, but the label logic
  ignores trust level, so an untrusted issuer would render Verified.
  Mislabeling; rejected.
- **Platform-global trust registry** — one curation effort, but forces one
  trust policy on every organization. Rejected; a shared root seed
  can ship later as a per-organization seeding script without schema
  change.
- **Extending `recordVerification` with a platform arm** — fewer exports,
  but caller flags would weaken its org-member refusals. Rejected: separate
  writer, shared insert core.
- **A new "revoked" verification state** — more precise than `expired`, but
  the state vocabulary is locked capture format; the evidence
  document's status reference carries the distinction losslessly.
- **Persisting the credential for re-verification** — auditors could replay,
  but it stores PII in capture (ADR-0064 violation) and creates a GDPR
  erasure obligation inside an append-only table. The digest + re-present
  model wins.

## Consequences

- New verification sources (issuer formats, national qualification QR when Digital Agency
  ships a machine-readable surface, ISO mdoc at Stage3) plug into the
  engine's format seam and inherit the registry gate unchanged; unsupported
  input is a typed `unsupported_format`, never a throw.
- Organizations must curate their registry before any external credential
  verifies — an empty registry means the feature is structurally off
  (deny-by-default has no zero-config mode, by design). The curation surface
  (an organization-admin settings page with its MCP mirror) and the
  presentation surface (the MCP tool through which a person's AI presents a
  credential) ship together, once the product canon names a scene for
  external credentials; until then the two registry choke functions and the
  promotion choke point are the only channel, and nothing in production
  calls them.
- The bearer-reference model (no holder/key binding) is accepted for Stage2:
  an AI presents on the person's behalf; binding enforcement would live in
  the same choke point later without schema change.
- Semantic claim↔credential correspondence (validation, VCDM 2.0 wording)
  deliberately stays with the human/AI verifier — the platform asserts
  cryptographic verification and issuer trust, nothing more.
