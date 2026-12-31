import { STRING_MEDIUM_MAX_LENGTH, STRING_SHORT_MAX_LENGTH } from "@matchwire/schema";
import { describe, expect, it, vi } from "vitest";
import {
  buildNormalizeOccupationsInput,
  NORMALIZE_OCCUPATIONS_MAX_ITEMS,
  type NormalizeOccupationsInput,
  normalizeOccupations,
  type OccupationNormalization,
  occupationNormalizationSchema,
  seatNormalizedOccupations,
} from "./normalize-occupations";

const ID_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ID_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ID_C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const UNKNOWN = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

const input = (): NormalizeOccupationsInput => ({
  items: [
    { id: ID_A, text: "情シス" },
    { id: ID_B, text: "product manger" },
    { id: ID_C, text: "山田太郎" },
  ],
});

const answer = (
  id: string,
  over: Partial<OccupationNormalization["items"][number]> = {},
): OccupationNormalization["items"][number] => ({
  id,
  lang: "ja",
  names: { en: "corporate IT staff", ja: "情シス", zhHans: "企业IT", zhHant: "企業IT" },
  description:
    "Runs the company's own information systems. Supports staff with devices and accounts.",
  notAnOccupation: false,
  ...over,
});

describe("seatNormalizedOccupations", () => {
  it("seats a tidied answer per input id and keeps the typed text for a not-an-occupation verdict", () => {
    const seated = seatNormalizedOccupations(
      [
        answer(ID_A, {
          names: {
            en: " corporate  IT staff",
            ja: "情 シス",
            zhHans: "企业 IT",
            zhHant: "企業(IT)",
          },
        }),
        answer(ID_B, {
          lang: "en",
          names: {
            en: "product manager",
            ja: "プロダクトマネージャー",
            zhHans: "产品经理",
            zhHant: "產品經理",
          },
          description: "Owns a product's direction.\n",
        }),
        answer(ID_C, {
          notAnOccupation: true,
          description: "",
          names: { en: "Taro Yamada", ja: "山田太郎", zhHans: "山田太郎", zhHant: "山田太郎" },
        }),
      ],
      input(),
    );
    expect(seated).toEqual({
      items: [
        {
          id: ID_A,
          lang: "ja",
          names: { en: "corporate IT staff", ja: "情シス", zhHans: "企业IT", zhHant: "企業（IT）" },
          description:
            "Runs the company's own information systems. Supports staff with devices and accounts.",
          notAnOccupation: false,
        },
        {
          id: ID_B,
          lang: "en",
          names: {
            en: "product manager",
            ja: "プロダクトマネージャー",
            zhHans: "产品经理",
            zhHant: "產品經理",
          },
          description: "Owns a product's direction.",
          notAnOccupation: false,
        },
        {
          // The model's "translation" of a person's name is discarded: the row keeps the typed text.
          id: ID_C,
          lang: "ja",
          names: { en: "山田太郎", ja: "山田太郎", zhHans: "山田太郎", zhHant: "山田太郎" },
          description: null,
          notAnOccupation: true,
        },
      ],
      dropped: 0,
    });
  });

  it("discards an id the input never carried without counting it", () => {
    const seated = seatNormalizedOccupations([answer(UNKNOWN), answer(ID_A)], input());
    expect(seated.items.map((item) => item.id)).toEqual([ID_A]);
    expect(seated.dropped).toBe(0);
  });

  it("keeps the first answer for a repeated id and counts the rest as dropped", () => {
    const seated = seatNormalizedOccupations(
      [
        answer(ID_A),
        answer(ID_A, { names: { en: "second", ja: "二", zhHans: "二", zhHant: "二" } }),
        answer(ID_A),
      ],
      input(),
    );
    expect(seated.items).toHaveLength(1);
    expect(seated.items[0]?.names.en).toBe("corporate IT staff");
    expect(seated.dropped).toBe(2);
  });

  it("drops an occupation whose tidied name or description is empty — a half answer never lands", () => {
    const seated = seatNormalizedOccupations(
      [
        answer(ID_A, {
          names: { en: "corporate IT staff", ja: "  ", zhHans: "企业IT", zhHant: "企業IT" },
        }),
        answer(ID_B, { description: "   " }),
        answer(ID_C, { names: { en: "", ja: "x", zhHans: "x", zhHant: "x" } }),
      ],
      input(),
    );
    expect(seated).toEqual({ items: [], dropped: 3 });
  });

  it("drops an occupation whose Japanese or Chinese name is an untranslated English phrase, and keeps a mixed name", () => {
    const seated = seatNormalizedOccupations(
      [
        answer(ID_A, {
          lang: "en",
          names: {
            en: "HR business partner",
            ja: "HR business partner",
            zhHans: "HR business partner",
            zhHant: "HR business partner",
          },
        }),
        answer(ID_B, {
          lang: "en",
          names: {
            en: "HR business partner",
            ja: "HR ビジネスパートナー",
            zhHans: "HR业务 伙伴",
            zhHant: "HR業務夥伴",
          },
        }),
        answer(ID_C, {
          names: {
            en: "Ruby on Rails engineer",
            ja: "Ruby on Railsエンジニア",
            zhHans: "Ruby on Rails工程师",
            zhHant: "Ruby on Rails工程師",
          },
        }),
      ],
      input(),
    );
    expect(seated.dropped).toBe(1);
    // A name that carries kana or Han stays; the tidy closes its spacing.
    expect(seated.items.map((item) => item.id)).toEqual([ID_B, ID_C]);
    expect(seated.items[0]?.names.ja).toBe("HRビジネスパートナー");
  });

  it("cuts the description at the medium ceiling", () => {
    const seated = seatNormalizedOccupations(
      [answer(ID_A, { description: `${"x".repeat(STRING_MEDIUM_MAX_LENGTH + 50)}` })],
      input(),
    );
    expect(seated.items[0]?.description).toHaveLength(STRING_MEDIUM_MAX_LENGTH);
  });

  it("an input id the model never answered is simply absent (the caller's failed item)", () => {
    const seated = seatNormalizedOccupations([answer(ID_B)], input());
    expect(seated.items.map((item) => item.id)).toEqual([ID_B]);
    expect(seated.dropped).toBe(0);
  });
});

describe("normalizeOccupations", () => {
  it("returns the seating through the injected extract", async () => {
    const extract = vi.fn(async () => ({
      items: [answer(ID_A), answer(ID_B), answer(ID_C, { notAnOccupation: true })],
    }));
    const seated = await normalizeOccupations(input(), { extract });
    expect(extract).toHaveBeenCalledOnce();
    expect(seated?.items.map((item) => [item.id, item.notAnOccupation])).toEqual([
      [ID_A, false],
      [ID_B, false],
      [ID_C, true],
    ]);
  });

  it("returns null when the extract throws (provider error, timeout)", async () => {
    const extract = vi.fn(async () => {
      throw new Error("boom");
    });
    expect(await normalizeOccupations(input(), { extract })).toBeNull();
    const timedOut = vi.fn(async () => {
      throw Object.assign(new Error("aborted"), { name: "TimeoutError" });
    });
    expect(await normalizeOccupations(input(), { extract: timedOut })).toBeNull();
  });

  it("returns null when the answer violates the contract (an unknown lang, a missing name)", async () => {
    const badLang = vi.fn(async () => ({ items: [{ ...answer(ID_A), lang: "fr" }] }) as never);
    expect(await normalizeOccupations(input(), { extract: badLang })).toBeNull();
    const missingName = vi.fn(
      async () =>
        ({ items: [{ ...answer(ID_A), names: { en: "x", ja: "x", zhHans: "x" } }] }) as never,
    );
    expect(await normalizeOccupations(input(), { extract: missingName })).toBeNull();
  });

  it("throws RangeError for an empty batch and for one over the ceiling — never a null", async () => {
    const extract = vi.fn(async () => ({ items: [] }));
    await expect(normalizeOccupations({ items: [] }, { extract })).rejects.toThrow(RangeError);
    const over = {
      items: Array.from({ length: NORMALIZE_OCCUPATIONS_MAX_ITEMS + 1 }, (_, i) => ({
        id: `id-${i}`,
        text: `t${i}`,
      })),
    };
    await expect(normalizeOccupations(over, { extract })).rejects.toThrow(RangeError);
    const atMax = { items: over.items.slice(0, NORMALIZE_OCCUPATIONS_MAX_ITEMS) };
    expect(await normalizeOccupations(atMax, { extract })).toEqual({ items: [], dropped: 0 });
    expect(extract).toHaveBeenCalledOnce();
  });
});

describe("buildNormalizeOccupationsInput", () => {
  it("cuts every text at the short ceiling and keeps ids verbatim", () => {
    const built = buildNormalizeOccupationsInput([
      { id: ID_A, text: "x".repeat(STRING_SHORT_MAX_LENGTH + 10) },
      { id: ID_B, text: "short" },
    ]);
    expect(built.items[0]?.text).toHaveLength(STRING_SHORT_MAX_LENGTH);
    expect(built.items[1]).toEqual({ id: ID_B, text: "short" });
  });
});

describe("occupationNormalizationSchema", () => {
  it("is flat and fully required — every field present, lang closed", () => {
    expect(occupationNormalizationSchema.safeParse({ items: [answer(ID_A)] }).success).toBe(true);
    expect(
      occupationNormalizationSchema.safeParse({
        items: [{ ...answer(ID_A), description: undefined }],
      }).success,
    ).toBe(false);
    expect(
      occupationNormalizationSchema.safeParse({ items: [{ ...answer(ID_A), lang: "de" }] }).success,
    ).toBe(false);
  });
});
