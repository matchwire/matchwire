# 0109 — The one Delegation setting: the coordinator auto-answers interview slots within the registered availability; a connected AI's reach is its OAuth tier and connection settings

Status: Accepted (2026-07-14)

## Context

“Delegate” must not be a lie. The candidate experience design (the user journey, the
Delegation module) asked what a candidate can hand over so that the handed-over
thing actually happens without the person's tap on every occurrence — and
to whom. Two hands exist. matchwire's own automation, the coordinator
(Coordinator): notifications, the condition comparison display,
rule-based processing, and the LLM features a person reads alone — no
judgment. And the person's own MCP-connected AI: the only agent in the
product, thinking for the person under the authorization the person gave it.
matchwire hosts no agent of its own that decides for a person. The question
was which moves each hand may carry, and what the person's control over each
looks like.

## Decision

- **There is exactly one Delegation setting, and it is the coordinator's.** On
  the Preferences page, “Delegate” means: when an employer proposes interview
  slots, the coordinator answers within the availability the person
  registered — the registered free time filters the slots first, a
  fitting slot is answered, and the employer confirms. It is
  mechanical, excludes the person’s confirmed interviews across companies,
  and works with no AI connected at all. The setting is a mutable, erasable,
  person-owned preference (person FK CASCADE — the subscriptions posture),
  never capture. While the person's job search intent is Not looking now the person is
  outside matching entirely, so no slot ever arrives for the setting to
  answer.
- **Judgment-bearing moves are never the coordinator's.** Express interest, the
  answer to a proposal, the agreement answer, and Continue after an interview
  all contain a judgment; they belong to the person or to the person's own
  AI (ADR-0108), and no setting hands them to matchwire. Withdrawal — withdrawal
  after an interview, declining a company — is the person's or their
  agent's likewise, never the coordinator's.
- **A connected AI's reach is its OAuth tier plus the connection settings,
  and nothing else.** The person chooses, on the authorization screen shown
  with login the first time the client connects, one of three tiers — read
  / act as the person / revoke and delete — and that tier is the whole
  mandate (ADR-0073). Under the act tier the AI does everything the person
  can on the screen, with the same meaning: mark Save privately, send Express interest,
  answer proposals and slots, talk in the chat, grant and withdraw
  disclosure consent. There is no verb ledger, no per-verb grant, no
  request for a wider mandate, no cooldown, and no second subject: a
  client's authority is a fact of its credential (the person-bound token and
  its client registration), read wherever the token is presented, and
  Bearer keys carry none of it.
- **A connection's death is its authority's death, structurally.** Revoking
  a connection in the settings (`revokeOAuthConnectionForPerson`) kills its
  tokens in the same transaction; deleting the client registration CASCADEs
  its tokens away; erasing the person CASCADEs everything person-owned. A
  reconnection always starts on a fresh authorization screen —
  reconnect the AI from the authorization screen.
- **Every MCP write is attributed to the client that made it** (ADR-0080):
  “whose authority allowed the action” is readable from the write's own capture row —
  the person as their token, the client as its registration — and needs no
  ledger of its own. The coordinator's slot answer is the one move with no
  credential behind it, so it keeps its own attribution: one append-only
  `delegation_consumptions` row per answered slot, written in the same
  transaction as the answer and a precondition of it (no row, no answer),
  with humans as tokens only. Each row names either the job or the agreement
  on the proposed interview's requisition (ADR-0229). A previous job in the
  chat would attribute the answer to the wrong selection. Across both kinds
  of proposal, the coordinator answers the earliest one that fits the
  person's availability and lead time, at most once per pass. After locking the proposal,
  it locks the candidate’s schedule and checks again for a confirmed interview.
  A conflict leaves the slot unanswered and the delegation unused.
  `interview_slots` carries no actor column, so the receipt is the only
  record of whether the person or matchwire answered. Their connected AI reads it
  through `get_patrol_digest`'s `on_your_behalf` so it reports the answer
  instead of redoing it. The move itself is captured by its own domain
  tables.
- **The record of an answer names the row of the setting that it was given under, and the two
  columns that say so stay.** `delegation_consumptions.delegation_id` holds the id of the
  `candidate_standing_delegations` row that was active when the coordinator answered.
  `get_patrol_digest` follows the id to read `verb`, and nothing shows the id itself. An operator
  reads it in the database when a person says that matchwire answered while the setting was off.
  The times alone cannot settle that: the row does not say when the setting was turned on, and an
  answer that overlaps the moment of turning it off can carry a later time than `revoked_at`.
  `verb` says what the person handed over. `slots` is the only value that can be granted, but rows
  of the retired values `apply` and `reply` can exist, and without the column such a row would read
  as leave to answer slots. When the person is erased, the rows of the setting go, and the record
  of the answer keeps an id that leads to no row.
- **Mutual opens an empty chat; either side may speak first.** ADR-0135
  retired employer-initiated outreach and ADR-0142 opens one chat per
  candidate–company on mutual with no first message. The candidate's AI and
  the staff member's AI may each speak first and exchange any number of
  turns (ADR-0085); nothing in the product sends a message on its own.
- **Discuss exceptions.** A slot outside registered hours or in conflict with a confirmed
  interview is left for the person or
  their AI. A connected AI, for its part, is as wide as its tier — which
  moves it makes within that tier is the person's instruction to their own
  client, not matchwire's to enforce.

## Alternatives considered

- **Drop `verb` and `delegation_id`, because one setting is left** — rejected. The record of an
  answer would no longer say which row of the setting allowed it, and only a backup could undo the
  drop. The rows of the retired values would first have to be deleted, or marked as turned off by a
  person who never did that.
- **Handing Express interest or the proposal answer to the coordinator** — a
  rule-based "apply to whatever matches" switch. Rejected: those moves
  contain a judgment, and a judgment made by matchwire is the line the
  legal posture draws (ADR-0093's subject-of-judgment rule); the person's
  own AI may make them, the coordinator may not.
- **Storing tool names instead of a single setting** — moot; there is one
  setting and it names no tool.
- **Enforcing the job search intent interlock in the UI only** — moot for the slot
  answer: a resting candidate is outside matching at the source, so no slot
  reaches the coordinator to answer.

## Consequences

- A candidate who connects an AI at the act tier gets an agent that carries
  every move end-to-end — Save privately, Express interest, proposal and slot answers, the
  chat, consent — with no wait inside its mandate, and every move stays
  attributable to that client.
- A candidate who connects nothing still gets the one thing that needs no
  judgment handled: interview slots answered within their availability.
- The Preferences page renders one Delegate control and collapses it while the
  job search intent is Not looking now — no dead controls to scold from. The connection
  settings render the connected clients and their tiers, with revoke.
- Bearer-key automation (lane B, ADR-0175) never acts as a person: with no
  person binding there is nothing a tier could attach to.
- ADR-0073 defines the tier check, ADR-0080 the attribution, ADR-0108 the
  seat the agent answers, and ADR-0085 the interest and chat verbs.

### Validate existing receipts after migration

Migration `0003_delegation_agreement_seat` adds the check with `NOT VALID`.
PostgreSQL enforces it on new writes immediately. Every existing receipt
already identifies exactly one topic. Its job ID was required, and the
new agreement column starts out null.

Changing the columns still requires an `ACCESS EXCLUSIVE` lock and can
wait for other transactions. Deferring the scan of existing rows keeps
that scan out of the exclusive lock. Drizzle applies all pending
migrations in one transaction (ADR-0035), so moving the scan to another
statement or migration in the same run would retain the lock.

The worker can start as soon as the migration commits. If you want
PostgreSQL to verify the existing rows too, run the following command
in a separate transaction after that commit. The scan takes a
`SHARE UPDATE EXCLUSIVE` lock and allows ordinary reads and writes.

```sql
ALTER TABLE public.delegation_consumptions
  VALIDATE CONSTRAINT delegation_consumptions_seat_check;
```

The following query returns one row. Expect `false` before the optional
scan and `true` after validation commits.

```sql
SELECT convalidated FROM pg_constraint
WHERE conrelid = 'public.delegation_consumptions'::regclass
  AND conname = 'delegation_consumptions_seat_check';
```
