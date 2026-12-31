import { EMBEDDING_DIMENSIONS } from "@matchwire/db";
import { describe, expect, it } from "vitest";
import {
  DETERMINISTIC_EMBEDDING_DIMENSIONS,
  deterministicEmbedding,
  tokenizeForEmbedding,
} from "./deterministic-embedding";

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += (a[i] ?? 0) * (b[i] ?? 0);
  return dot; // inputs are L2-normalized
}

function expectPartialOverlapBetween(query: number[], related: number[], unrelated: number[]) {
  const partial = deterministicEmbedding("Backend role, some TypeScript on the side");
  expect(cosine(query, related)).toBeGreaterThan(cosine(query, partial));
  expect(cosine(query, partial)).toBeGreaterThan(cosine(query, unrelated));
}

describe("deterministicEmbedding", () => {
  it("returns the identical vector for the identical text", () => {
    const text = "Go と gRPC によるマイクロサービス開発の経験が8年。";
    expect(deterministicEmbedding(text)).toEqual(deterministicEmbedding(text));
  });

  it("is 1536-dimensional and L2-normalized", () => {
    const vector = deterministicEmbedding("React TypeScript design systems");
    expect(vector).toHaveLength(DETERMINISTIC_EMBEDDING_DIMENSIONS);
    const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
    expect(norm).toBeCloseTo(1, 10);
  });

  it("matches the chunks.embedding column dimension exactly", () => {
    expect(DETERMINISTIC_EMBEDDING_DIMENSIONS).toBe(EMBEDDING_DIMENSIONS);
  });

  it("scores overlapping vocabulary higher than unrelated vocabulary (graded similarity)", () => {
    const query = deterministicEmbedding("Senior frontend engineer: React, TypeScript, Next.js");
    const related = deterministicEmbedding("Frontend role building React and TypeScript apps");
    const unrelated = deterministicEmbedding("Diesel locomotive maintenance and track inspection");
    expect(cosine(query, related)).toBeGreaterThan(cosine(query, unrelated));
    // Partial overlap is between full overlap and none — the graded property
    // the one-hot helpers cannot express.
    expectPartialOverlapBetween(query, related, unrelated);
  });

  it("gives Japanese texts graded overlap via CJK character bigrams", () => {
    const query = deterministicEmbedding("機械学習エンジニアとして自然言語処理モデルを開発");
    const related = deterministicEmbedding("自然言語処理と機械学習の研究開発");
    const unrelated = deterministicEmbedding("和菓子職人の求人。餡子炊きの修行から");
    expect(cosine(query, related)).toBeGreaterThan(cosine(query, unrelated));
    // A CJK run must not collapse into one opaque token.
    expect(tokenizeForEmbedding("機械学習").length).toBeGreaterThan(1);
  });

  it("never returns a zero vector (empty text falls back to a fixed unit vector)", () => {
    const vector = deterministicEmbedding("---");
    const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
    expect(norm).toBeCloseTo(1, 10);
  });
});
