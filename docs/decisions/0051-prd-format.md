# 0051 — PRDs in EE use Amazon PR/FAQ and Lenny's one-pager

Status: Accepted (2026-06-28)

## Context

The requirements pipeline is `research → PRD → spec → issues → implementation`.
ADR-0009 covers the **spec** layer (per-issue, what-to-build / how-to-verify) but
not the **PRD** layer — the initiative-level _what & why_ (problem, customer,
success metrics) that precedes specs. That step was missing, and inventing a
bespoke format would duplicate established practice.

## Decision

Adopt a **lightweight, tool-free PRD layer** for product initiatives, using
established, widely-used formats rather than a new framework:

The Amazon PR/FAQ explains a release from the customer's point of view.
Lenny's one-pager adds scope and measures. EE holds the core initiative
and its linked specs together. Keeping a second public copy would
duplicate internal plans and invite drift. Public reasons stay in ADRs
and each implementation PR explains the observable change.

An initiative covers new value that a user would notice. Infrastructure,
tooling and internal work can go straight to an issue spec. A PRD can
span multiple specs. Each spec explains one implementation and its
alternatives (ADR-0009).

## Alternatives considered

- **Extend ADR-0009 instead of a new ADR**: ADR-0009 is scoped to the spec layer;
  a dedicated ADR keeps the PRD decision discoverable. (The Claude review left this
  call to the human reviewer; a separate ADR was chosen.)
- **Heavy SDD frameworks** (GitHub Spec Kit, OpenSpec, Kiro, BMAD): already
  evaluated and not adopted in ADR-0009 (they duplicate `AGENTS.md` + ADRs, or
  conflict with the AGPLv3 / self-host thesis). No change; OpenSpec stays the
  spec-layer graduation target.
- **A bespoke PRD template**: rejected — PR/FAQ and Lenny's 1-pager are reputable,
  widely-used, and tool-free; adopting them avoids inventing a format.
- **A community "PRD" Claude skill**: none has meaningful adoption (candidates have
  ~1 star); depending on a small individual skill is a maintenance risk. We encode
  the reputable _format_ as a thin `prd` command instead.

## Consequences

The PRD can outlive the first implementation. Its links follow each
spec into the archive. This preserves the rationale and lets readers
identify unfinished work without introducing a framework dependency.
