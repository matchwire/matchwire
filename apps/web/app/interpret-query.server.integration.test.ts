import {
  closeDb,
  EMBEDDING_DIMENSIONS,
  jobs,
  occupations,
  organizations,
  rebuildJobSkillTerms,
  upsertOccupationVocabulary,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { EMBEDDING_MODEL } from "@matchwire/rag";
import { JOB_POSTING_VERSION } from "@matchwire/schema";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveOccupations, resolveSkills } from "./interpret-query.server";
import { paramsWithInterpretation, parseSearchOverlay } from "./search-params";

function unitVector(): number[] {
  const v = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  v[0] = 1;
  return v;
}
vi.mock("@matchwire/rag", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@matchwire/rag")>();
  return {
    ...actual,
    embedTexts: vi.fn(async (texts: string[]): Promise<number[][]> => texts.map(unitVector)),
  };
});

let t: TestDb;
let previousUrl: string | undefined;

beforeAll(async () => {
  t = await createTestDb();
  // Point the web tier's getDb() at the cloned test database.
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});

afterAll(async () => {
  await closeDb();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  await t.drop();
});

beforeEach(async () => {
  await truncateAll(t.db);
  await upsertOccupationVocabulary(t.db, {
    entries: [
      {
        escoUri: "http://data.europa.eu/esco/occupation/test-interpret-backend",
        names: {
          en: "backend developer",
          ja: "バックエンドエンジニア",
          zhHans: "后端工程师",
          zhHant: "後端工程師",
        },
      },
    ],
  });
  // The row sits ON the fake query vector (distance 0): a neighbour of every term.
  await t.db.update(occupations).set({
    embedding: unitVector(),
    embeddingModel: EMBEDDING_MODEL,
    embeddingDims: EMBEDDING_DIMENSIONS,
  });
});

describe("resolveOccupations → paramsWithInterpretation → parseSearchOverlay", () => {
  it("AC13 — a resolved term writes the occupation's number into `occ`, and the loader's parser reads it back", async () => {
    const hits = await resolveOccupations("バックエンド", "ja");
    expect(hits).toHaveLength(1);
    const [hit] = hits;
    if (hit === undefined) throw new Error("unreachable");
    expect(hit).toEqual({ id: expect.any(String), name: "バックエンドエンジニア" });

    const next = paramsWithInterpretation(new URLSearchParams({ q: "Backend Tokyo" }), {
      families: { occupations: hits.map((entry) => entry.id) },
      residual: "",
    });
    expect(next.getAll("occ")).toEqual([hit.id]);
    expect(next.get("q")).toBeNull();

    const overlay = parseSearchOverlay(next);
    expect(overlay).not.toBeNull();
    expect(overlay?.occ).toEqual([hit.id]);
  });

  it("AC13 — the reader's locale passes through unrounded: zh-Hant names the hit in zh-Hant, an unreadable locale falls to the default (en)", async () => {
    const hant = await resolveOccupations("backend developer", "zh-Hant");
    expect(hant.map((hit) => hit.name)).toEqual(["後端工程師"]);
    const hans = await resolveOccupations("backend developer", "zh-Hans");
    expect(hans.map((hit) => hit.name)).toEqual(["后端工程师"]);
    const unreadable = await resolveOccupations("backend developer", "xx-Nope");
    expect(unreadable.map((hit) => hit.name)).toEqual(["backend developer"]);
  });

  it("AC13 — a term the vocabulary does not know resolves to nothing (it stays a keyword)", async () => {
    // Every row is a neighbour of every term here (the fake vector), so the
    // miss is made by moving the one row out of reach.
    await t.db
      .update(occupations)
      .set({ embedding: null, embeddingModel: null, embeddingDims: null });
    expect(await resolveOccupations("zzz", "ja")).toEqual([]);
  });
});

describe("resolveSkills → paramsWithInterpretation → parseSearchOverlay", () => {
  it("a word a published posting lists answers the vocabulary's spelling, writes it into `skl`, and the parser reads it back; an unlisted word resolves to nothing", async () => {
    // A raw published row plus the full-walk rebuild is the same vocabulary the publish choke stands.
    await t.db.insert(jobs).values({
      organizationId: first(
        await t.db.insert(organizations).values({ name: "organization" }).returning(),
      ).id,
      title: "Go engineer",
      posting: {
        schemaVersion: JOB_POSTING_VERSION,
        title: "Go engineer",
        description: "Services in Go.",
        hiringOrganization: { name: "matchwire" },
        skills: ["Go"],
      },
      publishedAt: new Date(),
    });
    expect(await rebuildJobSkillTerms(t.db)).toEqual({ terms: 1 });

    const resolved = await resolveSkills(["go", "Rust"]);
    expect(resolved).toEqual([{ term: "go", display: "Go" }]);

    const next = paramsWithInterpretation(new URLSearchParams({ q: "Jobs using Go" }), {
      families: { skills: resolved.map((row) => row.display) },
      residual: "",
    });
    expect(next.getAll("skl")).toEqual(["Go"]);
    expect(next.get("q")).toBeNull();

    const overlay = parseSearchOverlay(next);
    expect(overlay?.skl).toEqual(["Go"]);
  });

  it("blank words never reach the database, and an empty batch answers an empty list", async () => {
    expect(await resolveSkills([])).toEqual([]);
    expect(await resolveSkills(["  "])).toEqual([]);
  });
});
