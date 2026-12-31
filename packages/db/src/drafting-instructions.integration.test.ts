import {
  DEFAULT_DRAFTING_INSTRUCTIONS,
  DRAFTING_INSTRUCTION_MAX_LENGTH,
  DRAFTING_MOMENTS,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getEffectiveDraftingInstructions, setDraftingInstruction } from "./drafting-instructions";
import { draftingInstructions, persons } from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";

/**
 * The instruction fold (defaults ← override rows) and the one writer (AC1):
 * absence-of-row = default is the load-bearing contract — a default rewrite
 * must reach everyone who never rewrote it, a person's own text must survive
 * it, and a text equal to the default must NOT be kept as a row.
 */

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

let t: TestDb;
let personId: string;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  personId = first(
    await t.db.insert(persons).values({ name: "Test Person", resume }).returning(),
  ).id;
});

const rowsOf = async () =>
  await t.db
    .select({ moment: draftingInstructions.moment, instruction: draftingInstructions.instruction })
    .from(draftingInstructions)
    .where(eq(draftingInstructions.personId, personId));

describe("getEffectiveDraftingInstructions", () => {
  it("returns the locale's defaults with isDefault for both moments when no row exists, and en for an unknown locale", async () => {
    expect(await getEffectiveDraftingInstructions(t.db, personId, "ja")).toEqual({
      match: { instruction: DEFAULT_DRAFTING_INSTRUCTIONS.match.ja, isDefault: true },
      outreach: { instruction: DEFAULT_DRAFTING_INSTRUCTIONS.outreach.ja, isDefault: true },
    });
    expect(await getEffectiveDraftingInstructions(t.db, personId, "zh-Hant")).toEqual({
      match: { instruction: DEFAULT_DRAFTING_INSTRUCTIONS.match["zh-Hant"], isDefault: true },
      outreach: { instruction: DEFAULT_DRAFTING_INSTRUCTIONS.outreach["zh-Hant"], isDefault: true },
    });
    expect((await getEffectiveDraftingInstructions(t.db, personId, "fr")).match).toEqual({
      instruction: DEFAULT_DRAFTING_INSTRUCTIONS.match.en,
      isDefault: true,
    });
  });

  it("lets a row win its moment while the other moment keeps the default", async () => {
    await setDraftingInstruction(t.db, {
      personId,
      moment: "match",
      instruction: "Use a polite tone and mention one goal after joining.",
      locale: "ja",
    });
    expect(await getEffectiveDraftingInstructions(t.db, personId, "ja")).toEqual({
      match: {
        instruction: "Use a polite tone and mention one goal after joining.",
        isDefault: false,
      },
      outreach: { instruction: DEFAULT_DRAFTING_INSTRUCTIONS.outreach.ja, isDefault: true },
    });
    // The row is the person's, whatever locale the reader asks in.
    expect((await getEffectiveDraftingInstructions(t.db, personId, "en")).match.instruction).toBe(
      "Use a polite tone and mention one goal after joining.",
    );
  });

  it("skips a stored row whose moment fell out of the vocabulary fail-closed", async () => {
    // Model a retired-moment row directly: the check constraint mirrors the
    // vocabulary, so a vocabulary retirement would drop it in the same
    // migration — lift it here the way that migration would.
    await t.db.execute(
      sql`ALTER TABLE drafting_instructions DROP CONSTRAINT drafting_instructions_moment_check`,
    );
    await t.db.insert(draftingInstructions).values({
      personId,
      // biome-ignore lint/suspicious/noExplicitAny: deliberately out-of-vocabulary stored value
      moment: "retired_moment" as any,
      instruction: "x",
    });
    expect(await getEffectiveDraftingInstructions(t.db, personId, "ja")).toEqual({
      match: { instruction: DEFAULT_DRAFTING_INSTRUCTIONS.match.ja, isDefault: true },
      outreach: { instruction: DEFAULT_DRAFTING_INSTRUCTIONS.outreach.ja, isDefault: true },
    });
  });

  it("reads another person's rows for nobody", async () => {
    await setDraftingInstruction(t.db, {
      personId,
      moment: "outreach",
      instruction: "Keep it short.",
      locale: "ja",
    });
    const other = first(
      await t.db.insert(persons).values({ name: "Other", resume }).returning(),
    ).id;
    expect((await getEffectiveDraftingInstructions(t.db, other, "ja")).outreach.isDefault).toBe(
      true,
    );
  });
});

describe("setDraftingInstruction", () => {
  it("upserts one row per (person, moment) in place, trims, and answers the value in force (AC1)", async () => {
    expect(
      await setDraftingInstruction(t.db, {
        personId,
        moment: "match",
        instruction: "  First item ",
        locale: "ja",
      }),
    ).toEqual({ instruction: "First item", isDefault: false });
    expect(
      await setDraftingInstruction(t.db, {
        personId,
        moment: "match",
        instruction: "Second item",
        locale: "ja",
      }),
    ).toEqual({ instruction: "Second item", isDefault: false });
    await setDraftingInstruction(t.db, {
      personId,
      moment: "outreach",
      instruction: "Third item",
      locale: "ja",
    });
    expect((await rowsOf()).sort((a, b) => a.moment.localeCompare(b.moment))).toEqual([
      { moment: "match", instruction: "Second item" },
      { moment: "outreach", instruction: "Third item" },
    ]);
  });

  it("null deletes the row — the moment returns to the default (AC1, AC11)", async () => {
    await setDraftingInstruction(t.db, {
      personId,
      moment: "match",
      instruction: "My sentence",
      locale: "ja",
    });
    expect(
      await setDraftingInstruction(t.db, {
        personId,
        moment: "match",
        instruction: null,
        locale: "ja",
      }),
    ).toEqual({ instruction: DEFAULT_DRAFTING_INSTRUCTIONS.match.ja, isDefault: true });
    expect(await rowsOf()).toEqual([]);
    // Deleting an absent row is a no-op that still answers the default.
    expect(
      await setDraftingInstruction(t.db, {
        personId,
        moment: "outreach",
        instruction: null,
        locale: "en",
      }),
    ).toEqual({ instruction: DEFAULT_DRAFTING_INSTRUCTIONS.outreach.en, isDefault: true });
  });

  it("a text equal to the locale's default character for character deletes the row rather than keeping a copy (AC1)", async () => {
    await setDraftingInstruction(t.db, {
      personId,
      moment: "match",
      instruction: "My sentence",
      locale: "ja",
    });
    expect(
      await setDraftingInstruction(t.db, {
        personId,
        moment: "match",
        instruction: ` ${DEFAULT_DRAFTING_INSTRUCTIONS.match.ja} `,
        locale: "ja",
      }),
    ).toEqual({ instruction: DEFAULT_DRAFTING_INSTRUCTIONS.match.ja, isDefault: true });
    expect(await rowsOf()).toEqual([]);
    // The same text is NOT the default of another locale — there it is the person's own.
    expect(
      await setDraftingInstruction(t.db, {
        personId,
        moment: "match",
        instruction: DEFAULT_DRAFTING_INSTRUCTIONS.match.ja,
        locale: "en",
      }),
    ).toEqual({ instruction: DEFAULT_DRAFTING_INSTRUCTIONS.match.ja, isDefault: false });
    expect(await rowsOf()).toHaveLength(1);
  });

  it("refuses empty, whitespace-only, over-length text and a moment outside the vocabulary before any write (AC1)", async () => {
    for (const instruction of ["", "   \n", "a".repeat(DRAFTING_INSTRUCTION_MAX_LENGTH + 1)]) {
      await expect(
        setDraftingInstruction(t.db, { personId, moment: "match", instruction, locale: "ja" }),
      ).rejects.toThrow();
    }
    await expect(
      setDraftingInstruction(t.db, {
        personId,
        // biome-ignore lint/suspicious/noExplicitAny: deliberately out-of-vocabulary input
        moment: "reply" as any,
        instruction: "x",
        locale: "ja",
      }),
    ).rejects.toThrow();
    expect(await rowsOf()).toEqual([]);
    // The ceiling itself is accepted.
    await setDraftingInstruction(t.db, {
      personId,
      moment: "match",
      instruction: "a".repeat(DRAFTING_INSTRUCTION_MAX_LENGTH),
      locale: "ja",
    });
    expect((await rowsOf())[0]?.instruction).toHaveLength(DRAFTING_INSTRUCTION_MAX_LENGTH);
  });

  it("covers both moments of the vocabulary", async () => {
    for (const moment of DRAFTING_MOMENTS) {
      await setDraftingInstruction(t.db, {
        personId,
        moment,
        instruction: `${moment} sentence`,
        locale: "ja",
      });
    }
    expect((await rowsOf()).map((row) => row.moment).sort()).toEqual([...DRAFTING_MOMENTS].sort());
  });
});
