# 0011 — LLM calls: AI SDK as the thin generation seam

Status: Accepted (2026-06-23)

## Context

The AI coordinator's LLM features — the summaries and drafts a person reads
alone, import structuring, the once-at-save compilation of a free-text
condition into a structured rule, and the summaries a worker walk writes for
one reader (the staff's per-pair fit report and brief-revision proposal) — are
single-shot generation calls. Judgment belongs to the person and to the AI
client they connect over MCP: no call's output flows into a decision, and the
one lane that acts (the answer to an interview slot) calls no model, so
matchwire runs no hosted agent loop that thinks for anyone. Per ADR-0001 we
are TypeScript-first; the workload is typed structured-output calls, not
tool-using sequences or graph orchestration.

## Decision

Make every call through the **AI SDK** (`generateText` / `generateObject` +
Zod schemas) from `@matchwire/agent` — a technical package name for the LLM
seam, not a hosted agent — with Claude via `@ai-sdk/anthropic`. No heavy
framework now.

## Alternatives considered

- **LangChain.js / LangGraph.js**: Python-origin ports; heavier abstraction than
  the workload needs. Rejected.
- **Mastra** (Apache-2.0): strong for memory and RAG — kept as the explicit
  upgrade target should retrieval needs (ADR-0023) call for it, not adopted now.
- **Claude Agent SDK**: Claude-locked subprocess runtime; vendor risk. Reserve
  for isolated Claude-Code-grade subtasks behind an abstraction.

## Consequences

- Minimal abstraction; each call is a few lines over a stable SDK surface.
- The model is swappable (`model` override / `MW_MODEL_<ROLE>`); routing /
  gateway is ADR-0018, and the product MCP surface the parties' own AI
  clients call is ADR-0014.
