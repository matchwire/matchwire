# 0109 — The AI coordinator can answer interview invitations within availability. Connected AI acts within its own grant

Status: Accepted (2026-07-14)

## Context

A candidate can ask matchwire to answer interview invitations, or connect
their own AI to make decisions within the permissions they grant. The two
controls need to tell the candidate what will happen without further input.

## Decision

- **The AI coordinator can answer interview invitations automatically.**
  A candidate can turn on automatic replies in Settings. matchwire can
  then answer with a proposed time that fits the candidate's registered
  availability and does not conflict with a confirmed interview at any
  company. The employer still confirms the time. No connected client is
  needed. The candidate can revoke this preference, and deleting their
  account removes it.
- **The person or their representative AI makes decisions.** Only they
  may express interest, answer a proposal, respond to an agreement,
  withdraw, decline a company or decide to continue after an interview.
  The scheduling preference grants none of these permissions.
- **The person chooses what to allow when connecting their AI.** When the
  client requests eligible reads and writes, **View and act** starts
  selected. **View only** excludes all writes. In either case the token
  carries only the scopes the person can and does approve (ADR-0073).
  With `application:write`, the candidate's own AI can answer invitations
  and cancel interviews before they start. The AI coordinator never cancels.
  A missing permission can lead to another authorization request. There
  is no further confirmation per action or counterparty.
- **To end access, revoke the connection in Settings → AI agents.**
  A narrower approval leaves earlier tokens valid. Revoking the connection
  (`revokeOAuthConnectionForPerson`) invalidates its tokens in the same
  transaction. Deleting the client registration removes its tokens.
  Erasing the person removes their connections. Reconnecting requires
  fresh authorization.
- **Every MCP write is attributed to the client that made it** (ADR-0080):
  “whose authority allowed the action” is readable from the write's own capture row —
  the person as their token, the client as its registration — and needs no
  ledger of its own. The AI coordinator's slot answer is the one move with no
  credential behind it, so it keeps its own attribution: one append-only
  `delegation_consumptions` row per answered slot, written in the same
  transaction as the answer and a precondition of it (no row, no answer),
  with humans as tokens only. Each row names either the job or the agreement
  on the proposed interview's requisition (ADR-0229). A previous job in the
  chat would attribute the answer to the wrong selection. Across both kinds
  of proposal, the AI coordinator answers the earliest one that fits the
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
  `candidate_standing_delegations` row that was active when the AI coordinator answered.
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
  their AI if authorized. The person tells their own client how to act
  within the permissions they grant.

## Alternatives considered

- **Drop `verb` and `delegation_id`, because one setting is left** — rejected. The record of an
  answer would no longer say which row of the setting allowed it, and only a backup could undo the
  drop. The rows of the retired values would first have to be deleted, or marked as turned off by a
  person who never did that.
- **Handing Express interest or the proposal answer to the AI coordinator** — a
  rule-based "apply to whatever matches" switch. Rejected: those moves
  contain a judgment, and a judgment made by matchwire is the line the
  legal posture draws (ADR-0093's subject-of-judgment rule); the person's
  own AI may make them, the AI coordinator may not.
- **Storing tool names instead of a single setting** — moot; there is one
  setting and it names no tool.
- **Enforcing the job search intent interlock in the UI only** — moot for the slot
  answer: a resting candidate is outside matching at the source, so no slot
  reaches the AI coordinator to answer.

## Consequences

- A grant of `application:write` alone allows a candidate's AI to answer
  interview invitations but gives no permission to reply in chat or share
  documents. Each write remains
  attributable to that client.
- In Settings → AI coordinator, candidates can enable automatic replies to
  interview invitations within their availability, even without connecting
  their own AI. The switch stays visible when the search is inactive. A
  note explains when automatic replies will resume.
- Candidates can revoke each client's access in connection settings.
- Bearer-key automation (lane B, ADR-0175) never acts as a person: the
  organization issues its keys independently of OAuth consent.
- ADR-0073 defines the scope check, ADR-0080 the attribution, ADR-0108 the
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
