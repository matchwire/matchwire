import { parse, TYPE } from "@formatjs/icu-messageformat-parser";
import { MESSAGING_REFUSAL_MESSAGES, MessagingRefusedError } from "@matchwire/db";
import { type SupportedLocale, SUPPORTED_LOCALES } from "@matchwire/schema";
import IntlMessageFormat from "intl-messageformat";
import { describe, expect, it } from "vitest";
import { PRESUMES_AN_ORGANIZATION } from "./testing/organization-words";
import { TOOL_ERROR_CODES, type ToolErrorPayload, toolErrorPayloadFromDbError } from "./tool-error";
import {
  DEGRADATION_KEYS,
  errorCatalogKey,
  MCP_TEXT_CATALOG,
  MCP_TEXT_CATALOG_KEYS,
  renderDegradation,
  renderToolError,
  TOOL_DISPLAY_KEYS,
  type ToolDisplayText,
} from "./tool-text";

const SAMPLE_VALUES = {
  boundary: "2026-01-02T00:00:00.000Z",
  candidacyId: "choice-id",
  confirmedSlotId: "slot-id",
  expectedVersion: 1,
  face: "candidate",
  from: "applied",
  issues: "resume.basics: required",
  latestVersion: 2,
  missingSections: "work, certificates",
  priorStartDate: "2026-01-01",
  requiredScope: "search:read",
  retryAt: "2026-01-09T00:00:00.000Z",
  resource: "person",
  sections: "publications, currentSalary",
  state: "withdrawn",
  surface: "jobs",
  threadId: "topic-id",
  toolName: "search_job_postings",
  to: "screening_passed",
  unmetItems: "wage, place_of_work",
  urlGuard: "not_https",
  violations: "declineCriteria “under 35”",
};

function argumentNames(message: string) {
  const names = new Set<string>();
  function visit(elements: ReturnType<typeof parse>) {
    for (const element of elements) {
      if (element.type === TYPE.literal || element.type === TYPE.pound) continue;
      if (element.type === TYPE.tag) {
        visit(element.children);
        continue;
      }
      names.add(element.value);
      if (element.type === TYPE.select || element.type === TYPE.plural) {
        for (const option of Object.values(element.options)) visit(option.value);
      }
    }
  }
  visit(parse(message));
  return names;
}

describe("MCP human-facing ICU catalog", () => {
  it.each(SUPPORTED_LOCALES)(
    "%s has every typed key, valid ICU and the English arguments",
    (locale) => {
      expect(Object.keys(MCP_TEXT_CATALOG[locale]).sort()).toEqual(
        [...MCP_TEXT_CATALOG_KEYS].sort(),
      );
      for (const key of MCP_TEXT_CATALOG_KEYS) {
        const message = MCP_TEXT_CATALOG[locale][key];
        expect.soft(message, `${locale}/${key}`).not.toMatch(/[—―–]/u);
        if (locale === "zh-Hans" || locale === "zh-Hant") {
          expect
            .soft(message, `${locale}/${key}`)
            .not.toMatch(/\p{Script=Han}[()]|[()]\p{Script=Han}/u);
        }
        expect(message.trim(), `${locale}/${key}`).not.toBe("");
        const formatted = new IntlMessageFormat(message, locale);
        const rendered = formatted.format(SAMPLE_VALUES);
        expect(String(rendered).trim(), key).not.toBe("");
        for (const variant of [
          rendered,
          formatted.format({
            ...SAMPLE_VALUES,
            face: "employer",
            confirmedSlotId: "none",
            candidacyId: "none",
          }),
        ]) {
          expect(String(variant), key).not.toMatch(
            /\b(?:ADR-\d+|MW-\d+|rows?|seats?|candidac(?:y|ies)|conversations?|rooms?|(?:weak|strong) verbs?|keyset)\b|座席|席位|スレッド|评估请求|評估請求/u,
          );
          if (
            locale !== "en" ||
            (key !== "reason.not_candidate" && key !== "reason.not_employer_participant")
          ) {
            expect(String(variant), key).not.toMatch(/\bthreads?\b/i);
          }
        }
        expect(argumentNames(message), `${locale}/${key}`).toEqual(
          argumentNames(MCP_TEXT_CATALOG.en[key]),
        );
      }
    },
  );

  it.each(SUPPORTED_LOCALES)("%s renders every machine code", (locale) => {
    for (const code of TOOL_ERROR_CODES) {
      expect(renderToolError(locale, { code }, { toolName: "example_tool" }).trim()).not.toBe("");
    }
  });

  it.each(SUPPORTED_LOCALES)("uses screen language for every %s missing resource", (locale) => {
    const ast = parse(MCP_TEXT_CATALOG[locale]["display.not_found"]);
    const select = ast.find((node) => node.type === TYPE.select && node.value === "resource");
    if (!select || select.type !== TYPE.select) throw new Error("resource selector missing");
    expect(Object.keys(select.options).length).toBeGreaterThan(1);
    for (const resource of Object.keys(select.options)) {
      const message = new IntlMessageFormat(MCP_TEXT_CATALOG[locale]["display.not_found"], locale);
      for (const face of ["candidate", "employer"]) {
        const rendered = message.format({ ...SAMPLE_VALUES, resource, face });
        expect(String(rendered).trim(), resource).not.toBe("");
        expect(String(rendered), resource).not.toMatch(
          /\b(?:candidac(?:y|ies)|conversations?|seats?|rooms?|threads?)\b|スレッド|座席|席位|スカウト|招募关系|招募關係|评估请求|評估請求/u,
        );
      }
    }
  });
  it("covers every typed display and degradation key", () => {
    const displays: Record<(typeof TOOL_DISPLAY_KEYS)[number], ToolDisplayText> = {
      invalid_conditions: { key: "invalid_conditions", values: { issues: "invalid" } },
      not_found: { key: "not_found", values: { resource: "person" } },
      search_unavailable: { key: "search_unavailable", values: { surface: "jobs" } },
      cannot_end_employment: { key: "cannot_end_employment" },
      end_employment_needs_person: { key: "end_employment_needs_person" },
      material_already_open: { key: "material_already_open" },
      material_already_resolved: { key: "material_already_resolved" },
      material_storage_required: { key: "material_storage_required" },
      material_invalid_file: { key: "material_invalid_file" },
      material_invalid_url: { key: "material_invalid_url" },
    };
    for (const locale of SUPPORTED_LOCALES) {
      for (const key of TOOL_DISPLAY_KEYS) {
        expect(
          renderToolError(
            locale,
            { code: "refused", reason: "invalid_conditions" },
            { toolName: "save_conditions", display: displays[key] },
          ),
        ).not.toBe("");
      }
      for (const key of DEGRADATION_KEYS) {
        expect(renderDegradation(locale, key)).not.toBe("");
      }
    }
  });

  it.each(SUPPORTED_LOCALES)(
    "%s shows the fields to correct for profiles and conditions",
    (locale) => {
      for (const reason of ["invalid_conditions", "invalid_profile"]) {
        const issues = SAMPLE_VALUES.issues;
        const message = renderToolError(
          locale,
          { code: "refused", reason },
          {
            toolName: reason === "invalid_profile" ? "update_candidate_profile" : "save_conditions",
            display: { key: "invalid_conditions", values: { issues } },
          },
        );
        expect(message).toContain(issues);
      }
    },
  );

  it.each([
    ["en", "Cannot propose."],
    ["ja", "提案できません。"],
    ["zh-Hans", "无法提案。"],
    ["zh-Hant", "無法提案。"],
  ] as const)("%s gives no cause for a refused job or independent terms", (locale, expected) => {
    for (const details of [{ jobIds: ["one"] }, { terms: true }]) {
      expect(
        renderToolError(
          locale,
          { code: "refused", reason: "cannot_propose", details },
          { toolName: "propose_jobs", face: "employer" },
        ),
      ).toBe(expected);
    }
  });

  it("uses known reason overrides and falls unknown additive reasons back to the code", () => {
    expect(errorCatalogKey({ code: "forbidden", reason: "insufficient_scope" })).toBe(
      "reason.insufficient_scope",
    );
    expect(errorCatalogKey({ code: "refused", reason: "future_additive_reason" })).toBe(
      "error.refused",
    );
  });

  it.each(SUPPORTED_LOCALES)(
    "%s retains the deprecated duplicate_profile_email wire reason",
    (locale) => {
      expect(MCP_TEXT_CATALOG[locale]["reason.duplicate_profile_email"].trim()).not.toBe("");
    },
  );

  it.each(SUPPORTED_LOCALES)("%s carries the participant_not_found reason", (locale) => {
    const message = MCP_TEXT_CATALOG[locale]["reason.participant_not_found"];
    expect(message.trim()).not.toBe("");
    // The name says existence; the copy must not re-assert organization scope.
    expect(message).not.toBe(MCP_TEXT_CATALOG[locale]["reason.participant_not_in_organization"]);
  });

  it.each(SUPPORTED_LOCALES)(
    "%s retains the deprecated participant_not_in_organization wire reason",
    (locale) => {
      expect(MCP_TEXT_CATALOG[locale]["reason.participant_not_in_organization"].trim()).not.toBe(
        "",
      );
    },
  );

  /**
   * The evaluator-only item write (`save_evaluation_request_item`) surfaces
   * the seam's `not_evaluator` refusal; the catalog renders it as its own
   * sentence in every locale — never the generic `error.refused` fallback.
   */
  it.each(SUPPORTED_LOCALES)("%s renders the not_evaluator reason as its own copy", (locale) => {
    const payload: ToolErrorPayload = { code: "refused", reason: "not_evaluator" };
    expect(errorCatalogKey(payload)).toBe("reason.not_evaluator");
    const message = renderToolError(locale, payload, { toolName: "save_evaluation_request_item" });
    expect(message.trim()).not.toBe("");
    expect(message).toBe(MCP_TEXT_CATALOG[locale]["reason.not_evaluator"]);
    expect(message).not.toBe(
      renderToolError(locale, { code: "refused" }, { toolName: "save_evaluation_request_item" }),
    );
  });
  it.each(SUPPORTED_LOCALES)(
    "%s renders the occupation_unknown reason as its own copy",
    (locale) => {
      const payload: ToolErrorPayload = {
        code: "refused",
        reason: "occupation_unknown",
        details: { ids: ["00000000-0000-4000-8000-00000000c0de"] },
      };
      expect(errorCatalogKey(payload)).toBe("reason.occupation_unknown");
      const message = renderToolError(locale, payload, { toolName: "save_conditions" });
      expect(message.trim()).not.toBe("");
      expect(message).toBe(MCP_TEXT_CATALOG[locale]["reason.occupation_unknown"]);
    },
  );

  it("pins non-English baseline copy as real translations", () => {
    const payload: ToolErrorPayload = { code: "internal" };
    const en = renderToolError("en", payload, { toolName: "search" });
    for (const locale of SUPPORTED_LOCALES.filter(
      (candidate): candidate is Exclude<SupportedLocale, "en"> => candidate !== "en",
    )) {
      expect(renderToolError(locale, payload, { toolName: "search" })).not.toBe(en);
    }
  });

  it.each(SUPPORTED_LOCALES)(
    "%s: the job_not_accepting sentence the candidate face reuses at zero carries no billing word (ADR-0133)",
    (locale) => {
      const sentence = MCP_TEXT_CATALOG[locale]["reason.job_not_accepting"];
      expect(sentence.trim()).not.toBe("");
      // The product's own billing vocabulary, English and the three CJK
      // catalogs alike — the words its billing pages use, not only the ADR's.
      expect(sentence).not.toMatch(
        /credit|billing|balance|purchase|paid|payment|invoice|charge|replenish|クレジット|残高|枠|購入|支払|請求|課金|自動補充|名额|名額|余额|餘額|额度|額度|付款|支付|账单|帳單|充值|儲值/i,
      );
    },
  );

  it("keeps Taiwan Traditional copy independent from Simplified Chinese", () => {
    const payload: ToolErrorPayload = {
      code: "forbidden",
      reason: "insufficient_scope",
      details: { requiredScope: "search:read" },
    };
    const traditional = renderToolError("zh-Hant", payload, { toolName: "search" });
    const simplified = renderToolError("zh-Hans", payload, { toolName: "search" });
    expect(traditional).not.toBe(simplified);
    expect(traditional).not.toMatch(/當前|憑據|許可權/);
  });
});

describe("the messaging seam's refusals render through the reason catalog", () => {
  /**
   * The wire text an agent sees is the catalog rendering, and it must equal
   * the seam's own message verbatim (ADR-0082's no-existence-oracle posture).
   * The two side reasons are the messaging seam's own, but they render
   * through the shared reason catalog (`REASON_KEYS`), so a catalog-side
   * rewording could drift from the seam's message — this pins that half.
   */
  it("refusal parity: every messaging reason renders byte-identically to the seam's message", () => {
    for (const reason of ["not_employer_participant", "not_candidate"] as const) {
      const payload = toolErrorPayloadFromDbError(new MessagingRefusedError(reason));
      expect(payload, reason).toEqual({ code: "refused", reason });
      const rendered = renderToolError("en", payload ?? { code: "refused" }, {
        toolName: "reply_to_candidate",
      });
      expect(rendered, reason).toBe(MESSAGING_REFUSAL_MESSAGES[reason]);
    }
  });
});

/**
 * The refusals the two faces share read, on the candidate face, without the
 * caller's organization, and on the employer face as they always have. The
 * kind-only `not_found` is here because no tool the candidate face lists
 * reaches it today, so the walk over that face cannot read it; the walk
 * (`candidate-face-refusals.integration.test.ts`) also reads the other three
 * on the candidate face, and the employer face of all four is read only here.
 */
describe("the shared refusals on each face", () => {
  const shared: Array<[string, ToolErrorPayload, ToolDisplayText | undefined]> = [
    ["the kind-only not_found", { code: "not_found" }, undefined],
    ["person_not_found", { code: "refused", reason: "person_not_found" }, undefined],
    [
      "the person display",
      { code: "not_found" },
      { key: "not_found", values: { resource: "person" } },
    ],
    [
      "the person-or-job display",
      { code: "not_found" },
      { key: "not_found", values: { resource: "person_or_job" } },
    ],
  ];

  it.each(SUPPORTED_LOCALES)(
    "%s: the candidate face names no organization of the caller's",
    (locale) => {
      for (const [label, error, display] of shared) {
        const text = renderToolError(locale, error, {
          toolName: "example_tool",
          display,
          face: "candidate",
        });
        for (const words of PRESUMES_AN_ORGANIZATION[locale]) {
          expect(text, `${label}: ${text}`).not.toContain(words);
        }
      }
    },
  );

  it.each(SUPPORTED_LOCALES)(
    "%s: the employer face, and a call naming no face, read the same text",
    (locale) => {
      for (const [label, error, display] of shared) {
        const employer = renderToolError(locale, error, {
          toolName: "example_tool",
          display,
          face: "employer",
        });
        expect(renderToolError(locale, error, { toolName: "example_tool", display }), label).toBe(
          employer,
        );
        expect(
          PRESUMES_AN_ORGANIZATION[locale].some((words) => employer.includes(words)),
          `${label}: ${employer}`,
        ).toBe(true);
      }
    },
  );
});
