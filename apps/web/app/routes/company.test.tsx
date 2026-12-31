import { readFileSync } from "node:fs";
import type { CompanyFact, CompanyImportReview, CompanyLink } from "@matchwire/schema";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import type { CompanyImportTrayView } from "../company-import.server";
import { ENTRY_CLASSES } from "../components/entry-list-parts";
import { CHIP_SEAT_CLASS } from "../components/ui/chip-remove-focus";
import { DRAFT_CARD_CLASSES } from "../components/import-draft-parts";
import { LINK_ROW_CLASSES } from "../components/link-row-parts";
import { SUPPORTED_LOCALES, type SupportedLocale } from "../i18n/config";
import { tagsBesideTitle } from "../testing/markup-tree";
import { jaTestInstance, localeTestInstance } from "../i18n/test-instance";
import type { Route } from "./+types/company";
import CompanyPage, { IntroForm, introSectionLabels, restoreFactFields } from "./company";

/**
 * The company page renders name, introduction, facts, and links in order with
 * honest empty states and manual entry. Only admins may rename; a link row wears
 * the candidate profile's face (a same-origin favicon or a monogram, the name
 * derived from the URL, the host). The import rail precedes the document and
 * supports per-field review without overwriting confirmed facts.
 */

const t = jaTestInstance().t;

const emptyTray: CompanyImportTrayView = {
  sources: [],
  review: null,
  hasPending: false,
  storageConfigured: false,
};

const baseData = {
  metaTitle: "Company — matchwire",
  orgName: "Aoba Instruments Ltd.",
  isAdmin: false,
  firstRun: false,
  profileExists: true,
  version: 1,
  intro: null as string | null,
  facts: [] as CompanyFact[],
  links: [] as CompanyLink[],
  knownNames: [] as Array<{ id: string; name: string }>,
  importTray: emptyTray,
  defaultsRowCount: 0,
};

function renderCompany(
  loaderData: Record<string, unknown>,
  path = "/company",
  locale: SupportedLocale = "ja",
): string {
  const Stub = createRoutesStub([
    {
      path: "/company",
      Component: () => <CompanyPage {...({ loaderData } as unknown as Route.ComponentProps)} />,
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={localeTestInstance(locale)}>
      <Stub initialEntries={[path]} />
    </I18nextProvider>,
  );
}

describe("four sections on /company", () => {
  it("orders company name, introduction, facts and links", () => {
    const markup = renderCompany(baseData);
    const positions = [
      markup.indexOf('data-testid="company-name-section"'),
      markup.indexOf('data-testid="company-intro-section"'),
      markup.indexOf('data-testid="company-facts-section"'),
      markup.indexOf('data-testid="company-links-section"'),
    ];
    for (const position of positions) expect(position).toBeGreaterThan(-1);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    for (const heading of ["会社名", "会社の紹介", "会社の事実", "リンク"]) {
      expect(markup).toContain(heading);
    }
    expect(markup).toContain("会社の情報");
  });

  it("renders only the page heading without a supporting paragraph", () => {
    for (const data of [baseData, { ...baseData, isAdmin: true, firstRun: true }]) {
      const markup = renderCompany(data);
      const header = markup.slice(markup.indexOf("<header"), markup.indexOf("</header>"));
      expect(visibleTexts(header)).toEqual(["会社の情報"]);
      expect(header).not.toContain("<p");
      expect(markup).not.toContain("求人をまたいで変わらない");
      // Nor beside it. Goes in the pull request that supersedes D-176.
      expect(
        tagsBesideTitle(markup),
        "the sentence under the title of the company page is retired (D-176)",
      ).toEqual(["header", "div"]);
    }
  });

  it("omits explanatory text after the introduction heading", () => {
    const markup = renderCompany(baseData);
    const section = sliceBetween(markup, "company-intro-section", "company-facts-section");
    expect(section).not.toContain("We build tools for hiring teams.");
    expect(visibleTexts(section)).toEqual(["会社の紹介", "まだ空", "手で書く"]);
    const afterHead = section.slice(section.indexOf('data-testid="company-intro-status"'));
    expect(afterHead.slice(afterHead.indexOf("</div>") + "</div>".length)).not.toMatch(/^<p/);
    const written = sliceBetween(
      renderCompany({ ...baseData, intro: "An instrumentation company." }),
      "company-intro-section",
      "company-facts-section",
    );
    expect(visibleTexts(written)).toEqual([
      "会社の紹介",
      "反映済み",
      "An instrumentation company.",
      "編集",
    ]);
  });

  it("shows only heading, label and add row without aliases and omits explanatory text even with aliases", () => {
    const zero = sliceBetween(
      renderCompany(baseData),
      "company-known-names-section",
      "company-defaults-section",
    );
    expect(visibleTexts(zero)).toEqual(["呼ばれている名前", "まだ空", "名前を足す"]);
    const one = sliceBetween(
      renderCompany({ ...baseData, knownNames: [{ id: "kn-1", name: "Aoba Instruments" }] }),
      "company-known-names-section",
      "company-defaults-section",
    );
    expect(visibleTexts(one)).toEqual([
      "呼ばれている名前",
      "反映済み",
      "Aoba Instruments",
      "削除",
      "名前を足す",
    ]);
    expect(one).not.toContain("ブランド名・通称");
  });

  it("places company statements after links with only heading, count and link at any count", () => {
    for (const [count, line] of [
      [0, "まだ既定がありません。"],
      [3, "全社の既定3行を各求人のブリーフが継承しています。"],
    ] as const) {
      const markup = renderCompany({ ...baseData, defaultsRowCount: count });
      expect(markup.indexOf('data-testid="company-defaults-section"')).toBeGreaterThan(
        markup.indexOf('data-testid="company-links-section"'),
      );
      const card = markup.slice(
        markup.indexOf('data-testid="company-defaults-section"'),
        markup.indexOf("</main>"),
      );
      expect(visibleTexts(card)).toEqual(["会社として伝えること", line, "会社の既定を編集"]);
      expect(tagOfTestId(card, "company-defaults-link")).toContain('href="/company/tell"');
      // A link alone on its line wears the coarse hit box (D-212).
      expect(tagOfTestId(card, "company-defaults-link")).toMatch(
        /class="[^"]*\bcoarse-hit-target\b/,
      );
    }
  });
});

/** The markup from one testid up to the opening tag that carries the next one. */
function sliceBetween(markup: string, fromTestId: string, toTestId: string): string {
  const from = markup.indexOf(`data-testid="${fromTestId}"`);
  const to = markup.indexOf(`data-testid="${toTestId}"`);
  expect(from).toBeGreaterThan(-1);
  expect(to).toBeGreaterThan(from);
  return markup.slice(from, markup.lastIndexOf("<", to));
}

/** Every non-empty text node of a markup slice, in document order. */
function visibleTexts(slice: string): string[] {
  return slice
    .slice(slice.indexOf(">") + 1)
    .replace(/<svg[\s\S]*?<\/svg>/g, "")
    .split(/<[^>]*>/)
    .map((text) => text.trim())
    .filter((text) => text !== "");
}

const tagOfTestId = (markup: string, testId: string): string =>
  markup.match(new RegExp(`<[^<>]*data-testid="${testId}"[^<>]*>`))?.[0] ?? "";

/** The visible label of a button (or any element) by testid. */
const textOf = (markup: string, testId: string): string | null =>
  markup.match(new RegExp(`data-testid="${testId}"[^>]*>([^<]*)<`))?.[1] ?? null;

describe("complete empty state", () => {
  const emptyHouse = { ...baseData, profileExists: false };

  it("uses empty badges and add actions without empty paragraphs for introductions and facts (D-159)", () => {
    const markup = renderCompany(emptyHouse);
    expect(markup).not.toContain('data-testid="company-intro-empty"');
    expect(markup).not.toContain('data-testid="company-facts-empty"');
    expect(markup).not.toContain("まだ空です。");
    // Nor in other words. Goes in the pull request that supersedes D-159.
    expect(
      visibleTexts(sliceBetween(markup, "company-facts-section", "company-links-section")),
      "the sentence of a company with no facts is retired (D-159)",
    ).toEqual(["会社の事実", "まだ空", "事実を追加"]);
    // The add button says the same thing at zero as at one or more.
    expect(textOf(markup, "company-fact-add")).toBe("事実を追加");
    // The only manual-entry phrase left is the introduction's button.
    expect(markup.match(/手で書く/g)?.length).toBe(1);
    expect(textOf(markup, "company-intro-edit")).toBe("手で書く");
    // The links section says only what can be added; the known names say nothing (D-161).
    expect(markup).toContain('data-testid="company-links-empty"');
    expect(textOf(markup, "company-links-empty")).toBe(
      "会社サイト・採用ページ・ブログなどのURLを足せます。",
    );
    expect(markup).not.toContain("まだありません");
    expect(markup).not.toContain('data-testid="company-known-names-empty"');
    expect(markup).toContain('data-testid="company-link-add"');
    expect(markup).toContain('data-testid="company-known-name-add"');
  });
});

describe("one place to edit company name", () => {
  it("links configured companies to /org without an edit form", () => {
    const markup = renderCompany({ ...baseData, isAdmin: true });
    expect(markup).toContain('data-testid="company-name"');
    expect(markup).toContain("Aoba Instruments Ltd.");
    expect(markup).toContain("変更は組織のページで");
    expect(markup).toContain('href="/org/profile"');
    expect(markup).not.toContain('data-testid="company-name-input"');
  });

  it("keeps the muted underlined organization link and adds an inline-flex coarse target (D-212)", () => {
    const markup = renderCompany({ ...baseData, isAdmin: true });
    const anchor = /<a[^>]*href="\/org\/profile"[^>]*>/.exec(markup)?.[0] ?? "";
    expect(anchor).toMatch(/class="[^"]*\bunderline\b/);
    expect(anchor).toMatch(/class="[^"]*\btext-fg-muted\b/);
    expect(anchor).toMatch(/class="[^"]*\bcoarse-hit-target\b/);
    expect(anchor).toMatch(/class="[^"]*\binline-flex\b/);
    expect(anchor).not.toMatch(/class="[^"]*\binline-link\b/);
  });

  it("prepopulates the inline admin rename form with the current organization name during setup", () => {
    const markup = renderCompany({ ...baseData, profileExists: false, isAdmin: true });
    expect(markup).toContain('data-testid="company-name-input"');
    expect(markup).toContain('value="Aoba Instruments Ltd."');
    expect(markup).toContain('value="rename"');
  });

  it("shows the standard name and organization link to non-admins during setup", () => {
    const markup = renderCompany({ ...baseData, profileExists: false, isAdmin: false });
    expect(markup).not.toContain('data-testid="company-name-input"');
    expect(markup).toContain("変更は組織のページで");
  });
});

describe("introduction, facts and links", () => {
  it("renders introductions with shared Markdown headings and an edit action", () => {
    const markup = renderCompany({
      ...baseData,
      intro: "### About us\nOur small team simplifies order processing.",
    });
    expect(markup).toContain('data-testid="company-intro-body"');
    expect(markup).toContain("About us</h3>");
    expect(markup).not.toContain("### About us");
    expect(markup).toContain("編集");
  });

  it("shows each fact in a candidate-style card with outlined edit and delete controls below (D-159)", () => {
    const markup = renderCompany({
      ...baseData,
      facts: [
        { label: "Founded", value: "2013" },
        { label: "Headcount", value: "About 60 people" },
      ],
    });
    // The candidate's box, and the seat's one class: a row draws no ring (D-425).
    const boxMarker = `class="${ENTRY_CLASSES} ${CHIP_SEAT_CLASS}" data-testid="company-fact-row"`;
    expect(markup.match(/class="([^"]*)" data-testid="company-fact-row"/g)).toHaveLength(2);
    expect(markup.split(boxMarker)).toHaveLength(3);
    expect(markup).not.toContain("company-fact-source-line");
    expect(markup).not.toContain("出典:");

    const facts = markup.slice(
      markup.indexOf('data-testid="company-facts-section"'),
      markup.indexOf('data-testid="company-links-section"'),
    );
    // Inside each box: the label/value row, then Edit, then Delete — both outline.
    const boxes = facts.split(boxMarker).slice(1);
    expect(boxes).toHaveLength(2);
    for (const [index, one] of boxes.entries()) {
      const label = one.indexOf(index === 0 ? "Founded" : "Headcount");
      const edit = one.indexOf('data-testid="company-fact-edit"');
      const remove = one.indexOf('data-testid="company-fact-delete"');
      expect(label).toBeGreaterThan(-1);
      expect(edit).toBeGreaterThan(label);
      expect(remove).toBeGreaterThan(edit);
      for (const testId of ["company-fact-edit", "company-fact-delete"]) {
        const face = one.match(new RegExp(`class="([^"]*)"[^>]*data-testid="${testId}"`))?.[1];
        expect(face?.split(" ")).toEqual(expect.arrayContaining(["border-border", "bg-surface"]));
      }
    }
    expect(facts).not.toContain("border-transparent");
    expect(textOf(markup, "company-fact-add")).toBe("事実を追加");
  });

  it("keeps the add label and draft styling with one fact or drafts only (D-159)", () => {
    const one = renderCompany({ ...baseData, facts: [{ label: "Founded", value: "2013" }] });
    expect(textOf(one, "company-fact-add")).toBe("事実を追加");

    const draftOnly = renderCompany({
      ...baseData,
      importTray: {
        ...emptyTray,
        review: {
          news: [
            {
              kind: "fact",
              entryKey: "fact:Office",
              label: "Office",
              value: "Tokyo",
              sourceId: "11111111-1111-4111-8111-111111111111",
              sourceLabel: "Company site",
            },
          ],
          conflicts: [],
          duplicates: [],
          summary: { drafts: 1, conflicts: 0 },
        },
      },
    });
    expect(textOf(draftOnly, "company-fact-add")).toBe("事実を追加");
    expect(draftOnly).not.toContain('data-testid="company-fact-row"');
    // The only Write manually left is the empty introduction's button.
    expect(draftOnly.match(/手で書く/g)?.length).toBe(1);
    const draftFace = draftOnly.match(/class="([^"]*)" data-testid="company-fact-draft"/)?.[1];
    expect(draftFace).toBe(`mt-3 ${DRAFT_CARD_CLASSES}`);
  });
});

/** The class attribute of the element carrying a testid (class precedes data-testid in the markup). */
const classOf = (markup: string, testId: string): string | undefined =>
  markup.match(new RegExp(`class="([^"]*)"[^>]*data-testid="${testId}"`))?.[1];

/** The whole opening tag of the element carrying a testid, attribute order aside. */
const tagOf = (markup: string, testId: string): string =>
  markup.match(new RegExp(`<[a-z]+[^>]*data-testid="${testId}"[^>]*>`))?.[0] ?? "";

/** outline sm: the default variant at size sm, never ghost, never solid. */
function expectOutlineSm(face: string | undefined): void {
  const tokens = face?.split(" ") ?? [];
  expect(tokens).toEqual(
    expect.arrayContaining(["border-border", "bg-surface", "px-3.5", "py-1.5", "text-meta"]),
  );
  expect(tokens).not.toContain("border-transparent");
  expect(tokens).not.toContain("bg-wire-solid");
}

/** solid sm: the filled verb at size sm. */
function expectSolidSm(face: string | undefined): void {
  const tokens = face?.split(" ") ?? [];
  expect(tokens).toEqual(
    expect.arrayContaining(["bg-wire-solid", "border-wire-solid", "px-3.5", "py-1.5", "text-meta"]),
  );
}

describe("links and aliases use candidate link rows", () => {
  it("AC1/AC2: shows a same-origin favicon and host without the saved name and a small outlined delete action", () => {
    const markup = renderCompany({
      ...baseData,
      links: [{ label: "Careers", url: "https://example.co.jp/careers" }],
    });
    expect(classOf(markup, "company-link-row")).toBe(LINK_ROW_CLASSES);
    expect(markup).toContain('src="/api/favicon?domain=example.co.jp"');
    expect(markup).toContain("example.co.jp");
    expect(markup).toContain('href="https://example.co.jp/careers"');
    expect(markup).not.toContain('src="https://');
    // The stored label is not in the section (the import rail's placeholder says the same word).
    const section = markup.slice(
      markup.indexOf('data-testid="company-links-section"'),
      markup.indexOf('data-testid="company-known-names-section"'),
    );
    expect(section).not.toContain("Careers");
    // The delete verb rides its own form at the right edge of the row.
    const row = section.slice(
      section.indexOf('data-testid="company-link-row"'),
      section.indexOf('data-testid="company-link-url"'),
    );
    expect(row).toMatch(/<form[^>]*class="ml-auto"[^>]*>/);
    expectOutlineSm(classOf(row, "company-link-delete"));
  });

  it("AC1/AC2: shows a monogram, network name and handle without a favicon", () => {
    const markup = renderCompany({
      ...baseData,
      links: [{ label: "GitHub", url: "https://github.com/aoba" }],
    });
    expect(markup).toContain(">GH</span>");
    expect(markup).toContain("GitHub");
    expect(markup).toContain("@aoba");
    expect(markup).not.toContain("/api/favicon");
  });

  it("AC3: shows only an accessible URL field and small solid add action without visible heading or name field", () => {
    const markup = renderCompany(baseData);
    expect(markup).not.toContain('data-testid="company-link-label"');
    expect(markup).not.toContain("名前（任意）");
    expect(markup).not.toContain("必須");
    const urlInput = tagOf(markup, "company-link-url");
    expect(urlInput).toMatch(/^<input /);
    expect(urlInput).toContain('name="url"');
    expect(urlInput).toContain('type="url"');
    expect(urlInput).toContain('aria-label="URL"');
    expect(classOf(markup, "company-link-url")).toContain("w-auto flex-1");
    expectSolidSm(classOf(markup, "company-link-add"));
    // The field and the verb sit in the candidate's one row.
    const form = markup.slice(
      markup.indexOf('name="intent" value="add-link"'),
      markup.indexOf('data-testid="company-link-add"'),
    );
    expect(form).toContain('<div class="flex flex-wrap items-center gap-2">');
  });

  it("AC5: shows the empty message only without links or drafts", () => {
    expect(
      renderCompany({ ...baseData, links: [{ label: "x", url: "https://example.com/" }] }),
    ).not.toContain('data-testid="company-links-empty"');
    const empty = renderCompany(baseData);
    expect(textOf(empty, "company-links-empty")).toBe(
      "会社サイト・採用ページ・ブログなどのURLを足せます。",
    );
    expect(classOf(empty, "company-links-empty")).toBe("m-0 mt-3 text-fg-muted text-sub");
  });

  it("AC6: matches alias rows and delete controls, adds via a labelled name field and omits empty text", () => {
    const markup = renderCompany({
      ...baseData,
      knownNames: [{ id: "kn-1", name: "Aoba Instruments" }],
    });
    expect(classOf(markup, "company-known-name-row")).toBe(LINK_ROW_CLASSES);
    expect(markup).toContain("Aoba Instruments");
    const row = markup.slice(
      markup.indexOf('data-testid="company-known-name-row"'),
      markup.indexOf('name="intent" value="add-known-name"'),
    );
    expect(row).toMatch(/<form[^>]*class="ml-auto"[^>]*>/);
    expectOutlineSm(classOf(row, "company-known-name-delete"));
    const nameInput = tagOf(markup, "company-known-name-input");
    expect(nameInput).toMatch(/^<input /);
    expect(nameInput).toContain('name="name"');
    expect(nameInput).toContain('aria-label="名前"');
    expectSolidSm(classOf(markup, "company-known-name-add"));
    expect(markup).not.toContain("必須");
    const zero = renderCompany(baseData);
    expect(zero).not.toContain('data-testid="company-known-names-empty"');
    expect(zero).not.toContain('data-testid="company-known-name-row"');
    expect(zero).toContain('data-testid="company-known-name-input"');
  });
});

describe("three suggestions and undo data", () => {
  it("limits introSectionLabels to company overview, values and working environment", () => {
    expect(introSectionLabels(t)).toEqual(["どんな会社か", "大切にしていること", "働く環境"]);
  });

  it("maps deleted fact, original index and current version to restore-fact without source keys", () => {
    expect(restoreFactFields({ label: "Founded", value: "2013" }, 1, 4)).toEqual({
      intent: "restore-fact",
      label: "Founded",
      value: "2013",
      index: "1",
      expectedVersion: "4",
    });
    const restored = restoreFactFields({ label: "Office", value: "Sendai" }, 0, 0);
    expect(restored).toEqual({
      intent: "restore-fact",
      label: "Office",
      value: "Sendai",
      index: "0",
      expectedVersion: "0",
    });
    expect(Object.keys(restored)).not.toContain("source");
  });
});

function expectMaterialsRailHeading(markup: string) {
  const toggleAt = markup.indexOf('data-testid="import-drawer-toggle"');
  const toggle = markup.slice(toggleAt, markup.indexOf("</button>", toggleAt));
  expect(toggle).toContain('<strong class="text-meta">資料</strong>');
  const trayAt = markup.indexOf('data-testid="import-tray"');
  const tray = markup.slice(markup.lastIndexOf("<section", trayAt), markup.indexOf(">", trayAt));
  expect(tray).toContain('aria-label="資料"');
  expect(markup).not.toContain("ファイル・URLから取り込む");
}

describe("import rail", () => {
  const review: CompanyImportReview = {
    news: [
      {
        kind: "intro",
        entryKey: "intro",
        text: "### About us\nWe build instrumentation SaaS.",
        sourceId: "11111111-1111-4111-8111-111111111111",
        sourceLabel: "Company site",
      },
      {
        kind: "fact",
        entryKey: "fact:Office",
        label: "Office",
        value: "Tokyo",
        sourceId: "11111111-1111-4111-8111-111111111111",
        sourceLabel: "Company site",
      },
      {
        kind: "link",
        entryKey: "link:https://example.com/blog",
        label: "Blog",
        url: "https://example.com/blog",
        sourceId: "11111111-1111-4111-8111-111111111111",
        sourceLabel: "Company site",
      },
    ],
    conflicts: [
      {
        entryKey: "fact:Headcount",
        index: 0,
        label: "Headcount",
        currentValue: "40 people",
        draftValue: "55 people",
        sourceId: "11111111-1111-4111-8111-111111111111",
        sourceLabel: "Company site",
      },
    ],
    duplicates: [],
    summary: { drafts: 3, conflicts: 1 },
  };
  const withDrafts = {
    ...baseData,
    facts: [{ label: "Headcount", value: "40 people" }] as CompanyFact[],
    importTray: { ...emptyTray, review },
  };

  it("keeps the rail before content below lg without a LAPRAS field", () => {
    const markup = renderCompany(baseData);
    const rail = markup.indexOf('data-testid="company-import-rail-slot"');
    const name = markup.indexOf('data-testid="company-name-section"');
    expect(rail).toBeGreaterThan(-1);
    expect(rail).toBeLessThan(name);
    expect(markup).toContain('data-testid="import-rail"');
    expect(markup).toContain('data-testid="import-drawer-toggle"');
    // The rail heading is the same word as the candidate materials shelf.
    expectMaterialsRailHeading(markup);
    expect(markup).not.toContain('data-testid="import-lapras-key"');
    // Without object storage the company face has no file seat: URL and paste are the intake.
    expect(markup).not.toContain('data-testid="import-dropzone"');
    expect(markup).not.toContain('data-testid="import-file"');
    expect(markup).toContain('data-testid="import-url-input"');
    expect(markup).toContain('data-testid="import-paste-input"');
    expect(markup).toContain('data-testid="import-submit"');
    expect(markup).toContain("URL・テキストをまとめて渡せます");
    expect(markup).not.toContain("ストレージ");
    expect(markup).not.toContain(".json");
  });

  it("shows fetch_failed reasons and retry when company imports allow it", () => {
    const failed: CompanyImportTrayView["sources"][number] = {
      id: "22222222-2222-4222-8222-222222222222",
      label: "https://example.com/about",
      status: "failed",
      stage: null,
      error: "fetch_failed",
      draftCount: 0,
      resolvedCount: 0,
    };
    const markup = renderCompany({ ...baseData, importTray: { ...emptyTray, sources: [failed] } });
    expect(markup).toContain('data-testid="import-row-error"');
    expect(markup).toContain(
      "ページを取得できませんでした。接続できないか、サイトがページを返していません。もう一度お試しください。",
    );
    expect(markup).toContain(`data-testid="import-row-retry-${failed.id}"`);
  });

  it("summarizes draft count and adds a review message only for conflicts", () => {
    const markup = renderCompany(withDrafts);
    expect(markup).toContain('data-testid="company-import-banner"');
    expect(markup).toContain(
      "読み込みが終わりました。下書き3件。いまの内容とぶつかる箇所1件を確かめてください。",
    );
  });

  it("shows introduction drafts only when empty and fact and link drafts with sources and three actions", () => {
    const markup = renderCompany(withDrafts);
    expect(markup).toContain('data-testid="company-intro-draft"');
    expect(markup).toContain('data-testid="company-fact-draft"');
    expect(markup).toContain('data-testid="company-link-draft"');
    expect(markup).toContain("出典: Company site");
    expect(markup).toContain('data-testid="import-apply-intro"');
    expect(markup).toContain('data-testid="import-edit-intro"');
    expect(markup).toContain('data-testid="import-dismiss-intro"');
    expect(markup).toContain("そのまま反映");
    expect(markup).toContain("編集して反映");
    expect(markup).toContain("入れない");
  });

  it("labels the bulk action with the section name for two fact drafts", () => {
    const markup = renderCompany({
      ...withDrafts,
      importTray: {
        ...emptyTray,
        review: {
          ...review,
          news: [
            ...review.news,
            {
              kind: "fact",
              entryKey: "fact:Capital",
              label: "Capital",
              value: "100 million yen",
              sourceId: "11111111-1111-4111-8111-111111111111",
              sourceLabel: "Company site",
            },
          ],
        },
      },
    });
    expect(markup).toContain('data-testid="company-fact-apply-all"');
    // The shared catalog key now interpolates {section}; a missing argument
    // would surface here as raw ICU or an unresolved placeholder.
    expect(markup).toContain("会社の事実の下書きをまとめて反映");
    expect(markup).not.toContain("{section}");
  });

  it("omits introduction drafts after confirmation", () => {
    const markup = renderCompany({
      ...withDrafts,
      intro: "Confirmed introduction",
      importTray: { ...emptyTray, review: { ...review, news: review.news.slice(1) } },
    });
    expect(markup).not.toContain('data-testid="company-intro-draft"');
    expect(markup).toContain('data-testid="company-intro-body"');
  });

  it("defaults conflicts on confirmed facts to current values with per-item radio groups and confirmation", () => {
    const markup = renderCompany(withDrafts);
    expect(markup).toContain('data-testid="company-fact-conflict"');
    expect(markup).toContain(
      "取り込んだ「Headcount」が、いまの内容と違います。どちらにしますか。あとから直せます。",
    );
    // Conflict resolution defaults to retaining the current value.
    const current = markup.indexOf('data-testid="conflict-fact:Headcount-current"');
    const draft = markup.indexOf('data-testid="conflict-fact:Headcount-draft"');
    expect(current).toBeGreaterThan(-1);
    expect(draft).toBeGreaterThan(-1);
    // Inspect only the matching input tag for its checked state.
    const checkedOf = (at: number) =>
      markup.slice(at, markup.indexOf("/>", at)).includes("checked");
    expect(checkedOf(current)).toBe(true);
    expect(checkedOf(draft)).toBe(false);
    expect(markup).toContain("いまの値:");
    expect(markup).toContain("取り込んだ値:");
    expect(markup).toContain("この内容で確定");
    // Content conflicts stay neutral rather than using the human-decision color.
    expect(markup.slice(markup.indexOf("company-fact-conflict"))).not.toContain("amber");
  });
});

/**
 * Introduction, facts, and links each receive one shared SectionStatusChip.
 * Draft status takes precedence over applied and empty states; the name section
 * deliberately has no status chip.
 */
describe("section status chips", () => {
  const chipLabel = (markup: string, testId: string): string | null =>
    markup.match(new RegExp(`data-testid="${testId}"[^>]*>([^<]*)<`))?.[1] ?? null;
  const conflictOnlyReview: CompanyImportReview = {
    news: [],
    conflicts: [
      {
        entryKey: "fact:Headcount",
        index: 0,
        label: "Headcount",
        currentValue: "40 people",
        draftValue: "55 people",
        sourceId: "11111111-1111-4111-8111-111111111111",
        sourceLabel: "Company site",
      },
    ],
    duplicates: [],
    summary: { drafts: 0, conflicts: 1 },
  };

  it("marks three empty sections but leaves the name section unlabelled", () => {
    const markup = renderCompany({ ...baseData, profileExists: false });
    expect(chipLabel(markup, "company-intro-status")).toBe("まだ空");
    expect(chipLabel(markup, "company-facts-status")).toBe("まだ空");
    expect(chipLabel(markup, "company-links-status")).toBe("まだ空");
    expect(markup).not.toContain('data-testid="company-name-status"');
    expect(markup.match(/data-testid="company-\w+-status"/g)).toHaveLength(3);
  });

  it("marks confirmed sections applied", () => {
    const markup = renderCompany({
      ...baseData,
      intro: "Our small team simplifies order processing.",
      facts: [{ label: "Founded", value: "2013" }],
      links: [{ label: "Careers", url: "https://example.co.jp/careers" }],
    });
    expect(chipLabel(markup, "company-intro-status")).toBe("反映済み");
    expect(chipLabel(markup, "company-facts-status")).toBe("反映済み");
    expect(chipLabel(markup, "company-links-status")).toBe("反映済み");
  });

  it("prioritizes draft status over confirmed content", () => {
    const review: CompanyImportReview = {
      news: [
        {
          kind: "intro",
          entryKey: "intro",
          text: "We build instrumentation SaaS.",
          sourceId: "11111111-1111-4111-8111-111111111111",
          sourceLabel: "Company site",
        },
        {
          kind: "fact",
          entryKey: "fact:Office",
          label: "Office",
          value: "Tokyo",
          sourceId: "11111111-1111-4111-8111-111111111111",
          sourceLabel: "Company site",
        },
        {
          kind: "link",
          entryKey: "link:https://example.com/blog",
          label: "Blog",
          url: "https://example.com/blog",
          sourceId: "11111111-1111-4111-8111-111111111111",
          sourceLabel: "Company site",
        },
      ],
      conflicts: [],
      duplicates: [],
      summary: { drafts: 3, conflicts: 0 },
    };
    const markup = renderCompany({
      ...baseData,
      links: [{ label: "Careers", url: "https://example.co.jp/careers" }],
      importTray: { ...emptyTray, review },
    });
    expect(chipLabel(markup, "company-intro-status")).toBe("下書きあり");
    expect(chipLabel(markup, "company-facts-status")).toBe("下書きあり");
    // Draft status takes precedence even when confirmed links already exist.
    expect(chipLabel(markup, "company-links-status")).toBe("下書きあり");
  });

  it("limits draft status from item conflicts to facts", () => {
    const markup = renderCompany({
      ...baseData,
      facts: [{ label: "Headcount", value: "40 people" }],
      importTray: { ...emptyTray, review: conflictOnlyReview },
    });
    expect(chipLabel(markup, "company-facts-status")).toBe("下書きあり");
    expect(chipLabel(markup, "company-intro-status")).toBe("まだ空");
    expect(chipLabel(markup, "company-links-status")).toBe("まだ空");
  });
});

describe("minimal first-run footer for new admins", () => {
  const firstFooter = (locale: SupportedLocale): string => {
    const markup = renderCompany(
      { ...baseData, isAdmin: true, firstRun: true },
      "/company",
      locale,
    );
    const from = markup.indexOf('data-testid="company-first-footer"');
    expect(from).toBeGreaterThan(-1);
    return markup.slice(from);
  };

  it("shows a sticky first-run footer with editing guidance and a next link to /org/ready", () => {
    const footer = firstFooter("ja");
    expect(visibleTexts(footer)).toEqual(["後からいつでも編集できます。", "次へ"]);
    // The note wears the candidate footer's colour for the same sentence.
    expect(footer).toContain(
      '<span class="text-fg-muted text-sub">後からいつでも編集できます。</span>',
    );
    const next = tagOfTestId(footer, "company-first-next");
    expect(next).toContain('href="/org/ready"');
    // The shared Button's solid face on its own coarse hit box, at the
    // band's right end (D-273).
    expect(next.startsWith("<a ")).toBe(true);
    const nextClasses = /class="([^"]*)"/.exec(next)?.[1]?.split(/\s+/) ?? [];
    for (const token of ["coarse-hit-height", "bg-wire-solid", "text-wire-on-solid", "ml-auto"]) {
      expect(nextClasses).toContain(token);
    }
    expect(footer).not.toContain("次へ: 準備");
    expect(footer).not.toContain("公開チェック");
  });

  it("shares both candidate footer strings across all four locales", () => {
    for (const locale of SUPPORTED_LOCALES) {
      const onboarding = JSON.parse(
        readFileSync(new URL(`../locales/${locale}/onboarding.json`, import.meta.url), "utf8"),
      ) as { profileFooter: { materialPresent: string; next: string } };
      expect(visibleTexts(firstFooter(locale))).toEqual([
        onboarding.profileFooter.materialPresent,
        onboarding.profileFooter.next,
      ]);
    }
  });

  it("omits the footer after onboarding regardless of query parameters", () => {
    expect(renderCompany(baseData)).not.toContain('data-testid="company-first-footer"');
    expect(renderCompany(baseData, "/company?ctx=first")).not.toContain(
      'data-testid="company-first-footer"',
    );
  });
});

describe("first-run destination forwarding", () => {
  const DESTINATION = "/jobs/0b5c0a52-6f0e-4a55-9f4e-0d2f6f3c9a11?tab=pipeline";
  const ENCODED = encodeURIComponent(DESTINATION);

  function renderUnderShell(
    loaderData: Record<string, unknown>,
    onboardingReturnTo: string | null,
  ): string {
    const shell = { shell: { onboarded: false }, onboardingReturnTo };
    const Stub = createRoutesStub([
      {
        id: "layouts/staff-shell",
        path: "/",
        loader: () => shell,
        children: [
          {
            path: "company",
            Component: () => (
              <CompanyPage {...({ loaderData } as unknown as Route.ComponentProps)} />
            ),
          },
        ],
      },
    ]);
    return renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub
          initialEntries={[
            onboardingReturnTo === null ? "/company" : `/company?returnTo=${ENCODED}`,
          ]}
          hydrationData={{ loaderData: { "layouts/staff-shell": shell } }}
        />
      </I18nextProvider>,
    );
  }
  const firstRun = { ...baseData, isAdmin: true, firstRun: true };

  it("preserves the destination on both next and default links", () => {
    const markup = renderUnderShell(firstRun, DESTINATION);
    expect(tagOfTestId(markup, "company-first-next")).toContain(
      `href="/org/ready?returnTo=${ENCODED}"`,
    );
    expect(tagOfTestId(markup, "company-defaults-link")).toContain(
      `href="/company/tell?returnTo=${ENCODED}"`,
    );
  });

  it("uses plain links without a destination or after first run", () => {
    const bare = renderUnderShell(firstRun, null);
    expect(tagOfTestId(bare, "company-first-next")).toContain('href="/org/ready"');
    expect(tagOfTestId(bare, "company-defaults-link")).toContain('href="/company/tell"');
    // The page's own first-run flag gates the hand-on too: an onboarded admin
    // carries nothing even if a shell answer were present.
    const onboarded = renderUnderShell({ ...baseData, isAdmin: true }, DESTINATION);
    expect(onboarded).not.toContain('data-testid="company-first-next"');
    expect(tagOfTestId(onboarded, "company-defaults-link")).toContain('href="/company/tell"');
  });
});

/**
 * The introduction form carries one beautify pill at the right end of the
 * editor's tab row and no instructed rewrite; MdEditor remains the save vehicle.
 */
describe("company introduction rewriting", () => {
  function introMarkup(initial: string): string {
    const Stub = createRoutesStub([
      {
        path: "/company",
        Component: () => <IntroForm initial={initial} version={1} onClose={() => {}} />,
      },
    ]);
    return renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={["/company"]} />
      </I18nextProvider>,
    );
  }
  const markup = introMarkup("About our company");
  const BEAUTIFY = 'data-testid="company-intro-rewrite-beautify"';

  it("places one rewrite action after preview and before the body field", () => {
    expect(markup.split(BEAUTIFY)).toHaveLength(2);
    const previewTab = markup.indexOf("プレビュー</button>");
    const beautify = markup.indexOf(BEAUTIFY);
    const textarea = markup.indexOf('data-testid="md-editor-textarea"');
    expect(previewTab).toBeGreaterThan(-1);
    expect(beautify).toBeGreaterThan(previewTab);
    expect(beautify).toBeLessThan(textarea);
    expect(markup).toContain('data-rewrite-field="company.intro"');
    expect(markup).toContain('aria-label="matchwireに文章を整えてもらう"');
    // Nothing of the form sits above the editor: its hidden fields are followed by it.
    expect(markup).toContain(
      '<input type="hidden" name="intent" value="save-intro"/><input type="hidden" name="expectedVersion" value="1"/><input type="hidden" name="openedIntro" value="About our company"/><div class="flex flex-col gap-2">',
    );
  });

  it("omits instructions, regeneration and notes from the introduction", () => {
    for (const absent of [
      "company-intro-rewrite-instruction",
      "company-intro-rewrite-run",
      "company-intro-rewrite-empty-hint",
      "指示を添えて書き直させる",
      "指示がないと変わりません",
      "書き直させる",
    ]) {
      expect(markup).not.toContain(absent);
    }
  });

  it("enables rewriting only for nonblank text and submits the populated named field", () => {
    const disabledBeautify =
      /<button[^>]*" disabled=""[^>]*data-testid="company-intro-rewrite-beautify"/;
    expect(markup).not.toMatch(disabledBeautify);
    expect(introMarkup("")).toMatch(disabledBeautify);
    expect(introMarkup(" \n ")).toMatch(disabledBeautify);
    expect(markup).toMatch(/<textarea[^>]*name="intro"/);
    expect(markup).toContain("About our company");
  });
});
