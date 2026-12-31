import {
  CANDIDATE_PROFILE_VERSION,
  DESIRED_OCCUPATIONS_CEILING,
  JOB_POSTING_VERSION,
  type JobPosting,
  type OccupationRef,
  SUPPORTED_LOCALES,
} from "@matchwire/schema";
import { and, asc, eq, inArray, isNull, like, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import fc from "fast-check";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { deleteCandidateAccount } from "./candidate-account";
import { createCandidateProfile, saveCandidateProfileSections } from "./candidate-profile";
import { CHOKE_WRITE_PROTECTION } from "./choke-write-coverage";
import { deletePerson, type NonDbErasureEdges } from "./delete-person";
import * as dbIndex from "./index";
import { createJobPosting, saveJobPosting } from "./job-posting";
import { registerMatchDeclineCore } from "./match-declines";
import {
  buildOccupationDocument,
  createOccupationFromText,
  findOccupationMergeCandidates,
  mergeOccupationPair,
  OCCUPATION_MERGE_THRESHOLD,
  occupationMergeCandidateQuery,
  OCCUPATION_REPOINT_LOCK_TIMEOUT_MS,
  OccupationRepointContendedError,
  OccupationRepointRefusedError,
  occupationRepointStatements,
  OccupationUnknownError,
  repointOccupationReferences,
  requireOccupationRows,
  displayOccupationRefs,
  type EmbedOccupationTexts,
  getOccupationNames,
  listOccupationsAwaitingNormalization,
  markOccupationNormalized,
  OCCUPATION_NAMES_CHUNK,
  OCCUPATION_NORMALIZE_RUN_LIMIT,
  OCCUPATION_SEMANTIC_MAX_DISTANCE,
  OCCUPATION_SWEEP_GRACE_HOURS,
  occupationExactNameQuery,
  occupationNeighbourQuery,
  occupationSweepCandidates,
  OccupationTextInvalidError,
  reembedOccupations,
  resolveOrCreateOccupationRefs,
  searchOccupationsSemantic,
  suggestibleOccupations,
  sweepUnreferencedOccupations,
  upsertOccupationVocabulary,
} from "./occupations";
import {
  buildVocabularyEntries,
  parseEscoCsv,
  parseVocabularyFile,
} from "./scripts/occupation-data";
import {
  EMBEDDING_DIMENSIONS,
  jobs,
  jobVersions,
  matchDeclines,
  type OccupationLocale,
  occupationMerges,
  occupations,
  organizations,
  orgMemberships,
  persons,
  profileVersions,
} from "./schema";
import { createTestDb, first, recordingDb, type TestDb, truncateAll } from "./testing/harness";
import { observe, pair, until } from "./testing/lock-race";
import { withTransaction } from "./transaction";

/**
 * Real-database coverage uses the 25-entry fixture against the real choke point. It
 * runs through the same parse→merge→upsert path the
 * `import-occupations` CLI uses (the CLI adds only file reads + `getDb`),
 * so this suite is the subset-fixture proof of the import pipeline.
 */

const uri = (code: string) => `http://data.europa.eu/esco/occupation/mock-${code}`;

/** Subset ESCO CSV with English preferred labels and a one-line description per row (the six-column shape). */
const FIXTURE_CSV = `conceptUri,iscoGroup,preferredLabel,altLabels,hiddenLabels,description
${uri("sre")},2511,site reliability engineer,"site reliability expert",,"Works as a site reliability engineer."
${uri("backend")},2512,backend developer,,,"Works as a backend developer."
${uri("platform")},2512,platform engineer,,,"Works as a platform engineer."
${uri("infra")},3512,infrastructure engineer,,,"Works as a infrastructure engineer."
${uri("frontend")},2513,frontend developer,,"front end developer","Works as a frontend developer."
${uri("fullstack")},2512,full stack developer,,,"Works as a full stack developer."
${uri("mobile")},2512,mobile application developer,,,"Works as a mobile application developer."
${uri("data-eng")},2511,data engineer,,,"Works as a data engineer."
${uri("ml")},2511,machine learning engineer,,,"Works as a machine learning engineer."
${uri("data-analyst")},2511,data analyst,,,"Works as a data analyst."
${uri("data-sci")},2511,data scientist,,,"Works as a data scientist."
${uri("qa")},2519,software tester,,,"Works as a software tester."
${uri("security")},2529,ICT security specialist,,,"Works as a ICT security specialist."
${uri("embedded")},2512,embedded systems engineer,,,"Works as a embedded systems engineer."
${uri("corp-it")},1330,ICT operations manager,,,"Works as a ICT operations manager."
${uri("em")},1330,engineering manager,,,"Works as a engineering manager."
${uri("pdm")},2421,product manager,,,"Works as a product manager."
${uri("pjm")},1219,project manager,,,"Works as a project manager."
${uri("designer")},2166,user interface designer,,,"Works as a user interface designer."
${uri("sales")},3322,commercial sales representative,,,"Works as a commercial sales representative."
${uri("cs")},2434,client relations manager,,,"Works as a client relations manager."
${uri("hr")},2423,human resources officer,,,"Works as a human resources officer."
${uri("accounting")},2411,accountant,,,"Works as a accountant."
${uri("marketing")},2431,marketing specialist,,,"Works as a marketing specialist."
${uri("support")},3512,ICT help desk agent,,,"Works as a ICT help desk agent."
`;

/** The mock's ja labels + house synonyms (OCC_VOCAB), keyed to the URIs. */
const FIXTURE_JA = JSON.stringify({
  source: "ja-test",
  occupations: {
    [uri("sre")]: {
      preferred: "SRE（サイト信頼性エンジニア）",
      synonyms: ["SRE", "サイトリライアビリティエンジニア", "信頼性エンジニア"],
    },
    [uri("backend")]: {
      preferred: "バックエンドエンジニア",
      synonyms: ["サーバーサイドエンジニア", "サーバサイドエンジニア", "APIエンジニア"],
    },
    [uri("platform")]: {
      preferred: "プラットフォームエンジニア",
      synonyms: ["基盤エンジニア", "DevOpsエンジニア", "開発基盤"],
    },
    [uri("infra")]: {
      preferred: "インフラエンジニア",
      synonyms: ["クラウドエンジニア", "サーバーエンジニア", "ネットワークエンジニア"],
    },
    [uri("frontend")]: {
      preferred: "フロントエンドエンジニア",
      synonyms: ["Webフロントエンド", "UIエンジニア", "マークアップエンジニア"],
    },
    [uri("fullstack")]: {
      preferred: "フルスタックエンジニア",
      synonyms: ["Webエンジニア", "ウェブエンジニア"],
    },
    [uri("mobile")]: {
      preferred: "モバイルアプリエンジニア",
      synonyms: ["iOSエンジニア", "Androidエンジニア", "アプリエンジニア"],
    },
    [uri("data-eng")]: {
      preferred: "データエンジニア",
      synonyms: ["データ基盤エンジニア", "ETLエンジニア"],
    },
    [uri("ml")]: { preferred: "機械学習エンジニア", synonyms: ["MLエンジニア", "AIエンジニア"] },
    [uri("data-analyst")]: {
      preferred: "データアナリスト",
      synonyms: ["BIアナリスト", "分析担当"],
    },
    [uri("data-sci")]: { preferred: "データサイエンティスト", synonyms: [] },
    [uri("qa")]: {
      preferred: "QAエンジニア（品質保証）",
      synonyms: ["QA", "テストエンジニア", "品質保証", "テスター"],
    },
    [uri("security")]: {
      preferred: "セキュリティエンジニア",
      synonyms: ["情報セキュリティ", "セキュリティアナリスト"],
    },
    [uri("embedded")]: {
      preferred: "組み込みエンジニア",
      synonyms: ["組込みエンジニア", "ファームウェアエンジニア", "制御ソフトエンジニア"],
    },
    [uri("corp-it")]: {
      preferred: "社内SE（情報システム）",
      synonyms: ["社内SE", "情シス", "コーポレートIT"],
    },
    [uri("em")]: {
      preferred: "エンジニアリングマネージャー",
      synonyms: ["EM", "開発マネージャー"],
    },
    [uri("pdm")]: {
      preferred: "プロダクトマネージャー",
      synonyms: ["PdM", "プロダクトオーナー"],
    },
    [uri("pjm")]: { preferred: "プロジェクトマネージャー", synonyms: ["PM", "PMO"] },
    [uri("designer")]: {
      preferred: "UI/UXデザイナー",
      synonyms: ["UIデザイナー", "UXデザイナー", "プロダクトデザイナー", "Webデザイナー"],
    },
    [uri("sales")]: {
      preferred: "法人営業",
      synonyms: ["営業", "フィールドセールス", "アカウント営業"],
    },
    [uri("cs")]: { preferred: "カスタマーサクセス", synonyms: ["CS", "カスタマーサポート"] },
    [uri("hr")]: { preferred: "人事", synonyms: ["採用担当", "リクルーター", "HR"] },
    // 会計士 mirrors a Wikidata-sourced ja label merged in as a synonym.
    [uri("accounting")]: { preferred: "経理", synonyms: ["財務", "経理事務", "会計士"] },
    [uri("marketing")]: {
      preferred: "マーケティング",
      synonyms: ["デジタルマーケティング", "グロースマーケター"],
    },
    [uri("support")]: {
      preferred: "テクニカルサポート",
      synonyms: ["ヘルプデスク", "サポートエンジニア"],
    },
  },
});

/**
 * zh vocabulary subset: each side is its own independent translation file —
 * the platform occupation is deliberately absent from both, covering the EN
 * display fallback for zh locales.
 */
const FIXTURE_ZH_HANS = JSON.stringify({
  source: "zh-test",
  occupations: {
    [uri("backend")]: { preferred: "后端工程师", synonyms: ["服务端工程师"] },
    [uri("accounting")]: { preferred: "会计", synonyms: [] },
  },
});

const FIXTURE_ZH_HANT = JSON.stringify({
  source: "zh-test",
  occupations: {
    [uri("backend")]: { preferred: "後端工程師", synonyms: ["伺服器端工程師"] },
    [uri("accounting")]: { preferred: "會計", synonyms: [] },
  },
});

const FIXTURE_JA_PARSED = parseVocabularyFile(FIXTURE_JA);
const FIXTURE_ZH_HANS_PARSED = parseVocabularyFile(FIXTURE_ZH_HANS);
const FIXTURE_ZH_HANT_PARSED = parseVocabularyFile(FIXTURE_ZH_HANT);
const FIXTURE_ENTRIES = buildVocabularyEntries(parseEscoCsv(FIXTURE_CSV), [
  { locale: "ja", vocabulary: FIXTURE_JA_PARSED },
  { locale: "zh-Hans", vocabulary: FIXTURE_ZH_HANS_PARSED },
  { locale: "zh-Hant", vocabulary: FIXTURE_ZH_HANT_PARSED },
]);

describe("occupation vocabulary", () => {
  let t: TestDb;

  beforeAll(async () => {
    t = await createTestDb();
  });

  afterAll(async () => {
    await t.drop();
  });

  beforeEach(async () => {
    await truncateAll(t.db);
    await upsertOccupationVocabulary(t.db, { entries: FIXTURE_ENTRIES });
  });

  describe("import pipeline (the CLI's parse→merge→upsert path on the subset fixture)", () => {
    it("imports the expected rows", async () => {
      // beforeEach already ran one import: one row per fixture entry, and
      // nothing else — the vocabulary is one table (ADR-0237 Decision 2).
      const occupationCountResult = await t.db.execute(
        sql`SELECT count(*)::int AS n FROM occupations`,
      );
      expect((first(occupationCountResult.rows) as { n: number }).n).toBe(25);
    });

    it("re-run converges: the same 25 rows upserted in place, nothing invalidated, nothing else written", async () => {
      const stored = async () =>
        await t.db.select().from(occupations).orderBy(asc(occupations.escoUri));
      const before = await stored();
      const result = await upsertOccupationVocabulary(t.db, {
        entries: FIXTURE_ENTRIES,
      });
      expect(result).toMatchObject({ occupations: 25, embeddingsInvalidated: 0 });
      expect(Object.keys(result).sort()).toEqual([
        "embeddingsInvalidated",
        "occupations",
        "pendingEmbeddings",
      ]);
      expect(before).toHaveLength(25);
      expect(await stored()).toEqual(before);
    });

    it("an ESCO row lands in the one-table shape: four display names from the preferred labels, tidied at import, nothing embedded", async () => {
      const rows = await t.db.execute(
        sql`SELECT esco_uri, name_en, name_ja, name_zh_hans, name_zh_hant,
                   normalized_at IS NOT NULL AS tidied, not_an_occupation, embedding IS NULL AS unembedded
              FROM occupations WHERE esco_uri IN (${uri("backend")}, ${uri("platform")}) ORDER BY esco_uri`,
      );
      expect(rows.rows).toEqual([
        {
          esco_uri: uri("backend"),
          name_en: "backend developer",
          name_ja: "バックエンドエンジニア",
          name_zh_hans: "后端工程师",
          name_zh_hant: "後端工程師",
          tidied: true,
          not_an_occupation: false,
          unembedded: true,
        },
        {
          esco_uri: uri("platform"),
          name_en: "platform engineer",
          name_ja: "プラットフォームエンジニア",
          // No zh preferred label in the fixture for this row: English stands in.
          name_zh_hans: "platform engineer",
          name_zh_hant: "platform engineer",
          tidied: true,
          not_an_occupation: false,
          unembedded: true,
        },
      ]);
    });

    it("re-run keeps every number and tidied time, and a renamed label converges the display name", async () => {
      const before = await t.db.execute(
        sql`SELECT esco_uri, id, normalized_at FROM occupations ORDER BY esco_uri`,
      );
      expect(before.rows).toHaveLength(25);
      // The same entries again, and the SRE row with its English name changed
      // upstream — the way a newer ESCO release lands.
      const renamed = FIXTURE_ENTRIES.map((entry) =>
        entry.escoUri === uri("sre")
          ? { ...entry, names: { ...entry.names, en: "site reliability engineer (SRE)" } }
          : entry,
      );
      await upsertOccupationVocabulary(t.db, { entries: renamed });
      const after = await t.db.execute(
        sql`SELECT esco_uri, id, normalized_at, name_en FROM occupations ORDER BY esco_uri`,
      );
      expect(
        (after.rows as Array<{ esco_uri: string; id: string; normalized_at: Date }>).map(
          ({ esco_uri, id, normalized_at }) => ({ esco_uri, id, normalized_at }),
        ),
      ).toEqual(before.rows);
      const sre = (after.rows as Array<{ esco_uri: string; name_en: string }>).find(
        (row) => row.esco_uri === uri("sre"),
      );
      expect(sre?.name_en).toBe("site reliability engineer (SRE)");
    });
  });

  describe("getOccupationNames — the one display-name read", () => {
    const COLUMN_OF = { en: "en", ja: "ja", "zh-Hans": "zhHans", "zh-Hant": "zhHant" } as const;

    async function idOf(escoUri: string): Promise<string> {
      const [row] = await t.db
        .select({ id: occupations.id })
        .from(occupations)
        .where(eq(occupations.escoUri, escoUri));
      if (row === undefined) throw new Error(`no occupation row for ${escoUri}`);
      return row.id;
    }

    it("each UI locale reads its own column — zh-Hans / zh-Hant never fall to en (AC-1: an ESCO row)", async () => {
      const backendId = await idOf(uri("backend"));
      const expected = {
        en: "backend developer",
        ja: "バックエンドエンジニア",
        zhHans: "后端工程师",
        zhHant: "後端工程師",
      } as const;
      for (const locale of SUPPORTED_LOCALES) {
        const names = await getOccupationNames(t.db, { ids: [backendId], locale });
        expect(names.get(backendId), locale).toBe(expected[COLUMN_OF[locale]]);
      }
    });

    it("a user-added row (untidied, normalized_at NULL) resolves to the typed word in every locale, and a tidied row to the tidy's four names (AC-1)", async () => {
      const typed = await createOccupationFromText(t.db, { text: "grill master" });
      const untidied = await t.db
        .select({ normalizedAt: occupations.normalizedAt })
        .from(occupations)
        .where(eq(occupations.id, typed.id));
      expect(untidied[0]?.normalizedAt).toBeNull();
      for (const locale of SUPPORTED_LOCALES) {
        const names = await getOccupationNames(t.db, { ids: [typed.id], locale });
        expect(names.get(typed.id), locale).toBe("grill master");
      }
      const tidy = { en: "grill cook", ja: "グリル料理人", zhHans: "烧烤厨师", zhHant: "燒烤廚師" };
      expect(
        await markOccupationNormalized(t.db, {
          id: typed.id,
          names: tidy,
          description: null,
          notAnOccupation: false,
        }),
      ).toEqual({ applied: true });
      for (const locale of SUPPORTED_LOCALES) {
        const names = await getOccupationNames(t.db, { ids: [typed.id], locale });
        expect(names.get(typed.id), locale).toBe(tidy[COLUMN_OF[locale]]);
      }
    });

    it('locale "all" answers the four columns; unknown numbers and non-uuid strings are absent; duplicates fold (AC-2, AC-3)', async () => {
      const backendId = await idOf(uri("backend"));
      const platformId = await idOf(uri("platform"));
      const ghost = "00000000-0000-4000-8000-000000000000";
      const names = await getOccupationNames(t.db, {
        ids: [backendId, platformId, ghost, "not-a-uuid", backendId],
        locale: "all",
      });
      expect(names.get(backendId)).toEqual({
        en: "backend developer",
        ja: "バックエンドエンジニア",
        zhHans: "后端工程师",
        zhHant: "後端工程師",
      });
      expect(names.get(platformId)).toEqual({
        en: "platform engineer",
        ja: "プラットフォームエンジニア",
        zhHans: "platform engineer",
        zhHant: "platform engineer",
      });
      expect(names.has(ghost)).toBe(false);
      expect(names.has("not-a-uuid")).toBe(false);
      expect(names.size).toBe(2);
      const single = await getOccupationNames(t.db, { ids: [ghost, "not-a-uuid"], locale: "ja" });
      expect(single.size).toBe(0);
    });

    it("a set past one slice is read whole — nothing is silently cut (AC-3)", async () => {
      const count = OCCUPATION_NAMES_CHUNK + 20;
      await upsertOccupationVocabulary(t.db, {
        entries: Array.from({ length: count }, (_, index) => ({
          escoUri: `http://data.europa.eu/esco/occupation/test-bulk-${index}`,
          names: {
            en: `bulk ${index}`,
            ja: `一括 ${index}`,
            zhHans: `批量 ${index}`,
            zhHant: `批量 ${index}`,
          },
        })),
      });
      const ids = (
        await t.db
          .select({ id: occupations.id })
          .from(occupations)
          .where(like(occupations.escoUri, "http://data.europa.eu/esco/occupation/test-bulk-%"))
      ).map((row) => row.id);
      expect(ids).toHaveLength(count);
      const names = await getOccupationNames(t.db, { ids, locale: "ja" });
      expect(names.size).toBe(count);
      expect([...names.values()].every((name) => name.startsWith("一括 "))).toBe(true);
      expect(await getOccupationNames(t.db, { ids: [], locale: "ja" })).toEqual(new Map());
    });

    it("displayOccupationRefs: the locale's column, else the stored name, else the number — in input order (AC-4)", async () => {
      const backendId = await idOf(uri("backend"));
      const ghost = "00000000-0000-4000-8000-000000000000";
      const nameless = "00000000-0000-4000-8000-000000000001";
      const shown = await displayOccupationRefs(t.db, {
        refs: [
          { id: ghost, name: "Original label" },
          { id: backendId, name: "typed backend" },
          { id: nameless },
          { id: backendId },
        ],
        locale: "zh-Hant",
      });
      expect(shown).toEqual([
        { id: ghost, name: "Original label" },
        { id: backendId, name: "後端工程師" },
        { id: nameless, name: nameless },
        { id: backendId, name: "後端工程師" },
      ]);
      expect(await displayOccupationRefs(t.db, { refs: [], locale: "en" })).toEqual([]);
    });
  });
});

describe("unselected candidates and occupation limits", () => {
  let t: TestDb;

  beforeAll(async () => {
    t = await createTestDb();
  });

  afterAll(async () => {
    await t.drop();
  });

  beforeEach(async () => {
    await truncateAll(t.db);
    await upsertOccupationVocabulary(t.db, { entries: FIXTURE_ENTRIES });
  });

  describe("embedding fill, invalidation, tidied mark and suggestibility", () => {
    /** A deterministic unit vector per text — the same text always embeds the same way. */
    const fakeEmbed = async (texts: string[]): Promise<number[][]> =>
      texts.map((text) => {
        let seed = 0;
        for (const ch of text) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
        const vector = Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) => {
          seed = (seed * 1103515245 + 12345) >>> 0;
          return ((seed >>> 8) / 0x1000000 - 0.5) * (i % 7 === 0 ? 1 : 0.1);
        });
        const norm = Math.hypot(...vector);
        return vector.map((v) => v / norm);
      });

    const embeddingState = async () =>
      (
        await t.db
          .select({
            escoUri: occupations.escoUri,
            embedded: sql<boolean>`${occupations.embedding} IS NOT NULL`,
            model: occupations.embeddingModel,
            dims: occupations.embeddingDims,
          })
          .from(occupations)
          .orderBy(occupations.escoUri)
      ).map((row) => [row.escoUri, row.embedded, row.model, row.dims] as const);

    // User submissions start with identical names in all four locales.
    const insertUserRow = async (
      word: string,
      extra: Partial<typeof occupations.$inferInsert> = {},
    ) =>
      first(
        await t.db
          .insert(occupations)
          .values({ nameEn: word, nameJa: word, nameZhHans: word, nameZhHant: word, ...extra })
          .returning({ id: occupations.id }),
      ).id;

    it("AC14 — `missing` fills only the rows without an embedding that the tidy did not reject, in batches, recording the embedder", async () => {
      const rejected = await insertUserRow("spam", {
        normalizedAt: new Date(),
        notAnOccupation: true,
      });
      const pending = await insertUserRow("Internal IT");
      const calls: number[] = [];
      const embed = async (texts: string[]) => {
        calls.push(texts.length);
        return fakeEmbed(texts);
      };
      const first_ = await reembedOccupations(t.db, {
        where: "missing",
        embed,
        model: "fake-model",
        batchSize: 10,
      });
      // 25 ESCO rows + the untidied user row; the rejected row stays out.
      expect(first_.embedded).toBe(26);
      expect(calls).toEqual([10, 10, 6]);
      const state = await embeddingState();
      expect(state.filter(([, embedded]) => embedded)).toHaveLength(26);
      expect(
        state.every(
          ([, embedded, model, dims]) => !embedded || (model === "fake-model" && dims === 1536),
        ),
      ).toBe(true);
      const rows = await t.db
        .select({
          id: occupations.id,
          embedded: sql<boolean>`${occupations.embedding} IS NOT NULL`,
        })
        .from(occupations)
        .where(inArray(occupations.id, [rejected, pending]));
      expect(new Map(rows.map((r) => [r.id, r.embedded]))).toEqual(
        new Map([
          [rejected, false],
          [pending, true],
        ]),
      );
      // A second `missing` run has nothing left to do.
      expect(
        (await reembedOccupations(t.db, { where: "missing", embed, model: "fake-model" })).embedded,
      ).toBe(0);
      // `{ ids }` rebuilds the named rows whether or not they carry a vector.
      const before = first(
        await t.db
          .select({ e: occupations.embedding })
          .from(occupations)
          .where(eq(occupations.id, pending)),
      ).e;
      const rebuilt = await reembedOccupations(t.db, {
        where: { ids: [pending, rejected] },
        embed: async (texts) => await fakeEmbed(texts.map((x) => `${x}!`)),
        model: "fake-model-2",
      });
      expect(rebuilt.embedded).toBe(2);
      const after = await t.db
        .select({ id: occupations.id, e: occupations.embedding, model: occupations.embeddingModel })
        .from(occupations)
        .where(inArray(occupations.id, [pending, rejected]));
      for (const row of after) {
        expect(row.model).toBe("fake-model-2");
        expect(row.e).not.toEqual(before);
      }
      expect(
        (await reembedOccupations(t.db, { where: { ids: [] }, embed, model: "x" })).embedded,
      ).toBe(0);
    });

    it("AC14 — a vector count or width that does not match throws before anything is written; an embed failure propagates and the rows stay NULL", async () => {
      await expect(
        reembedOccupations(t.db, {
          where: "missing",
          embed: async (texts) => (await fakeEmbed(texts)).slice(1),
          model: "fake-model",
        }),
      ).rejects.toThrow(/returned 24 vectors for 25 documents/);
      await expect(
        reembedOccupations(t.db, {
          where: "missing",
          embed: async (texts) => texts.map(() => [0.1, 0.2, 0.3]),
          model: "fake-model",
        }),
      ).rejects.toThrow(/3-dimension vector; the column is 1536/);
      await expect(
        reembedOccupations(t.db, {
          where: "missing",
          embed: async () => {
            throw new Error("provider down");
          },
          model: "fake-model",
        }),
      ).rejects.toThrow(/provider down/);
      expect((await embeddingState()).every(([, embedded]) => !embedded)).toBe(true);
    });

    it("AC14 — a row whose material changed while its document was being embedded is skipped, stays NULL, and is not counted", async () => {
      const racing = await insertUserRow("Internal IT");
      const embed = async (texts: string[]) => {
        // The tidy lands between the read and the write of this batch.
        await t.db
          .update(occupations)
          .set({ nameEn: "corporate IT" })
          .where(eq(occupations.id, racing));
        return fakeEmbed(texts);
      };
      const result = await reembedOccupations(t.db, {
        where: "missing",
        embed,
        model: "fake-model",
      });
      expect(result.embedded).toBe(25);
      const row = first(await t.db.select().from(occupations).where(eq(occupations.id, racing)));
      expect(row.nameEn).toBe("corporate IT");
      expect(row.embedding).toBeNull();
      expect(row.embeddingModel).toBeNull();
      // The next pass embeds the new material.
      expect(
        (
          await reembedOccupations(t.db, {
            where: "missing",
            embed: fakeEmbed,
            model: "fake-model",
          })
        ).embedded,
      ).toBe(1);
    });

    it("AC13 — the import keeps an embedding whose material is unchanged and clears the ones whose names, description or alternates changed", async () => {
      await reembedOccupations(t.db, { where: "missing", embed: fakeEmbed, model: "fake-model" });
      const same = await upsertOccupationVocabulary(t.db, { entries: FIXTURE_ENTRIES });
      expect(same.embeddingsInvalidated).toBe(0);
      expect(same.pendingEmbeddings).toBe(0);
      expect((await embeddingState()).every(([, embedded]) => embedded)).toBe(true);

      const changed = FIXTURE_ENTRIES.map((entry) => {
        if (entry.escoUri === uri("sre") && entry.names !== undefined) {
          return { ...entry, names: { ...entry.names, en: "site reliability engineer (SRE)" } };
        }
        if (entry.escoUri === uri("backend"))
          return { ...entry, description: "Builds the server side." };
        if (entry.escoUri === uri("platform"))
          return { ...entry, altLabels: ["platform developer"] };
        return entry;
      });
      const result = await upsertOccupationVocabulary(t.db, { entries: changed });
      expect(result.embeddingsInvalidated).toBe(3);
      expect(result.pendingEmbeddings).toBe(3);
      const state = new Map(
        (await embeddingState()).map(([u, embedded, model]) => [u, [embedded, model]]),
      );
      expect(state.get(uri("sre"))).toEqual([false, null]);
      expect(state.get(uri("backend"))).toEqual([false, null]);
      expect(state.get(uri("platform"))).toEqual([false, null]);
      expect(state.get(uri("infra"))).toEqual([true, "fake-model"]);
      // The material itself converged, and the document reflects it.
      const backend = first(
        await t.db
          .select()
          .from(occupations)
          .where(eq(occupations.escoUri, uri("backend"))),
      );
      expect(backend.description).toBe("Builds the server side.");
      expect(buildOccupationDocument(backend)).toContain("description: Builds the server side.");
      // Re-running the changed entries invalidates nothing more.
      expect(
        (await upsertOccupationVocabulary(t.db, { entries: changed })).embeddingsInvalidated,
      ).toBe(0);
    });

    // Compare fields that the rebuild must leave untouched.
    const materialSnapshot = async () =>
      await t.db
        .select({
          id: occupations.id,
          escoUri: occupations.escoUri,
          nameEn: occupations.nameEn,
          nameJa: occupations.nameJa,
          nameZhHans: occupations.nameZhHans,
          nameZhHant: occupations.nameZhHant,
          description: occupations.description,
          altLabels: occupations.altLabels,
          normalizedAt: occupations.normalizedAt,
          notAnOccupation: occupations.notAnOccupation,
        })
        .from(occupations)
        .orderBy(asc(occupations.id));

    const recordOf = async () =>
      new Map(
        (
          await t.db
            .select({
              id: occupations.id,
              model: occupations.embeddingModel,
              embedding: occupations.embedding,
            })
            .from(occupations)
        ).map((row) => [row.id, { model: row.model, embedding: row.embedding }]),
      );

    it("AC5 — `stale` remakes only the rows another embedder made, writes nothing but the three embedding columns, and `all` remakes every row the tidy did not reject", async () => {
      const tidiedUser = await insertUserRow("PdM", {
        normalizedAt: new Date(),
        description: "Owns the product.",
        altLabels: ["product manager"],
      });
      const rejected = await insertUserRow("spam", {
        normalizedAt: new Date(),
        notAnOccupation: true,
      });
      // The world before the embedder changed: everything by embedder A (the
      // rejected row too — the `{ ids }` form embeds regardless), and one row
      // added afterwards that has no vector yet ("missing", never "stale").
      await reembedOccupations(t.db, { where: "missing", embed: fakeEmbed, model: "embedder-a" });
      await reembedOccupations(t.db, {
        where: { ids: [rejected] },
        embed: fakeEmbed,
        model: "embedder-a",
      });
      const untidied = await insertUserRow("Internal IT");
      // Two rows already remade by the running embedder B, with a vector the
      // fake below would not produce — so "untouched" is observable.
      const [sre, backend] = (
        await t.db
          .select({ id: occupations.id })
          .from(occupations)
          .where(inArray(occupations.escoUri, [uri("sre"), uri("backend")]))
          .orderBy(asc(occupations.escoUri))
      ).map((row) => row.id);
      if (sre === undefined || backend === undefined) throw new Error("fixture rows missing");
      await reembedOccupations(t.db, {
        where: { ids: [sre, backend] },
        embed: async (texts) => await fakeEmbed(texts.map((text) => `${text}#b`)),
        model: "embedder-b",
      });
      const materialBefore = await materialSnapshot();
      const recordBefore = await recordOf();

      const calls: number[] = [];
      const result = await reembedOccupations(t.db, {
        where: "stale",
        embed: async (texts) => {
          calls.push(texts.length);
          return fakeEmbed(texts);
        },
        model: "embedder-b",
        batchSize: 10,
      });

      // 25 ESCO + the tidied user row by A, minus the two already by B.
      expect(result.embedded).toBe(24);
      expect(calls).toEqual([10, 10, 4]);
      const recordAfter = await recordOf();
      expect(recordAfter.get(sre)).toEqual(recordBefore.get(sre));
      expect(recordAfter.get(backend)).toEqual(recordBefore.get(backend));
      expect(recordAfter.get(rejected)).toEqual(recordBefore.get(rejected));
      expect(recordAfter.get(rejected)?.model).toBe("embedder-a");
      expect(recordAfter.get(untidied)).toEqual({ model: null, embedding: null });
      expect(recordAfter.get(tidiedUser)?.model).toBe("embedder-b");
      const remaining = [...recordAfter.values()].filter(
        (row) => row.embedding !== null && row.model !== "embedder-b",
      );
      expect(remaining).toHaveLength(1); // the rejected row alone
      // Q7-a: the names, the description, the alternates, the tidied mark,
      // the verdict and the uri are byte-for-byte what they were.
      expect(await materialSnapshot()).toEqual(materialBefore);
      // Nothing left for a second pass.
      expect(
        (await reembedOccupations(t.db, { where: "stale", embed: fakeEmbed, model: "embedder-b" }))
          .embedded,
      ).toBe(0);

      // `all`: every row the tidy did not reject, the NULL one included; the
      // rejected row stays as it was, and the material still does not move.
      const all = await reembedOccupations(t.db, {
        where: "all",
        embed: async (texts) => await fakeEmbed(texts.map((text) => `${text}#c`)),
        model: "embedder-c",
      });
      expect(all.embedded).toBe(27);
      const recordAll = await recordOf();
      expect(recordAll.get(rejected)).toEqual(recordBefore.get(rejected));
      expect(recordAll.get(untidied)?.model).toBe("embedder-c");
      expect(
        [...recordAll.entries()].filter(
          ([id, row]) => id !== rejected && row.model !== "embedder-c",
        ),
      ).toEqual([]);
      expect(await materialSnapshot()).toEqual(materialBefore);
    });

    it("AC6 — a batch that fails mid-run leaves the earlier batches written; the next `stale` pass takes only what is left", async () => {
      await reembedOccupations(t.db, { where: "missing", embed: fakeEmbed, model: "embedder-a" });
      let call = 0;
      await expect(
        reembedOccupations(t.db, {
          where: "stale",
          embed: async (texts) => {
            call += 1;
            if (call === 2) throw new Error("provider down");
            return fakeEmbed(texts);
          },
          model: "embedder-b",
          batchSize: 10,
        }),
      ).rejects.toThrow(/provider down/);
      const byModel = (await embeddingState()).reduce(
        (acc, [, , model]) => acc.set(model, (acc.get(model) ?? 0) + 1),
        new Map<string | null, number>(),
      );
      expect(byModel.get("embedder-b")).toBe(10);
      expect(byModel.get("embedder-a")).toBe(15);

      const rest = await reembedOccupations(t.db, {
        where: "stale",
        embed: fakeEmbed,
        model: "embedder-b",
        batchSize: 10,
      });
      expect(rest.embedded).toBe(15);
      expect((await embeddingState()).every(([, , model]) => model === "embedder-b")).toBe(true);
    });

    it("AC15 — the tidied mark is written once: names, description and verdict land with it, the embedding is cleared; a second call, an ESCO row, and an unknown id change nothing", async () => {
      const id = await insertUserRow("じょうしす");
      await reembedOccupations(t.db, {
        where: { ids: [id] },
        embed: fakeEmbed,
        model: "fake-model",
      });
      const tidied = {
        en: "corporate IT",
        ja: "情シス（社内 IT）",
        zhHans: "企业 IT",
        zhHant: "企業 IT",
      };
      const applied = await markOccupationNormalized(t.db, {
        id,
        names: tidied,
        description: "Runs the company's own IT.",
        notAnOccupation: false,
      });
      expect(applied).toEqual({ applied: true });
      const row = first(await t.db.select().from(occupations).where(eq(occupations.id, id)));
      expect(row).toMatchObject({
        nameEn: "corporate IT",
        nameJa: "情シス（社内 IT）",
        nameZhHans: "企业 IT",
        nameZhHant: "企業 IT",
        description: "Runs the company's own IT.",
        notAnOccupation: false,
        embedding: null,
        embeddingModel: null,
        embeddingDims: null,
      });
      expect(row.normalizedAt).not.toBeNull();

      // Once. The second tidy — even with other words — is refused.
      const again = await markOccupationNormalized(t.db, {
        id,
        names: { en: "x", ja: "x", zhHans: "x", zhHant: "x" },
        description: null,
        notAnOccupation: true,
      });
      expect(again).toEqual({ applied: false });
      expect(
        first(await t.db.select().from(occupations).where(eq(occupations.id, id))),
      ).toMatchObject({
        nameEn: "corporate IT",
        normalizedAt: row.normalizedAt,
        notAnOccupation: false,
      });

      // An ESCO row is tidied at import and never by this choke.
      const sre = first(
        await t.db
          .select()
          .from(occupations)
          .where(eq(occupations.escoUri, uri("sre"))),
      );
      expect(
        await markOccupationNormalized(t.db, {
          id: sre.id,
          names: { en: "x", ja: "x", zhHans: "x", zhHant: "x" },
          description: null,
          notAnOccupation: false,
        }),
      ).toEqual({ applied: false });
      expect(
        first(await t.db.select().from(occupations).where(eq(occupations.id, sre.id))).nameEn,
      ).toBe("site reliability engineer");
      expect(
        await markOccupationNormalized(t.db, {
          id: "00000000-0000-0000-0000-000000000000",
          names: tidied,
          description: null,
          notAnOccupation: false,
        }),
      ).toEqual({ applied: false });

      // The verdict "not an occupation" sets the mark and the flag together (the CHECK holds).
      const junk = await insertUserRow("asdfgh");
      expect(
        await markOccupationNormalized(t.db, {
          id: junk,
          names: { en: "asdfgh", ja: "asdfgh", zhHans: "asdfgh", zhHant: "asdfgh" },
          description: null,
          notAnOccupation: true,
        }),
      ).toEqual({ applied: true });
      expect(
        first(await t.db.select().from(occupations).where(eq(occupations.id, junk))),
      ).toMatchObject({
        notAnOccupation: true,
      });
    });

    it("AC16 — `suggestibleOccupations()` admits ESCO rows and tidied user rows, never an untidied or rejected one", async () => {
      const untidied = await insertUserRow("Internal IT");
      const tidiedLater = await insertUserRow("PdM");
      const junk = await insertUserRow("zzz");
      await reembedOccupations(t.db, { where: "missing", embed: fakeEmbed, model: "fake-model" });
      const suggestible = async () =>
        (
          await t.db
            .select({ id: occupations.id })
            .from(occupations)
            .where(suggestibleOccupations())
        ).map((r) => r.id);
      let ids = await suggestible();
      expect(ids).toHaveLength(25);
      expect(ids).not.toContain(untidied);
      expect(ids).not.toContain(tidiedLater);

      await markOccupationNormalized(t.db, {
        id: tidiedLater,
        names: {
          en: "product manager",
          ja: "プロダクトマネージャー",
          zhHans: "产品经理",
          zhHant: "產品經理",
        },
        description: null,
        notAnOccupation: false,
      });
      await markOccupationNormalized(t.db, {
        id: junk,
        names: { en: "zzz", ja: "zzz", zhHans: "zzz", zhHant: "zzz" },
        description: null,
        notAnOccupation: true,
      });
      ids = await suggestible();
      expect(ids).toHaveLength(26);
      expect(ids).toContain(tidiedLater);
      expect(ids).not.toContain(junk);
      expect(ids).not.toContain(untidied);
    });
  });

  describe("listOccupationsAwaitingNormalization — the nightly tidy's read", () => {
    /** A row a person added, with a controlled `created_at` so the order is the test's, not the clock's. */
    const insertTypedRow = async (
      word: string,
      createdAt: string,
      extra: Partial<typeof occupations.$inferInsert> = {},
    ) =>
      first(
        await t.db
          .insert(occupations)
          .values({
            nameEn: word,
            nameJa: word,
            nameZhHans: word,
            nameZhHant: word,
            createdAt: new Date(createdAt),
            ...extra,
          })
          .returning({ id: occupations.id }),
      ).id;

    it("returns only the unmarked user-added rows, oldest first, with the typed text — never an ESCO row, a tidied row or a rejected row", async () => {
      const later = await insertTypedRow("product manger", "2026-09-19T02:00:00Z"); // clock-free: listOccupationsAwaitingNormalization uses created_at only for ordering
      const earlier = await insertTypedRow("Internal IT", "2026-09-19T01:00:00Z"); // clock-free: listOccupationsAwaitingNormalization uses created_at only for ordering
      const migrated = await insertTypedRow("Accounting", "2026-09-18T00:00:00Z"); // clock-free: listOccupationsAwaitingNormalization uses created_at only for ordering
      // clock-free: created_at only determines order without a cutoff
      await insertTypedRow("Product manager", "2026-09-17T00:00:00Z", {
        normalizedAt: new Date("2026-09-18T20:00:00Z"), // clock-free: only the presence of the timestamp matters.
      });
      // clock-free: created_at only determines order without a cutoff
      await insertTypedRow("asdfgh", "2026-09-17T00:00:00Z", {
        normalizedAt: new Date("2026-09-18T20:00:00Z"), // clock-free: only the presence of the timestamp matters.
        notAnOccupation: true,
      });

      const picked = await listOccupationsAwaitingNormalization(t.db, { limit: 400 });
      expect(picked).toEqual([
        { id: migrated, text: "Accounting" },
        { id: earlier, text: "Internal IT" },
        { id: later, text: "product manger" },
      ]);
      // The fixture's 25 ESCO rows are marked at import and never picked.
      const esco = await t.db
        .select({ n: sql<number>`count(*)::int` })
        .from(occupations)
        .where(sql`${occupations.escoUri} IS NOT NULL`);
      expect(first(esco).n).toBe(25);

      expect(await listOccupationsAwaitingNormalization(t.db, { limit: 1 })).toEqual([
        { id: migrated, text: "Accounting" },
      ]);

      // Once a row is marked — tidied or rejected — it is out of the read for good (Q7-a).
      await markOccupationNormalized(t.db, {
        id: earlier,
        names: { en: "corporate IT staff", ja: "情シス", zhHans: "企业IT", zhHant: "企業IT" },
        description: "Runs the company's own information systems.",
        notAnOccupation: false,
      });
      expect(
        (await listOccupationsAwaitingNormalization(t.db, { limit: 400 })).map((row) => row.id),
      ).toEqual([migrated, later]);
    });

    it("refuses a limit outside 1..OCCUPATION_NORMALIZE_RUN_LIMIT before any statement", async () => {
      const { db, queries } = recordingDb(t.pool);
      for (const limit of [0, -1, 1.5, OCCUPATION_NORMALIZE_RUN_LIMIT + 1, Number.NaN]) {
        await expect(listOccupationsAwaitingNormalization(db, { limit })).rejects.toThrow(
          RangeError,
        );
      }
      expect(queries).toEqual([]);
    });
  });
});

describe("searchOccupationsSemantic", () => {
  let t: TestDb;

  beforeAll(async () => {
    t = await createTestDb();
  });

  afterAll(async () => {
    await t.drop();
  });

  /** A unit vector at `radians` from the query vector: cos/sin in the first two axes. */
  const angleEmbedding = (radians: number): number[] => {
    const v = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
    v[0] = Math.cos(radians);
    v[1] = Math.sin(radians);
    return v;
  };
  /** The angle whose cosine distance to the query is `distance`. */
  const atDistance = (distance: number): number[] => angleEmbedding(Math.acos(1 - distance));
  /** The query vector every fake `embed` returns — and a call log. */
  const embedCalls: string[][] = [];
  const embed = async (texts: string[]): Promise<number[][]> => {
    embedCalls.push(texts);
    return texts.map(() => angleEmbedding(0));
  };

  const idOf = async (code: string): Promise<string> =>
    first(
      await t.db
        .select({ id: occupations.id })
        .from(occupations)
        .where(eq(occupations.escoUri, uri(code))),
    ).id;
  const setEmbedding = async (id: string, embedding: number[]) => {
    await t.db
      .update(occupations)
      .set({ embedding, embeddingModel: "fake-model", embeddingDims: EMBEDDING_DIMENSIONS })
      .where(eq(occupations.id, id));
  };
  const placeAt = async (code: string, distance: number) =>
    setEmbedding(await idOf(code), atDistance(distance));
  // User submissions start with identical names in all four locales.
  const insertUserRow = async (word: string, distance: number): Promise<string> => {
    const id = first(
      await t.db
        .insert(occupations)
        .values({ nameEn: word, nameJa: word, nameZhHans: word, nameZhHant: word })
        .returning({ id: occupations.id }),
    ).id;
    await setEmbedding(id, atDistance(distance));
    return id;
  };

  beforeEach(async () => {
    await truncateAll(t.db);
    await upsertOccupationVocabulary(t.db, { entries: FIXTURE_ENTRIES });
    // Every ESCO row embedded, all of them a quarter turn away (distance 1):
    // in the index, outside the threshold, so a test places exactly the rows
    // it wants to see.
    await t.db.update(occupations).set({
      embedding: angleEmbedding(Math.PI / 2),
      embeddingModel: "fake-model",
      embeddingDims: EMBEDDING_DIMENSIONS,
    });
    embedCalls.length = 0;
  });

  it("AC2 — one keystroke is one `embed` call over the trimmed text cut at 256, and two statements", async () => {
    const { db, queries } = recordingDb(t.pool);
    const query = `  ${"€".repeat(300)}  `;
    const result = await searchOccupationsSemantic(db, {
      query,
      locale: "ja",
      embed,
      model: "fake-model",
    });
    expect(result.mode).toBe("semantic");
    expect(embedCalls).toEqual([["€".repeat(256)]]);
    const statements = queries.filter((q) => !/^\s*(begin|commit|rollback)/i.test(q));
    expect(statements).toHaveLength(2);
    expect(statements[0]).toContain("<=>");
    expect(statements[0]).toContain("order by");
    expect(statements[1]).toContain("mw_normalize_occupation");
  });

  it("AC3 — the exact display name is pinned first at any distance, under every spelling the fold collapses, and once", async () => {
    const accounting = await idOf("accounting");
    await placeAt("accounting", 0.9); // far outside the threshold
    await placeAt("hr", 0.5); // an ordinary neighbour
    const result = await searchOccupationsSemantic(t.db, {
      query: "経理",
      locale: "ja",
      embed,
      model: "fake-model",
    });
    expect(result.mode).toBe("semantic");
    expect(result.hits[0]).toMatchObject({ id: accounting, name: "経理", exact: true });
    expect(result.hits[0]?.distance).toBeCloseTo(0.9, 6);
    expect(result.hits.map((hit) => [hit.exact, hit.name])).toEqual([
      [true, "経理"],
      [false, "人事"],
    ]);
    // Full-width spaces, case, full-width ASCII and names from another column all return the same row first.
    for (const spelling of ["経　理", "Accountant", "ａｃｃｏｕｎｔａｎｔ", "会计", " 會計 "]) {
      const variant = await searchOccupationsSemantic(t.db, {
        query: spelling,
        locale: "ja",
        embed,
        model: "fake-model",
      });
      expect(variant.hits[0], spelling).toMatchObject({ id: accounting, exact: true });
      expect(
        variant.hits.filter((hit) => hit.id === accounting),
        spelling,
      ).toHaveLength(1);
    }
    // A pinned row that is ALSO a neighbour is shown once, as the pinned row.
    await placeAt("accounting", 0.3);
    const both = await searchOccupationsSemantic(t.db, {
      query: "経理",
      locale: "ja",
      embed,
      model: "fake-model",
    });
    expect(both.hits.filter((hit) => hit.id === accounting)).toHaveLength(1);
    expect(both.hits[0]).toMatchObject({ id: accounting, exact: true });
    expect(both.hits[0]?.distance).toBeCloseTo(0.3, 6);
  });

  it("AC4 — a neighbour at 0.74 is shown, one at 0.76 is not; the pinned row is shown at 0.9", async () => {
    await placeAt("accounting", 0.9);
    await placeAt("data-eng", 0.74);
    await placeAt("data-sci", 0.76);
    const result = await searchOccupationsSemantic(t.db, {
      query: "経理",
      locale: "ja",
      embed,
      model: "fake-model",
    });
    expect(result.hits.map((hit) => hit.name)).toEqual(["経理", "データエンジニア"]);
    expect(result.hits[1]?.distance).toBeCloseTo(0.74, 6);
    expect(result.hits[1]?.distance).toBeLessThanOrEqual(OCCUPATION_SEMANTIC_MAX_DISTANCE);
  });

  it("an embedder that stays silent past the limit degrades to exact_only: the pinned rows alone, nothing thrown", async () => {
    const accounting = await idOf("accounting");
    await placeAt("accounting", 0.9);
    // Never answers: settles only when the signal it was handed fires, so a
    // read that hands no signal hangs this test until its own time limit.
    const silent: EmbedOccupationTexts = (_texts, options) =>
      new Promise((_resolve, reject) => {
        const signal = options?.abortSignal;
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    const result = await searchOccupationsSemantic(t.db, {
      query: "経理",
      locale: "ja",
      embed: silent,
      model: "fake-model",
      queryEmbeddingTimeoutMs: 5,
    });
    expect(result).toEqual({
      mode: "exact_only",
      hits: [{ id: accounting, name: "経理", exact: true, distance: null }],
    });
  });

  it("AC5 — no usable vector (a throw, no vector, the wrong width, a NaN) degrades to exact_only: the pinned rows alone, distance null, no neighbourhood statement, nothing thrown", async () => {
    const accounting = await idOf("accounting");
    await placeAt("accounting", 0.9);
    await placeAt("hr", 0.5);
    const shapes: Array<[string, (texts: string[]) => Promise<number[][]>]> = [
      [
        "throw",
        async () => {
          throw new Error("provider down");
        },
      ],
      ["empty", async () => []],
      ["1535 wide", async (texts) => texts.map(() => angleEmbedding(0).slice(0, 1535))],
      [
        "NaN inside",
        async (texts) =>
          texts.map(() => {
            const vector = angleEmbedding(0);
            vector[2] = Number.NaN;
            return vector;
          }),
      ],
    ];
    for (const [label, broken] of shapes) {
      const { db, queries } = recordingDb(t.pool);
      const result = await searchOccupationsSemantic(db, {
        query: "経理",
        locale: "ja",
        embed: broken,
        model: "fake-model",
      });
      expect(result, label).toEqual({
        mode: "exact_only",
        hits: [{ id: accounting, name: "経理", exact: true, distance: null }],
      });
      const statements = queries.filter((q) => !/^\s*(begin|commit|rollback)/i.test(q));
      expect(statements, label).toHaveLength(1);
      expect(statements[0], label).not.toContain("<=>");
      expect(statements[0], label).toContain("mw_normalize_occupation");
    }
    // And a text that folds to nothing never reaches the seam or the database.
    const { db, queries } = recordingDb(t.pool);
    embedCalls.length = 0;
    expect(
      await searchOccupationsSemantic(db, {
        query: " ・ ",
        locale: "ja",
        embed,
        model: "fake-model",
      }),
    ).toEqual({
      mode: "semantic",
      hits: [],
    });
    expect(embedCalls).toEqual([]);
    expect(queries).toEqual([]);
  });

  it("AC6 — Q7-c inherited: an untidied user row is neither pinned nor a neighbour, a tidied one is, a rejected one never", async () => {
    const accounting = await idOf("accounting");
    await placeAt("accounting", 0.9);
    const untidied = await insertUserRow("経理", 0.1); // exact name AND the nearest row
    const before = await searchOccupationsSemantic(t.db, {
      query: "経理",
      locale: "ja",
      embed,
      model: "fake-model",
    });
    expect(before.hits.map((hit) => hit.id)).toEqual([accounting]);

    // The tidy lands: the row joins — pinned, and (its embedding cleared by
    // the mark, not yet re-embedded) with a null distance, after the pinned
    // row that has one.
    await markOccupationNormalized(t.db, {
      id: untidied,
      names: { en: "bookkeeper", ja: "経理", zhHans: "记账员", zhHant: "記帳員" },
      description: null,
      notAnOccupation: false,
    });
    const after = await searchOccupationsSemantic(t.db, {
      query: "経理",
      locale: "ja",
      embed,
      model: "fake-model",
    });
    expect(after.hits.map((hit) => [hit.id, hit.exact, hit.distance === null])).toEqual([
      [accounting, true, false],
      [untidied, true, true],
    ]);
    // Re-embedded, it is a neighbour too — still one hit, still pinned.
    await setEmbedding(untidied, atDistance(0.1));
    const embedded = await searchOccupationsSemantic(t.db, {
      query: "経理",
      locale: "ja",
      embed,
      model: "fake-model",
    });
    expect(embedded.hits.map((hit) => hit.id)).toEqual([untidied, accounting]);
    expect(embedded.hits[0]?.distance).toBeCloseTo(0.1, 6);

    // The tidy's "not an occupation" verdict keeps the row out, exact name or not.
    const junk = await insertUserRow("経理", 0.1);
    await markOccupationNormalized(t.db, {
      id: junk,
      names: { en: "経理", ja: "経理", zhHans: "経理", zhHant: "経理" },
      description: null,
      notAnOccupation: true,
    });
    const rejected = await searchOccupationsSemantic(t.db, {
      query: "経理",
      locale: "ja",
      embed,
      model: "fake-model",
    });
    expect(rejected.hits.map((hit) => hit.id)).toEqual([untidied, accounting]);
    expect(rejected.hits.map((hit) => hit.id)).not.toContain(junk);
  });

  it("AC7 — the viewer's language picks the column; a row without a zh translation shows its English name there", async () => {
    await placeAt("backend", 0.2);
    await placeAt("platform", 0.3);
    const nameIn = async (locale: OccupationLocale) =>
      (
        await searchOccupationsSemantic(t.db, {
          query: "後端工程師",
          locale,
          embed,
          model: "fake-model",
        })
      ).hits.map((hit) => [hit.exact, hit.name]);
    expect(await nameIn("en")).toEqual([
      [true, "backend developer"],
      [false, "platform engineer"],
    ]);
    expect(await nameIn("ja")).toEqual([
      [true, "バックエンドエンジニア"],
      [false, "プラットフォームエンジニア"],
    ]);
    expect(await nameIn("zh-Hans")).toEqual([
      [true, "后端工程师"],
      [false, "platform engineer"],
    ]);
    expect(await nameIn("zh-Hant")).toEqual([
      [true, "後端工程師"],
      [false, "platform engineer"],
    ]);
  });

  it("a row another embedder made is no neighbour; the exact-name pin shows it at any distance; `model` is required", async () => {
    const accounting = await idOf("accounting");
    await placeAt("accounting", 0.3);
    await placeAt("hr", 0.4);
    await placeAt("sre", 0.5);
    // The embedder changed under two rows: the pinned one and a neighbour.
    await t.db
      .update(occupations)
      .set({ embeddingModel: "embedder-before" })
      .where(inArray(occupations.escoUri, [uri("accounting"), uri("hr")]));

    const result = await searchOccupationsSemantic(t.db, {
      query: "経理",
      locale: "ja",
      embed,
      model: "fake-model",
    });
    expect(result.mode).toBe("semantic");
    // Pinned first, distance and all (the pin is not a distance question);
    // Human resources (0.4, other embedder) drops out. SRE (0.5, current) stays.
    expect(result.hits.map((hit) => [hit.exact, hit.name])).toEqual([
      [true, "経理"],
      [false, "SRE（サイト信頼性エンジニア）"],
    ]);
    expect(result.hits[0]?.id).toBe(accounting);
    expect(result.hits[0]?.distance).toBeCloseTo(0.3, 6);
    // The neighbourhood statement carries the embedder as a bind.
    const { sql: text, params } = occupationNeighbourQuery(t.db, {
      embedding: angleEmbedding(0),
      limit: 10,
      model: "fake-model",
    }).toSQL();
    expect(text).toMatch(/"embedding_model" = \$\d/);
    expect(params).toContain("fake-model");
    // A read that does not say which embedder it searches in does not compile.
    await expect(
      // @ts-expect-error -- `model` is required: db cannot know the running embedder
      searchOccupationsSemantic(t.db, { query: "経理", locale: "ja", embed }),
    ).resolves.toBeDefined();
  });

  it("AC8 — the neighbourhood statement walks occupations_embedding_idx; the exact-name statement walks the four name-key indexes; neither seq-scans", async () => {
    const literal = (value: unknown) => `'${String(value).replaceAll("'", "''")}'`;
    const explain = async (
      settings: string[],
      build: (tx: Parameters<Parameters<typeof withTransaction>[1]>[0]) => {
        toSQL(): { sql: string; params: unknown[] };
      },
    ) =>
      await withTransaction(t.db, async (tx) => {
        await tx.execute(sql`SET LOCAL plan_cache_mode = force_generic_plan`);
        for (const setting of settings) await tx.execute(sql.raw(`SET LOCAL ${setting}`));
        const { sql: text, params } = build(tx).toSQL();
        await tx.execute(sql.raw(`PREPARE semantic_planner_probe AS ${text}`));
        const result = await tx.execute(
          sql.raw(`EXPLAIN EXECUTE semantic_planner_probe(${params.map(literal).join(", ")})`),
        );
        await tx.execute(sql.raw("DEALLOCATE semantic_planner_probe"));
        return (result.rows as Array<{ "QUERY PLAN": string }>)
          .map((row) => row["QUERY PLAN"])
          .join("\n");
      });

    const neighbourhood = await explain(
      ["enable_seqscan = off", "enable_bitmapscan = off", "enable_sort = off"],
      (tx) =>
        occupationNeighbourQuery(tx, {
          embedding: angleEmbedding(0),
          limit: 10,
          model: "fake-model",
        }),
    );
    expect(neighbourhood).toContain("Index Scan using occupations_embedding_idx");
    expect(neighbourhood).not.toContain("Seq Scan");
    expect(neighbourhood).not.toContain("Sort");

    for (const embedding of [undefined, angleEmbedding(0)]) {
      const exact = await explain(["enable_seqscan = off"], (tx) =>
        occupationExactNameQuery(tx, { key: "経理", embedding }),
      );
      for (const column of ["en", "ja", "zh_hans", "zh_hant"]) {
        expect(exact).toContain(`Bitmap Index Scan on occupations_name_${column}_key_idx`);
      }
      expect(exact).not.toContain("Seq Scan");
      // The suggestibility predicate is applied on the heap rows the indexes hand back.
      expect(exact).toMatch(/normalized_at IS NOT NULL/);
      expect(exact).toMatch(/NOT not_an_occupation/);
    }
  });

  it("AC9 — limit: default 10, `limit: 3` is the pinned row plus the two nearest, out of range is a RangeError before anything runs", async () => {
    await placeAt("accounting", 0.9);
    const codes = [
      "sre",
      "backend",
      "platform",
      "infra",
      "frontend",
      "fullstack",
      "mobile",
      "data-eng",
      "ml",
      "data-analyst",
      "data-sci",
      "qa",
    ];
    for (const [index, code] of codes.entries()) await placeAt(code, 0.1 + index * 0.02);
    const defaulted = await searchOccupationsSemantic(t.db, {
      query: "経理",
      locale: "en",
      embed,
      model: "fake-model",
    });
    expect(defaulted.hits).toHaveLength(10);
    expect(defaulted.hits[0]).toMatchObject({ name: "accountant", exact: true });
    // The nine nearest neighbours, nearest first, with a total order.
    expect(defaulted.hits.slice(1).map((hit) => hit.name)).toEqual([
      "site reliability engineer",
      "backend developer",
      "platform engineer",
      "infrastructure engineer",
      "frontend developer",
      "full stack developer",
      "mobile application developer",
      "data engineer",
      "machine learning engineer",
    ]);
    const three = await searchOccupationsSemantic(t.db, {
      query: "経理",
      locale: "en",
      embed,
      model: "fake-model",
      limit: 3,
    });
    expect(three.hits).toEqual(defaulted.hits.slice(0, 3));
    expect(three.hits.map((hit) => hit.exact)).toEqual([true, false, false]);

    const { db, queries } = recordingDb(t.pool);
    embedCalls.length = 0;
    for (const limit of [0, 41, 2.5]) {
      await expect(
        searchOccupationsSemantic(db, {
          query: "経理",
          locale: "en",
          embed,
          model: "fake-model",
          limit,
        }),
      ).rejects.toThrow(RangeError);
    }
    expect(embedCalls).toEqual([]);
    expect(queries).toEqual([]);
  });
});

describe("createOccupationFromText", () => {
  let t: TestDb;

  beforeAll(async () => {
    t = await createTestDb();
  });

  afterAll(async () => {
    await t.drop();
  });

  beforeEach(async () => {
    await truncateAll(t.db);
    await upsertOccupationVocabulary(t.db, { entries: FIXTURE_ENTRIES });
  });

  /** Every row the fold of `word` lands on — the shape of the create choke's own lookup, read back for the pins. */
  const rowsKeyedBy = async (word: string) =>
    await t.db
      .select({
        id: occupations.id,
        escoUri: occupations.escoUri,
        nameEn: occupations.nameEn,
        nameJa: occupations.nameJa,
        nameZhHans: occupations.nameZhHans,
        nameZhHant: occupations.nameZhHant,
        description: occupations.description,
        altLabels: occupations.altLabels,
        embedded: sql<boolean>`${occupations.embedding} IS NOT NULL`,
        embeddingModel: occupations.embeddingModel,
        embeddingDims: occupations.embeddingDims,
        normalizedAt: occupations.normalizedAt,
        notAnOccupation: occupations.notAnOccupation,
      })
      .from(occupations)
      .where(
        sql`mw_normalize_occupation(${occupations.nameEn}) = mw_normalize_occupation(${word})
          OR mw_normalize_occupation(${occupations.nameJa}) = mw_normalize_occupation(${word})
          OR mw_normalize_occupation(${occupations.nameZhHans}) = mw_normalize_occupation(${word})
          OR mw_normalize_occupation(${occupations.nameZhHant}) = mw_normalize_occupation(${word})`,
      );
  const userRowCount = async () =>
    (await t.db.select({ id: occupations.id }).from(occupations).where(isNull(occupations.escoUri)))
      .length;
  const idOf = async (code: string): Promise<string> =>
    first(
      await t.db
        .select({ id: occupations.id })
        .from(occupations)
        .where(eq(occupations.escoUri, uri(code))),
    ).id;

  it("AC1 — a new word becomes one untidied row: four names = the typed word, no ESCO uri, no embedding, not rejected; `name` is the typed word", async () => {
    const result = await createOccupationFromText(t.db, { text: "  Banquet manager " });
    expect(result).toEqual({ id: expect.any(String), name: "Banquet manager", created: true });
    const rows = await rowsKeyedBy("Banquet manager");
    expect(rows).toEqual([
      {
        id: result.id,
        escoUri: null,
        nameEn: "Banquet manager",
        nameJa: "Banquet manager",
        nameZhHans: "Banquet manager",
        nameZhHant: "Banquet manager",
        description: null,
        altLabels: [],
        embedded: false,
        embeddingModel: null,
        embeddingDims: null,
        normalizedAt: null,
        notAnOccupation: false,
      },
    ]);
    expect(await userRowCount()).toBe(1);
  });

  it("AC2 — a second spelling with the same key folds onto the first row (`created: false`, the typed spelling as `name`), one row in all", async () => {
    const firstCall = await createOccupationFromText(t.db, { text: "ＳＲＥ　エンジニア" });
    const secondCall = await createOccupationFromText(t.db, { text: "sreエンジニア" });
    expect(firstCall.created).toBe(true);
    expect(secondCall).toEqual({ id: firstCall.id, name: "sreエンジニア", created: false });
    expect(await userRowCount()).toBe(1);
    expect((await rowsKeyedBy("sreエンジニア")).map((row) => row.nameJa)).toEqual([
      "ＳＲＥ　エンジニア",
    ]);
  });

  it("AC3 — a word whose key lands on an ESCO row's name, or on a row the tidy rejected, returns that row and inserts nothing", async () => {
    const accounting = await idOf("accounting");
    // `経理` is the fixture's ja preferred label; `Accountant` folds onto name_en.
    expect(await createOccupationFromText(t.db, { text: "経理" })).toEqual({
      id: accounting,
      name: "経理",
      created: false,
    });
    expect(await createOccupationFromText(t.db, { text: " Accountant" })).toEqual({
      id: accounting,
      name: "Accountant",
      created: false,
    });
    expect(await userRowCount()).toBe(0);

    const rejected = first(
      await t.db
        .insert(occupations)
        .values({
          nameEn: "spam",
          nameJa: "spam",
          nameZhHans: "spam",
          nameZhHant: "spam",
          normalizedAt: new Date(),
          notAnOccupation: true,
        })
        .returning({ id: occupations.id }),
    ).id;
    expect(await createOccupationFromText(t.db, { text: "SPAM" })).toEqual({
      id: rejected,
      name: "SPAM",
      created: false,
    });
    expect(await userRowCount()).toBe(1);
  });

  it("AC4 — eight concurrent calls with the same word on eight connections fold onto one row: one `created: true`, every id the same", async () => {
    const clients = await Promise.all(Array.from({ length: 8 }, () => t.pool.connect()));
    try {
      const results = await Promise.all(
        clients.map((client) =>
          createOccupationFromText(drizzle(client), { text: "IT Generalist" }),
        ),
      );
      const ids = new Set(results.map((result) => result.id));
      expect(ids.size).toBe(1);
      expect(results.filter((result) => result.created)).toHaveLength(1);
      expect(results.every((result) => result.name === "IT Generalist")).toBe(true);
      expect(await userRowCount()).toBe(1);
    } finally {
      for (const client of clients) client.release();
    }
  });

  it("AC5 — an empty, whitespace-only, over-long or keyless word refuses with its reason before any statement; nothing is written", async () => {
    const cases: Array<[string, "empty" | "too_long" | "no_key"]> = [
      ["", "empty"],
      ["   ", "empty"],
      ["a".repeat(257), "too_long"],
      ["・", "no_key"],
      ["・ ･　", "no_key"],
    ];
    for (const [text, reason] of cases) {
      let thrown: unknown;
      try {
        await createOccupationFromText(t.db, { text });
      } catch (error) {
        thrown = error;
      }
      expect(thrown, JSON.stringify(text)).toBeInstanceOf(OccupationTextInvalidError);
      expect((thrown as OccupationTextInvalidError).reason, JSON.stringify(text)).toBe(reason);
    }
    expect(await userRowCount()).toBe(0);
    // The ceiling itself passes.
    expect((await createOccupationFromText(t.db, { text: "a".repeat(256) })).created).toBe(true);
  });

  it("AC6 — Q7-c: the row created is in nobody's suggestions (meaning search, exact key included; text search) until the tidy marks it and it is embedded", async () => {
    const angle = (radians: number): number[] => {
      const v = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
      v[0] = Math.cos(radians);
      v[1] = Math.sin(radians);
      return v;
    };
    const embed = async (texts: string[]): Promise<number[][]> => texts.map(() => angle(0));
    const { id } = await createOccupationFromText(t.db, { text: "宴会部長" });
    // Even with an embedding placed on the untidied row, the exact key and the
    // neighbourhood both leave it out — the predicate is on the tidied mark.
    await t.db
      .update(occupations)
      .set({
        embedding: angle(0),
        embeddingModel: "fake-model",
        embeddingDims: EMBEDDING_DIMENSIONS,
      })
      .where(eq(occupations.id, id));
    const semantic = await searchOccupationsSemantic(t.db, {
      query: "宴会部長",
      locale: "ja",
      embed,
      model: "fake-model",
    });
    expect(semantic.hits.map((hit) => hit.id)).not.toContain(id);
    expect(semantic.hits).toEqual([]);

    // The tidy lands (it clears the embedding), then the fill embeds it: now it is suggested.
    await markOccupationNormalized(t.db, {
      id,
      names: { en: "banquet manager", ja: "宴会部長", zhHans: "宴会经理", zhHant: "宴會經理" },
      description: null,
      notAnOccupation: false,
    });
    await reembedOccupations(t.db, { where: { ids: [id] }, embed, model: "fake-model" });
    const after = await searchOccupationsSemantic(t.db, {
      query: "宴会部長",
      locale: "ja",
      embed,
      model: "fake-model",
    });
    expect(after.hits.map((hit) => [hit.id, hit.exact])).toEqual([[id, true]]);
  });

  it("AC8 — resolveOrCreateOccupationRefs passes { id, name } through, turns { name } into a row, and folds same-key spellings onto one element (first wins, input order)", async () => {
    const accounting = await idOf("accounting");
    const resolved = await resolveOrCreateOccupationRefs(t.db, {
      refs: [
        { id: accounting, name: "経理" },
        { name: "宴会部長" },
        { name: "宴会　部長" },
        { name: "経理事務" },
      ],
    });
    expect(resolved).toHaveLength(3);
    expect(resolved[0]).toEqual({ id: accounting, name: "経理" });
    expect(resolved[1]).toEqual({ id: expect.any(String), name: "宴会部長" });
    // `経理事務` is a synonym in the ja vocabulary file only; the four names do not
    // carry it, so it is a new row — the fold is on names, not labels.
    expect(resolved[2]).toEqual({ id: expect.any(String), name: "経理事務" });
    expect(resolved[1]?.id).not.toBe(accounting);
    expect(resolved[2]?.id).not.toBe(resolved[1]?.id);
    expect(await userRowCount()).toBe(2);
    // A numbered element is not checked for existence here (the save chokes'
    // requireOccupationRows sees to that), and one that arrived without a
    // name keeps arriving without one — this resolution never tightens the
    // caller's own contract.
    const ghost = "00000000-0000-4000-8000-00000000dead";
    expect(
      await resolveOrCreateOccupationRefs(t.db, {
        refs: [{ id: ghost, name: "Missing occupation" }],
      }),
    ).toEqual([{ id: ghost, name: "Missing occupation" }]);
    expect(await resolveOrCreateOccupationRefs(t.db, { refs: [{ id: accounting }] })).toEqual([
      { id: accounting },
    ]);
    expect(await resolveOrCreateOccupationRefs(t.db, { refs: [] })).toEqual([]);
  });

  describe("requireOccupationRows — the save chokes' row check", () => {
    it("AC5 — names the numbers without a row in input order, deduplicated; an empty list issues no statement, a non-empty one exactly one", async () => {
      const accounting = await idOf("accounting");
      const ghostA = "00000000-0000-4000-8000-00000000dea1";
      const ghostB = "00000000-0000-4000-8000-00000000dea2";
      await expect(
        requireOccupationRows(t.db, { refs: [{ id: accounting }] }),
      ).resolves.toBeUndefined();
      const error = await requireOccupationRows(t.db, {
        refs: [
          { id: ghostB },
          { id: accounting, name: "Accounting" },
          { id: ghostA },
          { id: ghostB },
        ],
      }).catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(OccupationUnknownError);
      expect((error as OccupationUnknownError).ids).toEqual([ghostB, ghostA]);
      expect((error as OccupationUnknownError).message).toBe(
        `occupation ids name no row: ${ghostB}, ${ghostA}`,
      );

      const { db, queries } = recordingDb(t.pool);
      await requireOccupationRows(db, { refs: [] });
      expect(queries).toEqual([]);
      await requireOccupationRows(db, { refs: [{ id: accounting }, { id: accounting }] });
      expect(queries).toHaveLength(1);
      // The one statement takes FOR KEY SHARE on the rows it names (AC11).
      expect(queries[0]?.toLowerCase()).toContain("for key share");
    });

    it("AC7 — the check is exported from the package index", () => {
      expect(dbIndex.requireOccupationRows).toBe(requireOccupationRows);
    });
  });
});

describe("sweepUnreferencedOccupations — the nightly delete of user-added rows nothing references", () => {
  let t: TestDb;

  beforeAll(async () => {
    t = await createTestDb();
  });

  afterAll(async () => {
    await t.drop();
  });

  beforeEach(async () => {
    await truncateAll(t.db);
    await upsertOccupationVocabulary(t.db, { entries: FIXTURE_ENTRIES });
  });

  /** The sweep's injected clock: 05:30 JST on a fixed night. Every row age below is relative to it. */
  const NOW = new Date("2026-09-24T20:30:00Z"); // clock-free: cleanup reads receive NOW and all row ages are relative to NOW
  const HOUR_MS = 3_600_000;
  const noopEdges: NonDbErasureEdges = {
    deleteStoredObjects: async () => {},
  };

  /** Move a row's creation instant to `msBeforeNow` before the injected clock (the fixture's only way to age a row). */
  const ageRow = async (id: string, msBeforeNow: number) => {
    await t.db.execute(
      sql`UPDATE ${occupations} SET created_at = ${new Date(NOW.getTime() - msBeforeNow).toISOString()}::timestamptz WHERE id = ${id}`,
    );
  };
  /** A row a typed word became, aged past the grace by default (25 hours). */
  const typed = async (text: string, hoursBeforeNow = OCCUPATION_SWEEP_GRACE_HOURS + 1) => {
    const { id } = await createOccupationFromText(t.db, { text });
    await ageRow(id, hoursBeforeNow * HOUR_MS);
    return id;
  };
  const userRowIds = async () =>
    (await t.db.select({ id: occupations.id }).from(occupations).where(isNull(occupations.escoUri)))
      .map((row) => row.id)
      .sort();
  const escoRowCount = async () =>
    (
      await t.db
        .select({ id: occupations.id })
        .from(occupations)
        .where(sql`${occupations.escoUri} IS NOT NULL`)
    ).length;
  const rowExists = async (id: string) =>
    (await t.db.select({ id: occupations.id }).from(occupations).where(eq(occupations.id, id)))
      .length === 1;
  /** A candidate; with `chip`, the first save (version 1 → 2) puts that occupation among the desired ones. */
  const candidate = async (chip?: { id: string; name: string }) => {
    const { personId } = await createCandidateProfile(t.db, {
      resume: {
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: { name: "Hana Yamada" },
        desiredLocations: ["JP-13"],
      },
    });
    if (chip !== undefined) {
      await saveCandidateProfileSections(t.db, {
        personId,
        sections: { desiredOccupations: [chip] },
        expectedVersion: 1,
      });
    }
    return personId;
  };
  const organization = async () =>
    first(await t.db.insert(organizations).values({ name: "organization A" }).returning()).id;
  const escoIdOf = async (code: string) =>
    first(
      await t.db
        .select({ id: occupations.id })
        .from(occupations)
        .where(eq(occupations.escoUri, uri(code))),
    ).id;
  const postingWith = (occupationRefs: Array<{ id: string; name: string }>): JobPosting => ({
    schemaVersion: JOB_POSTING_VERSION,
    title: "Internal IT",
    description: "Handle a range of IT tasks",
    hiringOrganization: { name: "matchwire" },
    occupations: occupationRefs,
  });
  const desiredOccupationIdsOf = async (personId: string) =>
    (
      await t.db.execute<{ id: string }>(sql`
        SELECT e->>'id' AS id FROM ${persons} p,
               jsonb_array_elements(coalesce(p.resume->'desiredOccupations', '[]'::jsonb)) e
         WHERE p.id = ${personId}`)
    ).rows.map((row) => row.id);

  it("AC1 — two user-added rows past the grace and every ESCO row: the sweep deletes exactly the two, the dictionary is untouched", async () => {
    const a = await typed("Banquet manager");
    const b = await typed("IT generalist");
    expect(await userRowIds()).toEqual([a, b].sort());
    expect(await escoRowCount()).toBe(FIXTURE_ENTRIES.length);

    expect(await sweepUnreferencedOccupations(t.db, { now: NOW })).toEqual({ deleted: 2 });
    expect(await userRowIds()).toEqual([]);
    expect(await escoRowCount()).toBe(FIXTURE_ENTRIES.length);
  });

  it("AC2 — the grace boundary: one second inside 24 hours stays, one second outside goes", async () => {
    const inside = await typed("Banquet manager", 0);
    const graceBoundaryMs = OCCUPATION_SWEEP_GRACE_HOURS * HOUR_MS;
    await ageRow(inside, graceBoundaryMs - 1_000);
    const outside = await typed("IT generalist", 0);
    await ageRow(outside, graceBoundaryMs + 1_000);

    expect(await sweepUnreferencedOccupations(t.db, { now: NOW })).toEqual({ deleted: 1 });
    expect(await rowExists(inside)).toBe(true);
    expect(await rowExists(outside)).toBe(false);
  });

  it("AC3 — idempotent: the second run the same night deletes nothing and the row count holds", async () => {
    await typed("Banquet manager");
    await typed("IT generalist");
    expect(await sweepUnreferencedOccupations(t.db, { now: NOW })).toEqual({ deleted: 2 });
    const before = await escoRowCount();
    expect(await sweepUnreferencedOccupations(t.db, { now: NOW })).toEqual({ deleted: 0 });
    expect(await userRowIds()).toEqual([]);
    expect(await escoRowCount()).toBe(before);
  });

  it("AC4 — a row a candidate's chip references stays; once deletePerson removes the candidate, the next sweep takes it", async () => {
    const id = await typed("Banquet manager");
    const personId = await candidate({ id, name: "Banquet manager" });
    expect(await sweepUnreferencedOccupations(t.db, { now: NOW })).toEqual({ deleted: 0 });
    expect(await rowExists(id)).toBe(true);

    await deletePerson(t.db, personId);
    expect(await sweepUnreferencedOccupations(t.db, { now: NOW })).toEqual({ deleted: 1 });
    expect(await rowExists(id)).toBe(false);
  });

  it("AC5 — deleteCandidateAccount for a seat holder resets the profile to identity (the chip goes with it) and the next sweep takes the row", async () => {
    const id = await typed("Banquet manager");
    const personId = await candidate({ id, name: "Banquet manager" });
    const organizationId = await organization();
    await t.db.insert(orgMemberships).values({ organizationId, personId, role: "member" });
    expect(await desiredOccupationIdsOf(personId)).toEqual([id]);
    expect(await sweepUnreferencedOccupations(t.db, { now: NOW })).toEqual({ deleted: 0 });

    await deleteCandidateAccount(t.db, personId, noopEdges);
    // The person stays (they hold a seat); the candidate side is identity-only.
    expect(await desiredOccupationIdsOf(personId)).toEqual([]);
    expect(await sweepUnreferencedOccupations(t.db, { now: NOW })).toEqual({ deleted: 1 });
    expect(await rowExists(id)).toBe(false);
  });

  it("AC6 — a row only an old version names counts as unreferenced on both sides, and the old versions' bodies are left as they were", async () => {
    // Candidate side: the chip is added (version 2) and removed (version 3).
    const mine = await typed("Banquet manager");
    const personId = await candidate({ id: mine, name: "Banquet manager" });
    await saveCandidateProfileSections(t.db, {
      personId,
      sections: { desiredOccupations: [] },
      expectedVersion: 2,
    });
    const profileHistoryBefore = await t.db
      .select({ version: profileVersions.version, resume: profileVersions.resume })
      .from(profileVersions)
      .where(eq(profileVersions.personId, personId))
      .orderBy(asc(profileVersions.version));
    expect(profileHistoryBefore.map((row) => row.version)).toEqual([1, 2, 3]);
    expect(profileHistoryBefore[1]?.resume.desiredOccupations?.map((ref) => ref.id)).toEqual([
      mine,
    ]);

    // Job side: the posting carries the typed occupation at version 1 and
    // swaps it for a dictionary one at version 2 (a posting's `occupations`
    // is never empty once present, so the chip leaves by replacement).
    const theirs = await typed("IT generalist");
    const accounting = await escoIdOf("accounting");
    const organizationId = await organization();
    const { jobId } = await createJobPosting(
      t.db,
      { organizationId },
      { posting: postingWith([{ id: theirs, name: "IT generalist" }]) },
    );
    await saveJobPosting(
      t.db,
      { organizationId },
      { side: "staff", personId: null },
      { jobId, posting: postingWith([{ id: accounting, name: "accountant" }]), expectedVersion: 1 },
    );
    const jobHistoryBefore = await t.db
      .select({ version: jobVersions.version, posting: jobVersions.posting })
      .from(jobVersions)
      .where(eq(jobVersions.jobId, jobId))
      .orderBy(asc(jobVersions.version));
    expect(jobHistoryBefore.map((row) => row.version)).toEqual([1, 2]);
    expect(jobHistoryBefore[0]?.posting.occupations?.map((ref) => ref.id)).toEqual([theirs]);

    expect(await sweepUnreferencedOccupations(t.db, { now: NOW })).toEqual({ deleted: 2 });
    expect(await rowExists(mine)).toBe(false);
    expect(await rowExists(theirs)).toBe(false);
    expect(await rowExists(accounting)).toBe(true);

    // History is not rewritten: the old versions still name the numbers.
    const profileHistoryAfter = await t.db
      .select({ version: profileVersions.version, resume: profileVersions.resume })
      .from(profileVersions)
      .where(eq(profileVersions.personId, personId))
      .orderBy(asc(profileVersions.version));
    expect(profileHistoryAfter).toEqual(profileHistoryBefore);
    const jobHistoryAfter = await t.db
      .select({ version: jobVersions.version, posting: jobVersions.posting })
      .from(jobVersions)
      .where(eq(jobVersions.jobId, jobId))
      .orderBy(asc(jobVersions.version));
    expect(jobHistoryAfter).toEqual(jobHistoryBefore);
  });

  it("AC7 — a row the tidy marked 'not an occupation' is treated like any other: kept while referenced, deleted once unreferenced past the grace (Q7-c)", async () => {
    const id = await typed("Taro Yamada");
    await markOccupationNormalized(t.db, {
      id,
      names: { en: "Taro Yamada", ja: "Taro Yamada", zhHans: "Taro Yamada", zhHant: "Taro Yamada" },
      description: null,
      notAnOccupation: true,
    });
    const personId = await candidate({ id, name: "Taro Yamada" });
    expect(await sweepUnreferencedOccupations(t.db, { now: NOW })).toEqual({ deleted: 0 });
    expect(await rowExists(id)).toBe(true);

    await saveCandidateProfileSections(t.db, {
      personId,
      sections: { desiredOccupations: [] },
      expectedVersion: 2,
    });
    expect(await sweepUnreferencedOccupations(t.db, { now: NOW })).toEqual({ deleted: 1 });
    expect(await rowExists(id)).toBe(false);
  });

  it("AC8 — the candidate SELECT walks both GIN indexes and never a Seq Scan (PREPARE/EXECUTE under enable_seqscan = off)", async () => {
    const id = await typed("Banquet manager");
    await candidate({ id, name: "Banquet manager" });
    const organizationId = await organization();
    await createJobPosting(
      t.db,
      { organizationId },
      { posting: postingWith([{ id, name: "Banquet manager" }]) },
    );
    const toLiteral = (raw: unknown): string =>
      typeof raw === "number" ? String(raw) : `'${String(raw).replaceAll("'", "''")}'`;
    const plan = await withTransaction(t.db, async (tx) => {
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      const query = tx
        .select({ id: occupations.id })
        .from(occupations)
        .where(occupationSweepCandidates(NOW))
        .for("update");
      const { sql: text, params } = query.toSQL();
      await tx.execute(sql.raw(`PREPARE occupation_sweep_probe AS ${text}`));
      const result = await tx.execute(
        sql.raw(`EXPLAIN EXECUTE occupation_sweep_probe(${params.map(toLiteral).join(", ")})`),
      );
      await tx.execute(sql.raw("DEALLOCATE occupation_sweep_probe"));
      return (result.rows as Array<{ "QUERY PLAN": string }>)
        .map((row) => row["QUERY PLAN"])
        .join("\n");
    });
    expect(plan).toContain("persons_desired_occupations_idx");
    expect(plan).toContain("jobs_occupations_idx");
    expect(plan).not.toContain("Seq Scan");
  });

  it("AC9 — save first: a sweep that reaches a row a save holds FOR KEY SHARE waits for that save's commit, then recounts and keeps the row", async () => {
    const id = await typed("Banquet manager");
    const personId = await candidate();
    let swept: { deleted: number } | undefined;
    await pair(t, async (a, b, blocked, hold, jobs) => {
      let entered = false;
      const save = observe(
        jobs,
        withTransaction(a, async (tx) => {
          // The save choke's check has run; its write has not.
          await requireOccupationRows(tx, { refs: [{ id }] });
          entered = true;
          await hold.wait();
          await saveCandidateProfileSections(tx, {
            personId,
            sections: { desiredOccupations: [{ id, name: "Banquet manager" }] },
            expectedVersion: 1,
          });
        }),
      );
      await until(async () => entered);
      const sweeping = observe(jobs, sweepUnreferencedOccupations(b, { now: NOW }));
      // The sweep's FOR UPDATE has reached the KEY SHARE and is waiting.
      await blocked();
      hold.release();
      const saved = await save;
      expect(saved.error).toBeUndefined();
      const outcome = await sweeping;
      expect(outcome.error).toBeUndefined();
      swept = outcome.value;
    });
    expect(swept).toEqual({ deleted: 0 });
    expect(await rowExists(id)).toBe(true);
    expect(await desiredOccupationIdsOf(personId)).toEqual([id]);
  });

  it("AC10 — sweep first: a save whose check starts while the sweep holds the row waits, then finds no row and is refused; no dangling reference is written", async () => {
    const id = await typed("Banquet manager");
    const personId = await candidate();
    let swept: { deleted: number } | undefined;
    let saveError: unknown;
    await pair(t, async (a, b, blocked, hold, jobs) => {
      let entered = false;
      const sweeping = observe(
        jobs,
        withTransaction(a, async (tx) => {
          // The sweep's first statement has locked the candidate; its delete has not run.
          await tx
            .select({ id: occupations.id })
            .from(occupations)
            .where(eq(occupations.id, id))
            .for("update");
          entered = true;
          await hold.wait();
          return await sweepUnreferencedOccupations(tx, { now: NOW });
        }),
      );
      await until(async () => entered);
      const saving = observe(
        jobs,
        saveCandidateProfileSections(b, {
          personId,
          sections: { desiredOccupations: [{ id, name: "Banquet manager" }] },
          expectedVersion: 1,
        }),
      );
      // The save's KEY SHARE has reached the FOR UPDATE and is waiting.
      await blocked();
      hold.release();
      const outcome = await sweeping;
      expect(outcome.error).toBeUndefined();
      swept = outcome.value;
      saveError = (await saving).error;
    });
    expect(swept).toEqual({ deleted: 1 });
    expect(saveError).toBeInstanceOf(OccupationUnknownError);
    expect((saveError as OccupationUnknownError).ids).toEqual([id]);
    expect(await rowExists(id)).toBe(false);
    expect(await desiredOccupationIdsOf(personId)).toEqual([]);
    expect(
      (
        await t.db
          .select({ version: profileVersions.version })
          .from(profileVersions)
          .where(eq(profileVersions.personId, personId))
      ).map((row) => row.version),
    ).toEqual([1]);
  });

  it("AC11 — the sweep, its grace and the owner row are exported as declared", () => {
    expect(dbIndex.sweepUnreferencedOccupations).toBe(sweepUnreferencedOccupations);
    expect(dbIndex.OCCUPATION_SWEEP_GRACE_HOURS).toBe(OCCUPATION_SWEEP_GRACE_HOURS);
    expect(OCCUPATION_SWEEP_GRACE_HOURS).toBe(24);
    expect(CHOKE_WRITE_PROTECTION.occupations?.owners).toEqual(["packages/db/src/occupations.ts"]);
  });
});

describe("repointOccupationReferences — the near-duplicate merge's repoint of every person's and posting's reference", () => {
  let t: TestDb;

  beforeAll(async () => {
    t = await createTestDb();
  });

  afterAll(async () => {
    await t.drop();
  });

  beforeEach(async () => {
    await truncateAll(t.db);
    await upsertOccupationVocabulary(t.db, { entries: FIXTURE_ENTRIES });
  });

  /** A row a typed word became; the merge's `from` or `into`. */
  const typed = async (text: string) => (await createOccupationFromText(t.db, { text })).id;
  const escoIdOf = async (code: string) =>
    first(
      await t.db
        .select({ id: occupations.id })
        .from(occupations)
        .where(eq(occupations.escoUri, uri(code))),
    ).id;
  const rowExists = async (id: string) =>
    (await t.db.select({ id: occupations.id }).from(occupations).where(eq(occupations.id, id)))
      .length === 1;
  const occupationRow = async (id: string) =>
    first(await t.db.select().from(occupations).where(eq(occupations.id, id)));
  const organization = async () =>
    first(await t.db.insert(organizations).values({ name: "organization A" }).returning()).id;
  /** A candidate; with `refs`, the first save (version 1 → 2) stores them as the desired occupations. */
  const candidate = async (refs?: Array<{ id: string; name: string }>) => {
    const { personId } = await createCandidateProfile(t.db, {
      resume: {
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: { name: "Hana Yamada" },
        desiredLocations: ["JP-13"],
      },
    });
    if (refs !== undefined) {
      await saveCandidateProfileSections(t.db, {
        personId,
        sections: { desiredOccupations: refs },
        expectedVersion: 1,
      });
    }
    return personId;
  };
  /** The stored elements as they are — shape included, so `{ id }` and `{ id, name }` are told apart. */
  const desiredOf = async (personId: string): Promise<OccupationRef[]> =>
    (
      await t.db.execute<{ elements: OccupationRef[] | null }>(sql`
        SELECT p.resume->'desiredOccupations' AS elements FROM ${persons} p WHERE p.id = ${personId}`)
    ).rows[0]?.elements ?? [];
  /** Write an arbitrary array straight into the document (duplicates and names included) — what the save choke would never store. */
  const setDesired = async (personId: string, elements: OccupationRef[]) => {
    await t.db.execute(sql`
      UPDATE ${persons} SET resume = jsonb_set(resume, '{desiredOccupations}', ${JSON.stringify(elements)}::jsonb, true)
       WHERE id = ${personId}`);
  };
  const personRow = async (personId: string) =>
    first(await t.db.select().from(persons).where(eq(persons.id, personId)));
  const postingWith = (refs: Array<{ id: string; name: string }>): JobPosting => ({
    schemaVersion: JOB_POSTING_VERSION,
    title: "Internal IT",
    description: "Handle a range of IT tasks",
    hiringOrganization: { name: "matchwire" },
    occupations: refs,
  });
  const posting = async (organizationId: string, refs: Array<{ id: string; name: string }>) =>
    (await createJobPosting(t.db, { organizationId }, { posting: postingWith(refs) })).jobId;
  const postingOccupationsOf = async (jobId: string): Promise<OccupationRef[] | null> =>
    (
      await t.db.execute<{ elements: OccupationRef[] | null }>(sql`
        SELECT j.posting->'occupations' AS elements FROM ${jobs} j WHERE j.id = ${jobId}`)
    ).rows[0]?.elements ?? null;
  const jobRow = async (jobId: string) =>
    first(await t.db.select().from(jobs).where(eq(jobs.id, jobId)));
  /** The pg SQLSTATE anywhere in the cause chain (drizzle wraps the driver's error). */
  const sqlState = (error: unknown): string | undefined => {
    for (let cursor = error; cursor instanceof Error; cursor = cursor.cause as Error) {
      const code = (cursor as Error & { code?: string }).code;
      if (code !== undefined) return code;
    }
    return undefined;
  };

  it("AC1 — persons: from at the head, the middle and the tail becomes { id: into } in place, the other elements and their order hold, an unrelated person's row is byte-identical, and the count is 3", async () => {
    const from = await typed("Banquet manager");
    const into = await typed("Banquet organizer");
    const sre = await escoIdOf("sre");
    const backend = await escoIdOf("backend");
    const ref = (id: string) => ({ id, name: "n" });
    const head = await candidate([ref(from), ref(sre), ref(backend)]);
    const middle = await candidate([ref(sre), ref(from), ref(backend)]);
    const tail = await candidate([ref(sre), ref(backend), ref(from)]);
    const unrelated = await candidate([ref(sre), ref(into)]);
    const unrelatedBefore = await personRow(unrelated);

    const result = await repointOccupationReferences(t.db, { from, into });

    expect(result).toEqual({ persons: 3, jobs: 0, deletedFrom: true });
    expect(await desiredOf(head)).toEqual([{ id: into }, { id: sre }, { id: backend }]);
    expect(await desiredOf(middle)).toEqual([{ id: sre }, { id: into }, { id: backend }]);
    expect(await desiredOf(tail)).toEqual([{ id: sre }, { id: backend }, { id: into }]);
    expect(await personRow(unrelated)).toEqual(unrelatedBefore);
  });

  it("AC2 — jobs: every posting holding from is rewritten the same way, the `occupations` key stays, an unrelated posting is byte-identical, and the count is the number of postings", async () => {
    const from = await typed("Banquet manager");
    const into = await typed("Banquet organizer");
    const sre = await escoIdOf("sre");
    const organizationId = await organization();
    const ref = (id: string) => ({ id, name: "n" });
    const alone = await posting(organizationId, [ref(from)]);
    const last = await posting(organizationId, [ref(sre), ref(from)]);
    const unrelated = await posting(organizationId, [ref(sre)]);
    const unrelatedBefore = await jobRow(unrelated);

    const result = await repointOccupationReferences(t.db, { from, into });

    expect(result).toEqual({ persons: 0, jobs: 2, deletedFrom: true });
    expect(await postingOccupationsOf(alone)).toEqual([{ id: into }]);
    expect(await postingOccupationsOf(last)).toEqual([{ id: sre }, { id: into }]);
    expect(await jobRow(unrelated)).toEqual(unrelatedBefore);
  });

  it("AC3 — folding: a document holding both keeps one element at the earlier position; a stored name on the replaced element is dropped, on an untouched one kept", async () => {
    const from = await typed("Banquet manager");
    const into = await typed("Banquet organizer");
    const sre = await escoIdOf("sre");
    const organizationId = await organization();
    const intoFirst = await candidate();
    await setDesired(intoFirst, [
      { id: into, name: "Banquet organizer" },
      { id: from, name: "Banquet manager" },
      { id: sre },
    ]);
    const fromFirst = await candidate();
    await setDesired(fromFirst, [
      { id: from, name: "Banquet manager" },
      { id: sre, name: "SRE" },
      { id: into },
    ]);
    const job = await posting(organizationId, [
      { id: into, name: "n" },
      { id: from, name: "n" },
    ]);

    const result = await repointOccupationReferences(t.db, { from, into });

    expect(result).toEqual({ persons: 2, jobs: 1, deletedFrom: true });
    expect(await desiredOf(intoFirst)).toEqual([
      { id: into, name: "Banquet organizer" },
      { id: sre },
    ]);
    expect(await desiredOf(fromFirst)).toEqual([{ id: into }, { id: sre, name: "SRE" }]);
    expect(await postingOccupationsOf(job)).toEqual([{ id: into }]);
  });

  it("AC3 (property) — over arbitrary arrays with duplicates and names: the result is the first-occurrence fold, never longer, holds no from, at most one into, and untouched elements keep their order and shape", async () => {
    const into = await typed("Banquet organizer");
    const sre = await escoIdOf("sre");
    const backend = await escoIdOf("backend");
    const personId = await candidate();
    let run = 0;
    const idOf = (symbol: string, from: string) =>
      symbol === "from" ? from : symbol === "into" ? into : symbol === "sre" ? sre : backend;
    /** The oracle: from → { id: into }, then the first element per number wins; a document without from is untouched. */
    const fold = (elements: OccupationRef[], from: string): OccupationRef[] => {
      if (!elements.some((element) => element.id === from)) return elements;
      const seen = new Set<string>();
      const out: OccupationRef[] = [];
      for (const element of elements) {
        const next = element.id === from ? { id: into } : element;
        if (seen.has(next.id)) continue;
        seen.add(next.id);
        out.push(next);
      }
      return out;
    };
    const elementArb = fc
      .tuple(
        fc.constantFrom("from", "into", "sre", "backend"),
        fc.option(fc.constantFrom("a", "b")),
      )
      .map(([symbol, name]) => ({ symbol, name }));

    await fc.assert(
      fc.asyncProperty(
        fc.array(elementArb, { maxLength: DESIRED_OCCUPATIONS_CEILING }),
        async (shape) => {
          run += 1;
          const from = await typed(`Banquet manager${run}`);
          const elements: OccupationRef[] = shape.map(({ symbol, name }) => ({
            id: idOf(symbol, from),
            ...(name !== null && { name }),
          }));
          await setDesired(personId, elements);

          const result = await repointOccupationReferences(t.db, { from, into });

          const after = await desiredOf(personId);
          const holdsFrom = elements.some((element) => element.id === from);
          expect(after).toEqual(fold(elements, from));
          expect(after.length).toBeLessThanOrEqual(elements.length);
          expect(after.some((element) => element.id === from)).toBe(false);
          expect(after.filter((element) => element.id === into).length).toBeLessThanOrEqual(
            holdsFrom ? 1 : elements.length,
          );
          expect(result).toEqual({ persons: holdsFrom ? 1 : 0, jobs: 0, deletedFrom: true });
          expect(await rowExists(from)).toBe(false);
        },
      ),
      { seed: 20260924, numRuns: 25 },
    );
  }, 120_000);

  it("AC4 — the guards: same_row before any SQL, from_is_esco and into_missing before any write, and an absent from is the idempotent { 0, 0, false }; messages carry the numbers only", async () => {
    const from = await typed("Banquet manager");
    const into = await typed("Banquet organizer");
    const sre = await escoIdOf("sre");
    const personId = await candidate([
      { id: from, name: "Banquet manager" },
      { id: sre, name: "SRE" },
    ]);
    const personBefore = await personRow(personId);
    const rowsBefore = await t.db.select().from(occupations).orderBy(asc(occupations.id));

    const { db: recording, queries } = recordingDb(t.pool);
    const sameRow = await repointOccupationReferences(recording, { from, into: from }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(sameRow).toBeInstanceOf(OccupationRepointRefusedError);
    expect((sameRow as OccupationRepointRefusedError).reason).toBe("same_row");
    expect(queries).toEqual([]);

    const fromEsco = await repointOccupationReferences(t.db, { from: sre, into }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(fromEsco).toBeInstanceOf(OccupationRepointRefusedError);
    expect((fromEsco as OccupationRepointRefusedError).reason).toBe("from_is_esco");

    const ghost = "00000000-0000-4000-8000-000000000000";
    const intoMissing = await repointOccupationReferences(t.db, { from, into: ghost }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(intoMissing).toBeInstanceOf(OccupationRepointRefusedError);
    expect((intoMissing as OccupationRepointRefusedError).reason).toBe("into_missing");

    for (const error of [sameRow, fromEsco, intoMissing] as OccupationRepointRefusedError[]) {
      expect(error.message).toContain(error.from);
      expect(error.message).toContain(error.into);
      expect(error.message).not.toContain("Banquet");
      expect(error.message).not.toContain("SRE");
      expect(error.message).not.toContain("site reliability");
    }
    expect(await personRow(personId)).toEqual(personBefore);
    expect(await t.db.select().from(occupations).orderBy(asc(occupations.id))).toEqual(rowsBefore);

    expect(await repointOccupationReferences(t.db, { from: ghost, into })).toEqual({
      persons: 0,
      jobs: 0,
      deletedFrom: false,
    });
    expect(await personRow(personId)).toEqual(personBefore);
  });

  it("AC5 — idempotent: the second call over the same pair returns { 0, 0, false } and leaves every table as the first call left it", async () => {
    const from = await typed("Banquet manager");
    const into = await typed("Banquet organizer");
    const organizationId = await organization();
    const personId = await candidate([{ id: from, name: "Banquet manager" }]);
    const jobId = await posting(organizationId, [{ id: from, name: "Banquet manager" }]);

    expect(await repointOccupationReferences(t.db, { from, into })).toEqual({
      persons: 1,
      jobs: 1,
      deletedFrom: true,
    });
    const snapshot = async () => ({
      person: await personRow(personId),
      job: await jobRow(jobId),
      occupations: await t.db.select().from(occupations).orderBy(asc(occupations.id)),
    });
    const afterFirst = await snapshot();

    expect(await repointOccupationReferences(t.db, { from, into })).toEqual({
      persons: 0,
      jobs: 0,
      deletedFrom: false,
    });
    expect(await snapshot()).toEqual(afterFirst);
  });

  it("AC6 — not a save: no profile or job version, no enqueued job, no lapsed requirements_unmet decline, no updated_at — while a save through the choke afterwards does lapse it", async () => {
    const from = await typed("Banquet manager");
    const into = await typed("Banquet organizer");
    const sre = await escoIdOf("sre");
    const organizationId = await organization();
    const personId = await candidate([{ id: from, name: "Banquet manager" }]);
    const jobId = await posting(organizationId, [{ id: from, name: "Banquet manager" }]);
    const decline = await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(
        tx,
        { organizationId },
        { personId, seat: { kind: "job", jobId }, kind: "requirements_unmet" },
      ),
    );
    const snapshot = async () => ({
      profileVersions: await t.db
        .select()
        .from(profileVersions)
        .where(eq(profileVersions.personId, personId))
        .orderBy(asc(profileVersions.version)),
      jobVersions: await t.db
        .select()
        .from(jobVersions)
        .where(eq(jobVersions.jobId, jobId))
        .orderBy(asc(jobVersions.version)),
      queued: (await t.db.execute(sql`SELECT count(*)::int AS n FROM graphile_worker.jobs`))
        .rows[0],
      personUpdatedAt: (await personRow(personId)).updatedAt,
      jobUpdatedAt: (await jobRow(jobId)).updatedAt,
      decline: first(
        await t.db.select().from(matchDeclines).where(eq(matchDeclines.id, decline.id)),
      ),
    });
    const before = await snapshot();
    expect(before.decline.lapsedAt).toBeNull();

    expect(await repointOccupationReferences(t.db, { from, into })).toEqual({
      persons: 1,
      jobs: 1,
      deletedFrom: true,
    });

    expect(await snapshot()).toEqual(before);
    expect(await desiredOf(personId)).toEqual([{ id: into }]);

    // The contrast: the same document changed through the save choke does lapse the decline.
    await saveCandidateProfileSections(t.db, {
      personId,
      sections: { desiredOccupations: [{ id: sre, name: "SRE" }] },
      expectedVersion: 2,
    });
    const lapsed = first(
      await t.db.select().from(matchDeclines).where(eq(matchDeclines.id, decline.id)),
    );
    expect(lapsed.lapsedAt).not.toBeNull();
  });

  it("AC7 — the surviving row is locked, never written: every column of into (names, description, embedding record, tidied mark, verdict, created_at) is identical before and after", async () => {
    const from = await typed("Banquet manager");
    const into = await typed("Banquet organizer");
    await markOccupationNormalized(t.db, {
      id: into,
      names: { en: "Banquet organizer", ja: "宴会幹事", zhHans: "宴会干事", zhHant: "宴會幹事" },
      description: "Organizes banquets.",
      notAnOccupation: false,
    });
    await t.db
      .update(occupations)
      .set({
        embedding: Array.from({ length: EMBEDDING_DIMENSIONS }, () => 0.01),
        embeddingModel: "fake-model",
        embeddingDims: EMBEDDING_DIMENSIONS,
      })
      .where(eq(occupations.id, into));
    await candidate([
      { id: from, name: "Banquet manager" },
      { id: into, name: "Banquet organizer" },
    ]);
    const before = await occupationRow(into);
    expect(before.normalizedAt).not.toBeNull();
    expect(before.embedding).not.toBeNull();

    await repointOccupationReferences(t.db, { from, into });

    expect(await occupationRow(into)).toEqual(before);
  });

  it("AC8 — from leaves in the same transaction (embedding and all), deletedFrom is true, and the next sweep neither counts it nor takes the referenced survivor", async () => {
    const from = await typed("Banquet manager");
    const into = await typed("Banquet organizer");
    const personId = await candidate([{ id: from, name: "Banquet manager" }]);

    const result = await repointOccupationReferences(t.db, { from, into });

    expect(result.deletedFrom).toBe(true);
    expect(await rowExists(from)).toBe(false);
    expect(await desiredOf(personId)).toEqual([{ id: into }]);
    const later = new Date(Date.now() + (OCCUPATION_SWEEP_GRACE_HOURS + 1) * 3_600_000);
    expect(
      await t.db
        .select({ id: occupations.id })
        .from(occupations)
        .where(and(eq(occupations.id, from), occupationSweepCandidates(later))),
    ).toEqual([]);
    expect(await sweepUnreferencedOccupations(t.db, { now: later })).toEqual({ deleted: 0 });
    expect(await rowExists(into)).toBe(true);
  });

  it("AC9 — save first: a repoint that reaches a row a save holds FOR KEY SHARE waits for that save's commit, then rewrites the reference the save wrote and deletes the row", async () => {
    const from = await typed("Banquet manager");
    const into = await typed("Banquet organizer");
    const personId = await candidate();
    let repointed: { persons: number; jobs: number; deletedFrom: boolean } | undefined;
    await pair(t, async (a, b, blocked, hold, jobs) => {
      let entered = false;
      const save = observe(
        jobs,
        withTransaction(a, async (tx) => {
          // The save's check (FOR KEY SHARE on `from`) and its write are in; the commit waits on the latch.
          await saveCandidateProfileSections(tx, {
            personId,
            sections: { desiredOccupations: [{ id: from, name: "Banquet manager" }] },
            expectedVersion: 1,
          });
          entered = true;
          await hold.wait();
        }),
      );
      await until(async () => entered);
      const repointing = observe(jobs, repointOccupationReferences(b, { from, into }));
      // The repoint's FOR UPDATE has reached the KEY SHARE and is waiting.
      await blocked();
      hold.release();
      expect((await save).error).toBeUndefined();
      const outcome = await repointing;
      expect(outcome.error).toBeUndefined();
      repointed = outcome.value;
    });
    expect(repointed).toEqual({ persons: 1, jobs: 0, deletedFrom: true });
    expect(await desiredOf(personId)).toEqual([{ id: into }]);
    expect(await rowExists(from)).toBe(false);
  });

  it("AC10 — repoint first: a save that names from after the repoint committed is refused as unknown, and no dangling reference is written", async () => {
    const from = await typed("Banquet manager");
    const into = await typed("Banquet organizer");
    const personId = await candidate();
    await repointOccupationReferences(t.db, { from, into });

    const refused = await saveCandidateProfileSections(t.db, {
      personId,
      sections: { desiredOccupations: [{ id: from, name: "Banquet manager" }] },
      expectedVersion: 1,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(refused).toBeInstanceOf(OccupationUnknownError);
    expect((refused as OccupationUnknownError).ids).toEqual([from]);
    expect(await desiredOf(personId)).toEqual([]);
    expect(
      (
        await t.db
          .select({ version: profileVersions.version })
          .from(profileVersions)
          .where(eq(profileVersions.personId, personId))
      ).map((row) => row.version),
    ).toEqual([1]);
  });

  it("AC11 — yielding: with a person's row held FOR UPDATE by a foreground transaction, the repoint gives up within its own lock_timeout as OccupationRepointContendedError (55P03), changes nothing, and the foreground side proceeds", async () => {
    const from = await typed("Banquet manager");
    const into = await typed("Banquet organizer");
    const personId = await candidate([{ id: from, name: "Banquet manager" }]);
    const personBefore = await personRow(personId);
    const deadlockTimeout = (
      await t.db.execute<{ deadlock_timeout: string }>(sql`SHOW deadlock_timeout`)
    ).rows[0]?.deadlock_timeout;
    // The default detector interval is 1s; the choke's timeout must fire first.
    expect(deadlockTimeout).toBe("1s");
    expect(OCCUPATION_REPOINT_LOCK_TIMEOUT_MS).toBeLessThan(1000);

    let outcome: { value: unknown; error: unknown } | undefined;
    let elapsedMs = Number.NaN;
    await pair(t, async (a, b, _blocked, hold, jobs) => {
      let entered = false;
      const holding = observe(
        jobs,
        withTransaction(a, async (tx) => {
          await tx
            .select({ id: persons.id })
            .from(persons)
            .where(eq(persons.id, personId))
            .for("update");
          entered = true;
          await hold.wait();
        }),
      );
      await until(async () => entered);
      const started = Date.now();
      outcome = await observe(jobs, repointOccupationReferences(b, { from, into }));
      elapsedMs = Date.now() - started;
      hold.release();
      expect((await holding).error).toBeUndefined();
    });
    expect(outcome?.error).toBeInstanceOf(OccupationRepointContendedError);
    expect(sqlState(outcome?.error)).toBe("55P03");
    // Its own 500ms timeout fired, not the pair helper's 5s session lock_timeout.
    expect(elapsedMs).toBeGreaterThanOrEqual(OCCUPATION_REPOINT_LOCK_TIMEOUT_MS - 50);
    expect(elapsedMs).toBeLessThan(4000);
    expect(await personRow(personId)).toEqual(personBefore);
    expect(await rowExists(from)).toBe(true);
    expect(await rowExists(into)).toBe(true);
  });

  it("R1 — inside the caller's transaction: the repoint is a savepoint, so a contended pair rolls back alone while the caller's own write still commits, and a clean pair commits with the caller", async () => {
    const from = await typed("Banquet manager");
    const into = await typed("Banquet organizer");
    const personId = await candidate([{ id: from, name: "Banquet manager" }]);
    const organizationsNamed = async (name: string) =>
      await t.db
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.name, name));

    let outer: { value: string | undefined; error: unknown } | undefined;
    await pair(t, async (a, b, _blocked, hold, jobs) => {
      let entered = false;
      const holding = observe(
        jobs,
        withTransaction(a, async (tx) => {
          await tx
            .select({ id: persons.id })
            .from(persons)
            .where(eq(persons.id, personId))
            .for("update");
          entered = true;
          await hold.wait();
        }),
      );
      await until(async () => entered);
      outer = await observe(
        jobs,
        withTransaction(b, async (tx) => {
          const contended = await repointOccupationReferences(tx, { from, into }).then(
            () => undefined,
            (error: unknown) => error,
          );
          expect(contended).toBeInstanceOf(OccupationRepointContendedError);
          // The savepoint rolled back alone: the outer transaction is alive and writes its own row.
          await tx.insert(organizations).values({ name: "after contention" });
          return "committed";
        }),
      );
      hold.release();
      expect((await holding).error).toBeUndefined();
    });
    expect(outer?.error).toBeUndefined();
    expect(outer?.value).toBe("committed");
    expect(await organizationsNamed("after contention")).toHaveLength(1);
    expect(await rowExists(from)).toBe(true);
    expect(await desiredOf(personId)).toEqual([{ id: from }]);

    // The other face of "commits with the caller": a caller that throws after the repoint takes the repoint down with it.
    await withTransaction(t.db, async (tx) => {
      await repointOccupationReferences(tx, { from, into });
      await tx.insert(organizations).values({ name: "abandoned" });
      throw new Error("caller abandons");
    }).catch(() => undefined);
    expect(await rowExists(from)).toBe(true);
    expect(await desiredOf(personId)).toEqual([{ id: from }]);
    expect(await organizationsNamed("abandoned")).toHaveLength(0);

    const result = await withTransaction(t.db, async (tx) => {
      const repointed = await repointOccupationReferences(tx, { from, into });
      await tx.insert(organizations).values({ name: "with repoint" });
      return repointed;
    });
    expect(result).toEqual({ persons: 1, jobs: 0, deletedFrom: true });
    expect(await organizationsNamed("with repoint")).toHaveLength(1);
    expect(await rowExists(from)).toBe(false);
    expect(await desiredOf(personId)).toEqual([{ id: into }]);
  });

  it("AC12 — the registries: occupations.ts is an audited owner of persons and jobs", () => {
    expect(CHOKE_WRITE_PROTECTION.persons?.owners).toContain("packages/db/src/occupations.ts");
    expect(CHOKE_WRITE_PROTECTION.jobs?.owners).toContain("packages/db/src/occupations.ts");
  });

  it("AC13 — both UPDATE statements ride their GIN index (Bitmap Index Scan under enable_seqscan = off), never a Seq Scan over the documents", async () => {
    const from = await typed("Banquet manager");
    const into = await typed("Banquet organizer");
    const organizationId = await organization();
    await candidate([{ id: from, name: "Banquet manager" }]);
    await posting(organizationId, [{ id: from, name: "Banquet manager" }]);
    const statements = occupationRepointStatements({ from, into });
    const explain = async (statement: (typeof statements)["persons"]) =>
      await withTransaction(t.db, async (tx) => {
        await tx.execute(sql`SET LOCAL enable_seqscan = off`);
        const result = await tx.execute(sql`EXPLAIN ${statement}`);
        return (result.rows as Array<{ "QUERY PLAN": string }>)
          .map((row) => row["QUERY PLAN"])
          .join("\n");
      });
    const personsPlan = await explain(statements.persons);
    expect(personsPlan).toContain("Bitmap Index Scan on persons_desired_occupations_idx");
    expect(personsPlan).not.toContain("Seq Scan on persons");
    const jobsPlan = await explain(statements.jobs);
    expect(jobsPlan).toContain("Bitmap Index Scan on jobs_occupations_idx");
    expect(jobsPlan).not.toContain("Seq Scan on jobs");
  });

  it("AC14 — the repoint and its lock timeout are exported from the package index as declared", () => {
    expect(dbIndex.repointOccupationReferences).toBe(repointOccupationReferences);
    expect(dbIndex.OCCUPATION_REPOINT_LOCK_TIMEOUT_MS).toBe(OCCUPATION_REPOINT_LOCK_TIMEOUT_MS);
    expect(OCCUPATION_REPOINT_LOCK_TIMEOUT_MS).toBe(500);
  });
});

describe("the near-duplicate merge's judgement — findOccupationMergeCandidates and mergeOccupationPair", () => {
  let t: TestDb;

  beforeAll(async () => {
    t = await createTestDb();
  });

  afterAll(async () => {
    await t.drop();
  });

  beforeEach(async () => {
    await truncateAll(t.db);
    await upsertOccupationVocabulary(t.db, { entries: FIXTURE_ENTRIES });
  });

  const MODEL = "fake-embedder";
  const T = OCCUPATION_MERGE_THRESHOLD;
  const SENTINEL = "SENTINEL-2293";

  /** A unit vector in the plane of axes `i` and `j`: `cos` on `i`, the rest on `j`. */
  const unit = (cos: number, i = 0, j = 1): number[] => {
    const vector = Array.from({ length: EMBEDDING_DIMENSIONS }, () => 0);
    vector[i] = cos;
    vector[j] = Math.sqrt(1 - cos * cos);
    return vector;
  };
  const AXIS = unit(1);

  interface RowInput {
    text: string;
    vector: number[] | null;
    /** ISO timestamp written to `created_at` — the judgement's age order. */
    createdAt: string;
    model?: string;
    tidied?: boolean;
    rejected?: boolean;
  }
  /** A row a typed word became: tidied with `SENTINEL`-bearing names (unless `tidied: false`), embedded with `vector`, dated `createdAt`. */
  const row = async ({
    text,
    vector,
    createdAt,
    model = MODEL,
    tidied = true,
    rejected = false,
  }: RowInput): Promise<string> => {
    const { id } = await createOccupationFromText(t.db, { text });
    if (tidied) {
      await markOccupationNormalized(t.db, {
        id,
        names: {
          en: `${text} ${SENTINEL} en`,
          ja: `${text} ${SENTINEL} ja`,
          zhHans: `${text} ${SENTINEL} hans`,
          zhHant: `${text} ${SENTINEL} hant`,
        },
        description: `Works as ${text}.`,
        notAnOccupation: rejected,
      });
    }
    await t.db
      .update(occupations)
      .set({
        createdAt: new Date(createdAt),
        ...(vector === null
          ? {}
          : { embedding: vector, embeddingModel: model, embeddingDims: EMBEDDING_DIMENSIONS }),
      })
      .where(eq(occupations.id, id));
    return id;
  };
  const candidates = async () => await findOccupationMergeCandidates(t.db, { model: MODEL });
  const merge = async (pairInput: { from: string; into: string; similarity: number }) =>
    await mergeOccupationPair(t.db, { ...pairInput, model: MODEL });
  /** Walk tonight's pairs the way the nightly stage does, without the stage: every pair once, in the read's order. */
  const mergeAll = async () => {
    const found = await candidates();
    const results = [];
    for (const pairInput of found) results.push(await merge(pairInput));
    return results;
  };
  const rowExists = async (id: string) =>
    (await t.db.select({ id: occupations.id }).from(occupations).where(eq(occupations.id, id)))
      .length === 1;
  const occupationRow = async (id: string) =>
    first(await t.db.select().from(occupations).where(eq(occupations.id, id)));
  const ledger = async () =>
    await t.db.select().from(occupationMerges).orderBy(asc(occupationMerges.mergedAt));
  const escoIdOf = async (code: string) =>
    first(
      await t.db
        .select({ id: occupations.id })
        .from(occupations)
        .where(eq(occupations.escoUri, uri(code))),
    ).id;
  const organization = async () =>
    first(await t.db.insert(organizations).values({ name: "organization A" }).returning()).id;
  const candidate = async (refs: Array<{ id: string; name: string }>) => {
    const { personId } = await createCandidateProfile(t.db, {
      resume: {
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: { name: "Hana Yamada" },
        desiredLocations: ["JP-13"],
      },
    });
    await saveCandidateProfileSections(t.db, {
      personId,
      sections: { desiredOccupations: refs },
      expectedVersion: 1,
    });
    return personId;
  };
  const desiredOf = async (personId: string): Promise<OccupationRef[]> =>
    (
      await t.db.execute<{ elements: OccupationRef[] | null }>(sql`
        SELECT p.resume->'desiredOccupations' AS elements FROM ${persons} p WHERE p.id = ${personId}`)
    ).rows[0]?.elements ?? [];
  const posting = async (organizationId: string, refs: Array<{ id: string; name: string }>) =>
    (
      await createJobPosting(
        t.db,
        { organizationId },
        {
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "Internal IT",
            description: "Handle a range of IT tasks",
            hiringOrganization: { name: "matchwire" },
            occupations: refs,
          },
        },
      )
    ).jobId;
  const postingOccupationsOf = async (jobId: string): Promise<OccupationRef[] | null> =>
    (
      await t.db.execute<{ elements: OccupationRef[] | null }>(sql`
        SELECT j.posting->'occupations' AS elements FROM ${jobs} j WHERE j.id = ${jobId}`)
    ).rows[0]?.elements ?? null;
  const counts = async () => ({
    occupations: (await t.db.select({ id: occupations.id }).from(occupations)).length,
    persons: (await t.db.select({ id: persons.id }).from(persons)).length,
    jobs: (await t.db.select({ id: jobs.id }).from(jobs)).length,
    ledger: (await ledger()).length,
  });

  it("AC1 — the threshold: a row at cosine T + 1e-3 above an older one folds into it, a row at T − 1e-3 does not; the similarity reported is the cosine", async () => {
    const a = await row({
      text: "Banquet manager",
      vector: AXIS,
      createdAt: "2026-09-01T00:00:00Z",
    });
    const foldingCosine = T + 1e-3;
    const b = await row({
      text: "Banquet organizer",
      vector: unit(foldingCosine),
      createdAt: "2026-09-02T00:00:00Z",
    });
    // In another plane, so its cosine to `b` (0.976 × 0.974) stays under T too.
    const c = await row({
      text: "Banquet attendant",
      vector: unit(T - 1e-3, 0, 2),
      createdAt: "2026-09-03T00:00:00Z",
    });

    const found = await candidates();
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ from: b, into: a });
    expect(found[0]?.similarity).toBeCloseTo(foldingCosine, 5);

    const results = await mergeAll();
    expect(results).toEqual([{ persons: 0, jobs: 0, deletedFrom: true, recorded: true }]);
    expect(await rowExists(b)).toBe(false);
    expect(await rowExists(a)).toBe(true);
    expect(await rowExists(c)).toBe(true);
    expect(await candidates()).toEqual([]);
  });

  it("AC2 — both sides are tidied user-added rows of the running embedder: an ESCO row, an untidied row, a rejected row, a row without a vector and a row another embedder made are neither from nor into at cosine 1.0", async () => {
    const esco = await escoIdOf("sre");
    await t.db
      .update(occupations)
      .set({ embedding: AXIS, embeddingModel: MODEL, embeddingDims: EMBEDDING_DIMENSIONS })
      .where(eq(occupations.id, esco));
    // Older than the good row (would be `into`) …
    await row({ text: "u1", vector: AXIS, createdAt: "2026-09-01T00:00:00Z", tidied: false });
    await row({ text: "r1", vector: AXIS, createdAt: "2026-09-02T00:00:00Z", rejected: true });
    await row({ text: "n1", vector: null, createdAt: "2026-09-03T00:00:00Z" });
    await row({ text: "m1", vector: AXIS, createdAt: "2026-09-04T00:00:00Z", model: "other" });
    const good = await row({ text: "g1", vector: AXIS, createdAt: "2026-09-05T00:00:00Z" });
    // … and newer than it (would be `from`).
    await row({ text: "u2", vector: AXIS, createdAt: "2026-09-06T00:00:00Z", tidied: false });
    await row({ text: "r2", vector: AXIS, createdAt: "2026-09-07T00:00:00Z", rejected: true });
    await row({ text: "n2", vector: null, createdAt: "2026-09-08T00:00:00Z" });
    await row({ text: "m2", vector: AXIS, createdAt: "2026-09-09T00:00:00Z", model: "other" });
    expect(await candidates()).toEqual([]);

    // Anti-vacuity: a second good row makes exactly the one pair, the excluded rows still outside.
    const good2 = await row({ text: "g2", vector: AXIS, createdAt: "2026-09-10T00:00:00Z" });
    const found = await candidates();
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ from: good2, into: good });
    expect(found[0]?.similarity).toBeCloseTo(1, 5);
    expect(await rowExists(esco)).toBe(true);
  });

  it("AC3 — the older row survives; equal created_at falls to the smaller id; every column of the survivor is identical before and after (Q7-a)", async () => {
    const x = await row({ text: "x", vector: AXIS, createdAt: "2026-09-01T00:00:00Z" });
    const y = await row({ text: "y", vector: AXIS, createdAt: "2026-09-01T00:00:00Z" });
    const [into, from] = x < y ? [x, y] : [y, x];
    const before = await occupationRow(into);
    expect(before.normalizedAt).not.toBeNull();
    expect(before.embedding).not.toBeNull();

    const found = await candidates();
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ from, into });
    await mergeAll();

    expect(await rowExists(from)).toBe(false);
    expect(await occupationRow(into)).toEqual(before);
  });

  it("AC4 — the read: each row names its nearest OLDER row once, newest from first; a chain A<B<C reads C→B tonight and B→A after that fold, two rows onto one old row read as two pairs", async () => {
    // cos(B,A) = 0.99; C sits 1.5θ from A (0.9775) and 0.5θ from B (0.9975): nearest older is B.
    const theta = Math.acos(0.99);
    const a = await row({ text: "a", vector: AXIS, createdAt: "2026-09-01T00:00:00Z" });
    const b = await row({ text: "b", vector: unit(0.99), createdAt: "2026-09-02T00:00:00Z" });
    const c = await row({
      text: "c",
      vector: unit(Math.cos(1.5 * theta)),
      createdAt: "2026-09-03T00:00:00Z",
    });
    const first = await candidates();
    expect(first.map(({ from, into }) => ({ from, into }))).toEqual([
      { from: c, into: b },
      { from: b, into: a },
    ]);
    expect(first[0]?.similarity).toBeCloseTo(Math.cos(0.5 * theta), 4);
    await merge(first[0] as (typeof first)[number]);
    // Tonight's stage defers B→A (B was an `into`); the next read finds it alone.
    const second = await candidates();
    expect(second.map(({ from, into }) => ({ from, into }))).toEqual([{ from: b, into: a }]);
    await merge(second[0] as (typeof second)[number]);
    expect(await candidates()).toEqual([]);
    expect(await rowExists(a)).toBe(true);
    expect((await ledger()).map((entry) => [entry.fromId, entry.intoId])).toEqual([
      [c, b],
      [b, a],
    ]);

    // Two new rows both at 0.99 to the old row and 0.9801 to each other (still
    // farther than the old row): both name the old row.
    await truncateAll(t.db);
    const old = await row({ text: "old", vector: AXIS, createdAt: "2026-09-01T00:00:00Z" });
    const p = await row({ text: "p", vector: unit(0.99, 0, 1), createdAt: "2026-09-02T00:00:00Z" });
    const q = await row({ text: "q", vector: unit(0.99, 0, 2), createdAt: "2026-09-03T00:00:00Z" });
    expect((await candidates()).map(({ from, into }) => ({ from, into }))).toEqual([
      { from: q, into: old },
      { from: p, into: old },
    ]);
    const results = await mergeAll();
    expect(results.map((result) => result.recorded)).toEqual([true, true]);
    expect(await rowExists(old)).toBe(true);
    expect(await rowExists(p)).toBe(false);
    expect(await rowExists(q)).toBe(false);

    // Three identical documents: the tie between two older rows at distance 0
    // falls to the OLDEST, so the chain folds onto one row in one night.
    await truncateAll(t.db);
    const e1 = await row({ text: "e1", vector: AXIS, createdAt: "2026-09-01T00:00:00Z" });
    const e2 = await row({ text: "e2", vector: AXIS, createdAt: "2026-09-02T00:00:00Z" });
    const e3 = await row({ text: "e3", vector: AXIS, createdAt: "2026-09-03T00:00:00Z" });
    expect((await candidates()).map(({ from, into }) => ({ from, into }))).toEqual([
      { from: e3, into: e1 },
      { from: e2, into: e1 },
    ]);
    expect((await mergeAll()).map((result) => result.recorded)).toEqual([true, true]);
    expect(await rowExists(e1)).toBe(true);
    expect(await candidates()).toEqual([]);
  });

  it("AC5 — the repoint's counts land in the ledger with the similarity, the embedder and the folded row's four names; the references now name the survivor", async () => {
    const into = await row({
      text: "Banquet manager",
      vector: AXIS,
      createdAt: "2026-09-01T00:00:00Z",
    });
    const from = await row({
      text: "Banquet organizer",
      vector: unit(0.99),
      createdAt: "2026-09-02T00:00:00Z",
    });
    const personHoldingFrom = await candidate([{ id: from, name: "Banquet organizer" }]);
    const personHoldingBoth = await candidate([
      { id: into, name: "Banquet manager" },
      { id: from, name: "Banquet organizer" },
    ]);
    const personHoldingInto = await candidate([{ id: into, name: "Banquet manager" }]);
    const jobId = await posting(await organization(), [{ id: from, name: "Banquet organizer" }]);
    const fromRow = await occupationRow(from);

    const found = await candidates();
    expect(found).toHaveLength(1);
    const results = await mergeAll();
    expect(results).toEqual([{ persons: 2, jobs: 1, deletedFrom: true, recorded: true }]);

    const entries = await ledger();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      fromId: from,
      intoId: into,
      similarity: found[0]?.similarity,
      embeddingModel: MODEL,
      fromNames: {
        en: fromRow.nameEn,
        ja: fromRow.nameJa,
        zhHans: fromRow.nameZhHans,
        zhHant: fromRow.nameZhHant,
      },
      persons: 2,
      jobs: 1,
    });
    expect(entries[0]?.fromNames.en).toContain(SENTINEL);
    expect(entries[0]?.mergedAt).toBeInstanceOf(Date);
    expect(await rowExists(from)).toBe(false);
    expect(await desiredOf(personHoldingFrom)).toEqual([{ id: into }]);
    expect(await desiredOf(personHoldingBoth)).toEqual([{ id: into }]);
    expect(await desiredOf(personHoldingInto)).toEqual([{ id: into }]);
    expect(await postingOccupationsOf(jobId)).toEqual([{ id: into }]);
  });

  it("AC6 / AC11 — the ledger is written on success only: an absent from is { 0, 0, false, false } with no repoint; same_row, from_is_esco and into_missing propagate and write nothing; a contended pair rolls the whole transaction back; no message carries a name", async () => {
    const into = await row({
      text: "Banquet manager",
      vector: AXIS,
      createdAt: "2026-09-01T00:00:00Z",
    });
    const from = await row({
      text: "Banquet organizer",
      vector: unit(0.99),
      createdAt: "2026-09-02T00:00:00Z",
    });
    const personId = await candidate([{ id: from, name: "Banquet organizer" }]);
    const esco = await escoIdOf("sre");
    const before = await counts();
    const absent = "00000000-0000-4000-8000-000000000000";

    expect(await merge({ from: absent, into, similarity: 0.99 })).toEqual({
      persons: 0,
      jobs: 0,
      deletedFrom: false,
      recorded: false,
    });
    for (const [pairInput, reason] of [
      [{ from, into: from }, "same_row"],
      [{ from: esco, into }, "from_is_esco"],
      [{ from, into: absent }, "into_missing"],
    ] as const) {
      let thrown: unknown;
      try {
        await merge({ ...pairInput, similarity: 0.99 });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(OccupationRepointRefusedError);
      expect((thrown as OccupationRepointRefusedError).reason).toBe(reason);
      expect(String(thrown)).not.toContain(SENTINEL);
    }
    expect(await counts()).toEqual(before);
    expect(await desiredOf(personId)).toEqual([{ id: from }]);

    let outcome: { value: unknown; error: unknown } | undefined;
    await pair(t, async (a, b, _blocked, hold, jobsRunning) => {
      let entered = false;
      const holding = observe(
        jobsRunning,
        withTransaction(a, async (tx) => {
          await tx
            .select({ id: persons.id })
            .from(persons)
            .where(eq(persons.id, personId))
            .for("update");
          entered = true;
          await hold.wait();
        }),
      );
      await until(async () => entered);
      outcome = await observe(
        jobsRunning,
        mergeOccupationPair(b, { from, into, similarity: 0.99, model: MODEL }),
      );
      hold.release();
      expect((await holding).error).toBeUndefined();
    });
    expect(outcome?.error).toBeInstanceOf(OccupationRepointContendedError);
    expect(String(outcome?.error)).not.toContain(SENTINEL);
    expect(await counts()).toEqual(before);
    expect(await rowExists(from)).toBe(true);
    expect(await desiredOf(personId)).toEqual([{ id: from }]);
    // The pair is judged again the next night.
    expect((await candidates()).map(({ from: f, into: i }) => ({ from: f, into: i }))).toEqual([
      { from, into },
    ]);
  });

  it("AC7 — idempotent: after a fold the read is empty, a second call over the same pair is { 0, 0, false, false }, and no table moves", async () => {
    const into = await row({
      text: "Banquet manager",
      vector: AXIS,
      createdAt: "2026-09-01T00:00:00Z",
    });
    const from = await row({
      text: "Banquet organizer",
      vector: unit(0.99),
      createdAt: "2026-09-02T00:00:00Z",
    });
    await candidate([{ id: from, name: "Banquet organizer" }]);
    const [found] = await candidates();
    if (found === undefined) throw new Error("no pair");
    await merge(found);
    const after = await counts();
    expect(after.ledger).toBe(1);
    expect(await rowExists(into)).toBe(true);

    expect(await candidates()).toEqual([]);
    expect(await merge(found)).toEqual({
      persons: 0,
      jobs: 0,
      deletedFrom: false,
      recorded: false,
    });
    expect(await counts()).toEqual(after);
  });

  it("AC8 — with the sweep in either order the night ends the same: a referenced pair folds and the survivor stays; an unreferenced from past the grace is either swept (read empty) or folded (sweep deletes nothing)", async () => {
    const now = new Date();
    const run = async (order: "merge_first" | "sweep_first") => {
      await truncateAll(t.db);
      await upsertOccupationVocabulary(t.db, { entries: FIXTURE_ENTRIES });
      const into = await row({
        text: "Banquet manager",
        vector: AXIS,
        createdAt: "2026-09-01T00:00:00Z",
      });
      const from = await row({
        text: "Banquet organizer",
        vector: unit(0.99),
        createdAt: "2026-09-02T00:00:00Z",
      });
      const personId = await candidate([{ id: from, name: "Banquet organizer" }]);
      await candidate([{ id: into, name: "Banquet manager" }]);
      const intoBefore = await occupationRow(into);
      if (order === "merge_first") {
        await mergeAll();
        expect(await sweepUnreferencedOccupations(t.db, { now })).toEqual({ deleted: 0 });
      } else {
        expect(await sweepUnreferencedOccupations(t.db, { now })).toEqual({ deleted: 0 });
        await mergeAll();
      }
      return {
        fromExists: await rowExists(from),
        into: await occupationRow(into),
        intoBefore,
        desired: await desiredOf(personId),
        ledger: (await ledger()).map((entry) => ({ from: entry.fromId, into: entry.intoId })),
        expected: { from, into },
      };
    };
    for (const order of ["merge_first", "sweep_first"] as const) {
      const end = await run(order);
      expect(end.fromExists, order).toBe(false);
      expect(end.into, order).toEqual(end.intoBefore);
      expect(end.desired, order).toEqual([{ id: end.expected.into }]);
      expect(end.ledger, order).toEqual([end.expected]);
    }

    // An unreferenced `from` past the grace, a referenced `into`.
    await truncateAll(t.db);
    await upsertOccupationVocabulary(t.db, { entries: FIXTURE_ENTRIES });
    const into = await row({
      text: "Banquet manager",
      vector: AXIS,
      createdAt: "2026-09-01T00:00:00Z",
    });
    const from = await row({
      text: "Banquet organizer",
      vector: unit(0.99),
      createdAt: "2026-09-02T00:00:00Z",
    });
    await candidate([{ id: into, name: "Banquet manager" }]);
    expect(await sweepUnreferencedOccupations(t.db, { now })).toEqual({ deleted: 1 });
    expect(await rowExists(from)).toBe(false);
    expect(await candidates()).toEqual([]);
    expect(await rowExists(into)).toBe(true);

    const from2 = await row({
      text: "Banquet attendant",
      vector: unit(0.99),
      createdAt: "2026-09-03T00:00:00Z",
    });
    expect((await mergeAll()).map((result) => result.recorded)).toEqual([true]);
    expect(await sweepUnreferencedOccupations(t.db, { now })).toEqual({ deleted: 0 });
    expect(await rowExists(from2)).toBe(false);
    expect(await rowExists(into)).toBe(true);
    expect((await ledger()).map((entry) => entry.fromId)).toEqual([from2]);
  });

  it("AC9 — the registries: occupations.ts is the choke-write owner of occupation_merges", () => {
    expect(CHOKE_WRITE_PROTECTION.occupation_merges).toEqual({
      owners: ["packages/db/src/occupations.ts"],
      adr: "ADR-0237",
    });
  });

  it("AC10 — the candidate statement never walks the partial HNSW index: under enable_seqscan = off the plan filters on the ESCO-URI btree and computes the distances exactly", async () => {
    await row({ text: "Banquet manager", vector: AXIS, createdAt: "2026-09-01T00:00:00Z" });
    await row({ text: "Banquet organizer", vector: unit(0.99), createdAt: "2026-09-02T00:00:00Z" });
    const plan = await withTransaction(t.db, async (tx) => {
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      const result = await tx.execute(sql`EXPLAIN ${occupationMergeCandidateQuery(MODEL)}`);
      return (result.rows as Array<{ "QUERY PLAN": string }>)
        .map((entry) => entry["QUERY PLAN"])
        .join("\n");
    });
    expect(plan).toContain("Index Cond: (esco_uri IS NULL)");
    expect(plan).not.toContain("occupations_embedding_idx");
    expect(plan).not.toContain("Seq Scan on occupations");
  });

  it("AC14 — the threshold and the candidate statement are exported from the package index as declared, and the threshold is 0.975", () => {
    expect(dbIndex.OCCUPATION_MERGE_THRESHOLD).toBe(OCCUPATION_MERGE_THRESHOLD);
    expect(dbIndex.occupationMergeCandidateQuery).toBe(occupationMergeCandidateQuery);
    expect(OCCUPATION_MERGE_THRESHOLD).toBe(0.975);
  });
});
