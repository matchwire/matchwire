---
name: prd
description: Draft a PRD (what & why) for a product initiative — a drafting-only workflow, no source edits
argument-hint: [initiative]
disable-model-invocation: false
---

Read the issue that asks for the initiative and the relevant ADRs, then check the target's `AGENTS.md`.
If it selects an external plan policy, follow that policy for setup,
template, destination, approval and handoff. Otherwise draft
`prd/<number>-<slug>.md` from `prd/_template.md`.
This is a **drafting-only** run: the ONLY file you may write is the PRD
itself; change no source, config, or generated file. In Claude Code, enter
**plan mode** for the drafting.
Do not edit source.

Fill: the **Press release** (write as if shipped — headline, problem, solution,
customer quote), the **FAQ** (customer questions + the hard internal / legal /
risk ones), the **Problem** (nail it first), Target users, Goals & success
metrics (measurable outcomes), Non-goals (≥3), Scope, Key user journeys,
Constraints (cite the source of each constraint), and Risks / open
questions (with owners). Stop and confirm before writing any code or specs.

A PRD holds **what & why**; the **how** lives in `specs/` (draft those with
`spec` after the PRD is approved). Use the target's PRD gate.
