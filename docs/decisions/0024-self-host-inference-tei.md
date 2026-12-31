# 0024 — Self-hosted inference: HF Text Embeddings Inference (TEI)

Status: Accepted (2026-06-23)

## Context

Embedding and reranking APIs (OpenAI, Cohere, Jina) process resume and job
text. Legally that is the same posture as the LLM inference path (Anthropic):
personal data handed to an external processor under an entrustment
arrangement — lawful in production under Japan's personal-information law with
contractor supervision and cross-border safeguards (a DPA), all of which the
LLM path needs regardless. Self-hosting embeddings is therefore not a legal
requirement, and while LLM inference stays external it buys no data
sovereignty on its own. What does demand a self-host option: operators of
self-hosted deployments who want no external processors at all, the prospect
of Japanese-tuned models beating general-purpose APIs on ja retrieval, and
predictable cost at scale.

## Decision

**Ship TEI (HF Text Embeddings Inference) as the self-host inference stack —
an opt-in capability. The hosted default stays on the external embedding
API.** TEI (Rust/Candle, no Python) serves an OpenAI-compatible
`/v1/embeddings` endpoint and a `/rerank` endpoint, and supports the models
we want (ruri-v3, bge-m3, bge-reranker-v2-m3).

- **TypeScript clients** in `@matchwire/rag`: `teiReranker()` implements the
  `Reranker` seam (ADR-0022) via `POST /rerank`, so it drops into
  `applyReranker`; `teiEmbeddingModel()` builds an AI SDK embedding model
  pointed at TEI's OpenAI-compatible endpoint (`createOpenAI({ baseURL })`).
- **Opt-in deployment**: TEI runs in the operator's own network
  (`compose.yaml`, via `--profile inference`); one container per model
  (embeddings + reranker = two TEI services). CPU images for portability; a
  single GPU (~$50–100/mo) when throughput demands it.
- **Flipping the hosted default is a separate, later decision**, taken only
  when a concrete driver stands: demand from self-host distribution, a
  measured Japanese-quality advantage on the golden retrieval suite, or
  embedding cost at scale. The flip entails a vector-dimension migration and
  a full corpus re-embed (mixed old/new vectors cannot coexist), so it is a
  planned migration, never a config flip. The rebuild is `rag:reembed_all`,
  enqueued by the operator; every row records its embedder, and until the
  rebuild completes, rows by another embedder are outside the candidate set
  .

## Alternatives considered

- **vLLM / SGLang**: embedding support landed only in 2026 Q1 and they're
  heavier to operate for this use; TEI is purpose-built for embed/rerank.
- **Infinity**: viable (embed+rerank on one GPU); TEI chosen for the
  OpenAI-compatible surface and first-class support of our target models.
- **Make self-hosted inference the production default now**: rejected — LLM
  inference remains an external processor by design, so embeddings-only
  self-hosting yields no sovereignty, and without a measured quality or cost
  driver it adds a service to operate plus a full re-embed migration for no
  user-visible gain.
- **No self-host option (external APIs only)**: rejected — self-host
  distribution is a product surface, and its operators must be able to keep
  every inference call on their own hardware.

## Consequences

- Reranking and embeddings can run entirely in-house; the clients are a
  config swap (`TEI_URL`, a base URL) away from the API/OpenAI paths.
- The hosted service keeps the external embedding API as its default and
  revisits only against the named drivers above; nobody operates a TEI
  service until one of them stands.
- The `teiReranker` ↔ `Reranker` seam means turning on self-host reranking is
  a one-line swap, not a pipeline change.
