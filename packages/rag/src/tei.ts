import { createOpenAI } from "@ai-sdk/openai";
import type { EmbeddingModel } from "ai";
import type { Reranker, RerankResult } from "./rerank";

export interface TeiClientOptions {
  /** TEI base URL, e.g. http://localhost:8080. Defaults to `TEI_URL`. */
  baseUrl?: string;
  /** Bearer token if the endpoint is protected. Defaults to `TEI_API_KEY`. */
  apiKey?: string;
}

interface TeiRankItem {
  index: number;
  score: number;
}

/**
 * Reranker backed by a self-hosted HF Text Embeddings Inference (TEI) server's
 * `/rerank` endpoint (ADR-0024). Implements the `@matchwire/rag` {@link Reranker}
 * seam, so it drops straight into `applyReranker`. Keeps resume text on your own
 * infra (data sovereignty) instead of sending it to an external rerank API.
 */
export function teiReranker(options: TeiClientOptions = {}): Reranker {
  const baseUrl = options.baseUrl ?? process.env.TEI_URL;
  const apiKey = options.apiKey ?? process.env.TEI_API_KEY;

  return {
    async rerank(query, candidates, topN) {
      if (!baseUrl) throw new Error("teiReranker: set options.baseUrl or TEI_URL");
      if (candidates.length === 0) return [];

      const response = await fetch(`${baseUrl}/rerank`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({ query, texts: candidates.map((c) => c.text) }),
      });
      if (!response.ok) {
        throw new Error(`teiReranker: TEI /rerank failed (${response.status})`);
      }

      const ranked = (await response.json()) as TeiRankItem[];
      const limited = typeof topN === "number" ? ranked.slice(0, topN) : ranked;
      return limited.flatMap<RerankResult>((item) => {
        const candidate = candidates[item.index];
        return candidate ? [{ id: candidate.id, score: item.score }] : [];
      });
    },
  };
}

/**
 * Embedding model served by TEI's OpenAI-compatible `/v1/embeddings`. Swap this
 * in for the OpenAI embedder (see `embedTexts`) to keep candidate/job text on
 * your own infra. `modelId` is whatever the TEI instance was launched with.
 */
export function teiEmbeddingModel(baseUrl: string, modelId = "tei"): EmbeddingModel {
  const provider = createOpenAI({
    baseURL: `${baseUrl}/v1`,
    apiKey: process.env.TEI_API_KEY ?? "tei",
  });
  return provider.textEmbeddingModel(modelId);
}
