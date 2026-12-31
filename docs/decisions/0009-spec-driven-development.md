# 0009 — Review public behavior in the PR and keep the maintainer's plan in EE

Status: Accepted (2026-06-23)

## Context

Non-trivial product work (matching, proposals, the chat where the parties'
own AIs talk, interview coordination, the public MCP surface) needs a
statement of intent before code. The existing harness (`AGENTS.md` single
source, `.claude/commands/`, ADRs, issue tracking, Claude review) had no spec step.
Heavy spec-driven-development frameworks risk duplicating `AGENTS.md` + ADRs
or conflicting with the AGPLv3 / self-host thesis.

## Decision

Core uses the PR to state public intent and show repeatable evidence.
Contributors can explain the same change without private access.
Maintainers keep a short plan in EE for non-trivial work. This separates
internal coordination from the public contract. A private link alone
would leave outside reviewers unable to reproduce the result.

Core keeps no copy of a plan, active or archived. Once EE holds every
plan, compared by path, file mode and content, core deletes its own
copies and keeps only the files that explain the directories. Links from
other repositories first move to a fixed commit. A deletion too large
for one review lands in parts. The first part takes only plans that no
kept file names, so nothing breaks between the parts.

The full playbook (gate, template, division of labor, the non-negotiable
discipline, graduation triggers) lives in `docs/spec-driven-development.md`.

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
body, tests, applicable ADR and private plan. The cost is keeping those
accounts consistent across two repositories.
