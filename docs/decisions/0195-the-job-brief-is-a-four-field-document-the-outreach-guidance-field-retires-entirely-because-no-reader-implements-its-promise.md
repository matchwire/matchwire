# 0195 — The job brief is a four-field document — the outreach-guidance field retires entirely because no reader implements its promise

Status: Accepted (2026-08-26)

## Context

The per-job private brief (ADR-0101, lexicon-gated per ADR-0146) carried a
fifth free-text field, `job_briefs.conversation_guidance`: "how the agent
should speak when reaching out — tone, framing, what to lead with", with
null falling back to an organization-wide default. Both halves of that
promise had expired. Employer-initiated active outreach — the field's
original purpose — retired with ADR-0135, and the organization-side
fallback column was deleted when the scout vocabulary retired (ADR-0172,
whose §7 deferred this field's own fate to a product decision).

What remained was measured, not assumed: the only writer able to author new
text was the MCP save tool; the web tell editor rendered no input for it
and carried the stored value through unchanged; no org-default category
composed into it (the composition fold excluded it at the type level); no
conversation-driving code read it. Its whole product effect was one line in
the brief-revision LLM prompt — under a heading still spelled in the
retired vocabulary, feeding a proposer whose output grammar cannot target
the field — plus a seat in the daily scan's empty-brief check that made a
guidance-only brief eligible for proposals that could never act on it. The
design canon (the tell mock) specifies a four-field face, and no canon —
mock, PRD, or spec — plans a reader.

The field was also a standing liability: the legal lint must walk every
free-text field, so a future lexicon extension could refuse a tell save for
text the tell surface can neither show nor edit, with recovery possible
only over MCP.

## Decision

Remove the field entirely, with no successor: the DB column (a plain
`DROP COLUMN` migration — pre-launch data posture, no migration of rows),
the contract keys in both MCP brief tools (a declared-breaking v1 change
per the contracts README; the ADR-0172 licence is neither needed nor
spent — tool i/o fields are not one of its four vocabularies), the field
vocabulary in `JOB_BRIEF_FIELDS` and the lint walk, the UI label in all
four locales, and the brief-revision prompt's variable and heading. The
brief is a four-field document — Criteria for meeting / Reasons to pass / Pay discretion /
What to emphasize — and every surface (schema, MCP contract, UI, design canon)
now states the same arity. The org-defaults composition becomes total over
`JobBriefField`, deleting the type-level exclusion. A repo-wide
retired-vocab sweep holds both spellings of the identifier absent.

A future "conversation tone" feature, if ever wanted, is added fresh
together with the reader that consumes it — the ADR-0172 §5 stance of
deleting dormant vocabulary rather than renaming it into a new promise.
“How to present it” already has a home: the org-default categories Communication principles
and Expressions to avoid both compose into What to emphasize.

## Alternatives considered

- **Re-describe and keep (an MCP-only tone slot)** — coherent as a concept,
  but no canon plans a reader, so it renews an unimplementable promise and
  costs the lint/contract/sweep maintenance forever. Rejected.
- **Partial retirement (drop only the prompt line and scan seat)** — leaves
  a pure MCP round-trip slot with zero product consumers, a state no canon
  describes. Rejected.
- **Merge the value into What to emphasize** — pre-launch adjudication makes data
  migration unnecessary work; the conceptual merge is already complete in
  the org-defaults composition. Rejected.
- **Honest re-description only (fix the stale describe, keep the field)** —
  there is no true description to write beyond "one inert prompt line".
  Rejected.

## Consequences

- The brief's arity is consistent across schema, DB, MCP contract, UI, and
  design canon; the tell editor owns the whole document and no
  carried-through hidden field can block its save under a future lexicon.
- `save_job_brief` / `get_job_brief` v1 contracts shrink by one key — a
  declared breaking change made before any external caller existed.
- A guidance-only brief can no longer sit in the daily revision scan as
  permanently unactionable input.
- Employers lose one MCP-expressible slot; re-adding tone guidance later
  requires designing its reader first.
