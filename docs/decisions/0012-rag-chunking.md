# 0012 — RAG chunking: section-aware for structured HR data

Status: Accepted (2026-06-23)

## Context

matchwire embeds resumes (JSON Resume) and job postings (schema.org JobPosting) —
short, structured documents, not long-form prose. Benchmarks favour fixed-size
recursive chunking for long documents, but the RAG investigation found
section-aware chunking optimal for HR data.

## Decision

Chunk by **structural section** (resume: basics / summary / work / skills; job:
title / description / skills) in `@matchwire/rag`, splitting only long free-text
fields with a small recursive splitter (paragraph → line → sentence → word).
Chunk metadata carries `{ source, section, index }`.

## Alternatives considered

- **Mastra `@mastra/rag` MDocument (recursive 512)**: good for long-form, but
  pulls in the Mastra runtime and ignores our JSON structure. Kept as the option
  for long-form generation contexts, not the default for structured records.
- **Semantic chunking**: higher recall but ~14× slower and lower end-to-end
  accuracy; not justified for short structured docs.
- **Late / contextual retrieval (Anthropic)**: deferred to Phase 3 if generation
  hallucination becomes acute.

## Consequences

- Embeddings consume `Chunk`s; the metadata enables section-filtered
  search later.
- "Recursive 512 is SOTA" is a long-form result — re-validate on matchwire data
  against the golden dataset.
