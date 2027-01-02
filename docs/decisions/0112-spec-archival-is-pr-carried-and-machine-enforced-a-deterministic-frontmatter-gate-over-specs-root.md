# 0112 — Archive the plan in its repository after the change lands elsewhere

Status: Accepted (2026-07-18)

## Context

A plan marked shipped but left among active plans can cause an agent to
resume completed work. Moving it before implementation lands creates the
opposite problem. A cancelled PR can look like a completed change.

## Decision

Core keeps issue plans in the discussion, so it has no active plan files
to archive. `pnpm specs:check` runs `scripts/check-core-plans.mts` and
allows only the README and template in each plan directory and the empty
archive marker in `specs/archive/`.

The shared harness also supports repositories that store plans as files.
There, `check-specs-archive.mjs` rejects missing or unknown statuses,
terminal statuses at the active root and duplicate active and archived
paths. If implementation and plan share a repository, the implementing PR
moves the finished spec to the archive. For a stack, the last PR does so.

If a plan lives elsewhere, only its owner can archive it. That owner
verifies the actual merge of every layer before marking the plan shipped.
An early completion PR must be held from creation because an approved PR
can merge before a second request adds a hold. A cancelled or incomplete
series leaves the plan active. A change with no spec needs no archive PR.

## Alternatives considered

- Checking only changed files misses earlier mistakes. A full local scan
  needs neither network access nor a base commit.
- A permanent allowlist for stale plans would make the active directory
  unreliable. Removing the backlog restored its meaning.
- A file check cannot establish whether a remote PR merged or whether a
  plan still describes the implementation. The merge owner verifies
  those facts separately.

## Consequences

The public checkout can be checked without private access. A repository
that uses the shared archive check must also verify delivery before it
moves a plan. For the public review standard, see [ADR-0009](0009-spec-driven-development.md).
