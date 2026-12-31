# 0201 — Legal documents are env URL plus opaque version pairs, unconfigured means no consent step, and acceptances are append-only human-UI-only records

Status: Accepted (2026-08-29)

## Context

Question 3-6 in the Q&A on the 2022 amendment to Japan's Employment Security Act rejects implied consent by posting alone. It calls for an explicit field before collection and a record that can be checked later. One image serves managed and self-hosted installations (ADR-0036/0047). Each operator supplies its own terms and privacy policy on its own site. The app sees a revision through a changed identifier.

## Decision

- Configure each of `terms` and `privacy` with `MW_LEGAL_<KIND>_URL` and `MW_LEGAL_<KIND>_VERSION`. A document exists only with a parseable HTTP or HTTPS URL and a nonempty identifier. An incomplete pair disables just that document (as with connectors in ADR-0148). With neither configured, the self-hosted default, the app neither displays nor enforces nor records acceptance. Pages that open without a session link to each configured document so a visitor can read it before entering anything. Following a link records nothing.
- Compare opaque versions for equality only. They imply no date or order. Changing the identifier makes prior acceptance stale.
- Only `recordLegalAcceptance`, registered under ADR-0101, appends to `legal_acceptances`. Store one row per document with the exact URL and version presented. Apply ADR-0064's append-only trigger, exclude PII and give `person_token` no foreign key so erasure breaks the link. Each renewed acceptance adds a row even for a repeated version. The pure fold `latestAcceptedVersions` derives current state.
- No record means no acceptance. No candidate entry writes a row on creation, including password, social, email link and first SSO via IdP JIT or SCIM. The same first-session check catches them all.
- Only the person can accept on `/legal-notice` or, for staff, `/org/legal-notice`. Acceptance and account deletion are the two exceptions to agent access through MCP. The governance checks prohibit both the tool name and importing `recordLegalAcceptance` from MCP.
- On the first protected GET, `requireCandidateSession` and `requireStaffSession` stop anyone without a row, including older accounts, at the notice before shell access, first MCP connection at `/oauth/consent` or staff setup at `/org/onboarding`. Creation holds only email and credentials. Collection of work history, education and preferences begins at `/profile`, after explicit acceptance, preserving the sequence in question 3-6.
- Neither registration form has a checkbox. The app retired request scope `runWithLegalConsentEvidence`, signed cookie `legalConsentCookieHeader`, intent row `registerLegalConsentIntent`, hook `resolveLegalConsentEvidence`, code `LEGAL_CONSENT_REQUIRED_CODE` and refusal routing through `carryLegalConsentRefusal` and `legalConsentLandingRedirect`.
- Under D-089 in `docs/design/decisions.md`, candidates can skip `/security-setup` after first acceptance. It appears only with SMS configured and two-step authentication still disabled. It carries the validated `returnTo` to the profile or deep link. Under D-165, staff who accept invitations or register organizations themselves accept before the destination routes them to initial password change and second-factor enrollment. Organization policy governs staff authentication, so staff have no optional screen.

## Alternatives considered

- Sharing `consent_records` would mix acceptance of operator documents with mutable disclosure state per organization under ADR-0067. Their event meanings differ and both folds would break. As with `material_consent_records`, use a separate stream. The name avoids overloading consent.
- Managing copies in the database or UI would require updating both the operator site and app on every revision.
- A mutable user flag loses when and which version, preventing later verification.
- JIT and SCIM creation cannot insert a form into the SSO callback. Refusing creation breaks tenant onboarding. Missing rows instead trigger the post-login notice.
- The original candidate registration checkbox contradicted the approved sign-in design. It split registration from SSO and older accounts, required three evidence transports and routed refusals through login. On 2026-09-17 the maintainer placed terms in onboarding immediately after creation. One session check preserves prior consent because collection follows the notice.

## Consequences

Four environment values enable both documents for managed deployments. Operators publish the revision and change VERSION. Renewal routing and enforcement are separate decisions. Both realms share configuration, table, writer and notice behavior. Rows survive erasure without a link back to the person (ADR-0064/0067).

Both realms write `entrance = revision_consent` for every first acceptance (ADR-0202). Preserve historical `email`, `social`, `magic_link`, `invite` and `org_signup` rows and the existing CHECK vocabulary. New registrations no longer write those values.
