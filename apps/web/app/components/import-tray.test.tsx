import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  computeImportReview,
  importFragmentSchema,
} from "@matchwire/schema";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance, localeTestInstance } from "../i18n/test-instance";
import type { ImportTraySourceView } from "../import-tray.server";
import { ImportRail } from "./import-rail";
import { ImportReviewPanel } from "./import-review";

/**
 * Covers tray status treatment, the compact drawer summary, and current-value
 * conflict defaults. Integration and browser suites own registration, review,
 * and polling interactions (ADR-0057).
 */

const profile: CandidateProfile = {
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Hana Smith" },
  work: [
    {
      name: "Acme Inc.",
      position: "Engineer",
      startDate: "2020-04-01",
      summary: "Manually entered achievement",
      provenance: "provided",
    },
  ],
};

function renderWithRouter(element: React.ReactElement): string {
  const Stub = createRoutesStub([{ path: "/profile", Component: () => element }]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/profile"]} />
    </I18nextProvider>,
  );
}

/** The same stub render pinned to an arbitrary locale. */
function renderWithLocale(
  locale: Parameters<typeof localeTestInstance>[0],
  element: React.ReactElement,
): string {
  const Stub = createRoutesStub([{ path: "/profile", Component: () => element }]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={localeTestInstance(locale)}>
      <Stub initialEntries={["/profile"]} />
    </I18nextProvider>,
  );
}

function source(overrides: Partial<ImportTraySourceView>): ImportTraySourceView {
  return {
    id: crypto.randomUUID(),
    kind: "url",
    label: "https://example.com",
    status: "queued",
    stage: null,
    error: null,
    draftCount: 0,
    resolvedCount: 0,
    sectionCounts: [],
    createdAt: "2026-08-01T09:00:00.000Z",
    thumbnailUrl: null,
    url: "https://example.com",
    hasFile: false,
    canShare: true,
    disclosure: { policy: "private", shares: [] },
    ...overrides,
  };
}

describe("ImportRail", () => {
  it("renders queued, loading, loaded with count, applied and failed with reason in the tray", () => {
    const markup = renderWithRouter(
      <ImportRail
        sources={[
          source({ label: "a.json", status: "queued" }),
          source({ label: "b.json", status: "processing" }),
          source({ label: "c.json", status: "drafted", draftCount: 3 }),
          source({ label: "d.json", status: "drafted", draftCount: 2, resolvedCount: 2 }),
          source({ label: "e", status: "failed", error: "fetch_failed" }),
        ]}
        hasPending={true}
        storageConfigured={true}
      />,
    );
    expect(markup).toContain("待機中");
    expect(markup).toContain("読み込み中");
    expect(markup).toContain("読み込み済み（3）");
    expect(markup).toContain("反映済み");
    expect(markup).toContain("失敗");
    expect(markup).toContain("ページを取得できませんでした"); // the closed-vocabulary reason, i18n'd at read time
    // Pending rows expose progress copy; the polling guard itself is runtime behavior.
    expect(markup).toContain("この画面を閉じても大丈夫です");
  });

  it("shows a spinner and aria-busy for processing but neither for queued rows", () => {
    const processing = renderWithRouter(
      <ImportRail
        sources={[source({ status: "processing" })]}
        hasPending={true}
        storageConfigured={true}
      />,
    );
    // §8 Inline progress uses a reduced-motion spinner class and aria-busy on the row.
    expect(processing).toContain('aria-busy="true"');
    expect(processing).toContain("animate-spin");
    expect(processing).toContain("motion-reduce:animate-none");

    const queued = renderWithRouter(
      <ImportRail
        sources={[source({ status: "queued" })]}
        hasPending={true}
        storageConfigured={true}
      />,
    );
    expect(queued).not.toContain('aria-busy="true"');
    expect(queued).not.toContain("animate-spin");
  });

  it("labels reading and extracting separately and falls back to loading without a stage", () => {
    const markup = renderWithRouter(
      <ImportRail
        sources={[
          source({ label: "a.pdf", status: "processing", stage: "reading" }),
          source({ label: "b.pdf", status: "processing", stage: "extracting" }),
          source({ label: "c.pdf", status: "processing", stage: null }),
        ]}
        hasPending={true}
        storageConfigured={true}
      />,
    );
    expect(markup).toContain("読み取り中");
    expect(markup).toContain("抽出中");
    expect(markup).toContain("読み込み中"); // stage-less fallback keeps the old label
  });

  it("includes the overall count such as one of three when multiple rows are pending", () => {
    const markup = renderWithRouter(
      <ImportRail
        sources={[
          source({ status: "drafted", draftCount: 2 }),
          source({ status: "processing", stage: "reading" }),
          source({ status: "queued" }),
        ]}
        hasPending={true}
        storageConfigured={true}
      />,
    );
    expect(markup).toContain("登録3件中1件読み込み済み");
  });

  it("renders the file-dropzone and URL lanes by default", () => {
    const markup = renderWithRouter(
      <ImportRail sources={[]} hasPending={false} storageConfigured={true} />,
    );
    // The two always-on lanes exist.
    expect(markup).toContain('data-testid="import-dropzone"');
    expect(markup).toContain('data-testid="import-url-input"');
  });

  it("shows loaded and queued chips in the drawer summary below 1000px", () => {
    const markup = renderWithRouter(
      <ImportRail
        sources={[source({ status: "drafted", draftCount: 1 }), source({ status: "queued" })]}
        hasPending={true}
        storageConfigured={true}
      />,
    );
    expect(markup).toContain('data-testid="import-drawer-toggle"');
    expect(markup).toContain("読み込み済み1件");
    expect(markup).toContain("待機中1件");
  });

  it("offers the document formats in the dropzone when storage is configured", () => {
    const markup = renderWithRouter(
      <ImportRail sources={[]} hasPending={false} storageConfigured={true} />,
    );
    expect(markup).toContain("application/pdf");
    expect(markup).toContain(".docx");
    expect(markup).toContain(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    expect(markup).toContain(".txt");
    expect(markup).toContain("text/plain");
    expect(markup).toContain(".md");
    expect(markup).toContain("text/markdown");
    // The hint copy names PDF as an accepted document.
    expect(markup).toContain(
      "JSON Resumeのresume.jsonや、職務経歴書・履歴書など（PDF・Word・テキスト）",
    );
    expect(markup).toContain("ファイル・URLをまとめて渡せます");
  });

  it("without storage the JSON Resume seat names JSON Resume alone and says nothing about the deployment", () => {
    const markup = renderWithRouter(
      <ImportRail sources={[]} hasPending={false} storageConfigured={false} />,
    );
    // Every document accept value is gone — extensions and MIME types alike
    // (the spec's “all document formatting is removed” criterion, one assertion per value).
    expect(markup).not.toContain("application/pdf");
    expect(markup).not.toContain(".pdf");
    expect(markup).not.toContain(".docx");
    expect(markup).not.toContain(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    expect(markup).not.toContain(".txt");
    expect(markup).not.toContain(".md");
    expect(markup).not.toContain("text/plain");
    expect(markup).not.toContain("text/markdown");
    const seat = seatOf(markup);
    expect(seat).toContain('accept=".json,application/json"');
    expect(seat).not.toContain("disabled");
    expect(textOf(seat)).toBe("ファイルを追加JSON Resume（resume.json）");
    for (const word of ["PDF", "Word", "ストレージ"]) expect(markup).not.toContain(word);
    // The seat still takes a file here, so the collapsed row keeps naming files.
    expect(markup).toContain("ファイル・URLをまとめて渡せます");
  });

  it("a face whose seat would take nothing draws no seat, and its collapsed row names what is left", () => {
    const markup = renderWithRouter(
      <ImportRail
        sources={[]}
        hasPending={false}
        storageConfigured={false}
        acceptJson={false}
        allowPaste
        dropzoneHint="Job postings and descriptions (PDF, Word or text)"
      />,
    );
    expect(markup).not.toContain('data-testid="import-dropzone"');
    expect(markup).not.toContain('data-testid="import-file"');
    expect(markup).not.toContain('type="file"');
    expect(markup).not.toContain("ファイルを追加");
    for (const word of ["PDF", "Word", "ストレージ"]) expect(markup).not.toContain(word);
    expect(markup).toContain('data-testid="import-url-input"');
    expect(markup).toContain('data-testid="import-paste-input"');
    expect(markup).toContain('data-testid="import-submit"');
    expect(markup).toContain("URL・テキストをまとめて渡せます");
    expect(markup).not.toContain("ファイル・URLをまとめて渡せます");
  });

  it("with storage the same face keeps its seat, its own hint and the line naming files", () => {
    const markup = renderWithRouter(
      <ImportRail
        sources={[]}
        hasPending={false}
        storageConfigured={true}
        acceptJson={false}
        allowPaste
        dropzoneHint="Job postings and descriptions (PDF, Word or text)"
      />,
    );
    const seat = seatOf(markup);
    expect(seat).toContain(".pdf");
    expect(seat).not.toContain(".json");
    expect(seat).not.toContain("disabled");
    expect(textOf(seat)).toBe("ファイルを追加Job postings and descriptions (PDF, Word or text)");
    expect(markup).toContain("ファイル・URLをまとめて渡せます");
    expect(markup).not.toContain("URL・テキストをまとめて渡せます");
  });

  it("the collapsed row wears the loaded chip on either face, never the empty line", () => {
    for (const storageConfigured of [true, false]) {
      const markup = renderWithRouter(
        <ImportRail
          sources={[source({ status: "drafted" })]}
          hasPending={false}
          storageConfigured={storageConfigured}
          acceptJson={false}
          allowPaste
        />,
      );
      expect(markup).toContain("読み込み済み1件");
      expect(markup).not.toContain("まとめて渡せます");
    }
  });
});

/** The file seat's markup — the dropzone label, whole. */
function seatOf(markup: string): string {
  const at = markup.indexOf('data-testid="import-dropzone"');
  const open = markup.lastIndexOf("<label", at);
  const end = markup.indexOf("</label>", at);
  if (at === -1 || open === -1 || end === -1) throw new Error("file seat missing");
  return markup.slice(open, end);
}

/** The text a markup slice shows, tags dropped. */
function textOf(markup: string): string {
  return markup.replace(/<[^>]*>/g, "");
}

describe("ImportReviewPanel", () => {
  it("omits hidden prose from new and conflicting cards in all three additional sections", () => {
    const extrasProfile: CandidateProfile = {
      ...profile,
      projects: [
        {
          name: "Existing project",
          description: "Current hidden description",
          url: "https://example.com/current",
          provenance: "provided",
        },
      ],
    };
    const extras = importFragmentSchema.parse({
      publications: [{ name: "New publication", summary: "New hidden summary" }],
      projects: [
        {
          name: "Existing project",
          description: "Imported hidden description",
          url: "https://example.com/draft",
        },
      ],
      volunteer: [{ organization: "New nonprofit", summary: "New hidden summary" }],
    });
    const extrasReview = computeImportReview(extrasProfile, [
      {
        sourceId: "00000000-0000-4000-8000-000000000020",
        label: "extras.json",
        fragment: extras,
      },
    ]);
    const markup = renderWithRouter(
      <ImportReviewPanel
        review={extrasReview}
        reviewCounts={{
          drafts: extrasReview.news.length,
          conflicts: extrasReview.conflicts.length,
        }}
        profile={extrasProfile}
        version={1}
      />,
    );
    expect(markup).toContain("New publication");
    expect(markup).toContain("New nonprofit");
    expect(markup).toContain("https://example.com/draft");
    for (const hidden of [
      "New hidden summary",
      "Current hidden description",
      "Imported hidden description",
    ]) {
      expect(markup).not.toContain(hidden);
    }
  });

  const fragment = importFragmentSchema.parse({
    work: [
      // Same entity (name + month), differing position → one conflict field.
      { name: "Acme Inc.", position: "Senior Engineer", startDate: "2020-04" },
      { name: "Gamma LLC", position: "Staff", startDate: "2024-01" },
    ],
  });
  const review = computeImportReview(profile, [
    { sourceId: "00000000-0000-4000-8000-000000000001", label: "resume.json", fragment },
  ]);

  function renderPanel(): string {
    return renderWithRouter(
      <ImportReviewPanel
        review={review}
        reviewCounts={{ drafts: 2, conflicts: 1 }}
        profile={profile}
        version={3}
      />,
    );
  }

  it("shows the one-review banner with draft and conflict counts", () => {
    const markup = renderPanel();
    expect(markup).toContain("下書き2件");
    expect(markup).toContain("いまの内容とぶつかる箇所1件");
  });

  it("defaults conflict chips to the current value and attributes drafts to their sources", () => {
    const markup = renderPanel();
    // The current-side radio is the checked one in the initial markup.
    const fieldBlock = markup.slice(markup.indexOf("import-conflict-field-position"));
    const currentInput = fieldBlock.slice(0, fieldBlock.indexOf("いまの値"));
    expect(currentInput).toContain("checked");
    expect(markup).toContain("取り込んだ値");
    expect(markup).toContain("resume.json");
    // Neutral palette only — the conflict UI never borrows the amber decision color.
    expect(markup).not.toContain("amber");
  });

  it("offers three entry operations and groups sections in document order", () => {
    const markup = renderPanel();
    expect(markup).toContain("そのまま反映");
    expect(markup).toContain("編集して反映");
    expect(markup).toContain("入れない");
    expect(markup).toContain('data-testid="import-review-work"');
    expect(markup).toContain("下書きあり");
  });

  it("shows existing entry provenance alongside the current value", () => {
    const markup = renderPanel();
    // The position conflict's current side HAS a value → the source line shows.
    expect(markup).toContain('data-testid="conflict-'); // fieldset radios exist
    expect(markup).toContain("-current-source");
    expect(markup).toContain("出典: 手入力");
  });

  it("wraps unbroken filenames inside source descriptions and choice citations", () => {
    const markup = renderPanel();
    const classesOf = (pattern: RegExp) =>
      [...markup.matchAll(pattern)].map((match) => match[1]?.split(" ") ?? []);
    // DraftSourceLine names the source file.
    const sourceLines = classesOf(/<p class="([^"]*)">取り込み元: /g);
    expect(sourceLines.length).toBeGreaterThan(0);
    for (const classes of sourceLines) expect(classes).toContain("wrap-anywhere");
    // Source beside the current value.
    const currentSources = classesOf(/<span class="([^"]*)" data-testid="[^"]*-current-source"/g);
    expect(currentSources.length).toBeGreaterThan(0);
    for (const classes of currentSources) expect(classes).toContain("wrap-anywhere");
    // Source beside the imported value shows the file name itself.
    const draftSources = classesOf(/<span class="([^"]*)">resume\.json<\/span>/g);
    expect(draftSources.length).toBeGreaterThan(0);
    for (const classes of draftSources) expect(classes).toContain("wrap-anywhere");
  });

  it("places global controls after the banner and named controls after each heading for two sections with new items", () => {
    // Two sections × two news each: the page-top row appears once, right after
    // the banner, while each section's bulk row sits between its heading and
    // its cards and names the section it covers.
    const multiSection = importFragmentSchema.parse({
      work: [
        { name: "Delta Ltd.", position: "SRE", startDate: "2023-02" },
        { name: "Epsilon Inc", position: "PM", startDate: "2021-06" },
      ],
      skills: [{ name: "Go" }, { name: "Rust" }],
    });
    const markup = renderWithRouter(
      <ImportReviewPanel
        review={computeImportReview(profile, [
          {
            sourceId: "00000000-0000-4000-8000-000000000003",
            label: "bulk.json",
            fragment: multiSection,
          },
        ])}
        reviewCounts={{ drafts: 4, conflicts: 0 }}
        profile={profile}
        version={3}
      />,
    );
    const bannerAt = markup.indexOf('data-testid="import-review-banner"');
    const applyAllAt = markup.indexOf('data-testid="import-review-apply-all"');
    const dismissAllAt = markup.indexOf('data-testid="import-review-dismiss-all"');
    const firstSectionAt = markup.indexOf('data-testid="import-review-work"');
    expect(bannerAt).toBeGreaterThanOrEqual(0);
    expect(applyAllAt).toBeGreaterThan(bannerAt);
    expect(dismissAllAt).toBeGreaterThan(bannerAt);
    expect(firstSectionAt).toBeGreaterThan(applyAllAt);
    // The page-top labels declare whole-review scope; the old scopeless
    // wording is a substring of the new one, so assert by position — the
    // whole-review labels appear exactly once, before the first section.
    const wholeApplyAt = markup.indexOf("すべての下書きをまとめて反映");
    const wholeDismissAt = markup.indexOf("すべての下書きを入れない");
    expect(wholeApplyAt).toBeGreaterThan(bannerAt);
    expect(wholeApplyAt).toBeLessThan(firstSectionAt);
    expect(wholeDismissAt).toBeGreaterThan(bannerAt);
    expect(wholeDismissAt).toBeLessThan(firstSectionAt);
    expect(markup.lastIndexOf("すべての下書きをまとめて反映")).toBe(wholeApplyAt);
    expect(markup.lastIndexOf("すべての下書きを入れない")).toBe(wholeDismissAt);
    // Each section's bulk row sits between its h3 and its card list, and
    // carries the section name.
    const workHeadingAt = markup.indexOf("職歴", firstSectionAt);
    const workApplyAt = markup.indexOf('data-testid="import-section-apply-work"');
    const workDismissAt = markup.indexOf('data-testid="import-section-dismiss-work"');
    const workCardsAt = markup.indexOf('data-testid="import-draft-entry"');
    expect(workHeadingAt).toBeGreaterThan(firstSectionAt);
    expect(workApplyAt).toBeGreaterThan(workHeadingAt);
    expect(workDismissAt).toBeGreaterThan(workApplyAt);
    expect(workCardsAt).toBeGreaterThan(workDismissAt);
    expect(markup).toContain("職歴の下書きをまとめて反映");
    expect(markup).toContain("職歴の下書きを入れない");
    expect(markup).toContain("スキルの下書きをまとめて反映");
    expect(markup).toContain("スキルの下書きを入れない");
    // Both bulk labels come from the catalog; the row never borrows amber.
    expect(markup).not.toContain("amber");
  });

  it("offers only Dismiss all drafts when there are conflicts without new items", () => {
    // Only the conflicting twin: bulk apply targets news, so it hides; bulk
    // dismiss still offers a way out of the whole review.
    const conflictOnly = importFragmentSchema.parse({
      work: [{ name: "Acme Inc.", position: "Senior Engineer", startDate: "2020-04" }],
    });
    const markup = renderWithRouter(
      <ImportReviewPanel
        review={computeImportReview(profile, [
          {
            sourceId: "00000000-0000-4000-8000-000000000004",
            label: "conflict.json",
            fragment: conflictOnly,
          },
        ])}
        reviewCounts={{ drafts: 0, conflicts: 1 }}
        profile={profile}
        version={3}
      />,
    );
    expect(markup).not.toContain('data-testid="import-review-apply-all"');
    expect(markup).toContain('data-testid="import-review-dismiss-all"');
  });

  it("shows shared preset chips in the instruction field of work drafts with achievements", () => {
    const fragmentWithSummary = importFragmentSchema.parse({
      work: [
        {
          name: "Delta Ltd.",
          position: "SRE",
          startDate: "2023-02",
          summary: "Rebuilt monitoring infrastructure.",
        },
      ],
    });
    const markup = renderWithRouter(
      <ImportReviewPanel
        review={computeImportReview(profile, [
          {
            sourceId: "00000000-0000-4000-8000-000000000002",
            label: "cv.json",
            fragment: fragmentWithSummary,
          },
        ])}
        reviewCounts={{ drafts: 1, conflicts: 0 }}
        profile={profile}
        version={3}
      />,
    );
    for (const key of ["concise", "resultsFirst", "addNumbers"]) {
      // .+? (no character class — design:check misreads a bracket as an arbitrary value).
      expect(markup).toMatch(new RegExp(`data-testid="import-rewrite-.+?-preset-${key}"`));
    }
    expect(markup).toContain("簡潔に");
    expect(markup).toContain("成果を先頭に");
    expect(markup).toContain("数字を足したい");
    // Insert-type chips carry no selection state.
    expect(markup).not.toContain("aria-pressed");
  });
});

describe("ImportReviewPanel — summary draft card", () => {
  const summaryFragment = importFragmentSchema.parse({
    basics: { summary: "I have five years of experience in payments." },
  });
  const summaryReview = computeImportReview(profile, [
    {
      sourceId: "00000000-0000-4000-8000-000000000003",
      label: "cv.pdf",
      fragment: summaryFragment,
    },
  ]);

  it("renders the ONE basics card with the draft text, attribution, and the three operations", () => {
    const markup = renderWithRouter(
      <ImportReviewPanel
        review={summaryReview}
        reviewCounts={{ drafts: 1, conflicts: 0 }}
        profile={profile}
        version={3}
        onEditSummary={() => {}}
      />,
    );
    expect(markup).toContain('data-testid="import-review-basics"');
    expect(markup).toContain('data-testid="import-summary-draft"');
    expect(markup).toContain("自己紹介の下書き");
    expect(markup).toContain("I have five years of experience in payments.");
    expect(markup).toContain("取り込み元: cv.pdf");
    expect(markup).toContain('data-testid="import-apply-basics:summary"');
    expect(markup).toContain('data-testid="import-edit-basics:summary"');
    expect(markup).toContain('data-testid="import-dismiss-basics:summary"');
  });

  it("without onEditSummary the middle operation is omitted (apply/dismiss remain)", () => {
    const markup = renderWithRouter(
      <ImportReviewPanel
        review={summaryReview}
        reviewCounts={{ drafts: 1, conflicts: 0 }}
        profile={profile}
        version={3}
      />,
    );
    expect(markup).toContain('data-testid="import-apply-basics:summary"');
    expect(markup).not.toContain('data-testid="import-edit-basics:summary"');
  });

  it("a filled current summary renders no basics card (fill-the-blank only)", () => {
    const filled: CandidateProfile = {
      ...profile,
      basics: { ...profile.basics, summary: "Manual introduction" },
    };
    const markup = renderWithRouter(
      <ImportReviewPanel
        review={computeImportReview(filled, [
          {
            sourceId: "00000000-0000-4000-8000-000000000003",
            label: "cv.pdf",
            // Entry draft keeps the panel itself rendering.
            fragment: importFragmentSchema.parse({
              ...summaryFragment,
              skills: [{ name: "Go" }],
            }),
          },
        ])}
        reviewCounts={{ drafts: 1, conflicts: 0 }}
        profile={filled}
        version={3}
      />,
    );
    expect(markup).not.toContain('data-testid="import-review-basics"');
    expect(markup).toContain('data-testid="import-review-skills"');
  });
});

describe("ImportReviewPanel — headline (label) draft card", () => {
  const labelReview = (current: CandidateProfile, draftLabel: string) =>
    computeImportReview(current, [
      {
        sourceId: "00000000-0000-4000-8000-000000000004",
        label: "cv.pdf",
        fragment: importFragmentSchema.parse({ basics: { label: draftLabel } }),
      },
    ]);

  it("a differing drafted headline renders its row with title, value, attribution, and the three operations", () => {
    const markup = renderWithRouter(
      <ImportReviewPanel
        review={labelReview(profile, "Lead Payments Engineer")}
        reviewCounts={{ drafts: 1, conflicts: 0 }}
        profile={profile}
        version={3}
        onEditLabel={() => {}}
      />,
    );
    expect(markup).toContain('data-testid="import-review-basics"');
    expect(markup).toContain('data-testid="import-label-draft"');
    expect(markup).toContain("ヘッドラインの下書き");
    expect(markup).toContain("Lead Payments Engineer");
    expect(markup).toContain("取り込み元: cv.pdf");
    expect(markup).toContain('data-testid="import-apply-basics:label"');
    expect(markup).toContain('data-testid="import-edit-basics:label"');
    expect(markup).toContain('data-testid="import-dismiss-basics:label"');
  });

  it("without onEditLabel the middle operation is omitted (apply/dismiss remain)", () => {
    const markup = renderWithRouter(
      <ImportReviewPanel
        review={labelReview(profile, "Lead Payments Engineer")}
        reviewCounts={{ drafts: 1, conflicts: 0 }}
        profile={profile}
        version={3}
      />,
    );
    expect(markup).toContain('data-testid="import-apply-basics:label"');
    expect(markup).not.toContain('data-testid="import-edit-basics:label"');
  });

  it("a draft equal to the current headline renders no row (edge)", () => {
    const same: CandidateProfile = {
      ...profile,
      basics: { ...profile.basics, label: "Lead Payments Engineer" },
    };
    const review = computeImportReview(same, [
      {
        sourceId: "00000000-0000-4000-8000-000000000004",
        label: "cv.pdf",
        // Entry draft keeps the panel itself rendering.
        fragment: importFragmentSchema.parse({
          basics: { label: "Lead Payments Engineer" },
          skills: [{ name: "Go" }],
        }),
      },
    ]);
    const markup = renderWithRouter(
      <ImportReviewPanel
        review={review}
        reviewCounts={{ drafts: 1, conflicts: 0 }}
        profile={same}
        version={3}
      />,
    );
    expect(markup).not.toContain('data-testid="import-label-draft"');
    expect(markup).toContain('data-testid="import-review-skills"');
  });

  it("groups name, label and summary under basics and URL under the following links heading", () => {
    const nameless: CandidateProfile = {
      ...profile,
      basics: {},
    };
    const review = computeImportReview(nameless, [
      {
        sourceId: "00000000-0000-4000-8000-000000000004",
        label: "cv.pdf",
        fragment: importFragmentSchema.parse({
          basics: {
            name: "Hana Import",
            label: "Lead Payments Engineer",
            summary: "I have five years of experience in payments.",
            url: "https://hanako.example.com/",
          },
        }),
      },
    ]);
    const markup = renderWithRouter(
      <ImportReviewPanel
        review={review}
        reviewCounts={{ drafts: 4, conflicts: 0 }}
        profile={nameless}
        version={3}
      />,
    );
    expect(markup).toContain('data-testid="import-name-draft"');
    expect(markup).toContain('data-testid="import-label-draft"');
    expect(markup).toContain('data-testid="import-summary-draft"');
    expect(markup).toContain('data-testid="import-url-draft"');
    // ONE basics heading carries the three basics rows (name → label →
    // summary); the url row renders OUTSIDE it, under the links heading.
    expect(markup.split('data-testid="import-review-basics"')).toHaveLength(2);
    expect(markup.split('data-testid="import-review-links"')).toHaveLength(2);
    const linksSection = markup.indexOf('data-testid="import-review-links"');
    const positions = [
      markup.indexOf('data-testid="import-name-draft"'),
      markup.indexOf('data-testid="import-label-draft"'),
      markup.indexOf('data-testid="import-summary-draft"'),
      linksSection,
      markup.indexOf('data-testid="import-url-draft"'),
    ];
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(markup.indexOf('data-testid="import-summary-draft"')).toBeLessThan(linksSection);
  });
});

describe("ImportReviewPanel — name draft card", () => {
  /** Sign-up collects no name, so the reviewing profile arrives blank. */
  const nameless: CandidateProfile = {
    ...profile,
    basics: {},
  };
  const nameReview = (current: CandidateProfile) =>
    computeImportReview(current, [
      {
        sourceId: "00000000-0000-4000-8000-000000000005",
        label: "cv.pdf",
        fragment: importFragmentSchema.parse({ basics: { name: "Hana Import" } }),
      },
    ]);

  it("renders the name row with title, value, attribution, and the three operations", () => {
    const markup = renderWithRouter(
      <ImportReviewPanel
        review={nameReview(nameless)}
        reviewCounts={{ drafts: 1, conflicts: 0 }}
        profile={nameless}
        version={3}
        onEditName={() => {}}
      />,
    );
    expect(markup).toContain('data-testid="import-review-basics"');
    expect(markup).toContain('data-testid="import-name-draft"');
    expect(markup).toContain("氏名の下書き");
    expect(markup).toContain("Hana Import");
    expect(markup).toContain("取り込み元: cv.pdf");
    expect(markup).toContain('data-testid="import-apply-basics:name"');
    expect(markup).toContain('data-testid="import-edit-basics:name"');
    expect(markup).toContain('data-testid="import-dismiss-basics:name"');
  });

  it("without onEditName the middle operation is omitted (apply/dismiss remain)", () => {
    const markup = renderWithRouter(
      <ImportReviewPanel
        review={nameReview(nameless)}
        reviewCounts={{ drafts: 1, conflicts: 0 }}
        profile={nameless}
        version={3}
      />,
    );
    expect(markup).toContain('data-testid="import-apply-basics:name"');
    expect(markup).not.toContain('data-testid="import-edit-basics:name"');
  });

  it("a filled current name renders no name row (fill-the-blank only — identity is never overwritten)", () => {
    const review = computeImportReview(profile, [
      {
        sourceId: "00000000-0000-4000-8000-000000000005",
        label: "cv.pdf",
        // Entry draft keeps the panel itself rendering.
        fragment: importFragmentSchema.parse({
          basics: { name: "Hana Import" },
          skills: [{ name: "Go" }],
        }),
      },
    ]);
    const markup = renderWithRouter(
      <ImportReviewPanel
        review={review}
        reviewCounts={{ drafts: 1, conflicts: 0 }}
        profile={profile}
        version={3}
      />,
    );
    expect(markup).not.toContain('data-testid="import-name-draft"');
    expect(markup).toContain('data-testid="import-review-skills"');
  });
});

describe("ImportReviewPanel — basics in the bulk rows", () => {
  const nameless: CandidateProfile = { ...profile, basics: {} };
  const reviewOf = (current: CandidateProfile, raw: object) =>
    computeImportReview(current, [
      {
        sourceId: "00000000-0000-4000-8000-000000000007",
        label: "cv.pdf",
        fragment: importFragmentSchema.parse(raw),
      },
    ]);
  const renderPanel = (current: CandidateProfile, raw: object, drafts: number): string =>
    renderWithRouter(
      <ImportReviewPanel
        review={reviewOf(current, raw)}
        reviewCounts={{ drafts, conflicts: 0 }}
        profile={current}
        version={3}
      />,
    );

  it("shows bulk apply and dismiss for basics-only drafts without new items or conflicts", () => {
    const markup = renderPanel(
      nameless,
      { basics: { name: "Hana Import", summary: "Five years in payments." } },
      2,
    );
    expect(markup).toContain('data-testid="import-review-apply-all"');
    expect(markup).toContain('data-testid="import-review-dismiss-all"');
    expect(markup).not.toContain("amber");
  });

  it("offers only dismiss-all when the only proposed change is a headline overwrite", () => {
    // The current headline is FILLED, so the standing card is a replacement
    // proposal — bulk apply has nothing to offer, bulk dismiss still does.
    const headlined: CandidateProfile = {
      ...profile,
      basics: { ...profile.basics, label: "Current headline" },
    };
    const markup = renderPanel(headlined, { basics: { label: "New headline" } }, 1);
    expect(markup).toContain('data-testid="import-label-draft"');
    expect(markup).not.toContain('data-testid="import-review-apply-all"');
    expect(markup).toContain('data-testid="import-review-dismiss-all"');
  });

  it("places basics bulk controls below the heading for either one or two drafts", () => {
    const two = renderPanel(
      nameless,
      { basics: { name: "Hana Import", summary: "Five years in payments." } },
      2,
    );
    expect(two).toContain('data-testid="import-section-apply-basics"');
    expect(two).toContain('data-testid="import-section-dismiss-basics"');
    // The bulk row sits right under the h3 — before the first draft row —
    // and its labels carry the section name.
    const heading = two.indexOf("基本情報・自己紹介");
    const apply = two.indexOf('data-testid="import-section-apply-basics"');
    const dismiss = two.indexOf('data-testid="import-section-dismiss-basics"');
    expect(heading).toBeGreaterThanOrEqual(0);
    expect(apply).toBeGreaterThan(heading);
    expect(dismiss).toBeGreaterThan(apply);
    expect(two.indexOf('data-testid="import-name-draft"')).toBeGreaterThan(dismiss);
    expect(two.indexOf('data-testid="import-summary-draft"')).toBeGreaterThan(dismiss);
    expect(two).toContain("基本情報・自己紹介の下書きをまとめて反映");
    expect(two).toContain("基本情報・自己紹介の下書きを入れない");
    expect(two).not.toContain("amber");

    const one = renderPanel(nameless, { basics: { summary: "Five years in payments." } }, 1);
    expect(one).toContain('data-testid="import-section-apply-basics"');
    expect(one).toContain('data-testid="import-section-dismiss-basics"');
  });

  it("applies only the summary but allows dismissal of both summary and headline overwrite", () => {
    // Two dismiss targets but only ONE bulk-apply target (the summary): the
    // overwrite proposal stays out of the apply chain, yet the row shows for
    // the one target that exists.
    const headlined: CandidateProfile = {
      ...profile,
      basics: { ...profile.basics, label: "Current headline" },
    };
    const markup = renderPanel(
      headlined,
      { basics: { label: "New headline", summary: "Five years in payments." } },
      2,
    );
    expect(markup).toContain('data-testid="import-section-apply-basics"');
    expect(markup).toContain('data-testid="import-section-dismiss-basics"');
  });

  it("offers only dismissal for a lone headline overwrite", () => {
    const headlined: CandidateProfile = {
      ...profile,
      basics: { ...profile.basics, label: "Current headline" },
    };
    const markup = renderPanel(headlined, { basics: { label: "New headline" } }, 1);
    expect(markup).not.toContain('data-testid="import-section-apply-basics"');
    expect(markup).toContain('data-testid="import-section-dismiss-basics"');
  });
});

describe("ImportReviewPanel — link (url) draft card", () => {
  /** The links section is the sole URL editing surface, so the reviewing profile arrives blank. */
  const linkless: CandidateProfile = {
    ...profile,
    basics: {},
  };
  const urlReview = (current: CandidateProfile) =>
    computeImportReview(current, [
      {
        sourceId: "00000000-0000-4000-8000-000000000006",
        label: "cv.pdf",
        fragment: importFragmentSchema.parse({ basics: { url: "https://hanako.example.com/" } }),
      },
    ]);

  it("renders the link row with title, value, attribution, and exactly the two operations", () => {
    const markup = renderWithRouter(
      <ImportReviewPanel
        review={urlReview(linkless)}
        reviewCounts={{ drafts: 1, conflicts: 0 }}
        profile={linkless}
        version={3}
      />,
    );
    expect(markup).not.toContain('data-testid="import-review-basics"');
    expect(markup).toContain('data-testid="import-review-links"');
    expect(markup).toContain('data-testid="import-url-draft"');
    expect(markup).toContain("リンクの下書き");
    expect(markup).toContain("https://hanako.example.com/");
    expect(markup).toContain("取り込み元: cv.pdf");
    expect(markup).toContain('data-testid="import-apply-basics:url"');
    expect(markup).toContain('data-testid="import-dismiss-basics:url"');
    // Only the links section can edit a URL.
    expect(markup).not.toContain('data-testid="import-edit-basics:url"');
  });

  it("a filled current url renders no link row (fill-the-blank only — the set homepage is never replaced)", () => {
    const linked: CandidateProfile = {
      ...profile,
      basics: { url: "https://taro.example.com/" },
    };
    const review = computeImportReview(linked, [
      {
        sourceId: "00000000-0000-4000-8000-000000000006",
        label: "cv.pdf",
        // Entry draft keeps the panel itself rendering.
        fragment: importFragmentSchema.parse({
          basics: { url: "https://hanako.example.com/" },
          skills: [{ name: "Go" }],
        }),
      },
    ]);
    const markup = renderWithRouter(
      <ImportReviewPanel
        review={review}
        reviewCounts={{ drafts: 1, conflicts: 0 }}
        profile={linked}
        version={3}
      />,
    );
    expect(markup).not.toContain('data-testid="import-url-draft"');
    expect(markup).toContain('data-testid="import-review-skills"');
  });
});

describe("ImportReviewPanel — skill spelling alignment", () => {
  const fragment = importFragmentSchema.parse({
    skills: [{ name: "typescript" }, { name: "Rust" }],
  });
  const review = computeImportReview(profile, [
    { sourceId: "00000000-0000-4000-8000-000000000007", label: "cv.json", fragment },
  ]);
  const alignedKey = review.news.find(
    (entry) =>
      entry.section === "skills" && (entry.entry as { name?: string }).name === "typescript",
  )?.entryKey;

  it("shows a neutral suggestion only on skill cards with alignment", () => {
    if (alignedKey === undefined) throw new Error("fixture");
    const markup = renderWithRouter(
      <ImportReviewPanel
        review={review}
        reviewCounts={{ drafts: 2, conflicts: 0 }}
        profile={profile}
        version={3}
        skillAlignments={{ [alignedKey]: "TypeScript" }}
      />,
    );
    // Exactly one suggestion row: typescript aligns, Rust has no alignment.
    expect(markup.match(/data-testid="import-skill-align"/g)).toHaveLength(1);
    expect(markup).toContain("既存の表記『TypeScript』に揃える");
    // Initial markup: no override yet → no confirmation note, no revert.
    expect(markup).not.toContain('data-testid="import-skill-align-note"');
    // Neutral palette — the suggestion never borrows the amber decision color.
    expect(markup).not.toContain("amber");
  });

  it("omits the suggestion when alignment is absent", () => {
    const markup = renderWithRouter(
      <ImportReviewPanel
        review={review}
        reviewCounts={{ drafts: 2, conflicts: 0 }}
        profile={profile}
        version={3}
      />,
    );
    expect(markup).not.toContain('data-testid="import-skill-align"');
  });
});

describe("ImportReviewPanel basics.profiles link cards and links section", () => {
  const linkless: CandidateProfile = { ...profile, basics: {} };
  const linkReview = computeImportReview(linkless, [
    {
      sourceId: "00000000-0000-4000-8000-000000000008",
      label: "resume.json",
      fragment: importFragmentSchema.parse({
        basics: {
          url: "https://hanako.example.com/",
          profiles: [{ network: "GitHub", url: "https://github.com/hanako" }],
        },
      }),
    },
  ]);

  it("groups URL drafts and two-action profile cards below the links heading", () => {
    const markup = renderWithRouter(
      <ImportReviewPanel
        review={linkReview}
        reviewCounts={{ drafts: 2, conflicts: 0 }}
        profile={linkless}
        version={3}
      />,
    );
    const linksAt = markup.indexOf('data-testid="import-review-links"');
    const urlDraftAt = markup.indexOf('data-testid="import-url-draft"');
    const linkDraftAt = markup.indexOf('data-testid="import-link-draft"');
    expect(linksAt).toBeGreaterThanOrEqual(0);
    expect(urlDraftAt).toBeGreaterThan(linksAt);
    expect(linkDraftAt).toBeGreaterThan(urlDraftAt);
    expect(markup).toContain("https://github.com/hanako");
    expect(markup).toContain("取り込み元: resume.json");
    const key = linkReview.links[0]?.entryKey ?? "";
    expect(key).toBe("basics:profiles:https://github.com/hanako");
    expect(markup).toContain(`data-testid="import-apply-${key}"`);
    expect(markup).toContain(`data-testid="import-dismiss-${key}"`);
    // No Edit and apply: the links section stays the sole URL editing surface.
    expect(markup).not.toContain(`data-testid="import-edit-${key}"`);
  });

  it("shows links bulk actions even for one draft", () => {
    const single = computeImportReview(linkless, [
      {
        sourceId: "00000000-0000-4000-8000-000000000008",
        label: "resume.json",
        fragment: importFragmentSchema.parse({
          basics: { profiles: [{ network: "GitHub", url: "https://github.com/hanako" }] },
        }),
      },
    ]);
    const markup = renderWithRouter(
      <ImportReviewPanel
        review={single}
        reviewCounts={{ drafts: 1, conflicts: 0 }}
        profile={linkless}
        version={3}
      />,
    );
    expect(markup).toContain('data-testid="import-section-apply-links"');
    expect(markup).toContain('data-testid="import-section-dismiss-links"');
    expect(markup).toContain("リンクの下書きをまとめて反映");
    expect(markup).toContain("リンクの下書きを入れない");
  });
});

describe("ImportReviewPanel uncategorized section", () => {
  const bare: CandidateProfile = { ...profile, basics: {} };
  const unclassifiedReview = computeImportReview(bare, [
    {
      sourceId: "00000000-0000-4000-8000-000000000009",
      label: "resume.json",
      fragment: importFragmentSchema.parse({
        basics: { location: { countryCode: "JP", region: "JP-13" } },
      }),
    },
  ]);

  it("shows location as an uncategorized card with value, note and only dismissal", () => {
    const markup = renderWithRouter(
      <ImportReviewPanel
        review={unclassifiedReview}
        reviewCounts={{ drafts: 1, conflicts: 0 }}
        profile={bare}
        version={3}
      />,
    );
    expect(markup).toContain('data-testid="import-review-unclassified"');
    expect(markup).toContain('data-testid="import-unclassified-draft"');
    expect(markup).toContain("未分類");
    expect(markup).toContain("居住地");
    expect(markup).toContain("JP / JP-13");
    expect(markup).toContain("この項目は自動ではプロフィールに反映できません。");
    expect(markup).toContain('data-testid="import-dismiss-basics:location"');
    // Dismiss-only: no apply control anywhere in the card or the bulk row.
    expect(markup).not.toContain('data-testid="import-apply-basics:location"');
    expect(markup).not.toContain('data-testid="import-section-apply-unclassified"');
    expect(markup).toContain('data-testid="import-section-dismiss-unclassified"');
  });
});

describe("ImportReviewPanel language names", () => {
  const languageReview = computeImportReview(profile, [
    {
      sourceId: "00000000-0000-4000-8000-00000000000a",
      label: "resume.json",
      fragment: importFragmentSchema.parse({
        languages: [{ language: "ja", fluency: "business" }],
      }),
    },
  ]);

  it.each([
    ["en", "Japanese"],
    ["ja", "日本語"],
    ["zh-Hans", "日语"],
    ["zh-Hant", "日文"],
  ] as const)(
    "uses locale %s to display the localized name as the language draft title instead of raw ja",
    (locale, name) => {
      const markup = renderWithLocale(
        locale,
        <ImportReviewPanel
          review={languageReview}
          reviewCounts={{ drafts: 1, conflicts: 0 }}
          profile={profile}
          version={3}
        />,
      );
      expect(markup).toContain(
        `<strong class="wrap-anywhere text-body outline-none" tabindex="-1" data-testid="import-draft-entry-title">${name}</strong>`,
      );
    },
  );
});

describe("ImportReviewPanel single-entry bulk controls", () => {
  const reviewOf = (raw: object) =>
    computeImportReview(profile, [
      {
        sourceId: "00000000-0000-4000-8000-00000000000b",
        label: "resume.json",
        fragment: importFragmentSchema.parse(raw),
      },
    ]);

  it("shows identical apply and dismiss actions for one or two new skills", () => {
    const one = renderWithRouter(
      <ImportReviewPanel
        review={reviewOf({ skills: [{ name: "Go" }] })}
        reviewCounts={{ drafts: 1, conflicts: 0 }}
        profile={profile}
        version={3}
      />,
    );
    expect(one).toContain('data-testid="import-section-apply-skills"');
    expect(one).toContain('data-testid="import-section-dismiss-skills"');
    const two = renderWithRouter(
      <ImportReviewPanel
        review={reviewOf({ skills: [{ name: "Go" }, { name: "Rust" }] })}
        reviewCounts={{ drafts: 2, conflicts: 0 }}
        profile={profile}
        version={3}
      />,
    );
    expect(two).toContain('data-testid="import-section-apply-skills"');
    expect(two).toContain('data-testid="import-section-dismiss-skills"');
  });

  it("offers only bulk dismissal for conflict-only sections even with one item", () => {
    const markup = renderWithRouter(
      <ImportReviewPanel
        review={reviewOf({
          work: [{ name: "Acme Inc.", position: "Senior Engineer", startDate: "2020-04" }],
        })}
        reviewCounts={{ drafts: 1, conflicts: 1 }}
        profile={profile}
        version={3}
      />,
    );
    expect(markup).not.toContain('data-testid="import-section-apply-work"');
    expect(markup).toContain('data-testid="import-section-dismiss-work"');
  });
});
