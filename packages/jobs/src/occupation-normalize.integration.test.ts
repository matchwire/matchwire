import type { NormalizeOccupationsInput, OccupationNormalization } from "@matchwire/agent";
import {
  closeDb,
  createOccupationFromText,
  EMBEDDING_DIMENSIONS,
  llmSpendByLaneForDay,
  markOccupationNormalized,
  occupationMerges,
  occupations,
  suggestibleOccupations,
} from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { EMBEDDING_MODEL } from "@matchwire/rag";
import { asc, eq, sql } from "drizzle-orm";
import type { JobHelpers } from "graphile-worker";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  OCCUPATION_NORMALIZE_TASK,
  type OccupationNormalizeDeps,
  occupationNormalizeFailureMessage,
  occupationNormalizeLogLine,
  runOccupationNormalize,
  runOccupationNormalizeTask,
} from "./occupation-normalize";
import { taskList } from "./tasks";

const NOW = new Date("2026-09-20T20:00:00Z"); // clock-free: the runner receives now: () => NOW and the ledger date also uses NOW
const SENTINEL = "SENTINEL-7f3a";

/** The fake model's dictionary; a word outside it is answered as an occupation with generic names. */
const DICTIONARY: Record<string, OccupationNormalization["items"][number]["names"]> = {
  情シス: { en: "corporate IT staff", ja: "情シス", zhHans: "企业IT", zhHant: "企業IT" },
  "product manger": {
    en: "product manager",
    ja: "プロダクトマネージャー",
    zhHans: "产品经理",
    zhHant: "產品經理",
  },
  経理: { en: "accountant", ja: "経理", zhHans: "会计", zhHant: "會計" },
};
const NOT_OCCUPATIONS = new Set(["山田太郎", "asdfgh"]);

const answer =
  (skip: ReadonlySet<string> = new Set()) =>
  async (input: NormalizeOccupationsInput): Promise<OccupationNormalization> => ({
    items: input.items
      .filter((item) => !skip.has(item.text))
      .map((item) => {
        const junk = NOT_OCCUPATIONS.has(item.text);
        return {
          id: item.id,
          lang: /[぀-ヿ一-鿿]/.test(item.text) ? "ja" : "en",
          names: junk
            ? { en: item.text, ja: item.text, zhHans: item.text, zhHant: item.text }
            : (DICTIONARY[item.text] ?? {
                en: `${item.text} specialist`,
                ja: `${item.text}担当`,
                zhHans: `${item.text}专员`,
                zhHant: `${item.text}專員`,
              }),
          description: junk ? "" : `Works as ${item.text}. Handles the daily duties of the role.`,
          notAnOccupation: junk,
        };
      }),
  });

/** A deterministic unit vector per text. */
const fakeEmbed = async (texts: string[]): Promise<number[][]> =>
  texts.map((text) => {
    let seed = 0;
    for (const ch of text) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
    const vector = Array.from({ length: EMBEDDING_DIMENSIONS }, () => {
      seed = (seed * 1103515245 + 12345) >>> 0;
      return (seed >>> 8) / 0x1000000 - 0.5;
    });
    const norm = Math.hypot(...vector);
    return vector.map((v) => v / norm);
  });

let t: TestDb;
let savedDatabaseUrl: string | undefined;

const deps = (over: Partial<OccupationNormalizeDeps> = {}): OccupationNormalizeDeps => ({
  now: () => NOW,
  embed: fakeEmbed,
  model: "fake-embedder",
  normalize: { extract: answer() },
  ...over,
});

const typed = async (text: string) => (await createOccupationFromText(t.db, { text })).id;

const rowsById = async () =>
  new Map(
    (await t.db.select().from(occupations).orderBy(asc(occupations.id))).map(
      (row) => [row.id, row] as const,
    ),
  );

const suggestibleIds = async () =>
  (await t.db.select({ id: occupations.id }).from(occupations).where(suggestibleOccupations())).map(
    (row) => row.id,
  );

/** `count(*)` of every public table except the two this run may write. */
const otherTableCounts = async () => {
  const tables = (
    await t.db.execute<{ table_name: string }>(sql`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
        AND table_name NOT IN ('occupations', 'llm_spend_ledger')
      ORDER BY table_name`)
  ).rows.map((row) => row.table_name);
  const counts: Record<string, number> = {};
  for (const table of tables) {
    const [row] = (
      await t.db.execute<{ n: number }>(sql.raw(`SELECT count(*)::int AS n FROM "${table}"`))
    ).rows;
    counts[table] = row?.n ?? 0;
  }
  return counts;
};

beforeAll(async () => {
  t = await createTestDb();
  // The registered task body reaches the database through `getDb()`; point it at this file's clone.
  savedDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});
afterAll(async () => {
  await closeDb();
  if (savedDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = savedDatabaseUrl;
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
});

/** A tidied user-added row embedded with `vector` under `model`, dated `createdAt`. */
const tidied = async (
  text: string,
  vector: number[],
  createdAt: string,
  model = "fake-embedder",
): Promise<string> => {
  const id = await typed(text);
  await markOccupationNormalized(t.db, {
    id,
    names: { en: `${text} en`, ja: text, zhHans: `${text} hans`, zhHant: `${text} hant` },
    description: `Works as ${text}.`,
    notAnOccupation: false,
  });
  await t.db
    .update(occupations)
    .set({
      createdAt: new Date(createdAt),
      embedding: vector,
      embeddingModel: model,
      embeddingDims: EMBEDDING_DIMENSIONS,
    })
    .where(eq(occupations.id, id));
  return id;
};
const unit = (cos: number): number[] => {
  const vector = Array.from({ length: EMBEDDING_DIMENSIONS }, () => 0);
  vector[0] = cos;
  vector[1] = Math.sqrt(1 - cos * cos);
  return vector;
};
const fakeHelpers = (lines: string[]): JobHelpers =>
  ({
    logger: {
      info: (message: string) => {
        lines.push(message);
      },
      warn: () => {},
      error: () => {},
      debug: () => {},
    },
  }) as unknown as JobHelpers;

describe("occupation:normalize over a real database", () => {
  it("AC4 / AC16 — tidies once: the second run picks nothing, the marks and names are byte-identical, and only tidied occupations become suggestible", async () => {
    const it_ = await typed("情シス");
    const pm = await typed("product manger");
    const name = await typed("山田太郎");
    expect(await suggestibleIds()).toEqual([]);

    const first = await runOccupationNormalize(t.db, deps());
    expect(first).toMatchObject({
      picked: 3,
      attempts: 1,
      normalized: 2,
      notAnOccupation: 1,
      failed: 0,
      reembedded: 2,
    });
    const after = await rowsById();
    expect(after.get(it_)).toMatchObject({
      nameEn: "corporate IT staff",
      nameJa: "情シス",
      nameZhHans: "企业IT",
      nameZhHant: "企業IT",
      description: "Works as 情シス. Handles the daily duties of the role.",
      notAnOccupation: false,
      embeddingModel: "fake-embedder",
      embeddingDims: EMBEDDING_DIMENSIONS,
    });
    expect(after.get(it_)?.normalizedAt).not.toBeNull();
    expect(after.get(it_)?.embedding).not.toBeNull();
    // The name is not an occupation: typed text kept, no description, no vector, marked.
    expect(after.get(name)).toMatchObject({
      nameEn: "山田太郎",
      nameJa: "山田太郎",
      description: null,
      notAnOccupation: true,
      embedding: null,
    });
    expect(after.get(name)?.normalizedAt).not.toBeNull();
    expect((await suggestibleIds()).sort()).toEqual([it_, pm].sort());

    // Q7-a: the second run — even with a model that would answer differently — writes nothing.
    const second = await runOccupationNormalize(
      t.db,
      deps({
        normalize: {
          extract: async (input) => ({
            items: input.items.map((item) => ({
              id: item.id,
              lang: "en",
              names: { en: "changed", ja: "変更", zhHans: "变更", zhHant: "變更" },
              description: "Changed.",
              notAnOccupation: false,
            })),
          }),
        },
      }),
    );
    expect(second).toMatchObject({ picked: 0, attempts: 0, normalized: 0, reembedded: 0 });
    const again = await rowsById();
    for (const id of [it_, pm, name]) {
      expect(again.get(id)).toEqual(after.get(id));
    }
  });

  it("AC5 / AC11 — unanswered items wait for tomorrow and the ledger counts one attempt per batch", async () => {
    const words = Array.from({ length: 20 }, (_, i) => `word ${i + 1}`);
    const ids = new Map<string, string>();
    for (const word of words) ids.set(word, await typed(word));
    const skipped = new Set(["word 4", "word 12", "word 20"]);

    const first = await runOccupationNormalize(
      t.db,
      deps({ normalize: { extract: answer(skipped) } }),
    );
    expect(first).toMatchObject({
      picked: 20,
      attempts: 1,
      normalized: 17,
      failed: 3,
      reembedded: 17,
    });
    const rows = await rowsById();
    for (const word of skipped) {
      expect(rows.get(ids.get(word) ?? "")?.normalizedAt, word).toBeNull();
    }
    expect(await llmSpendByLaneForDay(t.db, NOW)).toEqual([
      { lane: "occupation_normalize", count: 1 },
    ]);

    const next = await runOccupationNormalize(t.db, deps());
    expect(next).toMatchObject({ picked: 3, attempts: 1, normalized: 3, failed: 0, reembedded: 3 });
    expect(await llmSpendByLaneForDay(t.db, NOW)).toEqual([
      { lane: "occupation_normalize", count: 2 },
    ]);
    expect([...(await rowsById()).values()].every((row) => row.normalizedAt !== null)).toBe(true);
  });

  it("AC10 / AC15 — the re-embed writes only the tidied occupations, and the run touches only the tidy's columns and the ledger", async () => {
    const pm = await typed("product manger");
    const junk = await typed("asdfgh");
    const before = await rowsById();
    const otherBefore = await otherTableCounts();
    const embedCalls: string[][] = [];

    await runOccupationNormalize(
      t.db,
      deps({
        embed: async (texts) => {
          embedCalls.push(texts);
          return await fakeEmbed(texts);
        },
      }),
    );
    // One embedding call, the tidied document of the one occupation, never the junk row's.
    expect(embedCalls).toHaveLength(1);
    expect(embedCalls[0]).toHaveLength(1);
    expect(embedCalls[0]?.[0]).toContain("occupation: product manager");
    expect(embedCalls[0]?.[0]).not.toContain("asdfgh");

    const after = await rowsById();
    const changed = new Set<string>();
    for (const id of [pm, junk]) {
      const a = before.get(id);
      const b = after.get(id);
      if (a === undefined || b === undefined) throw new Error("row vanished");
      for (const key of Object.keys(a) as (keyof typeof a)[]) {
        if (JSON.stringify(a[key]) !== JSON.stringify(b[key])) changed.add(key);
      }
    }
    expect([...changed].sort()).toEqual(
      [
        "nameEn",
        "nameJa",
        "nameZhHans",
        "nameZhHant",
        "description",
        "notAnOccupation",
        "normalizedAt",
        "embedding",
        "embeddingModel",
        "embeddingDims",
      ].sort(),
    );
    expect(after.get(pm)?.altLabels).toEqual([]);
    expect(after.get(pm)?.escoUri).toBeNull();
    expect(after.get(pm)?.createdAt).toEqual(before.get(pm)?.createdAt);
    expect(await otherTableCounts()).toEqual(otherBefore);
  });

  it("AC6 / AC14 — the all-failed night throws with counts only; result, log line and error carry no typed text and no id", async () => {
    const id = await typed(`${SENTINEL} designer`);
    const dead = deps({
      normalize: {
        extract: async () => {
          throw new Error(`provider refused ${SENTINEL}`);
        },
      },
    });
    let thrown: unknown;
    try {
      await runOccupationNormalizeTask(t.db, dead);
    } catch (error) {
      thrown = error;
    }
    expect(String(thrown)).toBe(
      "Error: occupation:normalize: 0 of 1 rows marked across 1 attempts",
    );
    expect(String(thrown)).not.toContain(SENTINEL);
    expect(String(thrown)).not.toContain(id);
    // Nothing marked: tomorrow picks the row up.
    expect(
      (await t.db.select().from(occupations).where(eq(occupations.id, id)))[0]?.normalizedAt,
    ).toBeNull();

    const result = await runOccupationNormalize(t.db, deps());
    const task = {
      ...result,
      merge: { compared: 0, merged: 0, deferred: 0, skipped: 0, refused: 0 },
    };
    for (const text of [
      JSON.stringify(task),
      occupationNormalizeLogLine(task),
      occupationNormalizeFailureMessage(result),
    ]) {
      expect(text).not.toContain(SENTINEL);
      expect(text).not.toContain(id);
    }
    expect(occupationNormalizeLogLine(task)).toBe(
      "occupation:normalize picked=1 attempts=1 normalized=1 notAnOccupation=0 failed=0 " +
        "reembedded=1 unembedded=0 lang=ja:0,en:1,zhHans:0,zhHant:0,other:0 " +
        "merge=compared:0,merged:0,deferred:0,skipped:0,refused:0",
    );
  });

  it("a night with nothing to tidy still folds a pair at the threshold: merge.merged 1, the newer row gone, one ledger row, no model call", async () => {
    const older = await tidied(`${SENTINEL} older`, unit(1), "2026-09-01T00:00:00Z");
    const newer = await tidied(`${SENTINEL} newer`, unit(0.99), "2026-09-02T00:00:00Z");
    let callCount = 0;
    const result = await runOccupationNormalizeTask(
      t.db,
      deps({
        normalize: {
          extract: async (input) => {
            callCount += 1;
            return await answer()(input);
          },
        },
      }),
    );
    expect(result).toMatchObject({
      picked: 0,
      attempts: 0,
      merge: { compared: 1, merged: 1, deferred: 0, skipped: 0, refused: 0 },
    });
    expect(callCount).toBe(0);
    const remaining = (await rowsById()).keys();
    expect([...remaining]).toEqual([older]);
    expect(await t.db.select().from(occupationMerges)).toMatchObject([
      { fromId: newer, intoId: older, embeddingModel: "fake-embedder", persons: 0, jobs: 0 },
    ]);
    for (const text of [JSON.stringify(result), occupationNormalizeLogLine(result)]) {
      expect(text).not.toContain(SENTINEL);
      expect(text).not.toContain(newer);
      expect(text).not.toContain(older);
    }
  });

  it("a chain of three rows through the real stage: the first night folds the newest into its nearest older row and defers the survivor (merge.deferred 1), the second night folds the rest, the third compares nothing", async () => {
    // cos(B,A) = 0.99; C sits 1.5θ from A and 0.5θ from B, so its nearest older row is B.
    const theta = Math.acos(0.99);
    const a = await tidied("a", unit(1), "2026-09-01T00:00:00Z");
    const b = await tidied("b", unit(0.99), "2026-09-02T00:00:00Z");
    const c = await tidied("c", unit(Math.cos(1.5 * theta)), "2026-09-03T00:00:00Z");
    const first = await runOccupationNormalizeTask(t.db, deps());
    expect(first.merge).toEqual({ compared: 2, merged: 1, deferred: 1, skipped: 0, refused: 0 });
    expect([...(await rowsById()).keys()].sort()).toEqual([a, b].sort());
    const second = await runOccupationNormalizeTask(t.db, deps());
    expect(second.merge).toEqual({ compared: 1, merged: 1, deferred: 0, skipped: 0, refused: 0 });
    expect([...(await rowsById()).keys()]).toEqual([a]);
    const third = await runOccupationNormalizeTask(t.db, deps());
    expect(third.merge).toEqual({ compared: 0, merged: 0, deferred: 0, skipped: 0, refused: 0 });
    expect((await t.db.select().from(occupationMerges)).map((entry) => entry.fromId)).toEqual([
      c,
      b,
    ]);
  });

  it("through the registered task with a fake logger: one line carrying `merge=compared:1,merged:1,…` and no name on a night with a pair, no line on a night with nothing", async () => {
    const quiet: string[] = [];
    await taskList[OCCUPATION_NORMALIZE_TASK]?.({}, fakeHelpers(quiet));
    expect(quiet).toEqual([]);

    // The registered body compares rows the RUNNING embedder made.
    const older = await tidied(
      `${SENTINEL} older`,
      unit(1),
      "2026-09-01T00:00:00Z",
      EMBEDDING_MODEL,
    );
    const newer = await tidied(
      `${SENTINEL} newer`,
      unit(0.99),
      "2026-09-02T00:00:00Z",
      EMBEDDING_MODEL,
    );
    const lines: string[] = [];
    await taskList[OCCUPATION_NORMALIZE_TASK]?.({}, fakeHelpers(lines));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe(
      "occupation:normalize picked=0 attempts=0 normalized=0 notAnOccupation=0 failed=0 " +
        "reembedded=0 unembedded=0 lang=ja:0,en:0,zhHans:0,zhHant:0,other:0 " +
        "merge=compared:1,merged:1,deferred:0,skipped:0,refused:0",
    );
    expect(lines[0]).not.toContain(SENTINEL);
    expect(lines[0]).not.toContain(newer);
    expect(lines[0]).not.toContain(older);
    expect([...(await rowsById()).keys()]).toEqual([older]);

    // The same night again: nothing to compare, nothing logged.
    const again: string[] = [];
    await taskList[OCCUPATION_NORMALIZE_TASK]?.({}, fakeHelpers(again));
    expect(again).toEqual([]);
  });
});
