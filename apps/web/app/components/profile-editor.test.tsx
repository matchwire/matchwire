import {
  BASICS_SUMMARY_MAX_LENGTH,
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
} from "@matchwire/schema";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { parseFragment } from "parse5";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import jaProfileCatalog from "../locales/ja/profile.json";
import { texts } from "../testing/markup-tree";
import {
  CertificateEntryForm,
  EducationEntryForm,
  ExtraEntryForm,
  LanguageEntryForm,
  ProfileEditor,
  proficiencyLevelForStorage,
  proficiencyLevelForUi,
  SkillEntryForm,
} from "./profile-editor";

/**
 * The entry-unit workspace renders company groups with aggregate tenure and
 * optional-section controls, but no page-wide save button. Current salary is
 * edited under `/conditions`. The integration and browser suites own
 * form, undo, and conflict-retry behavior (ADR-0057).
 */

const profile: CandidateProfile = {
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Hana Smith" },
};
const contacts = { email: "hanako@example.com", phone: null };

function renderEditor(
  current: CandidateProfile = profile,
  currentContacts: { email: string | null; phone: string | null } = contacts,
): string {
  // fetchers need a data router — stub the /profile route.
  const Stub = createRoutesStub([
    {
      path: "/profile",
      Component: () => <ProfileEditor profile={current} version={1} contacts={currentContacts} />,
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/profile"]} />
    </I18nextProvider>,
  );
}

function expectRoleMetadata(markup: string) {
  expect(markup).toContain("正社員");
  expect(markup).toContain("Payments team");
  expect(markup).toContain("2022年6月〜2024年5月");
}

describe("ProfileEditor company grouping", () => {
  it("groups consecutive same-company jobs and totals two roles over three years and one month", () => {
    const markup = renderEditor({
      ...profile,
      work: [
        {
          name: "Harukawa",
          position: "Lead Engineer",
          employmentType: "FULL_TIME",
          startDate: "2022-06",
          endDate: "2024-05",
          provenance: "provided",
        },
        {
          name: "Harukawa",
          position: "Engineer",
          department: "Payments team",
          startDate: "2021-04",
          endDate: "2022-05",
          provenance: "provided",
        },
      ],
    });
    // One group heading (the company renders once), two role rows.
    expect(markup.match(/<h3[^>]*>Harukawa<\/h3>/g)?.length).toBe(1);
    expect(markup).toContain("Lead Engineer");
    expect(markup).toContain(">Engineer<");
    // Aggregate tenure spans the whole company group: 2021-04..2024-05 = 37 months.
    expect(markup).toContain("2021年4月〜2024年5月(在籍3年1ヶ月)");
    // Role metadata includes employment type, department, and its own period.
    expectRoleMetadata(markup);
    // The group footer offers the prefiled add-role entry point.
    expect(markup).toContain('data-testid="work-group-0-add-role"');
    expect(markup).toContain("この会社に役職・部署を追加");
    // Each role exposes entry-level edit and delete operations.
    expect(markup).toContain('data-testid="work-edit-0"');
    expect(markup).toContain('data-testid="work-remove-1"');
  });

  it("non-consecutive entries with the same name stay separate groups", () => {
    const markup = renderEditor({
      ...profile,
      work: [
        { name: "Company A", position: "One", provenance: "provided" },
        { name: "Company B", position: "Two", provenance: "provided" },
        { name: "Company A", position: "Three", provenance: "provided" },
      ],
    });
    expect(markup.match(/<h3[^>]*>Company A<\/h3>/g)?.length).toBe(2);
  });
});

function expectInterestsHidden() {
  const withInterests = renderEditor({
    ...profile,
    interests: [{ name: "Go board game", provenance: "provided" }],
  });
  expect(withInterests).not.toContain("Go board game");
  expect(withInterests).not.toContain("興味・関心");
}

describe("ProfileEditor section additions", () => {
  it("offers only links and awards on an empty profile without publications, projects, volunteering or interests", () => {
    const markup = renderEditor();
    expect(markup).toContain('data-testid="add-section-row"');
    expect(markup).toContain('data-testid="add-section-links"');
    expect(markup).toContain('data-testid="add-section-awards"');
    expect(markup).not.toContain('data-testid="add-section-publications"');
    expect(markup).not.toContain('data-testid="add-section-projects"');
    expect(markup).not.toContain('data-testid="add-section-volunteer"');
    expect(markup).not.toContain("＋ 執筆・登壇");
    expect(markup).not.toContain("＋ プロジェクト");
    expect(markup).not.toContain("＋ ボランティア");
    expect(markup).not.toContain("興味・関心");
    // The bare <select> section picker never existed here — the row is buttons.
    expect(markup).not.toContain('data-testid="add-section-select"');
  });

  it("omits all three sections even with data as for interests", () => {
    const markup = renderEditor({
      ...profile,
      publications: [{ name: "Ten years in payment infrastructure", provenance: "inferred" }],
    });
    expect(markup).not.toContain('data-testid="add-section-publications"');
    expect(markup).not.toContain('data-testid="publications"');
    expect(markup).not.toContain("Ten years in payment infrastructure");
    // Interests stay hidden from the UI even when present in the contract.
    expectInterestsHidden();
  });
});

describe("introduction counter and polish button", () => {
  it("shows the full allowance and disables polishing for an empty introduction", () => {
    const markup = renderEditor();
    expect(markup).toContain('data-testid="basics-summary-remaining"');
    expect(markup).toContain(`残り${BASICS_SUMMARY_MAX_LENGTH}文字`);
    expect(markup).not.toContain('data-testid="basics-summary-over"');
    const button = markup.match(/<button[^>]*data-testid="basics-summary-beautify"[^>]*>/)?.[0];
    expect(button).toBeDefined();
    expect(button).toContain('disabled=""');
    expect(markup).toContain(">整える</button>");
  });

  it("reduces the remaining count and enables polishing for a populated introduction", () => {
    const markup = renderEditor({
      ...profile,
      basics: { ...profile.basics, summary: "€".repeat(300) },
    });
    expect(markup).toContain(`残り${BASICS_SUMMARY_MAX_LENGTH - 300}文字`);
    const button = markup.match(/<button[^>]*data-testid="basics-summary-beautify"[^>]*>/)?.[0];
    expect(button).not.toContain('disabled=""');
  });

  it("opens oversized legacy text with an error, aria-invalid and Save disabled", () => {
    const markup = renderEditor({
      ...profile,
      basics: { ...profile.basics, summary: "€".repeat(BASICS_SUMMARY_MAX_LENGTH + 5) },
    });
    expect(markup).toContain('data-testid="basics-summary-over"');
    expect(markup).toContain("5文字超えています");
    expect(markup).not.toContain('data-testid="basics-summary-remaining"');
    expect(markup).toMatch(/<textarea[^>]*aria-invalid="true"[^>]*data-testid="basics-summary"/);
    const save = markup.match(/<button[^>]*data-testid="basics-save"[^>]*>/)?.[0];
    expect(save).toContain('disabled=""');
  });

  it("omits maxLength on the introduction textarea because programmatic updates bypass it", () => {
    const markup = renderEditor();
    expect(markup).not.toMatch(/<textarea[^>]*maxlength=/i);
  });

  it("connects remaining and excess counts with aria-describedby", () => {
    for (const summary of ["", "€".repeat(BASICS_SUMMARY_MAX_LENGTH + 5)]) {
      const markup = renderEditor({ ...profile, basics: { ...profile.basics, summary } });
      const textarea = markup.match(/<textarea[^>]*data-testid="basics-summary"[^>]*>/)?.[0];
      const describedBy = textarea?.match(/aria-describedby="([^"]+)"/)?.[1];
      expect(describedBy).toBeDefined();
      const countTag = markup.match(
        /<span[^>]*data-testid="basics-summary-(?:over|remaining)"[^>]*>/,
      )?.[0];
      const countId = countTag?.match(/id="([^"]+)"/)?.[1];
      expect(countId).toBeDefined();
      expect(describedBy?.split(" ")).toContain(countId);
    }
  });
});

function expectNoRetiredPhrasings(markup: string) {
  expect(markup).not.toContain("実名が開示されている");
  expect(markup).not.toContain("実名を開示した");
  expect(markup).not.toContain("名前が企業に見える場面");
  expect(markup).not.toContain("実名まで公開した");
}

describe("ProfileEditor per-entry confirmation", () => {
  it("has no page-wide save button; basics keeps its small one", () => {
    const markup = renderEditor({
      ...profile,
      basics: { ...profile.basics, url: "https://hanako.example.com" },
    });
    expect(markup).not.toContain('data-testid="profile-save"');
    expect(markup).toContain('data-testid="basics-save"');
    // Link additions and deletions confirm individually, with no card-level save.
    expect(markup).not.toContain('data-testid="links-save"');
    expect(markup).toContain('data-testid="links-add"');
  });

  it("edits website URLs only in Links without an input on BasicsCard", () => {
    const markup = renderEditor({
      ...profile,
      basics: { ...profile.basics, url: "https://hanako.example.com" },
    });
    expect(markup).not.toContain('data-testid="basics-url"');
    expect(markup).toContain('data-testid="links-url-input"');
  });

  it("offers Add link instead of an empty links section", () => {
    const markup = renderEditor();
    expect(markup).not.toContain('data-testid="links"');
    expect(markup).toContain('data-testid="add-section-links"');
  });

  it("shows the links section immediately for basics.url or any profile link", () => {
    for (const basics of [
      { ...profile.basics, url: "https://hanako.example.com" },
      { ...profile.basics, profiles: [{ network: "Zenn", url: "https://zenn.dev/hanako" }] },
    ]) {
      const markup = renderEditor({ ...profile, basics });
      expect(markup).toContain('data-testid="links"');
      expect(markup).not.toContain('data-testid="add-section-links"');
    }
  });

  it("omits responsibilities and achievements and the optional marker in the closed workspace", () => {
    const markup = renderEditor();
    expect(markup).not.toContain("担当と実績。");
    expect(markup).not.toContain("(任意)");
    expect(markup).not.toMatch(/MW-\d+/);
  });

  it("uses the new headline label without a usage hint", () => {
    const markup = renderEditor();
    expect(markup).toContain("ヘッドライン");
    expect(markup).not.toContain(
      "公開を選んだ企業にだけ、名前のすぐ下に一行で表示されます。求人とのマッチングや企業へのメッセージの下書きにも使われます。",
    );
    expect(markup).not.toContain("検索や応募文の下書きにも使われます。");
    // Retired phrasings: disclosure vocabulary and page references presume
    // knowledge an onboarding reader lacks. The old label never explained
    // when the profile becomes visible.
    expectNoRetiredPhrasings(markup);
  });

  it("omits required labels and footnote markers from basics", () => {
    const markup = renderEditor();
    // The legend is contract-derived and basics has no required key: a
    // nameless basics write is a valid shape (the save choke only refuses
    // dropping a STORED name), so no basics label carries the legend.
    expect(markup).not.toContain("氏名<span");
    expect(markup).not.toContain('<span class="text-legend text-fg-faint">必須</span>');
    expect(markup).not.toContain("ヘッドライン<span");

    expect(markup).not.toContain("メールアドレス<span");
    expect(markup).not.toContain('data-testid="basics-email"');
    expect(markup).not.toContain("※");
  });

  it("keeps team out of the displayed UI", () => {
    const markup = renderEditor({
      ...profile,
      work: [
        {
          name: "ACME",
          position: "Engineer",
          team: "Payments",
          provenance: "provided",
        },
      ],
    });
    expect(markup).not.toContain("Payments");
  });
});

describe("profile catalog vocabulary", () => {
  it("ja save.conflict is Japanese", () => {
    expect(jaProfileCatalog.save.conflict).toMatch(/[ぁ-ん]/);
  });
});

function expectNoPreferenceInputs(markup: string) {
  expect(markup).not.toContain('data-testid="mobility"');
  expect(markup).not.toContain('data-testid="desired-min"');
  expect(markup).not.toContain('data-testid="desired-max"');
  expect(markup).not.toContain('data-testid="desired-locations"');
}

describe("excluding current annual pay from ProfileEditor", () => {
  it("omits NegotiationCard test IDs, wording and links after moving edits to conditions", () => {
    const markup = renderEditor({
      ...profile,
      currentSalary: { currency: "JPY", amount: 8000000, provenance: "provided" },
    });
    expect(markup).not.toContain('data-testid="current-amount"');
    expect(markup).not.toContain('data-testid="negotiation-save"');
    expect(markup).not.toContain('data-testid="conditions-link"');
    expect(markup).not.toContain('data-testid="section-negotiation"');
    expect(markup).not.toContain("現在の年収");
    expect(markup).not.toContain('href="/conditions"');
    expect(markup).not.toContain('href="/intent"');
    // Preference inputs belong outside the profile surface as well.
    expectNoPreferenceInputs(markup);
  });
});

function expectChipOperationsWithoutProficiency(markup: string) {
  expect(markup).toContain('aria-label="TypeScriptを編集"');
  expect(markup).toContain('aria-label="TypeScriptを外す"');
  expect(markup).not.toContain("3 — 自律的に適用");
}

describe("showing skill proficiency only while editing", () => {
  it("shows chips without raw mw7 levels in display rows", () => {
    const markup = renderEditor({
      ...profile,
      skills: [
        { name: "TypeScript", provenance: "provided", proficiency: { scale: "mw7", level: 3 } },
      ],
    });
    expect(markup).toContain("TypeScript");
    expect(markup).not.toContain("(mw7)");
    expectChipOperationsWithoutProficiency(markup);
  });

  it("shows five descriptive levels without raw mw7 values or a proficiency note in the editor", () => {
    const Stub = createRoutesStub([
      {
        path: "/profile",
        Component: () => (
          <SkillEntryForm
            initial={{
              name: "TypeScript",
              provenance: "provided",
              proficiency: { scale: "mw7", level: 3 },
            }}
            index={0}
            version={1}
            onClose={() => {}}
          />
        ),
      },
    ]);
    const markup = renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={["/profile"]} />
      </I18nextProvider>,
    );
    expect(markup).toContain('data-testid="skills-form-level"');
    expect(markup).toContain("習熟度");
    for (const label of [
      "1 — 補助的に適用",
      "2 — 指示のもとで遂行",
      "3 — 自律的に遂行",
      "4 — 主導・助言",
      "5 — 推進・指導",
    ]) {
      expect(markup).toContain(label);
    }
    expect(markup).not.toContain("6 —");
    expect(markup).not.toContain("7 —");
    expect(markup).toContain('<option value="3" selected="">');
    expect(markup).not.toContain("(mw7)");
    // No proficiency hint beside the five descriptive options.
    expect(markup).not.toContain("7段階");
    expect(markup).not.toContain("担当できる責任範囲");
  });

  it("preserves the mapping between the five-level UI and canonical mw7", () => {
    expect([1, 2, 3, 4, 5, 6, 7].map((level) => proficiencyLevelForUi(level))).toEqual([
      "1",
      "2",
      "3",
      "3",
      "4",
      "4",
      "5",
    ]);
    expect(["1", "2", "3", "4", "5"].map(proficiencyLevelForStorage)).toEqual([1, 2, 4, 6, 7]);
  });
});

describe("language code form (ADR-0174)", () => {
  function renderLanguageForm(initial?: Parameters<typeof LanguageEntryForm>[0]["initial"]) {
    const Stub = createRoutesStub([
      {
        path: "/profile",
        Component: () => (
          <LanguageEntryForm initial={initial} index={0} version={1} onClose={() => {}} />
        ),
      },
    ]);
    return renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={["/profile"]} />
      </I18nextProvider>,
    );
  }

  it("offers five shared levels with descriptions and no CEFR or JLPT groups", () => {
    const markup = renderLanguageForm();
    expect(markup).toContain('data-testid="languages-form-level"');
    expect(markup).not.toContain("<optgroup");
    expect(markup).not.toContain("cefr:");
    expect(markup).not.toContain("jlpt:");
    for (const [fluency, label, hint] of [
      ["native", "母語", "母語として話す"],
      ["fluent", "流暢", "場面を選ばずほぼ何でも"],
      ["business", "ビジネス会話", "仕事の場面を支障なく"],
      ["daily", "日常会話", "日常のやりとりができる"],
      ["basic", "基礎会話", "簡単なやりとりができる"],
    ] as const) {
      expect(markup).toContain(`>${label}</option>`);
      expect(markup).not.toContain(hint);
      const selected = renderLanguageForm({ language: "en", fluency, provenance: "provided" });
      expect(selected).toContain(`>${hint}</span>`);
    }
    expect(markup).not.toContain("JLPTやTOEICなどの試験・スコアは資格欄へ。");
    // Language selection uses a searchable combobox with predefined choices.
    expect(markup).toContain('data-testid="languages-form-language-input"');
    expect(markup).toContain('role="combobox"');
  });

  it("preselects stored fluency and fills the language display name", () => {
    const markup = renderLanguageForm({
      language: "en",
      fluency: "fluent",
      provenance: "provided",
    });
    // SSR emits the selected attribute.
    expect(markup).toContain('value="fluent" selected=""');
    expect(markup).toContain('value="英語"');
  });

  it("shows only catalog language names and shared level labels", () => {
    const markup = renderEditor({
      ...profile,
      languages: [{ language: "en", fluency: "business", provenance: "provided" }],
    });
    expect(markup).toContain("英語");
    expect(markup).toContain("ビジネス会話");
  });
});

function expectCurrentCheckboxLabel(markup: string) {
  const label = markup.match(
    /<label[^>]*>\s*<input[^>]*data-testid="education-form-current"[^>]*>在学中<\/label>/,
  )?.[0];
  const input = markup.match(/<input[^>]*data-testid="education-form-current"[^>]*>/)?.[0];
  expect(label).toBeDefined();
  expect(label).toContain("inline-flex");
  expect(label).toContain("items-center");
  expect(label).toContain("mb-2");
  expect(input).toBeDefined();
  expect(input).not.toContain("mb-2");
}

describe("course and award year selectors", () => {
  it("preserves default course choices and stored custom values", () => {
    const Stub = createRoutesStub([
      {
        path: "/profile",
        Component: () => (
          <EducationEntryForm
            initial={{
              institution: "Minazuki Institute of Technology",
              studyType: "Accelerated program",
              provenance: "provided",
            }}
            index={0}
            version={1}
            onClose={() => {}}
          />
        ),
      },
    ]);
    const markup = renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={["/profile"]} />
      </I18nextProvider>,
    );
    expect(markup).toContain('data-testid="education-form-study-type"');
    expect(markup).toContain("学士");
    expect(markup).toContain("修士");
    expect(markup).toContain("博士");
    expect(markup).toContain("高等専門学校");
    // Preserve an existing free-form value by adding it to the available options.
    expect(markup).toContain('value="Accelerated program" selected=""');
    // The checkbox label explains itself; no period legend is rendered.
    expect(markup).not.toContain("period-legend");
    expectCurrentCheckboxLabel(markup);
    // The institution field carries the shared required legend, not a ※ mark.
    // The badge is a separate word in the field's name (D-215).
    expect(markup).toContain('学校名 <span class="text-legend text-fg-faint">必須</span>');
    expect(markup).not.toContain("※");
  });

  it("offers unset and years from the current year to 1990 and normalizes month precision to years", () => {
    const Stub = createRoutesStub([
      {
        path: "/profile",
        Component: () => (
          <CertificateEntryForm
            initial={{ name: "Applied IT", date: "2016-10", provenance: "provided" }}
            index={0}
            version={1}
            onClose={() => {}}
          />
        ),
      },
    ]);
    const markup = renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={["/profile"]} />
      </I18nextProvider>,
    );
    expect(markup).toContain("取得年");
    expect(markup).toContain('value="2016" selected=""');
    expect(markup).not.toContain('value="2016-10"');
    expect(markup).toContain(`value="${new Date().getFullYear()}"`);
    expect(markup).toContain('value="1990"');
    expect(markup).not.toContain('value="1989"');
  });
});

describe("example placeholders", () => {
  function renderForm(node: ReactNode): string {
    const Stub = createRoutesStub([{ path: "/profile", Component: () => <>{node}</> }]);
    return renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={["/profile"]} />
      </I18nextProvider>,
    );
  }
  const inputTag = (markup: string, testId: string): string | undefined =>
    markup.match(new RegExp(`<input[^>]*data-testid="${testId}"[^>]*>`))?.[0];

  it("adds an example placeholder to the headline but not the name", () => {
    const markup = renderEditor();
    expect(inputTag(markup, "basics-label")).toContain('placeholder="例: フルスタックエンジニア"');
    expect(inputTag(markup, "basics-name")).toBeDefined();
    // The class utility placeholder:text-fg-faint is not a placeholder attribute.
    expect(inputTag(markup, "basics-name")).not.toContain('placeholder="');
  });

  it("adds an example placeholder to the field of study but not the school", () => {
    const markup = renderForm(<EducationEntryForm index={0} version={1} onClose={() => {}} />);
    expect(inputTag(markup, "education-form-area")).toContain('placeholder="例: 情報工学"');
    expect(inputTag(markup, "education-form-institution")).toBeDefined();
    expect(inputTag(markup, "education-form-institution")).not.toContain('placeholder="');
  });

  it.each([
    ["publications", "例: 実践Webアプリケーション設計"],
    ["projects", "例: 飲食店予約アプリ"],
    ["volunteer", "例: 子ども向けプログラミング教室"],
  ] as const)("%s displays only the title and link", (section, placeholder) => {
    const markup = renderForm(
      <ExtraEntryForm section={section} index={0} version={1} onClose={() => {}} />,
    );
    expect(inputTag(markup, `${section}-form-title`)).toContain(`placeholder="${placeholder}"`);
    expect(inputTag(markup, `${section}-form-url`)).toBeDefined();
    expect(markup).not.toContain(`${section}-form-one-liner`);
    expect(markup).not.toContain("ひとこと");
    expect(markup).toContain("リンク");
    expect(markup).not.toContain("リンク(任意)");
    expect(markup.match(/必須/g)).toHaveLength(1);
  });
});

describe("disabling editing for three additional sections", () => {
  it("renders no title, URL or prose even with hidden prose seeded", () => {
    const markup = renderEditor({
      ...profile,
      publications: [
        {
          name: "Introduction to distributed systems",
          summary: "Hidden publication prose",
          url: "https://example.com/publication",
          provenance: "provided",
        },
      ],
      projects: [
        {
          name: "Booking infrastructure replacement",
          description: "Hidden project prose",
          url: "https://example.com/project",
          provenance: "provided",
        },
      ],
      volunteer: [
        {
          organization: "Code for Japan",
          summary: "Hidden volunteer prose",
          url: "https://example.com/volunteer",
          provenance: "provided",
        },
      ],
    });
    for (const section of ["publications", "projects", "volunteer"]) {
      expect(markup).not.toContain(`data-testid="${section}"`);
      expect(markup).not.toContain(`data-testid="add-section-${section}"`);
    }
    for (const hidden of [
      "Introduction to distributed systems",
      "Booking infrastructure replacement",
      "Code for Japan",
      "https://example.com/publication",
      "https://example.com/project",
      "https://example.com/volunteer",
      "Hidden publication prose",
      "Hidden project prose",
      "Hidden volunteer prose",
    ]) {
      expect(markup).not.toContain(hidden);
    }
  });
});

describe("showing all sections to candidates editing their own profiles without employer filtering", () => {
  it("renders all sections from saved data without required badges", () => {
    const withData: CandidateProfile = {
      ...profile,
      work: [
        { name: "Company A", position: "Engineer", startDate: "2020-01", provenance: "provided" },
      ],
      publications: [{ name: "Introduction to distributed systems", provenance: "provided" }],
    };
    const markup = renderEditor(withData);
    // The profile is the person's own (ADR-0070): no employer setting shapes
    // this surface.
    expect(markup).toContain('data-testid="section-work"');
    expect(markup).toContain("Company A");
    expect(markup).toContain('data-testid="skills"');
    expect(markup).toContain('data-testid="education"');
    expect(markup).not.toContain('-required"');
  });

  it("opens lazy sections with import drafts", () => {
    const Stub = createRoutesStub([
      {
        path: "/profile",
        Component: () => (
          <ProfileEditor
            profile={profile}
            version={1}
            contacts={contacts}
            draftSections={["awards"]}
          />
        ),
      },
    ]);
    const markup = renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={["/profile"]} />
      </I18nextProvider>,
    );
    expect(markup).toContain('data-testid="awards"');
    expect(markup).not.toContain('data-testid="add-section-awards"');
  });
});

function expectConfirmedChipFaces(chips: (string | undefined)[]) {
  for (const classes of chips) {
    expect(classes).toContain("border-success-text");
    expect(classes).toContain("text-success-text");
    expect(classes).not.toContain("bg-success-tint");
    expect(classes).not.toContain("border-border-soft");
  }
}

describe("BasicsCard verified contact details (D-048 to D-076)", () => {
  const CHIP = jaProfileCatalog.editor.contacts.verified;
  const rowsOf = (markup: string) =>
    ["email", "phone"].filter((subject) =>
      markup.includes(`data-testid="basics-contacts-${subject}"`),
    );
  // Stop at the next field so this check works with any number of contact rows.
  const blockOf = (markup: string) => {
    const start = markup.indexOf('data-testid="basics-contacts"');
    const end = markup.indexOf("<label", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    return { start, block: markup.slice(start, end) };
  };
  const chipClassesOf = (block: string) => {
    const chips = [...block.matchAll(/<span class="([^"]*)">[^<]*<\/span><\/div>/g)].map(
      (m) => m[1],
    );
    expect(chips.length).toBeGreaterThan(0);
    return chips;
  };

  it("shows both raw contact values in separate rows with verified chips", () => {
    const markup = renderEditor(profile, { email: "hanako@example.com", phone: "+81 9012345678" });
    expect(rowsOf(markup)).toEqual(["email", "phone"]);
    const { block } = blockOf(markup);
    expect(block.split(CHIP).length - 1).toBe(2);
    // The badge is the section's applied face (Chip tier="confirmed", D-118):
    // success border + text, no fill — one chip per row, none missed.
    const chips = chipClassesOf(block);
    expect(chips).toHaveLength(rowsOf(markup).length);
    expectConfirmedChipFaces(chips);
    const emailValue = markup.slice(markup.indexOf('data-testid="basics-contacts-email-value"'));
    expect(emailValue.slice(0, emailValue.indexOf("</span>"))).toContain("hanako@example.com");
    expect(markup).toContain(jaProfileCatalog.editor.contacts.emailLabel);
    expect(markup).toContain(jaProfileCatalog.editor.contacts.phoneLabel);
  });

  it("omits the entire phone row without a placeholder or prompt for null (D-009)", () => {
    const markup = renderEditor(profile, contacts);
    expect(rowsOf(markup)).toEqual(["email"]);
    expect(markup).toContain(CHIP);
  });

  it("leaves settings access in the shell avatar menu without a link in the block (D-076)", () => {
    const markup = renderEditor(profile, contacts);
    expect(markup).not.toContain('data-testid="basics-contacts-settings"');
    const { block } = blockOf(markup);
    expect(block).not.toContain("settings=account");
    expect(block).not.toMatch(/<a\b/);
    // Nor in words alone. Goes in the pull request that supersedes D-076.
    expect(
      texts(parseFragment(`<div ${block}`)),
      "the way to settings inside the contact block is retired (D-076)",
    ).toEqual(["メールアドレス", "hanako@example.com", "検証済み"]);
  });

  it("places the block before the name without form controls", () => {
    const markup = renderEditor(profile, { email: "hanako@example.com", phone: "+81 9012345678" });
    const { start, block } = blockOf(markup);
    expect(block).not.toMatch(/<(input|select|textarea|button)\b/);
    const statusChip = markup.indexOf('data-testid="section-basics-status"');
    const name = markup.indexOf('data-testid="basics-name"');
    const label = markup.indexOf('data-testid="basics-label"');
    expect(statusChip).toBeGreaterThanOrEqual(0);
    expect(statusChip).toBeLessThan(start);
    expect(start).toBeLessThan(name);
    expect(name).toBeLessThan(label);
  });

  it("preserves the tab order from name to headline without focus stops in the block", () => {
    const markup = renderEditor(profile, { email: "hanako@example.com", phone: "+81 9012345678" });
    const { block } = blockOf(markup);
    expect(block).not.toMatch(/<(input|select|textarea|button|a)\b/);
    expect(block).not.toContain("tabindex");
    const nameInput = markup.indexOf("<input", markup.indexOf('data-testid="basics-contacts"'));
    expect(markup.slice(nameInput, markup.indexOf(">", nameInput))).toContain(
      'data-testid="basics-name"',
    );
    expect(nameInput).toBeLessThan(markup.indexOf('data-testid="basics-label"'));
  });

  it("omits the block when both values are null", () => {
    const markup = renderEditor(profile, { email: null, phone: null });
    expect(markup).not.toContain('data-testid="basics-contacts"');
  });
});

describe("BasicsCard — summary draft prefill", () => {
  function renderWithDraft(summaryDraft: { value: string; sourceIds: string[] } | null): string {
    const Stub = createRoutesStub([
      {
        path: "/profile",
        Component: () => (
          <ProfileEditor
            profile={profile}
            version={1}
            contacts={contacts}
            summaryDraft={summaryDraft}
          />
        ),
      },
    ]);
    return renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={["/profile"]} />
      </I18nextProvider>,
    );
  }

  it("prefills the introduction with the draft on Edit and apply", () => {
    const markup = renderWithDraft({
      value: "I have five years of experience in payments.",
      sourceIds: ["00000000-0000-4000-8000-000000000001"],
    });
    const textarea = markup.slice(markup.indexOf('data-testid="basics-summary"'));
    expect(textarea.slice(0, textarea.indexOf("</textarea>"))).toContain(
      "I have five years of experience in payments.",
    );
  });

  it("preserves the current empty summary without a draft", () => {
    const markup = renderWithDraft(null);
    const textarea = markup.slice(markup.indexOf('data-testid="basics-summary"'));
    expect(textarea.slice(0, textarea.indexOf("</textarea>"))).not.toContain("payments");
  });

  // Prefill must coexist with the remaining count, overflow guard and
  // polish pill on the same card. Neither can bypass the other.
  it("includes prefilled draft text in the remaining count", () => {
    const value = "I have five years of experience in payments.";
    const markup = renderWithDraft({ value, sourceIds: ["00000000-0000-4000-8000-000000000001"] });
    expect(markup).toContain('data-testid="basics-summary-remaining"');
    expect(markup).toContain(String(BASICS_SUMMARY_MAX_LENGTH - value.length));
    // Within the limit, no warning appears and saving remains available.
    expect(markup).not.toContain('data-testid="basics-summary-over"');
    expect(markup).not.toMatch(/data-testid="basics-save"[^>]*disabled/);
    // The polish pill remains visible after prefill.
    expect(markup).toContain('data-testid="basics-summary-beautify"');
  });

  it("shows overflow and blocks saving for an oversized prefilled draft", () => {
    const markup = renderWithDraft({
      value: "€".repeat(BASICS_SUMMARY_MAX_LENGTH + 5),
      sourceIds: ["00000000-0000-4000-8000-000000000001"],
    });
    expect(markup).toContain('data-testid="basics-summary-over"');
    expect(markup).not.toContain('data-testid="basics-summary-remaining"');
    expect(markup).toMatch(
      /data-testid="basics-save"[^>]*disabled|disabled[^>]*data-testid="basics-save"/,
    );
  });
});

describe("single free-text name field", () => {
  it("prefills the saved name without migration copy or separate family and given name fields", () => {
    const markup = renderEditor();
    expect(markup).toMatch(
      /data-testid="basics-name"[^>]*value="Hana Smith"|value="Hana Smith"[^>]*data-testid="basics-name"/,
    );
    expect(markup).not.toContain("basics-name-current");
    expect(markup).not.toContain("basics-family-name");
    expect(markup).not.toContain("basics-given-name");
    expect(markup).not.toContain("現在の氏名");
  });

  it("shows the same field empty for a missing name", () => {
    const markup = renderEditor({ schemaVersion: CANDIDATE_PROFILE_VERSION, basics: {} });
    expect(markup).not.toContain("basics-name-current");
    expect(markup).toMatch(
      /data-testid="basics-name"[^>]*value=""|value=""[^>]*data-testid="basics-name"/,
    );
  });
});
