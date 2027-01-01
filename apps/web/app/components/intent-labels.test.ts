import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { localeTestInstance } from "../i18n/test-instance";
import { decisionRefusalLabel } from "./decision-refusal-text";
import jaIntent from "../locales/ja/intent.json";
import jaPipeline from "../locales/ja/pipeline.json";
import {
  mobilityLabel,
  proposalRefusalLabel,
  refusalLabel,
  refusalLabels,
  sideJobDesireLabel,
} from "./intent-labels";

/**
 * Legacy stored mobility values outside the five supported levels render as
 * unset. Raw enum values must never reach recruiter surfaces. Supported labels
 * remain byte-identical. The side-job label reads its own axis alone: the
 * job-change axis is a separate row and never renames the side-job desire.
 */

const t = jaTestInstance().t;

describe("mobilityLabel", () => {
  it("uses intent:mobility.* labels for not_looking and actively_looking and the unset label for the retired fourth value", () => {
    expect(mobilityLabel(t, "not_looking")).toBe("転職意欲なし");
    expect(mobilityLabel(t, "actively_looking")).toBe("積極的に活動中");
    // The retired fourth level renders as unset rather than a raw enum.
    expect(mobilityLabel(t, "ready_to_move")).toBe("未設定");
  });

  it("renders undefined as unset", () => {
    expect(mobilityLabel(t, undefined)).toBe("未設定");
  });

  it("shows legacy side-job values as unset instead of raw enum values", () => {
    expect(mobilityLabel(t, "open_to_side_job")).toBe("未設定");
    expect(mobilityLabel(t, "not_open_to_side_job")).toBe("未設定");
  });

  it("shows inherited property names as unset without exposing prototype values", () => {
    expect(mobilityLabel(t, "constructor")).toBe("未設定");
    expect(mobilityLabel(t, "toString")).toBe("未設定");
    expect(mobilityLabel(t, "__proto__")).toBe("未設定");
  });
});

describe("sideJobDesireLabel", () => {
  it("labels open and not_open using only the side-job preference", () => {
    expect(sideJobDesireLabel(t, "open")).toBe("副業に前向き");
    expect(sideJobDesireLabel(t, "not_open")).toBe("副業意欲なし");
  });
});

describe("refusalLabels — the person-facing refusal set", () => {
  it("is exactly the eleven person-facing reasons, the recruitment gate and the mutual terminal included — identity pin", () => {
    expect(Object.keys(refusalLabels(t)).sort()).toEqual([
      "already_mutual",
      "job_not_accepting",
      "job_not_found",
      "job_not_published",
      "kind_direction_mismatch",
      "no_open_proposal",
      "occurred_at_out_of_order",
      "pair_not_formed",
      "person_not_found",
      "rationale_not_allowed",
      "refused_organization",
    ]);
  });

  it.each(["en", "ja", "zh-Hans", "zh-Hant"] as const)(
    "gives the same removal instruction on Decisions and the job page in %s",
    (locale) => {
      const translate = localeTestInstance(locale).t;
      expect(decisionRefusalLabel(translate, "refused_organization")).toBe(
        refusalLabel(translate, "refused_organization"),
      );
    },
  );

  it("the recruitment gate reads the mock's one line in Japanese", () => {
    expect(refusalLabel(t, "job_not_accepting")).toBe(
      "この求人に興味ありを伝えることはできません。",
    );
  });
});

describe("proposalRefusalLabel — the employer's own proposal refusals", () => {
  it("names the core's reasons from the intent catalog, and the terms row its own standing question", () => {
    expect(proposalRefusalLabel(t, "cannot_propose")).toBe(jaIntent.refusal.cannot_propose);
    expect(proposalRefusalLabel(t, "refused_organization")).toBe(jaIntent.refusal.cannot_propose);
    expect(proposalRefusalLabel(t, "already_proposed")).toBe(jaIntent.refusal.already_proposed);
    expect(proposalRefusalLabel(t, "already_proposed", true)).toBe(
      jaIntent.refusal.already_proposed_terms,
    );
    expect(proposalRefusalLabel(t, "not_accepting")).toBe(jaPipeline.refusal.not_accepting);
  });

  it("labels no module's word: a word the core does not say reaches the generic sentence with the word verbatim", () => {
    for (const word of ["test_ee_refusal", "test_ee_job_refusal"]) {
      expect(proposalRefusalLabel(t, word)).toBe(
        jaIntent.refusal.fallback.replace("{reason}", word),
      );
    }
    // Not vacuous: the same call with a core reason does not fall through.
    expect(proposalRefusalLabel(t, "cannot_propose")).not.toContain("cannot_propose");
  });

  it("every own reason has a non-empty sentence in all four locales", () => {
    for (const locale of ["ja", "en", "zh-Hans", "zh-Hant"] as const) {
      const translate = localeTestInstance(locale).t;
      for (const reason of [
        "cannot_propose",
        "refused_organization",
        "already_proposed",
        "not_accepting",
      ]) {
        const label = proposalRefusalLabel(translate, reason);
        expect(label, `${locale}/${reason}`).not.toBe("");
        expect(label, `${locale}/${reason}`).not.toContain("refusal.");
      }
      expect(proposalRefusalLabel(translate, "already_proposed", true)).not.toContain("refusal.");
    }
  });
});
