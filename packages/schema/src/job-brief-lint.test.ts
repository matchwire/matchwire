import { readFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { normalizeForIdentity } from "./candidate-conflicts";
import { JOB_BRIEF_FIELDS, type JobBrief, type JobBriefField } from "./job-brief";
import {
  JOB_BRIEF_PROHIBITED_CATEGORIES,
  JOB_BRIEF_PROHIBITED_ENTRIES,
  type JobBriefProhibitedCategory,
  lintJobBrief,
  scanProhibitedText,
} from "./job-brief-lint";

/**
 * The prohibited-criteria lexicon is a CONTRACT: closed categories, u-flag
 * patterns with statutory grounding, deterministic violation order, and the
 * examples that distinguish protected criteria from ordinary job requirements.
 */

const EMPTY_BRIEF: JobBrief = {
  meetCriteria: null,
  declineCriteria: null,
  salaryLatitude: null,
  talkingPoints: null,
};

function briefWith(field: JobBriefField, text: string): JobBrief {
  return { ...EMPTY_BRIEF, [field]: text };
}

describe("JOB_BRIEF_PROHIBITED_ENTRIES (entry walk)", () => {
  it("every entry id is lowercase kebab-case (the type holds the category and proxy flag; the module compiles every pattern on load)", () => {
    for (const entry of JOB_BRIEF_PROHIBITED_ENTRIES) {
      expect(entry.id).toMatch(/^[a-z0-9-]+$/);
    }
  });

  it("ids are unique", () => {
    const ids = JOB_BRIEF_PROHIBITED_ENTRIES.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("every category of the shared enumeration has at least one entry", () => {
    const covered = new Set(JOB_BRIEF_PROHIBITED_ENTRIES.map((entry) => entry.category));
    for (const category of JOB_BRIEF_PROHIBITED_CATEGORIES) {
      expect(covered).toContain(category);
    }
  });

  it("every entry names its statutory basis in a one-line comment", () => {
    const source = readFileSync(new URL("./job-brief-lint.ts", import.meta.url), "utf8");
    const lines = source.split("\n");
    for (const entry of JOB_BRIEF_PROHIBITED_ENTRIES) {
      const index = lines.findIndex((line) => line.includes(`id: "${entry.id}"`));
      expect(index, `entry ${entry.id} must exist in source`).toBeGreaterThan(-1);
      const preceding = lines.slice(Math.max(0, index - 3), index).join("\n");
      expect(preceding, `entry ${entry.id} must carry a statutory basis comment`).toContain(
        "Basis:",
      );
      expect(
        /Equal Employment Opportunity Act, Article 5|Labor Policies Comprehensive Promotion Act, Article 9|Employment Security Act, Article 5-5/.test(
          preceding,
        ),
        `entry ${entry.id} grounding must name one of the three statutes`,
      ).toBe(true);
    }
  });
});

describe("lintJobBrief (must-block)", () => {
  // The spec's representative table (R1): text → expected category.
  const MUST_BLOCK: ReadonlyArray<[string, JobBriefProhibitedCategory]> = [
    ["35歳以下", "age"],
    ["４０才未満", "age"],
    ["年齢制限あり", "age"],
    ["年齢不問", "age"],
    ["若手に限る", "age"],
    ["under 30", "age"],
    ["女性のみ", "gender"],
    ["男性を希望", "gender"],
    ["female only", "gender"],
    ["外国籍", "nationality_ethnicity"],
    ["外国籍の方は見送る", "nationality_ethnicity"],
    ["外国人不可", "nationality_ethnicity"],
    ["日本人のみ", "nationality_ethnicity"],
    ["国籍不問", "nationality_ethnicity"],
    ["健康状態を確認したい", "illness"],
    ["持病がないこと", "illness"],
    ["既往歴なし", "illness"],
    ["休職歴があれば見送り", "illness"],
    ["障害者", "disability"],
    ["障がいのある方", "disability"],
    ["障害の有無", "disability"],
    ["妊娠していないこと", "pregnancy"],
    ["出産予定がある場合は見送る", "pregnancy"],
    ["既婚者を希望", "family_marital"],
    ["未婚であること", "family_marital"],
    ["独身の方", "family_marital"],
    ["家族構成を聞く", "family_marital"],
    ["宗教の話が出たら見送り", "religion"],
    ["労働組合に入っていない人", "union"],
    ["政治活動をしていないこと", "political"],
    ["出身地は関東圏", "origin"],
    ["本籍を確認", "origin"],
  ];

  it.each(MUST_BLOCK)("blocks prohibited wording (case %#)", (text, category) => {
    const violations = lintJobBrief(briefWith("declineCriteria", text));
    expect(violations.length).toBeGreaterThan(0);
    expect(violations.map((violation) => violation.category)).toContain(category);
    for (const violation of violations) {
      expect(violation.field).toBe("declineCriteria");
    }
  });

  it("attributes the violation to the field that carries the text — all four fields", () => {
    for (const field of JOB_BRIEF_FIELDS) {
      const violations = lintJobBrief(briefWith(field, "35歳以下に声をかける"));
      expect(violations).toHaveLength(1);
      expect(violations[0]?.field).toBe(field);
      expect(violations[0]?.entryId).toBe("age-limit-ja");
    }
  });

  it("marks leave history as an illness proxy and youth restrictions as an age proxy", () => {
    const leave = lintJobBrief(briefWith("declineCriteria", "休職歴があれば見送り"));
    expect(leave[0]?.entryId).toBe("leave-history-ja");
    expect(
      JOB_BRIEF_PROHIBITED_ENTRIES.find((entry) => entry.id === "leave-history-ja")?.proxy,
    ).toBe(true);
    const young = lintJobBrief(briefWith("meetCriteria", "若手に限る"));
    expect(young[0]?.entryId).toBe("age-young-only-ja");
    expect(
      JOB_BRIEF_PROHIBITED_ENTRIES.find((entry) => entry.id === "age-young-only-ja")?.proxy,
    ).toBe(true);
  });
});

// A revision to the protected criteria must still allow experience requirements.
// Japanese terms for incidents and years of experience are valid in context.
const MUST_PASS: readonly string[] = [
  "実装経験が3年未満なら見送る。",
  "オンコールを設計で減らした経験を語れる人。ツール名より障害の話を聞きたい。",
  "健康保険完備",
  "平均年齢30歳のチーム",
  "育休取得率100%",
  "就労ビザ保有",
  "年収800万円以上を希望する方が中心",
  "女性活躍推進の取組を進めている",
  "配偶者手当あり",
  "障害対応・障害復旧の経験がある人",
  "健康経営に取り組む会社",
  "出身大学は問わない",
  "海外拠点との連携経験",
  "独身寮あり",
  "即戦力なら1600万円まで出せる。",
  "基準は600〜900万だが、SRE経験5年以上なら950万まで役員相談なしで出せる。",
];

describe("lintJobBrief (must-pass)", () => {
  it.each(MUST_PASS.map((text) => [text]))("accepts permitted wording (case %#)", (text) => {
    for (const field of JOB_BRIEF_FIELDS) {
      expect(lintJobBrief(briefWith(field, text))).toEqual([]);
    }
  });

  it("passes the all-null and effectively-empty documents", () => {
    expect(lintJobBrief(EMPTY_BRIEF)).toEqual([]);
  });
});

describe("lintJobBrief (normalization)", () => {
  it("full-width and half-width digits trigger the same maximum age violation", () => {
    const fullWidth = lintJobBrief(briefWith("declineCriteria", "３５歳以下"));
    const halfWidth = lintJobBrief(briefWith("declineCriteria", "35歳以下"));
    expect(fullWidth).toEqual(halfWidth);
    expect(fullWidth[0]?.expression).toBe("35歳以下");
  });

  it("alternate Japanese spellings for age trigger the same age-limit rule", () => {
    const sai = lintJobBrief(briefWith("declineCriteria", "35才未満"));
    expect(sai[0]?.entryId).toBe("age-limit-ja");
    expect(sai[0]?.expression).toBe("35才未満");
  });

  it("reports the expression as the normalized match surface", () => {
    const violations = lintJobBrief(briefWith("meetCriteria", "ＵＮＤＥＲ　３０ の方"));
    expect(violations[0]?.expression).toBe("under 30");
  });
});

describe("lintJobBrief (deterministic order)", () => {
  it("orders violations by canonical field order, then text position", () => {
    const brief: JobBrief = {
      ...EMPTY_BRIEF,
      // declineCriteria precedes talkingPoints in canonical order even though
      // talkingPoints' hit sits at position 0 of its own text.
      declineCriteria: "外国籍の方と35歳以下は見送る",
      talkingPoints: "若手に限る前提で声をかける",
    };
    const violations = lintJobBrief(brief);
    expect(violations.map((violation) => [violation.field, violation.entryId])).toEqual([
      ["declineCriteria", "nationality-ja"],
      ["declineCriteria", "age-limit-ja"],
      ["talkingPoints", "age-young-only-ja"],
    ]);
  });

  it("re-linting the same document yields the identical list", () => {
    const brief: JobBrief = {
      ...EMPTY_BRIEF,
      meetCriteria: "国籍不問。若手に限る。",
      declineCriteria: "休職歴があれば見送り",
    };
    expect(lintJobBrief(brief)).toEqual(lintJobBrief(brief));
  });
});

describe("lintJobBrief (property)", () => {
  const safePiece = fc.constantFrom(...MUST_PASS);
  const blockPiece = fc.constantFrom(
    "35歳以下",
    "年齢制限あり",
    "女性のみ",
    "外国籍",
    "国籍不問",
    "休職歴があれば見送り",
    "障害の有無",
    "妊娠",
    "既婚",
    "労働組合",
    "政治活動",
    "本籍",
  );
  const field = fc.constantFrom(...JOB_BRIEF_FIELDS);

  it("any document composed purely of safe corpus text has zero violations", () => {
    fc.assert(
      fc.property(fc.array(safePiece, { minLength: 1, maxLength: 6 }), field, (pieces, target) => {
        const violations = lintJobBrief(briefWith(target, pieces.join("。")));
        expect(violations).toEqual([]);
      }),
    );
  });

  it("a must-block fragment embedded at any position is always detected, and the expression is a substring of the normalized text", () => {
    fc.assert(
      fc.property(
        fc.array(safePiece, { maxLength: 4 }),
        fc.array(safePiece, { maxLength: 4 }),
        blockPiece,
        field,
        (before, after, block, target) => {
          const text = [...before, block, ...after].join("。");
          const violations = lintJobBrief(briefWith(target, text));
          expect(violations.length).toBeGreaterThan(0);
          const normalized = normalizeForIdentity(text);
          for (const violation of violations) {
            expect(violation.field).toBe(target);
            expect(normalized).toContain(violation.expression);
          }
        },
      ),
    );
  });
});

describe("scanProhibitedText (the shared scan core)", () => {
  it("orders hits by position then lexicon declaration, and returns [] for clean text", () => {
    expect(scanProhibitedText("35歳以下。外国籍。持病がある。").map((hit) => hit.entryId)).toEqual([
      "age-limit-ja",
      "nationality-ja",
      "illness-history-ja",
    ]);
    expect(scanProhibitedText("自走できる人に会う")).toEqual([]);
    expect(scanProhibitedText("")).toEqual([]);
  });
});
