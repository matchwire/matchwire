---
initiative: <issue URL>
status: draft # draft → ready → approved → shipped
owner: @yuji
specs: [] # specs/ files that implement this PRD, once broken down
---

# <one-sentence: what this is and who it is for>

> Post a PRD from this template as a comment on the initiative's issue and
> leave out the front matter. Never commit it here.
> See [Where does the plan live?](../docs/spec-driven-development.md#where-does-the-plan-live)

> A PRD owns **what & why** (the product). The **how** lives in `specs/` (the
> Design Doc / spec layer); durable decisions live in ADRs (`docs/decisions/`).
> Format = Amazon PR/FAQ (Working Backwards) + Lenny's 1-pager — established,
> widely-used, tool-free. Keep the press release to ~1 page; the FAQ to the
> questions that actually matter. Whether to write a PRD at all: the gate in
> `prd/README.md`.

---

## Press release (write as if it already shipped)

- **Headline** — <product/feature> lets <customer> <do X>.
- **Sub-headline** — one sentence: who it is for and the core benefit.
- **The problem** — the pain today, concretely.
- **The solution** — what we built, in plain language (no internals).
- **Customer quote** — a believable quote from the target user.
- **How to get started** — the first thing a user does.

## FAQ

**Customer FAQ** — the questions a user / buyer asks.

- Q: … / A: …

**Internal / stakeholder FAQ** — the hard ones; answer honestly.

- What is the riskiest assumption, and how do we test it?
- Legal / privacy constraints?
- Build vs. buy / what already exists?
- What could go wrong, and what is the mitigation?

---

## Problem (nail this first — Lenny)

Who has the pain, what it is, evidence it is real, and **why now**.

## Target users

Primary persona(s) and their context. Who is explicitly **not** a target.

## Goals & success metrics

- Goal — a measurable **outcome** (not output). Each goal has a metric + target.

## Non-goals (≥3)

- What this explicitly does NOT do (every blank is something a PM / agent would
  otherwise invent).

## Scope — this slice

In: … / Deferred to later: … (name the stage if relevant).

## Key user journeys

High-level flows (what the user experiences, not how it is built).

## Constraints

Legal / privacy / self-host / regulatory. Link the applicable ADR or primary source for each constraint.

## Risks & open questions

- [ ] Risk / question — owner: @… / blocking: yes|no

## Out of scope / future

What is deliberately later (later stages, follow-on initiatives).

---

> Next: break this PRD into `specs/` (one spec ≈ one issue ≈ one PR), where the
> **how** and acceptance criteria live. Durable technical decisions → ADR.
