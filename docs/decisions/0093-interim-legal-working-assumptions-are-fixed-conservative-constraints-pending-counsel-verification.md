# 0093 — Conservative legal assumptions constrain product design until written guidance supports a change

Status: Accepted (2026-07-04, revised July 20, 26, 27 and 28 and August 13 and 17, 2026). No paid review remained open on August 17. Deferred questions reopen when their stated trigger occurs.

## Context

The team needed to design candidate search, offers and hiring decisions before individual legal questions were settled. It chose conservative constraints that downstream specifications can apply directly. Several original surfaces have since retired under ADR-0134 and ADR-0135. The constraints still apply to their successors.

These are design assumptions, not legal advice or a blanket counsel opinion. Published sources informed the assumptions below. Two administrative inquiries clarified specific cases.

- On August 13 the Tokyo Labour Bureau distinguished a platform's judgment from decisions by each party's own agent. The oral guidance tightened assumption 8 immediately. Relaxation requires written confirmation.
- On August 17 the Financial Services Agency FinTech Support Desk treated employer packs for confirmed interview slots as limited to business transactions. On that basis the team kept the mixed paid and free pool and twelve-month expiry without assuming notification, balance reporting or deposit obligations for that use.

Paid review reopens only when the answer could change actual or planned behavior, published primary sources and agency guidance leave genuine uncertainty, and the relevant feature or operating model exists or is planned. EU expansion and introducing platform judgments are examples of triggers.

## Decision

Eight working assumptions, each with the binding product constraint it
imposes and the reasons for it:

1. **Controller allocation.** Working assumption: in Stage1 self-host the
   hosting company is the sole controller — matchwire, as an OSS provider
   that never touches the data, is not a controller at all; in SaaS
   (Stage3) matchwire becomes an APPI controller / GDPR joint controller,
   and we design for that now. Binding constraint: the already-built
   controller provisions — the disclosure gate + append-only consent
   stream (ADR-0067) and the attributed audit trail of every write an
   agent performs — are mandatory seams in every new person-data surface;
   never add a reader or writer that bypasses them. Grounding: the EDPB Guidelines 07/2020 "Headhunters" example
   (matchwire's SaaS shape matches it almost exactly).

2. **employment placement vs recruitment information provision (placement licensing).** Working
   assumption: Stage1 single-organization hiring is not employment placement (no license
   required); cross-organization ACTIVE placement — mediating terms between the
   parties, participating in agreement — plausibly is. Binding constraint:
   **cross-organization active mediation stays structurally flag-off until
   Stage3+ obtains the employment placement license (or clears prior consultation with
   the competent labor bureau)**; the live surfaces — job postings,
   matching, the employer's proposal, mutual and the chat — stay within
   "information provision + candidate-initiated expressions of intent":
   matchwire mediates no terms and effects no match itself. (Contact starts
   with the candidate — the employer-side search and active-send surfaces
   are retired outright, ADR-0134/0135 — which sits strictly inside this
   constraint; the constraint itself stays binding as the ceiling.)
   Grounding: (Employment Security Act row: intermediation ⇒ likely licensing; information provision ⇒
   notification) and the MHLW recruitment information provision/employment placement classification.

3. **Sensitive data (special care-required personal information).** Working assumption: building no
   collection path for sensitive categories remains the right posture —
   the `restricted` Postgres schema + `consent_ref` convention (ADR-0064)
   stays as-is. Binding constraint: **no search facet, filter, or ranking
   feature over protected attributes or their near proxies (age, etc.)**;
   every candidate-facing search surface, the surviving facet predicates
   (pool rules, fit count — the employer-side candidate search surface
   itself is retired, ADR-0134), and every downstream ranking surface must
   not expose them. Where the employer registers a job's structured
   conditions the same posture is enforced at save time by a
   deterministic, conservative prohibited-criteria lexicon with no runtime
   bypass (ADR-0146). Grounding: AI Act row (recruitment =
   high-risk + profiling, OSS exemption lost) and GDPR (Art. 9
   special categories).

4. **No candidate-side charging.** Working assumption: charging job
   seekers is prohibited where employment placement applies, and the classification
   question (assumption 2) was unresolved at design time. Binding
   constraint: **candidates are never charged — permanent**, so the
   product stays safe under either classification outcome; SaaS
   monetization is employer-side only. Grounding: fixing the conservative reading as permanent product
   policy means no pricing unit ever reopens it.

5. **Cross-border.** Working assumption: cross-border transfer obligations
   trigger on the disclosure DESTINATION country, not the host location,
   and Stage1 completes within a single country. Binding constraint:
   **build no disclosure path to a third-country organization in Stage1**; SCC
   and the rest of the Chapter V machinery are Stage3 work. Grounding:
   (EDPB Guidelines 05/2021: transfer is triggered by the
   disclosure destination; Stage1 single-country keeps it minimal).

6. **Consent and authorization by the candidate's AI.** Working
   assumption: an AI agent is not a legal person and consents to nothing
   of its own — what it does, it does as the person's means, so consent
   given through it is the person's consent. Binding constraint: **the
   grant and the withdrawal of consent are the person's acts, and the
   person's own MCP-connected AI performs both with the same meaning under
   the OAuth tier the person authorized; the only human-UI-only acts are
   accepting the terms of service and account deletion** (the disclosure
   gate and the consent surfaces stay exactly as built; the AI never
   reaches past the tier and the connection settings). Grounding:
   (GDPR Recital 18: the agent is a means, not a legal person
   — the person's authorization at the OAuth grant is the human act, and
   the "my AI consented" narrative neither adds to nor erases the human's
   role).

7. **Competitor market-statistics exchange (competition law).** Working
   assumption: anonymized market aggregates over participating employer
   organizations — floored (≥5 contributing organizations, ≥20 data points,
   single-organization contribution ≤25% of a distribution), lagged (data
   older than 3 months only), and order-statistic-only (medians/quartiles,
   never sums or averages) — do not constitute the problematic exchange of
   competitively sensitive compensation information between competitors;
   organization-identifiable statistics would. Binding constraint:
   **organization-identifiable competitive statistics (compensation,
   behavior) are never disclosed between organizations** — market statistics
   ship only as aggregates meeting ALL of the floors above, and a series
   below any floor is fully suppressed (no partial figure). The disclosure
   form, its floors, and the no-opt-out rationale are ADR-0130; the
   floors are deliberately conservative, so the counsel-corrected direction
   is relaxation, never a walk-back. Grounding: the risk of exchanging information between competitors
   (added with this assumption — information exchange under competition law in the hiring
   market).

8. **matchwire's LLM issues no counterpart-effective judgment
   (private-condition matching).** Working assumption: a platform-managed
   AI determining fit and thereby producing or licensing an act toward the
   counterparty IS employment placement territory. The Labour Bureau's oral answer (recorded
   on 2026-08-13) draws the line at the JUDGING SUBJECT — the
   service's own AI deciding ⇒ employment placement; each party's own AI ⇒ within the
   recruitment information provision notification. Tightening applies on the oral answer
   immediately; only relaxation waits for written confirmation
   (System to Remove Gray Zone Areas is the vehicle if a platform-judged lane is ever
   wanted). Binding constraint: **matchwire's LLM never decides who sees
   whom, who matches, whether terms fit, or the order of a list; it
   produces only summaries and drafts the person reads alone — never sent
   to the counterparty, never used for matching, ordering, disclosure,
   application, decline, or reply.** A person's free-text condition is
   compiled once, at save time, into a structured rule (a value it cannot
   pin is refused as unusable for automatic processing); that compilation
   is not a judgment, and exclusion by the resulting rule is matching —
   the same mechanical processing as any registered condition. The
   non-disclosure clauses are binding: the private condition, its
   existence, and the exclusion rationale are never disclosed to the
   counterparty (a job excluded by a private condition shows
   “Cannot propose” with no reason); rationale logs are visible to the data
   subject only; **matchwire builds no terms-exchange mechanism of its
   own** — the parties and their own AIs exchange terms freely in the
   chat, and matchwire reads, judges and inserts nothing there; and a
   free-text condition never instantiates a protected-attribute screen
   (assumption 3). Grounding: the oral guidance (2026-08-13).
   History: the one lane that crossed this line — the original
   condition-`fit` waiver enabling autonomous scout replies — shipped
   2026-07-28 and retired 2026-08-10 with the reply delegation itself
   (a product decision).

## Alternatives considered

- **Keep the work blocked and wait for counsel** — serializes eight
  issues behind an external verification whose direction primary sources already established; counsel verifies, it does not
  design. Rejected.
- **Restate the legal posture per downstream spec with no ADR** — six
  specs would each paraphrase the reasoning, drift independently, and
  leave no single authoritative point when counsel reports back. Rejected.
- **Take the permissive readings** (ship cross-organization mediation behind a
  default-on flag, allow age facets, defer the charging question) —
  cheapest path to features, but a counsel correction would force rework
  or a user-visible walk-back; the conservative side only defers features
  Stage1 does not need. Rejected.
- **A second ADR after counsel review** — splits one legal posture across two
  records; the verified posture belongs in this document. Rejected.

## Consequences

- This document remains canonical after verification — the 2026-08-17 close
  of the counsel-review standing changed no premise, and relaxing any
  premise still takes written confirmation (System to Remove Gray Zone Areas or a
  counsel opinion) reflected here first. Because every assumption was fixed
  on the conservative side, the expected direction of a correction is
  relaxation (enabling something we withheld), not rework of shipped
  behavior. (The eighth assumption is the recorded exception: its
  2026-07-28 form sat on the permissive side, and the 2026-08-13 revision
  tightened it on the labor bureau's oral guidance.)
- The constraints are grep-able commitments: a future PR that enables
  cross-organization mediation, adds a protected-attribute facet, charges a
  candidate, gives matchwire's LLM any counterpart-effective judgment, or
  discloses to a third-country organization must first reflect the
  counsel-backed posture in this ADR — flipping a flag is not enough.
