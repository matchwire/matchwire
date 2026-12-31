# 0126 — Graphify knowledge graph is built headlessly in CI and shared as an artifact

Status: Accepted (2026-07-26); revised 2026-07-27 — retired, see ADR-0128

## Context

This ADR decided to rebuild the graphify graph on every `main` push and
publish it as a workflow artifact — "the shared copy humans and agents
download instead of rebuilding."

## Decision

Retired. No consumer of the artifact ever existed: agent consumption needs a
graph of the PR's own HEAD (per-PR impact mapping is path-based), and human
browsing never materialized. ADR-0128 is the authoritative record of how
graphify runs in CI — the review job builds and serves a per-PR graph, and
the `graphify` workflow survives only as a paths-gated pipeline check for
toolchain bumps. The durable pieces of the original decision (hash-locked
install, AST-only extraction with no LLM key in CI, `graphify-out/` never
committed) carry forward in ADR-0128; the original full rationale is in git
history.
