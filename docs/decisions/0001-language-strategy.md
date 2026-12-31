# 0001 — Language strategy: TypeScript-first

Status: Accepted (2026-06-23)

## Context

matchwire is a candidate- and company-facing, streaming web product whose
parties bring their own AI clients over MCP. Development is solo and
AI-agent-driven. The original setup checklist assumed Python (carried over from
ChatIQ), but the A–D investigation found that an AI-native product of this
shape is better served by a single TypeScript context.

## Decision

**TypeScript-first.** React Router 7 + AI SDK / Mastra unify the UI, the API
(loaders / actions), the LLM features (summary and draft generation), and the
product MCP server in one language. This concentrates the solo + AI-agent
context — fewer languages means less harness configuration and context
fragmentation.

**Python is Stage 2 only** — added as an internal service when eval/ML or
long-running (>~10 min) jobs require it, never user-facing at the start.

## Consequences

- Foundation tooling is TS-first: pnpm, Turborepo, Biome, tsc (0002).
- Shared contracts (JSON Resume, schema.org JobPosting) live in `packages/schema`.
- When Python arrives, it gets its own `uv` workspace and CI lane (Python >=3.12).
