# 0009 — Review a change using evidence available to every contributor

Status: Accepted (2026-06-23)

## Context

A reviewer needs to understand what a change promises and how to check it.
A link to a plan that the reviewer cannot open makes that impossible.
Maintainers also need a way to agree on high-risk changes before anyone
starts writing code.

## Decision

The PR describes behavior, exceptions, reasons and repeatable checks.
This works for a contributor with a fork as well as for a maintainer.
For a public issue, a maintainer can record a plan and its approval in
the issue discussion. When an assignment originates elsewhere, its owner
keeps the plan and approval there. The source tree holds only templates.

The [planning guide](../spec-driven-development.md) describes when to
draft a plan and what to put in the PR. A separate planning system
becomes worth considering if repeated policy text, manual drift checks,
coordination across agents or high-risk contracts outgrow that procedure.

## Alternatives considered

- **Keep the archived plans in core as frozen history**: nobody edits them
  there, so they drift from the copies that maintainers do edit, and a
  contributor cannot tell which text counts. Rejected.
- **GitHub Spec Kit** (MIT): its `constitution.md` duplicates `AGENTS.md` + ADRs
  (two sources of truth); no Turborepo/workspace awareness; no lite mode for
  small changes. Rejected.
- **OpenSpec** (MIT, self-host): the right tool _later_ — kept as the explicit
  graduation target, not adopted now (overhead before it is needed).
- **Kiro / Tessl**: proprietary, no self-host → conflict with AGPLv3 / self-host.
  Their conventions (EARS, steering) are borrowed into the template; the tools
  are not.
- **BMAD-METHOD** (MIT): multi-persona, steep learning curve, weak on monorepos,
  high token cost — overkill for solo.

## Consequences

A reviewer with the body can compare each condition against public tests
and results. CI receives only review identity as metadata. Its verdict
cannot establish that a description is complete. A maintainer's judge
also checks the approved plan independently. Changed intent affects the
body, tests, applicable ADR and private plan. The cost is keeping the
plan and the public description consistent.
