import { createHash } from "node:crypto";
import type { AnyDb } from "@matchwire/db";
import type { DisclosureContext, ImpressionInput } from "@matchwire/schema";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EmbeddingUnavailableError } from "./embed";
import type { EmbedTexts } from "./reindex";
import { SEARCH_RANKER_VERSION, search, type SearchDeps, type SearchHit } from "./search";

/**
 * Dependency-injected tests cover embed-failure typing, distinct-owner
 * impression mapping, unresolved-owner drop, and exposure-or-fail without a
 * database. The retrieval
 * read is faked at the `withTransaction` boundary (canned best-first chunk rows,
 * served per source the way the per-source partial indexes are walked —
 * ADR-0191 — so an unrestricted search sees each canned row exactly once);
 * the token projection at `getPersonTokensByIds`. Real-database coverage
 * (service-global retrieval, real impressions rows) lives in
 * `search.integration.test.ts` (ADR-0056).
 */

const state = vi.hoisted(() => ({
  chunkRows: [] as SearchHit[],
  tokens: new Map<string, string>(),
  tokenCalls: [] as string[][],
}));

vi.mock("@matchwire/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@matchwire/db")>();
  const fakeTx = {
    // The iterative-scan probe reads `pg_extension.extversion`; no rows mean
    // no capability, so the transaction-local set_config is never issued here.
    execute: async () => ({ rows: [] }),
    select: () => ({
      from: () => ({
        // The dense builder walks ONE source per query (the literal in its
        // predicate); the fake serves the canned rows of that source only.
        where: (predicate: Parameters<PgDialect["sqlToQuery"]>[0]) => {
          const rendered = new PgDialect().sqlToQuery(predicate).sql;
          const ownerType = rendered.includes("= 'resume'")
            ? "person"
            : rendered.includes("= 'job'")
              ? "job"
              : undefined;
          if (ownerType === undefined) throw new Error(`unexpected predicate ${rendered}`);
          return {
            orderBy: () => ({
              limit: async (limit: number) =>
                state.chunkRows.filter((row) => row.ownerType === ownerType).slice(0, limit),
            }),
          };
        },
      }),
    }),
  };
  return {
    ...actual,
    withTransaction: async (_db: unknown, fn: (tx: typeof fakeTx) => Promise<SearchHit[]>) =>
      await fn(fakeTx),
    getPersonTokensByIds: async (_db: unknown, ids: readonly string[]) => {
      state.tokenCalls.push([...ids]);
      return new Map([...state.tokens].filter(([id]) => ids.includes(id)));
    },
    // This suite tests the exposure mechanics, not the ADR-0200 fold (its
    // real-database coverage lives in search.integration.test.ts): every
    // resolvable owner answers full so no hit drops on consent here.
    resolveCandidateIdentities: async (_db: unknown, _ctx: unknown, tokens: readonly string[]) =>
      new Map(tokens.map((token) => [token, { level: "full" as const }])),
  };
});

const db = {} as AnyDb;
const context: DisclosureContext = { organizationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" };
const VIEWER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const PERSON_A = "11111111-1111-4111-8111-111111111111";
const PERSON_B = "22222222-2222-4222-8222-222222222222";
const JOB = "33333333-3333-4333-8333-333333333333";
const TOKEN_A = "aaaa1111-1111-4111-8111-111111111111";
const TOKEN_B = "bbbb2222-2222-4222-8222-222222222222";
const NOW = new Date("2026-07-11T00:00:00Z");

function chunk(id: string, ownerType: "person" | "job", ownerId: string, similarity: number) {
  return { id, ownerType, ownerId, section: "summary", text: `text ${id}`, similarity };
}

/** An embedder that never answers: it settles only when the signal it was handed fires. */
const silentEmbedder: EmbedTexts = (_texts, options) =>
  new Promise((_resolve, reject) => {
    const signal = options?.abortSignal;
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  });

function makeDeps(overrides: Partial<SearchDeps> = {}) {
  const recorded: ImpressionInput[][] = [];
  const deps: SearchDeps = {
    embed: async (texts: string[]) => texts.map(() => [0.1]),
    recordImpressions: async (_db, _context, rows) => {
      recorded.push(rows);
      return [];
    },
    now: () => NOW,
    ...overrides,
  };
  return { recorded, deps };
}

afterEach(() => {
  state.chunkRows = [];
  state.tokens = new Map();
  state.tokenCalls = [];
});

describe("typed embedding failures", () => {
  it("a throwing embedder surfaces as QueryEmbeddingUnavailableError", async () => {
    const { recorded, deps } = makeDeps({
      embed: async () => {
        throw new Error("provider unreachable");
      },
    });
    await expect(
      search(db, context, { query: "rust", viewerToken: VIEWER }, deps),
    ).rejects.toMatchObject({
      name: "QueryEmbeddingUnavailableError",
      message: "query embedding unavailable (unknown) — free-word search cannot run",
    });
    expect(recorded).toHaveLength(0);
  });

  it("a keyless deployment names key_missing", async () => {
    const { deps } = makeDeps({
      embed: async () => {
        throw new EmbeddingUnavailableError();
      },
    });
    await expect(
      search(db, context, { query: "rust", viewerToken: VIEWER }, deps),
    ).rejects.toMatchObject({
      name: "QueryEmbeddingUnavailableError",
      message: "query embedding unavailable (key_missing) — free-word search cannot run",
    });
  });

  it("a missing vector (one text in, none out) surfaces the same way", async () => {
    const { recorded, deps } = makeDeps({ embed: async () => [] });
    await expect(
      search(db, context, { query: "rust", viewerToken: VIEWER }, deps),
    ).rejects.toMatchObject({
      name: "QueryEmbeddingUnavailableError",
      message: "query embedding unavailable (degraded_response) — free-word search cannot run",
    });
    expect(recorded).toHaveLength(0);
  });

  it("an embedder that stays silent past the limit names timeout and logs nothing", async () => {
    const { recorded, deps } = makeDeps({ embed: silentEmbedder, queryEmbeddingTimeoutMs: 5 });
    await expect(
      search(db, context, { query: "rust", viewerToken: VIEWER }, deps),
    ).rejects.toMatchObject({
      name: "QueryEmbeddingUnavailableError",
      message: "query embedding unavailable (timeout) — free-word search cannot run",
    });
    expect(recorded).toHaveLength(0);
  });
});

describe("input validation", () => {
  it("refuses a non-positive limit before any embed call or read", async () => {
    let embedCallCount = 0;
    const { deps } = makeDeps({
      embed: async (texts: string[]) => {
        embedCallCount += 1;
        return texts.map(() => [0.1]);
      },
    });
    await expect(
      search(db, context, { query: "rust", viewerToken: VIEWER, limit: 0 }, deps),
    ).rejects.toThrow(RangeError);
    expect(embedCallCount).toBe(0);
  });
});

describe("distinct-owner impression mapping", () => {
  it("logs ONE row per distinct returned owner: best chunk's rank/score, person as token, job as id", async () => {
    state.chunkRows = [
      chunk("c1", "person", PERSON_A, 0.9),
      chunk("c2", "person", PERSON_A, 0.8), // same owner — no second row
      chunk("c3", "job", JOB, 0.7),
      chunk("c4", "person", PERSON_B, 0.6),
    ];
    state.tokens = new Map([
      [PERSON_A, TOKEN_A],
      [PERSON_B, TOKEN_B],
    ]);
    const { recorded, deps } = makeDeps();

    const hits = await search(db, context, { query: "rust", viewerToken: VIEWER }, deps);

    expect(hits.map((hit) => hit.id)).toEqual(["c1", "c2", "c3", "c4"]);
    // The token projection is asked exactly for the distinct person owners.
    expect(state.tokenCalls).toEqual([[PERSON_A, PERSON_B]]);
    // Exactly one recordImpressions call, one row per distinct owner.
    expect(recorded).toHaveLength(1);
    const rows = recorded[0] as ImpressionInput[];
    const setHash = createHash("sha256").update([TOKEN_A, JOB, TOKEN_B].join("\n")).digest("hex");
    expect(rows).toEqual([
      {
        viewerToken: VIEWER,
        itemKind: "person",
        itemRef: TOKEN_A,
        surface: "search",
        rank: 0,
        setHash,
        rankerVersion: SEARCH_RANKER_VERSION,
        score: 0.9,
        provenance: "observed",
        occurredAt: NOW,
      },
      {
        viewerToken: VIEWER,
        itemKind: "job",
        itemRef: JOB,
        surface: "search",
        rank: 2,
        setHash,
        rankerVersion: SEARCH_RANKER_VERSION,
        score: 0.7,
        provenance: "observed",
        occurredAt: NOW,
      },
      {
        viewerToken: VIEWER,
        itemKind: "person",
        itemRef: TOKEN_B,
        surface: "search",
        rank: 3,
        setHash,
        rankerVersion: SEARCH_RANKER_VERSION,
        score: 0.6,
        provenance: "observed",
        occurredAt: NOW,
      },
    ]);
  });

  it("threads a caller surface through to the log", async () => {
    state.chunkRows = [chunk("c1", "job", JOB, 0.9)];
    const { recorded, deps } = makeDeps();
    await search(db, context, { query: "rust", viewerToken: VIEWER, surface: "mcp:search" }, deps);
    expect(recorded[0]?.[0]?.surface).toBe("mcp:search");
  });

  it("an empty result logs nothing and returns []", async () => {
    state.chunkRows = [];
    const { recorded, deps } = makeDeps();
    expect(await search(db, context, { query: "rust", viewerToken: VIEWER }, deps)).toEqual([]);
    expect(recorded).toHaveLength(0);
    expect(state.tokenCalls).toHaveLength(0);
  });
});

describe("unresolved person owners", () => {
  it("chunks of a person without a resolvable subject_token are excluded; logged set = returned set", async () => {
    state.chunkRows = [
      chunk("c1", "person", PERSON_A, 0.9), // vanished — no token row
      chunk("c2", "job", JOB, 0.8),
      chunk("c3", "person", PERSON_B, 0.7),
    ];
    state.tokens = new Map([[PERSON_B, TOKEN_B]]);
    const { recorded, deps } = makeDeps();

    const hits = await search(db, context, { query: "rust", viewerToken: VIEWER }, deps);

    expect(hits.map((hit) => hit.id)).toEqual(["c2", "c3"]);
    const rows = recorded[0] as ImpressionInput[];
    // Ranks are positions in the RETURNED (filtered) list — byte-identical sets.
    expect(rows.map((row) => [row.itemKind, row.itemRef, row.rank])).toEqual([
      ["job", JOB, 0],
      ["person", TOKEN_B, 1],
    ]);
  });

  it("returns [] and logs nothing when every owner is unresolvable", async () => {
    state.chunkRows = [chunk("c1", "person", PERSON_A, 0.9)];
    state.tokens = new Map();
    const { recorded, deps } = makeDeps();
    expect(await search(db, context, { query: "rust", viewerToken: VIEWER }, deps)).toEqual([]);
    expect(recorded).toHaveLength(0);
  });
});

describe("exposure-or-fail (ADR-0072)", () => {
  it("a rejecting impressions writer fails the whole call", async () => {
    state.chunkRows = [chunk("c1", "job", JOB, 0.9)];
    const { deps } = makeDeps({
      recordImpressions: async () => {
        throw new Error("impressions unavailable");
      },
    });
    await expect(search(db, context, { query: "rust", viewerToken: VIEWER }, deps)).rejects.toThrow(
      "impressions unavailable",
    );
  });
});
