# <Name the user outcome>

Use this outline for a product brief on the initiative's issue. Keep the
opening to about a page and include only questions that matter to readers.
See [how to plan an initiative](../docs/spec-driven-development.md#product-prds-initiative-level).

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

## Problem

Who has the pain, what it is, evidence it is real, and **why now**.

## Target users

Primary persona(s) and their context. Who is explicitly **not** a target.

## Goals & success metrics

- Goal — a measurable **outcome** (not output). Each goal has a metric + target.

## Non-goals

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

> Link the issues that will deliver the outcome. Use a [spec](../specs/_template.md)
> to describe how to implement and check each change that needs one.
