import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import {
  ASSESSMENT_AXES,
  ASSESSMENT_VERDICT_KEYS,
  assessmentAxisLabels,
  assessmentVerdictLabels,
  jobConditionStateLabels,
} from "./assessment-labels";

const COMPONENTS_DIR = dirname(fileURLToPath(import.meta.url));

describe("assessment-labels as the single source of wording", () => {
  it("matches Japanese room comparison labels for every axis and verdict", () => {
    const { t } = jaTestInstance();
    const words = assessmentVerdictLabels(t);
    expect(
      Object.fromEntries(
        ASSESSMENT_AXES.map((axis) => [
          axis,
          Object.fromEntries(
            Object.entries(ASSESSMENT_VERDICT_KEYS[axis]).map(([verdict, key]) => [
              verdict,
              words[key],
            ]),
          ),
        ]),
      ),
    ).toEqual({
      occupation: {
        match: "一致",
        outside: "不一致",
        no_condition: "条件なし",
        not_declared: "未宣言",
      },
      location: {
        inside: "一致",
        outside: "不一致",
        no_condition: "条件なし",
        not_declared: "未宣言",
      },
      salary: {
        inside: "一致",
        outside: "不一致",
        no_condition: "条件なし",
        no_row_for_currency: "通貨が違うため照合なし",
        not_declared: "未宣言",
      },
      workstyle: {
        inside: "重なります",
        outside: "重なりません",
        no_condition: "条件なし",
        not_declared: "未宣言",
      },
      // Reversed roles: an undeclared job requirement means silence.
      // No candidate condition means no filtering. Reuse all four existing terms and their tone.
      employment: {
        match: "一致",
        outside: "不一致",
        no_condition: "条件なし",
        not_declared: "未宣言",
      },
    });
    expect(assessmentAxisLabels(t)).toEqual({
      occupation: "職種",
      location: "勤務地",
      salary: "年収",
      workstyle: "出社の頻度",
      employment: "雇用形態",
    });
  });

  it("matches the Japanese exclusion label on registered conditions to the registration badge in D-067", () => {
    const { t } = jaTestInstance();
    // Same word as the registration face's quiet chip (D-067), by identity of copy.
    expect(jobConditionStateLabels(t).not_automated).toBe(t("jobs:conditions.excludedTag"));
  });

  it("imports the shared module in both the room comparison table and the advance card", () => {
    const room = readFileSync(join(COMPONENTS_DIR, "candidate-room", "match-card.tsx"), "utf-8");
    const card = readFileSync(join(COMPONENTS_DIR, "employer-decision-card.tsx"), "utf-8");
    const conditions = readFileSync(join(COMPONENTS_DIR, "job-condition-list.tsx"), "utf-8");
    expect(room).toContain('from "../assessment-labels"');
    expect(card).toContain('from "./assessment-labels"');
    expect(conditions).toContain('from "./assessment-labels"');
    // No consumer keeps a private word catalog: the room.verdict and
    // room.conditionState keys are resolved ONLY inside the shared module.
    for (const source of [room, card, conditions]) {
      expect(source).not.toContain("room.verdict.");
      expect(source).not.toContain("room.conditionState.");
    }
  });
});
