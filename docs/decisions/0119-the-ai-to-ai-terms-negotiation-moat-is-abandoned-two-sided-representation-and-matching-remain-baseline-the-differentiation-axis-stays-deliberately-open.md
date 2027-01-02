# 0119 — The AI-to-AI terms-negotiation moat is abandoned; two-sided representation and matching remain baseline; the differentiation axis stays deliberately open

Status: Accepted (2026-07-24, revised 2026-07-28 ruling — the
negotiation engine is canceled and the differentiation declaration is
withdrawn)

## Context

The founding framing sold "a candidate's AI and a company's AI connect
directly" as the core differentiation. The strategy audit and its
re-verification (sources retrieved 2026-07-24) show the outer half of
that framing being commoditized: Standout gives talent and companies agents
that represent them, assess the other side, and make intros; Jack & Jill runs
a candidate-side and a company-side agent that each converse with humans;
Talentpluto automates company-side sourcing around a candidate's professional
representation; LinkedIn Hiring Assistant covers company-side
sourcing/screening; OpenAI's Jobs Platform covers AI matching plus
certifications; Mercor's valuation confirms capital adjacent to the space.
"Representation + matching + intros" is crowded.

The original ruling (Gate 1, 2026-07-24) answered this by declaring
Negotiation · Reaching agreement — AI↔AI negotiation of terms toward agreement — the differentiation axis, while forbidding front-loading. A
subsequent maintainer ruling (2026-07-28) canceled the
engine outright, which this revision records.

## Decision

- **The AI-to-AI terms-negotiation engine will not be built**. The shipped loop — matching (candidate-side search stays; the
  employer-side candidate search leg has since been retired, ADR-0134) →
  mutual (the candidate's Express interest and the employer's proposal carry this
  leg; the employer scout send has since been retired, ADR-0135) →
  AI coordinator-run interview coordination → interview confirmation (never
  billed — the credit went at mutual) → interview evaluation and Continue/withdrawal — is the product's
  intended scope, not a staging area for a negotiation engine. Billing
  (ADR-0133) charges at mutual interest and never depended on
  settlement. The depiction ruling is the permanent product boundary,
  not a stage gate: the parties' own AIs may talk through the whole flow,
  terms included; what matchwire depicts as ITS OWN role is the venue,
  matching, notifications and the interview seat — never a settlement of
  terms.
- **The legal posture is structural.** The line is the judging subject:
  matchwire's LLM judges nothing — not who sees whom, who matches, whether
  terms fit, or ordering — while each party's own AI judges for its
  principal, which keeps the product inside the recruitment information provision notification
  regime (notification filed; the labor bureau's answer, ADR-0093
  assumption 8). The employment placement placement license is not on the roadmap's
  critical path. ADR-0093 assumption 2 (matchwire mediates no terms and
  effects no match) binds as a permanent posture rather than a pending
  gate.
- **Two-sided representation and matching remain baseline capabilities**, not
  differentiation; the commoditization analysis above stands, and specs,
  audits, and agent sessions must not present them as the moat.
- **Condition-compatibility matching stays on the matching side.** Excluding
  a job by the candidate's registered conditions — the private conditions
  included, a free-text condition being compiled once at save time into a
  structured rule (ADR-0093 assumption 8) — is matching, not a revival of
  the abandoned engine. What is abandoned is matchwire's own mechanism for
  adjusting terms; the parties and their own AIs exchange terms freely in
  the chat, any number of turns, and matchwire reads, judges and inserts
  nothing there.
- **No differentiation axis is declared.** The next candidate — internal recruitment ·
  manager blindness (internal mobility with same-employer blinding) — stays
  uncodified until its experience is designed; when that merges,
  revisit by editing this ADR in place (repo convention: no superseding
  ADRs).
- **The quarterly competitive watch continues** as standing
  competitive intelligence and reconsideration input; it is no longer a
  front-loading tripwire for a negotiation bet.

## Alternatives considered

- **Keep the negotiation bet parked on hold** — costless day to day, but
  leaves the declared moat permanently unshipped and the strategy story
  resting on an engine there is no intent to build; the ruling chose the
  honest scope instead.
- **Build the engine behind a license gate (design now, activate after
  licensing/counsel)** — legally workable, but the placement-license cost and
  the judging-subject line (a matchwire-run engine is the service's own AI
  deciding terms) give the engine an indefinite unshippable horizon while
  the shipped loop already satisfies the product goal.
- **Declare a replacement axis (internal mobility) in the same breath** —
  rejected for the same reason as in the original ruling: its dedicated
  experience is un-designed, and a durable declaration must not
  preempt that design.

## Consequences

- The differentiation story is deliberately open; audits must not fill the
  gap by reverting to the commoditized representation+matching framing.
- The negotiation eval harness that once rode with the engine is gone with
  it (its absence is ADR-0046). The rest of the substrate built for it — the
  reserved messaging kinds (offer/counter_offer) and grounding enforcement
  (the verification design), whose designated recipient was the engine — is orphaned
  and needs a follow-up sweep (not decided here).
- The founding copy "a candidate's AI and a company's AI negotiate directly"
  is accurate: the subject of "negotiate" is the parties' own AIs, which
  talk in the chat with terms included. Only a negotiation run by matchwire
  is out of scope.
- Re-entering terms negotiation with a matchwire-run mechanism would require
  reversing this ADR, obtaining the placement posture (license or
  counsel-cleared construction), and revisiting the depiction ruling
  — a deliberate, recorded decision, not a roadmap drift.
