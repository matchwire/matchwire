import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CandidateSuggestion } from "@matchwire/schema";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { classesByTestId, STANDALONE_LINK_BOX } from "../testing/tag-classes";
import {
  FACT_TEXT_MAX_CHARS,
  InlineFactForm,
  InlineFactRefusal,
  inlineAppendTarget,
} from "./candidate-suggestions";
import { SuggestionPartsHarness } from "./candidate-suggestions.test-harness";

/**
 * Inline append eligibility and each card state's markup are tested directly.
 * The component harness renders static SSR markup and cannot drive DOM events,
 * so route integration tests cover transitions and persistence while this file
 * verifies each exported render state.
 */

const noop = () => {};

/**
 * A question nothing in the work history answers — the one fact that still targets `work` (the
 * appendable section) since the gap facts narrowed to skills and desired salary.
 */
function workQuestionSuggestion(): CandidateSuggestion {
  return questionSuggestion("work");
}

const THREAD_ID = "22222222-2222-4222-8222-222222222222";

/** A fact a company asked for in a chat: keyed on the section, sourced from the chat — no posting. */
function questionSuggestion(sectionId: "work" | "basics"): CandidateSuggestion {
  return {
    ruleKey: "question_unanswered",
    target: { sectionId },
    factName: null,
    sourceEvent: {
      occurredAt: new Date("2026-07-03T09:00:00Z"),
      jobId: null,
      threadId: THREAD_ID,
      count: 1,
    },
    sourceRef: sectionId,
  };
}

/** The empty skills section, recorded while matchwire read a posting — keyed on the section itself. */
function skillsGapSuggestion(): CandidateSuggestion {
  return {
    ruleKey: "skills_empty",
    target: { sectionId: "skills" },
    factName: null,
    sourceEvent: {
      occurredAt: new Date("2026-07-05T09:00:00Z"),
      jobId: "33333333-3333-4333-8333-333333333333",
      threadId: null,
      count: 1,
    },
    sourceRef: "skills",
  };
}

const JOB_ID = "11111111-1111-4111-8111-111111111111";

function unansweredQuestionSuggestion(count = 1): CandidateSuggestion {
  return {
    ruleKey: "question_unanswered",
    target: { sectionId: "desiredSalary" },
    factName: null,
    sourceEvent: {
      occurredAt: new Date("2026-07-06T09:00:00Z"),
      jobId: null,
      threadId: THREAD_ID,
      count,
    },
    sourceRef: "desiredSalary",
  };
}

/** The empty certificates section, recorded by `count` live postings — one card. */
function unansweredRequirementSuggestion(count = 1): CandidateSuggestion {
  return {
    ruleKey: "certificates_empty",
    target: { sectionId: "certificates" },
    factName: null,
    sourceEvent: {
      occurredAt: new Date("2026-07-06T09:00:00Z"),
      jobId: JOB_ID,
      threadId: null,
      count,
    },
    sourceRef: "certificates",
  };
}

const SOURCE_NAMES = {
  [JOB_ID]: { title: "Founding Engineer", companyName: "Acme Ltd." },
  // A chat resolves to its company alone — no posting stands behind it.
  [THREAD_ID]: { companyName: "Example Corp" },
};

function render(element: React.ReactElement): string {
  const Stub = createRoutesStub([{ path: "/decisions", Component: () => element }]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/decisions"]} />
    </I18nextProvider>,
  );
}

describe("inlineAppendTarget", () => {
  it("a work suggestion appends to work only with ≥1 work entry", () => {
    expect(inlineAppendTarget(workQuestionSuggestion(), true)).toBe("work");
    expect(inlineAppendTarget(workQuestionSuggestion(), false)).toBeNull();
  });

  it("a basics suggestion appends to basics regardless of work entries", () => {
    expect(inlineAppendTarget(questionSuggestion("basics"), false)).toBe("basics");
    expect(inlineAppendTarget(questionSuggestion("basics"), true)).toBe("basics");
  });

  it("structured sections never inline-append", () => {
    expect(inlineAppendTarget(skillsGapSuggestion(), true)).toBeNull();
  });
});

describe("request card states (title, source, reason, the three hands)", () => {
  it("replaces the deep link with inline entry on appendable cards while keeping No and Later", () => {
    const markup = render(
      <SuggestionPartsHarness
        suggestion={workQuestionSuggestion()}
        testId="card"
        hasWorkEntry={true}
        onResolve={noop}
      />,
    );
    expect(markup).toContain('data-testid="card-yes-inline"');
    expect(markup).toContain("ある — その場で書く");
    expect(markup).not.toContain('data-testid="card-yes"');
    expect(markup).toContain('data-testid="card-no"');
    expect(markup).toContain('data-testid="card-later"');
  });

  it("open: a non-appendable card keeps the profile deep link", () => {
    const skills = render(
      <SuggestionPartsHarness
        suggestion={skillsGapSuggestion()}
        testId="card"
        hasWorkEntry={true}
        onResolve={noop}
      />,
    );
    expect(skills).toMatch(/data-testid="card-yes"[^>]*href="\/profile\?focus=skills"/);
    expect(skills).not.toContain('data-testid="card-yes-inline"');
    // With no work-history entries, keep the deep link; this flow must not
    // create a new entry implicitly.
    const noWork = render(
      <SuggestionPartsHarness
        suggestion={workQuestionSuggestion()}
        testId="card"
        hasWorkEntry={false}
        onResolve={noop}
      />,
    );
    expect(noWork).toMatch(/data-testid="card-yes"[^>]*href="\/profile\?focus=work"/);
    expect(noWork).not.toContain('data-testid="card-yes-inline"');
    // The bordered link face wears the coarse box itself (D-277).
    for (const markup of [skills, noWork]) {
      expect(classesByTestId(markup, "card-yes")).toEqual(
        expect.arrayContaining(["coarse-hit-target", "no-underline"]),
      );
    }
  });

  it("shows one input, an action naming the target section, Cancel and a secondary deep link", () => {
    const markup = render(
      <InlineFactForm
        suggestion={workQuestionSuggestion()}
        section="work"
        testId="card"
        onCancel={noop}
        onAdded={noop}
      />,
    );
    expect(markup).toContain('data-testid="card-form"');
    expect(markup).toMatch(
      new RegExp(`maxLength="${FACT_TEXT_MAX_CHARS}"[^>]*data-testid="card-input"`, "i"),
    );
    expect(markup).toContain('aria-label="実績を1行で"');
    expect(markup).toContain("この事実を職歴に足す");
    expect(markup).toMatch(/type="button"[^>]*data-testid="card-cancel"/);
    expect(markup).toContain("やめる");
    // Keep the lower-emphasis profile path available for longer text.
    expect(markup).toMatch(/data-testid="card-alt"[^>]*href="\/profile\?focus=work"/);
    expect(markup).toContain("プロフィールで書く");
    // The quiet way out keeps its muted, underlined face and grows only its box (D-277).
    expect(classesByTestId(markup, "card-alt")).toEqual(
      expect.arrayContaining([
        "coarse-hit-target",
        "inline-flex",
        "items-center",
        "underline",
        "text-fg-muted",
      ]),
    );
    // The append payload rides hidden fields — the person never does.
    expect(markup).toContain('value="fact-append"');
    expect(markup).toContain('action="/decisions/fact/work"');
    expect(markup).toContain('value="work"');
  });

  it("names the basics section in the submit button", () => {
    const markup = render(
      <InlineFactForm
        suggestion={questionSuggestion("basics")}
        section="basics"
        testId="card"
        onCancel={noop}
        onAdded={noop}
      />,
    );
    expect(markup).toContain("この事実を自己紹介に足す");
    expect(markup).toMatch(/data-testid="card-alt"[^>]*href="\/profile\?focus=basics"/);
  });

  it("shows a single generic failure without a name entry link for all refusals", () => {
    const markup = render(<InlineFactRefusal testId="card" />);
    expect(markup).toContain('data-testid="card-refused"');
    expect(markup).toContain("追記できませんでした。入力を確認してください。");
    expect(markup).not.toContain("href=");
  });

  it("hides refusal feedback initially", () => {
    const markup = render(
      <InlineFactForm
        suggestion={questionSuggestion("basics")}
        section="basics"
        testId="card"
        onCancel={noop}
        onAdded={noop}
      />,
    );
    expect(markup).not.toContain('data-testid="card-refused"');
  });

  it("replaces actions with section confirmation and profile link while preserving title, source and reason", () => {
    const markup = render(
      <SuggestionPartsHarness
        suggestion={workQuestionSuggestion()}
        testId="card"
        hasWorkEntry={true}
        outcome={{ kind: "added", section: "work" }}
        onResolve={noop}
      />,
    );
    expect(markup).toContain('data-testid="card-added"');
    expect(markup).toContain("職歴に足しました");
    expect(markup).toMatch(/data-testid="card-view"[^>]*href="\/profile\?focus=work"/);
    // Beside the chip, with no words of its own line: the standalone box (D-212).
    expect(classesByTestId(markup, "card-view")).toEqual(
      expect.arrayContaining([...STANDALONE_LINK_BOX, "text-meta"]),
    );
    expect(markup).toContain("プロフィールで見る");
    // Every resolved state preserves the card's heading, source, and reason.
    expect(markup).toContain("チャットのメッセージで職歴を聞かれています");
    expect(markup).toContain('data-testid="card-source"');
    // No action buttons remain.
    expect(markup).not.toContain('data-testid="card-no"');
    expect(markup).not.toContain('data-testid="card-yes-inline"');
  });

  it("replaces actions with one line of feedback instead of silently disappearing", () => {
    const markup = render(
      <SuggestionPartsHarness
        suggestion={questionSuggestion("basics")}
        testId="card"
        hasWorkEntry={false}
        outcome={{ kind: "none" }}
        onResolve={noop}
      />,
    );
    expect(markup).toContain('data-testid="card-none"');
    expect(markup).toContain("「ない」と記録しました。この提案はもう出ません。");
    expect(markup).not.toContain('data-testid="card-no"');
    expect(markup).not.toContain('data-testid="card-later"');
  });
});

function expectRetiredWordingGone(markup: string) {
  expect(markup).not.toContain("とのやり取りで");
  expect(markup).not.toContain("答えられませんでした");
  expect(markup).not.toContain("以後は答えがそのまま伝わります");
}

describe("the unanswered facts name their counterpart", () => {
  it("a fact a company asked for says who asked (the title), what is missing (the reason) and when (the source line) — and never the message's words", () => {
    const markup = render(
      <SuggestionPartsHarness
        suggestion={unansweredQuestionSuggestion()}
        testId="request-question_unanswered"
        sourceNames={SOURCE_NAMES}
      />,
    );
    expect(markup.match(/<h3[^>]*>([^<]*)<\/h3>/)?.[1]?.trim()).toBe(
      "Example Corpからのメッセージで希望年収を聞かれています",
    );
    expect(markup).toMatch(
      /data-testid="request-question_unanswered-source"[^>]*>出所: 2026\/07\/06 チャットのメッセージ</,
    );
    expect(markup).toMatch(
      /data-testid="request-question_unanswered-reason"[^>]*>プロフィールに希望年収が書かれていません。</,
    );
    // The company is named once — in the title — and the retired wording is gone.
    expect(markup.match(/Example Corp/g)).toHaveLength(1);
    expectRetiredWordingGone(markup);
    // desiredSalary is a /conditions-owned section.
    expect(markup).toMatch(/href="\/conditions"/);
  });

  it("two companies asking for the same section are one card naming the newest and counting the other", () => {
    const markup = render(
      <SuggestionPartsHarness
        suggestion={unansweredQuestionSuggestion(2)}
        testId="card"
        sourceNames={SOURCE_NAMES}
      />,
    );
    expect(markup.match(/<h3[^>]*>([^<]*)<\/h3>/)?.[1]?.trim()).toBe(
      "Example Corpほか1社からのメッセージで希望年収を聞かれています",
    );
  });

  it("a requirement ask names the posting matchwire read — and, past one, how many others asked", () => {
    const one = render(
      <SuggestionPartsHarness
        suggestion={unansweredRequirementSuggestion()}
        testId="request-certificates_empty"
        sourceNames={SOURCE_NAMES}
      />,
    );
    expect(one).toContain("matchwireが読んだ求人「Founding Engineer」");
    expect(one).not.toContain("ほか");
    expect(one).toMatch(/href="\/profile\?focus=certificates"/);
    const three = render(
      <SuggestionPartsHarness
        suggestion={unansweredRequirementSuggestion(3)}
        testId="request-certificates_empty"
        sourceNames={SOURCE_NAMES}
      />,
    );
    expect(three).toContain("matchwireが読んだ求人「Founding Engineer」ほか2本");
  });

  it("degrades when the name is unresolved — the asked fact to its nameless title, the posting to the generic source line (AC13)", () => {
    const question = render(
      <SuggestionPartsHarness
        suggestion={unansweredQuestionSuggestion(2)}
        testId="request-question_unanswered"
      />,
    );
    expect(question.match(/<h3[^>]*>([^<]*)<\/h3>/)?.[1]?.trim()).toBe(
      "チャットのメッセージで希望年収を聞かれています",
    );
    expect(question).toContain("出所:");
    expect(question).toContain("チャットのメッセージ");
    const posting = render(
      <SuggestionPartsHarness suggestion={skillsGapSuggestion()} testId="request-skills_empty" />,
    );
    expect(posting).toContain("出所:");
    expect(posting).toContain("matchwireが求人を読んだとき");
    expect(posting).not.toContain("matchwireが読んだ求人「");
  });
});

describe("the seven facts' titles (ja, pinned in full)", () => {
  const proficiency = (factName: string): CandidateSuggestion => ({
    ruleKey: "skill_proficiency_missing",
    target: { sectionId: "proficiency" },
    factName,
    sourceEvent: {
      occurredAt: new Date("2026-07-06T09:00:00Z"),
      jobId: JOB_ID,
      threadId: null,
      count: 2,
    },
    sourceRef: "proficiency:typescript",
  });
  const desiredSalary: CandidateSuggestion = {
    ruleKey: "desired_salary_empty",
    target: { sectionId: "desiredSalary" },
    factName: null,
    sourceEvent: {
      occurredAt: new Date("2026-07-06T09:00:00Z"),
      jobId: JOB_ID,
      threadId: null,
      count: 1,
    },
    sourceRef: "desiredSalary",
  };

  it("skills_empty says no comparison was made — no skill name, no posting name in the title (AC2)", () => {
    const markup = render(
      <SuggestionPartsHarness
        suggestion={skillsGapSuggestion()}
        testId="card"
        sourceNames={SOURCE_NAMES}
      />,
    );
    const title = markup.match(/<h3[^>]*>([^<]*)<\/h3>/)?.[1];
    expect(title).toBe("スキルが未記入のため、求人との照合が行われませんでした");
    expect(markup).toContain('data-testid="card-reason"');
    expect(markup.match(/data-testid="card-reason"[^>]*>([^<]*)</)?.[1]).toBe(
      "求人を読むときに、ここに書かれた事実がありませんでした。",
    );
  });

  it("skill_proficiency_missing names the posting's spelling of the skill (AC3)", () => {
    const markup = render(
      <SuggestionPartsHarness
        suggestion={proficiency("TypeScript")}
        testId="card"
        sourceNames={SOURCE_NAMES}
      />,
    );
    expect(markup.match(/<h3[^>]*>([^<]*)<\/h3>/)?.[1]).toBe(
      "TypeScriptの習熟度が書かれていません",
    );
    expect(markup).toContain("matchwireが読んだ求人「Founding Engineer」ほか1本");
    expect(markup).toMatch(/href="\/profile\?focus=proficiency"/);
  });

  it("desired_salary_empty keeps today's wording (AC6)", () => {
    const markup = render(<SuggestionPartsHarness suggestion={desiredSalary} testId="card" />);
    expect(markup.match(/<h3[^>]*>([^<]*)<\/h3>/)?.[1]).toBe(
      "「希望年収」がまだ書かれていません。足せる事実はありますか?",
    );
    expect(markup).toMatch(/href="\/conditions"/);
  });

  it("the empty sections a posting requires take the desired-salary title and the neighbouring reason — no question, no promise", () => {
    // The card's source is a posting matchwire read while the section was empty, not a
    // question; the reason says only that the fact was missing when matchwire read it. It
    // promises no use of the fact: the candidate sees no assessment (D-134 (4)), and an
    // answer never reaches the company by itself (matchwire tells it nothing — sharing decides).
    const neighbourReason = render(
      <SuggestionPartsHarness suggestion={skillsGapSuggestion()} testId="card" />,
    ).match(/data-testid="card-reason"[^>]*>([^<]*)</)?.[1];
    expect(neighbourReason).toBe("求人を読むときに、ここに書かれた事実がありませんでした。");
    for (const [ruleKey, sectionId, label] of [
      ["languages_empty", "languages", "語学レベル"],
      ["education_empty", "education", "学歴"],
      ["certificates_empty", "certificates", "資格"],
    ] as const) {
      const markup = render(
        <SuggestionPartsHarness
          suggestion={{ ...desiredSalary, ruleKey, target: { sectionId }, sourceRef: sectionId }}
          testId="card"
          sourceNames={SOURCE_NAMES}
        />,
      );
      expect(markup.match(/<h3[^>]*>([^<]*)<\/h3>/)?.[1]).toBe(
        `「${label}」がまだ書かれていません。足せる事実はありますか?`,
      );
      expect(markup.match(/data-testid="card-reason"[^>]*>([^<]*)</)?.[1]).toBe(neighbourReason);
      expect(markup).toContain("matchwireが読んだ求人「Founding Engineer」");
      expect(markup).not.toContain("答え");
      expect(markup).not.toContain("問い");
      expect(markup).not.toContain("伝わります");
    }
    const proficiencyReason = render(
      <SuggestionPartsHarness suggestion={proficiency("TypeScript")} testId="card" />,
    ).match(/data-testid="card-reason"[^>]*>([^<]*)</)?.[1];
    expect(proficiencyReason).toBe(neighbourReason);
  });
});

describe("the asked-fact copy in the four locales", () => {
  const LOCALES = ["ja", "en", "zh-Hans", "zh-Hant"] as const;
  const asksOf = (locale: (typeof LOCALES)[number]) =>
    (
      JSON.parse(
        readFileSync(
          join(dirname(fileURLToPath(import.meta.url)), "..", "locales", locale, "decisions.json"),
          "utf8",
        ),
      ) as { asks: Record<string, unknown> & { rule: Record<string, string> } }
    ).asks;

  it("no asked-fact line promises that an answer reaches the company", () => {
    const ja = asksOf("ja");
    const askedFactCopy = [
      ja.rule.question_unanswered,
      ja.rule.question_unanswered_others,
      ja.rule.question_unanswered_unnamed,
      (ja.reason as Record<string, string>).question_unanswered,
      (ja.source as Record<string, string>).question_unanswered,
    ].join("\n");
    expect(askedFactCopy).not.toContain("答えられませんでした");
    expect(askedFactCopy).not.toContain("伝わります");
  });

  it("the posting-sourced reasons are one sentence per locale that names no question and promises no delivery, and the three section titles carry no answer", () => {
    // A posting matchwire read while the section was empty is the source of six of the
    // seven reasons; the four this pins used to describe a question and promise the
    // answer would reach the company. The words banned here are the ones the retired
    // sentence used in each locale, so re-introducing it fails by spelling.
    const QUESTION_WORDS = {
      ja: ["問い"],
      en: ["question"],
      "zh-Hans": ["问题"],
      "zh-Hant": ["問題"],
    } as const;
    const DELIVERY_WORDS = {
      ja: ["伝わります"],
      en: ["stands from now on"],
      "zh-Hans": ["传达"],
      "zh-Hant": ["傳達"],
    } as const;
    // Candidates never see the assessment, so the explanation must not promise one.
    const ASSESSMENT_WORDS = {
      ja: ["見立て"],
      en: ["assessment"],
      "zh-Hans": ["判断"],
      "zh-Hant": ["判斷"],
    } as const;
    const ANSWER_WORDS = ["答え", "an answer", "答案"];
    const POSTING_REASONS = [
      "skills_empty",
      "desired_salary_empty",
      "languages_empty",
      "education_empty",
      "certificates_empty",
      "skill_proficiency_missing",
    ] as const;
    const SECTION_TITLES = ["languages_empty", "education_empty", "certificates_empty"] as const;
    for (const locale of LOCALES) {
      const asks = asksOf(locale);
      const reason = asks.reason as Record<string, string>;
      for (const key of POSTING_REASONS) {
        for (const word of QUESTION_WORDS[locale]) {
          expect(reason[key], `${locale} reason.${key}`).not.toContain(word);
        }
        for (const word of ASSESSMENT_WORDS[locale]) {
          expect(reason[key], `${locale} reason.${key}`).not.toContain(word);
        }
      }
      for (const key of Object.keys(reason)) {
        for (const word of DELIVERY_WORDS[locale]) {
          expect(reason[key], `${locale} reason.${key}`).not.toContain(word);
        }
      }
      // Simplified Chinese uses the same term for a posting in the reason and its source.
      for (const key of POSTING_REASONS) {
        expect(reason[key], `${locale} reason.${key}`).toBe(reason.languages_empty);
      }
      if (locale === "zh-Hans") {
        const source = asks.source as Record<string, string>;
        expect(reason.languages_empty).not.toContain("招聘");
        expect(reason.languages_empty).toContain("职位");
        expect(source.posting_read).not.toContain("招聘");
        expect(source.posting_read).toContain("职位");
      }
      for (const key of SECTION_TITLES) {
        expect(asks.rule[key], `${locale} rule.${key}`).toBe(asks.rule.desired_salary_empty);
        for (const word of ANSWER_WORDS) {
          expect(asks.rule[key], `${locale} rule.${key}`).not.toContain(word);
        }
      }
    }
    expect(asksOf("ja").rule.skill_proficiency_missing).toBe("{skill}の習熟度が書かれていません");
  });
});
