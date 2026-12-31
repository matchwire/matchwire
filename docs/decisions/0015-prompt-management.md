# 0015 — Prompt management: Git-sourced, typed

Status: Accepted (2026-06-23)

## Context

Prompts back the LLM features a person reads alone — summaries, drafts, import
structuring, save-time condition compilation, the staff's per-pair fit report
with its criteria derivation, and the brief-revision proposal — and must be
versioned, reviewed, and testable, not scattered string literals. ADR-0001 is
TypeScript-first.

## Decision

Keep **Git as the source of truth** for prompts, authored as **typed TypeScript
builders** in `@matchwire/prompts`: a `renderPrompt` helper does `{{key}}`
substitution and throws on a missing variable, and each prompt is a typed
function with required inputs. A Langfuse UI mirror (non-engineer editing) is
deferred to the observability work.

## Alternatives considered

- **Loose YAML / Markdown templates**: easy for non-engineers, but untyped and
  not refactor-safe. Git-first typed builders win now; a Langfuse/file layer can
  be added when non-eng editing is needed.
- **Langfuse-managed prompts as the source of truth**: makes a SaaS/DB the source
  rather than Git — conflicts with the Git-as-source discipline; Langfuse mirrors
  Git instead.
- **BAML**: a typed-prompt DSL with TypeScript code generation and strong
  structured-output guarantees. Worth evaluating when hand-typed builders stop
  scaling, but it adds a language/tooling layer before the current seam needs it.

## Consequences

- Prompts are PR-reviewed and unit-testable; missing variables fail loudly.
- The evaluation suite runs these prompts. A Langfuse prompt UI can mirror
  them later without moving the source of truth.
