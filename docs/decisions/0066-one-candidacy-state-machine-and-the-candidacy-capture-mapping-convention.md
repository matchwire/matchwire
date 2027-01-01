# 0066 — One candidacy state machine and the candidacy-capture mapping convention

Status: Accepted (2026-07-02, revised 2026-07-20 and 2026-08-19)

## Context

ADR-0064 locked the append-only capture layer and person/organization
identity and explicitly deferred the candidacy / requisition / employment
state machines. ADR-0065 made `packages/schema` the canonical
contract layer (strict versioned Zod, additive-only snapshots, capture enum
gates). What remained open (the identity model) was the selection-pipeline
vocabulary itself: which states exist between Express interest (the application) and
agreement, whether more than one candidacy machine is needed, and how pipeline
moves relate to the capture tables. These are
one-way doors: the Stage1 candidacy, pipeline and employment writers,
their MCP counterparts,
funnel analytics, and future learning labels build on the state names and
edges, and stored documents make them irreversible. Nothing writes
candidacies yet, so this unit locks formats in `packages/schema` only — no
DDL, no writers.

## Decision

1. **One candidacy machine.** Eight states — `applied` →
   `screening_passed` → `interviewing` → `offered` → `accepted` (decision) →
   `converted` (agreement), plus terminal `withdrawn` (the candidate's withdrawal) /
   `declined` (the employer's decline) — one machine for every candidacy.
   A candidacy does not store where it came from. There is one way in, so
   the column `origin` held one constant and was removed. A change that
   builds a second way in adds the column. A candidacy comes into
   being at mutual (mutual interest): the candidate's Express interest — the application — met
   by the employer's proposal, in either order; `applied` is that opening
   state, and nothing enters selection without both moves. Converting
   creates an employment (`source: "converted"`, `candidacyId` set) and
   refuses to replace an active tenure without an explicit decision from the employer.
2. **Monotone graph with one bottleneck, plain data + pure functions.** The
   transition table (`CANDIDACY_TRANSITIONS` + `canTransitionCandidacy`) is
   the contract — no statechart runtime. Forward jumps between active states
   are allowed (`applied` → `interviewing`, skipping `screening_passed`),
   backward transitions never (a regression is a terminal plus a new
   candidacy), and `converted` is reachable only from `accepted`, so no path
   to agreement can bypass the decision milestone (the matching design, AI Act Art. 26).
   The `accepted` → `converted` edge carries no legal gate: the
   whether an action constitutes employment placement line is drawn by who judges — the person and their own AI,
   never matchwire (the legal analysis) — and billing is at mutual interest,
   never at conversion. The employment writer activates this edge under
   the assumptions in ADR-0093. The hiring team controls publication
   in advance. The transition records the caller's `actorToken` when supplied
   and `null` otherwise.
3. **The capture mapping convention is code, not prose.**
   `CANDIDACY_CAPTURE_MAP` (`candidacy-capture.ts`) is exhaustive over the
   eight states and typed against the capture enums. Opening a candidacy
   at `applied` creates no `interests` row or other capture event (ADR-0089).
   The moves to `screening_passed`, `interviewing` and `offered` also emit
   no capture event. The other four states record `match_outcomes`.
   Acceptance records `agreed`. Conversion records `hired` when the writer
   creates the employment record. Withdrawal and decline record `withdrawn`
   and `declined`, respectively.
4. **Requisitions and employments track current state.** Requisition =
   the Workday-style seat lifecycle (`open` ⇄ `on_hold` → `filled`/`closed`,
   reopenable — mutable current-state, not capture) wrapping the canonical
   `JobPosting`-bearing `jobs` row, or the agreed-terms record (ADR-0229:
   `requisitions.agreement_id`, exactly one of the two axes per seat, and
   every capture and ledger row the machine and the verdict verbs emit —
   the history, the outcome, the decision record, the reasoned decline, the
   material and evaluation requests — carries the same `job_id` /
   `agreement_id` pair). Employment = the durable tenure record
   (`active`/`ended`, `endDate`/`endReason` iff ended, `candidacyId` iff
   `source: "converted"`). The writer validates the IDs, start date and any
   title or employment type before it inserts the row. It used to build a
   versioned document just to copy those fields. Nothing stores or exchanges
   that document. The screen and MCP use the row, so the three schema URIs
   now return 404 (ADR-0065, point 3).
   A return or transfer requires the ID of the current employment and
   a staff viewer who can read both selections. A key bound to no person is
   nobody's decision, so it cannot end an employment. The writer locks the new
   selection and the active employment. It checks the ID and access again.
   A resignation or termination ends the previous employment before the
   new start. An internal transfer ends it on the new start date. Neither
   can end it before it began. Both changes commit together. The command
   and the database column support `internal_move`.
   The candidacy and requisition documents ended, because nothing produced or
   read one: the tables, the state machines and the shapes of the MCP answers
   hold those facts (ADR-0065 point 3 for their URIs).

## Alternatives considered

- **One machine per provenance** — every mature system (Workday,
  SuccessFactors, Lever, Greenhouse; the identity model) converges on durable
  person + context role: provenance is data, not topology. A second machine
  would fork every funnel/UI/learning consumer.
- **XState / statechart runtime** — a dependency for a small immutable
  graph; the declarative table is itself portable to SQL CHECKs, UI, MCP.
- **Strict linear pipeline (no forward jumps)** — real funnels skip stages;
  banning jumps pushes writers to fabricate pass-through transitions and
  corrupts funnel data. The lock that matters is monotonicity + the
  `accepted` bottleneck.
- **A `hired` state instead of `converted`** — collides with
  `match_outcomes.kind = "hired"` while meaning something different, and
  hides the candidacy→employment conversion.
- **Organization-configurable stages as the canonical format** — learning labels
  and cross-organization analytics need fixed macro-milestones; configurable
  sub-stages are a future additive layer that must map onto these states
  (Greenhouse stage ↔ status).
- **Event-sourcing candidacy** — the identity model fixed current-state +
  append-only capture; the locked transition-event shape keeps a future
  `candidacy_transitions` capture table open without ES.
- **Creating the tables now (as in ADR-0064)** — the earlier migration
  bundled irreversible changes with destructive renames. These tables are purely
  additive and arrive with their first writer (the initial design YAGNI).

## Consequences

- Every Stage1 selection-pipeline writer validates against one machine and
  one mapping table instead of inventing shapes; funnel data is comparable
  across organizations by construction.
- Backward moves are structurally unrepresentable;
  regressions cost a new candidacy row, which keeps history honest.
- The employment writer explicitly enabled `converted` under the
  assumptions in ADR-0093. As this ADR requires, the writer creates the employment
  record in the same transaction. The employer chooses the previous record
  and how it ended. A conflict alone never authorizes closing it.
- The state set is fixed vocabulary: adding a macro-state later is a major
  contract change, while organization sub-stages are additive.
