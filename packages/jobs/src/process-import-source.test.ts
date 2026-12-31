import type { AnyDb } from "@matchwire/db";
import type { CandidateProfile } from "@matchwire/schema";
import {
  BASICS_SUMMARY_MAX_LENGTH,
  CANDIDATE_PROFILE_VERSION,
  importFragmentSchema,
  RESUME_ENTRY_TEXT_MAX_LENGTH,
  STRING_SHORT_MAX_LENGTH,
} from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import {
  EXTRACT_SYSTEM,
  extractJsonObject,
  extractTextFromHtml,
  fragmentFromProfile,
  growSummaryDraft,
  parseExtractedFragment,
} from "./process-import-source";

/** The import worker's pure helpers; the worker over a tray row is the integration lane's. */

describe("pure helpers", () => {
  it("extractTextFromHtml drops script/style and decodes basic entities", () => {
    expect(
      extractTextFromHtml(
        "<html><style>a{}</style><script>x&amp;</script><body>A &amp; B&nbsp;&lt;C&gt;</body></html>",
      ),
    ).toBe("A & B <C>");
  });

  it.each([
    {
      page: "an ordinary page",
      html: '<!DOCTYPE html>\r\n<html><head><title>山田 太郎</title><style media="print">a > b {}</style></head>\r\n<body><!-- header --><h1>Engineer</h1><p>Acme<br/>2019&ndash;2024</p></body></html>',
      text: "山田 太郎 Engineer Acme 2019&ndash;2024",
    },
    {
      page: "an end tag with a space before its bracket",
      html: "<p>a</p><script>let x;</script ><style>b{}</STYLE\n><p>c</p>",
      text: "a c",
    },
    {
      page: "a reference to the ampersand of another reference",
      html: "<p>&amp;lt;b&amp;gt; &amp;amp; &AMP;</p>",
      text: "&lt;b&gt; &amp; &",
    },
    {
      page: "a bracket inside a quoted attribute",
      html: '<p class="[&>a]:underline" title="1 > 0">a</p>',
      text: "a",
    },
    { page: "a page cut off inside a tag", html: "<p>a</p>b <a href='/c", text: "a b" },
    { page: "a bracket that opens no tag", html: "<p>1 < 2, 3 > 2</p>", text: "1 < 2, 3 > 2" },
    {
      page: "characters outside the BMP",
      html: "<b>😀</b>\r\n<i>𠮷野</i>&amp;",
      text: "😀 𠮷野 &",
    },
  ])("extractTextFromHtml reads $page", ({ html, text }) => {
    expect(extractTextFromHtml(html)).toBe(text);
  });

  // Every page here is read in about 10 ms, so the budget only fails on a
  // reading whose time grows faster than the page.
  it.each(["<", "<!--", "<script", "<script>", "<style", "<style>", "<a ", "<div>", "&amp;"])(
    "extractTextFromHtml reads a large page of repeated %s in time that follows its size",
    (unit) => {
      const html = unit.repeat(Math.ceil((256 * 1024) / unit.length));
      const startedAt = performance.now();
      extractTextFromHtml(html);
      expect(performance.now() - startedAt).toBeLessThan(2_000);
    },
  );

  it("extractJsonObject tolerates fences and surrounding prose", () => {
    expect(extractJsonObject('```json\n{"work": []}\n```')).toBe('{"work": []}');
    expect(extractJsonObject('Here you go: {"skills": [{"name": "Go"}]} hope it helps')).toBe(
      '{"skills": [{"name": "Go"}]}',
    );
    expect(() => extractJsonObject("no json here")).toThrow();
  });

  it("parseExtractedFragment repairs the scheme-less URLs a résumé header yields", () => {
    // The production repro: a profile header of name + title + email +
    // scheme-less addresses ("github.com/…", "medium.com/@…") makes the
    // model echo them verbatim into url fields; before repair, one such
    // field failed the whole fragment into extraction_failed.
    const answer = JSON.stringify({
      basics: {
        name: "Taro Yamada",
        label: "Software Engineer",
        email: "taro.yamada@example.com",
        url: "github.com/yamada-taro",
        profiles: [{ network: "Medium", url: "medium.com/@yamada" }],
      },
      publications: [{ name: "Engineering blog", url: "See portfolio" }],
    });
    const fragment = parseExtractedFragment(answer);
    expect(fragment.basics).not.toHaveProperty("email");
    expect(fragment.basics?.url).toBe("https://github.com/yamada-taro");
    expect(fragment.basics?.profiles?.[0]?.url).toBe("https://medium.com/@yamada");
    // The unrepairable url dropped alone; the entry and its provenance stand.
    expect(fragment.publications?.[0]).toEqual({
      name: "Engineering blog",
      provenance: "provided",
    });
  });

  it("parseExtractedFragment keeps extra-section prose and valid absolute URLs verbatim", () => {
    const fragment = parseExtractedFragment(
      JSON.stringify({
        publications: [
          {
            name: "Engineering blog",
            summary: "Extracted summary",
            url: "https://example.com/post",
          },
        ],
        projects: [
          {
            name: "matchwire",
            description: "Extracted description",
            url: "https://github.com/acme/matchwire",
          },
        ],
        volunteer: [
          { organization: "NPO", summary: "Extracted summary", url: "https://example.com/npo" },
        ],
      }),
    );
    expect(fragment.publications?.[0]).toMatchObject({
      summary: "Extracted summary",
      url: "https://example.com/post",
    });
    expect(fragment.projects?.[0]).toMatchObject({
      description: "Extracted description",
      url: "https://github.com/acme/matchwire",
    });
    expect(fragment.volunteer?.[0]).toMatchObject({
      summary: "Extracted summary",
      url: "https://example.com/npo",
    });
  });

  it("EXTRACT_SYSTEM carries the shared write-boundary ceilings for the model (ADR-0153)", () => {
    expect(EXTRACT_SYSTEM).toContain(
      `basics.summary is a short self-introduction; keep it within ${BASICS_SUMMARY_MAX_LENGTH} characters.`,
    );
    expect(EXTRACT_SYSTEM).toContain(`${STRING_SHORT_MAX_LENGTH}`);
    expect(EXTRACT_SYSTEM).toContain(`${RESUME_ENTRY_TEXT_MAX_LENGTH}`);
  });

  it("parseExtractedFragment sanitizes languages: names heal to codes, cefr/jlpt fold, the rest drops", () => {
    const fragment = parseExtractedFragment(
      JSON.stringify({
        languages: [
          // A model that ignored the code instruction: alias heals.
          { language: "日本語", fluency: "native" },
          // Legacy-shaped answer: cefr folds onto the ladder and disappears.
          { language: "English", cefr: "B2" },
          { language: "zh", jlpt: "N9", fluency: "Business" },
          // Out-of-vocabulary name: the entry drops, never a parse failure.
          { language: "Klingon", fluency: "native" },
        ],
        skills: [{ name: "Go" }],
      }),
    );
    expect(fragment.languages).toEqual([
      { language: "ja", fluency: "native", provenance: "provided" },
      { language: "en", fluency: "business", provenance: "provided" },
      // The unknown jlpt value and the case-folded fluency both settle.
      { language: "zh", fluency: "business", provenance: "provided" },
    ]);
    expect(fragment.skills?.[0]?.name).toBe("Go");
  });

  it("parseExtractedFragment sanitizes education: an out-of-vocabulary level drops alone, the entry survives", () => {
    const fragment = parseExtractedFragment(
      JSON.stringify({
        education: [
          // The verbatim wording plus a valid code: both layers survive.
          { institution: "University of Tokyo", studyType: "Bachelor degree", level: "bachelor" },
          // A model that answered a case-strayed code: it settles lowercased.
          { institution: "Kyoto University", studyType: "Master degree", level: "Master" },
          // A localized label is not a code: the FIELD drops, the entry lives.
          { institution: "X University", studyType: "MBA", level: "Master degree" },
          { institution: "Y University", studyType: "Accelerated program" },
        ],
      }),
    );
    expect(fragment.education).toEqual([
      {
        institution: "University of Tokyo",
        studyType: "Bachelor degree",
        level: "bachelor",
        provenance: "provided",
      },
      {
        institution: "Kyoto University",
        studyType: "Master degree",
        level: "master",
        provenance: "provided",
      },
      { institution: "X University", studyType: "MBA", provenance: "provided" },
      { institution: "Y University", studyType: "Accelerated program", provenance: "provided" },
    ]);
  });

  it("parseExtractedFragment sanitizes skills: in-batch normalized duplicates collapse onto the FIRST verbatim spelling", () => {
    const fragment = parseExtractedFragment(
      JSON.stringify({
        skills: [
          { name: "TypeScript" },
          // Case respelling folds onto the same normalized key.
          { name: "typescript" },
          // Full-width and half-width-katakana respellings fold too (NFKC).
          { name: "ＴｙｐｅＳｃｒｉｐｔ" },
          { name: "パイソン" },
          { name: "ﾊﾟｲｿﾝ" },
          { name: "Go" },
        ],
      }),
    );
    expect(fragment.skills).toEqual([
      { name: "TypeScript", provenance: "provided" },
      { name: "パイソン", provenance: "provided" },
      { name: "Go", provenance: "provided" },
    ]);
  });

  it("parseExtractedFragment trims a padded skill name so one stray space never fails the whole extraction", () => {
    // Regression: `skillSchema.name` is a trimmed-non-empty REGEX refine, not
    // a transform, so before the sanitizer ONE padded name failed the strict
    // boundary parse and took the entire extraction (a retryable failure →
    // eventually the row's `failed`) with it.
    const fragment = parseExtractedFragment(
      JSON.stringify({
        skills: [{ name: " TypeScript " }, { name: "　パイソン　" }, { name: "Go" }],
        work: [{ name: "Acme", position: "Engineer" }],
      }),
    );
    expect(fragment.skills).toEqual([
      { name: "TypeScript", provenance: "provided" },
      { name: "パイソン", provenance: "provided" },
      { name: "Go", provenance: "provided" },
    ]);
    expect(fragment.work?.[0]?.name).toBe("Acme");
  });

  it("parseExtractedFragment drops only the unusable skill entries — siblings and the extraction survive", () => {
    const fragment = parseExtractedFragment(
      JSON.stringify({
        skills: [
          { name: "   " },
          { name: "" },
          { name: 42 },
          {},
          null,
          "TypeScript",
          ["Go"],
          { name: "React" },
        ],
      }),
    );
    expect(fragment.skills).toEqual([{ name: "React", provenance: "provided" }]);
  });

  it("the surviving skill entry keeps its non-name keys untouched across trim and dedupe", () => {
    const fragment = parseExtractedFragment(
      JSON.stringify({
        skills: [
          { name: " React ", proficiency: { scale: "mw7", level: 5 }, keywords: ["hooks"] },
          // The later duplicate — its keys never bleed into the survivor.
          { name: "react", proficiency: { scale: "mw7", level: 2 } },
        ],
      }),
    );
    expect(fragment.skills).toEqual([
      {
        name: "React",
        proficiency: { scale: "mw7", level: 5 },
        keywords: ["hooks"],
        provenance: "provided",
      },
    ]);
  });

  it("parseExtractedFragment passes an over-ceiling skill name through untouched — dropping is ADR-0153's seat", () => {
    const overName = "a".repeat(STRING_SHORT_MAX_LENGTH + 1);
    const fragment = parseExtractedFragment(JSON.stringify({ skills: [{ name: overName }] }));
    expect(fragment.skills?.[0]?.name).toBe(overName);
  });

  it("the skill sanitizer is idempotent: re-parsing its own output changes nothing", () => {
    const answer = JSON.stringify({
      skills: [
        { name: " TypeScript " },
        { name: "typescript" },
        { name: "　パイソン" },
        { name: "ﾊﾟｲｿﾝ" },
        { name: "  " },
      ],
    });
    const once = parseExtractedFragment(answer);
    const twice = parseExtractedFragment(JSON.stringify(once));
    expect(twice.skills).toEqual(once.skills);
  });

  it("parseExtractedFragment passes an over-ceiling summary through untouched — never a clamp (ADR-0153)", () => {
    // Length handling is the pipeline's job (re-extract → draft-or-drop);
    // the answer parser must not silently destroy model output.
    const summary = "€".repeat(BASICS_SUMMARY_MAX_LENGTH + 500);
    const fragment = parseExtractedFragment(JSON.stringify({ basics: { summary } }));
    expect(fragment.basics?.summary).toBe(summary);
  });

  it("parseExtractedFragment keeps an at-ceiling basics.summary verbatim", () => {
    const summary = "€".repeat(BASICS_SUMMARY_MAX_LENGTH);
    const fragment = parseExtractedFragment(JSON.stringify({ basics: { summary } }));
    expect(fragment.basics?.summary).toBe(summary);
  });

  it("fragmentFromProfile keeps only populated sections plus basics", () => {
    const profile = {
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "N" },
      work: [{ name: "Acme", position: "Engineer", provenance: "provided" }],
      skills: [],
    } as unknown as CandidateProfile;
    const projected = fragmentFromProfile(profile);
    expect(Object.keys(projected).sort()).toEqual(["basics", "work"]);
  });
});

describe("growSummaryDraft: a failing ledger write is never swallowed with the seam's failure", () => {
  const withWork = importFragmentSchema.parse({
    work: [{ name: "Acme", position: "Engineer", provenance: "provided" }],
  });
  const ledgerDown = {
    insert: () => {
      throw new Error("ledger write failed");
    },
  } as unknown as AnyDb;

  it("propagates the ledger failure even though the draft seam itself succeeded", async () => {
    await expect(
      growSummaryDraft(
        ledgerDown,
        withWork,
        { draftSummary: async () => "Draft job posting" },
        { label: "x" },
      ),
    ).rejects.toThrow("ledger write failed");
  });

  it("propagates the ledger failure when the seam threw too — only the seam's failure is soft", async () => {
    await expect(
      growSummaryDraft(
        ledgerDown,
        withWork,
        {
          draftSummary: async () => {
            throw new Error("llm down");
          },
        },
        { label: "x" },
      ),
    ).rejects.toThrow("ledger write failed");
  });

  it("never touches the ledger when there is nothing to draft from", async () => {
    const nameOnly = importFragmentSchema.parse({ basics: { name: "Hana Import" } });
    await expect(growSummaryDraft(ledgerDown, nameOnly, {}, { label: "x" })).resolves.toEqual(
      nameOnly,
    );
  });
});
