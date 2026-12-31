import { describe, expect, it } from "vitest";
import { BASICS_SUMMARY_MAX_LENGTH, RESUME_ENTRY_TEXT_MAX_LENGTH } from "./candidate";
import {
  hasStoredImportOriginal,
  IMPORT_PASTE_MAX_CHARS,
  IMPORT_STORED_OBJECT_KEY_PREFIX,
  importFragmentEntryCount,
  importFragmentSchema,
  importFragmentWriteSchema,
  importPastedContentSchema,
  importSourceErrorCodeSchema,
  importSourceKindSchema,
  importSourceStageSchema,
  importSourceThumbnailKind,
  importSourceThumbnailStatusSchema,
  type ImportSourceKind,
  importSourceStatusSchema,
  isDeliverableMaterial,
  MATERIAL_DISCLOSURE_SOURCE_KINDS,
  materialShelfRowSchema,
  pastedTextLabel,
  RETRYABLE_IMPORT_ERROR_CODES,
} from "./import-source";

/**
 * The worker-stage vocabulary is closed: exactly the two phases the worker
 * can honestly report (`reading` = fetch/read-back + text extraction,
 * `extracting` = the LLM structuring call). Statuses are not stages.
 */

describe("importSourceKindSchema", () => {
  it("accepts pasted_text alongside the file, URL, and legacy LAPRAS kinds", () => {
    for (const kind of [
      "file_json_resume",
      "file_document",
      "url",
      "lapras",
      "pasted_text",
    ] as const) {
      expect(importSourceKindSchema.parse(kind)).toBe(kind);
    }
    // The employer-only kinds never reach the candidate tray.
    expect(importSourceKindSchema.safeParse("google_drive_file").success).toBe(false);
    expect(importSourceKindSchema.safeParse("notion_page").success).toBe(false);
  });
});

/**
 * The face-neutral pasted-text contract — shared by the candidate shelf and
 * the employer tray (both chokes parse registration through it).
 */
describe("the pasted-text lane contract", () => {
  it("trims, refuses blank-only, and bounds at the extractor ceiling", () => {
    expect(importPastedContentSchema.parse("  Work history body  ")).toBe("Work history body");
    expect(importPastedContentSchema.safeParse("   \n\t ").success).toBe(false);
    expect(importPastedContentSchema.parse("a".repeat(IMPORT_PASTE_MAX_CHARS))).toHaveLength(
      IMPORT_PASTE_MAX_CHARS,
    );
    expect(
      importPastedContentSchema.safeParse("a".repeat(IMPORT_PASTE_MAX_CHARS + 1)).success,
    ).toBe(false);
  });

  it("derives the label from the first non-blank line, cut to the budget", () => {
    expect(
      pastedTextLabel("\n  \nWhy we need an accounting manager\nSee the appendix for salary"),
    ).toBe("Why we need an accounting manager");
    expect(pastedTextLabel(`${"€".repeat(60)}\nBody`)).toBe("€".repeat(40));
  });
});

describe("importSourceStageSchema", () => {
  it("accepts exactly reading and extracting", () => {
    expect(importSourceStageSchema.parse("reading")).toBe("reading");
    expect(importSourceStageSchema.parse("extracting")).toBe("extracting");
  });

  it("rejects everything outside the closed vocabulary", () => {
    for (const value of ["queued", "processing", "drafted", "failed", "", "READING", null]) {
      expect(importSourceStageSchema.safeParse(value).success).toBe(false);
    }
  });
});

describe("import failure vocabulary", () => {
  it("accepts the cause-bucket codes alongside the unknown bucket", () => {
    for (const code of [
      "extraction_unavailable",
      "no_extractable_content",
      "extraction_failed",
    ] as const) {
      expect(importSourceErrorCodeSchema.parse(code)).toBe(code);
    }
  });

  it("keeps the retryable set inside the closed vocabulary, permanent verdicts out", () => {
    for (const code of RETRYABLE_IMPORT_ERROR_CODES) {
      expect(importSourceErrorCodeSchema.parse(code)).toBe(code);
    }
    expect(RETRYABLE_IMPORT_ERROR_CODES.has("extraction_unavailable")).toBe(true);
    expect(RETRYABLE_IMPORT_ERROR_CODES.has("extraction_failed")).toBe(true);
    expect(RETRYABLE_IMPORT_ERROR_CODES.has("fetch_failed")).toBe(true);
    expect(RETRYABLE_IMPORT_ERROR_CODES.has("storage_unavailable")).toBe(true);
    for (const permanent of [
      "no_extractable_content",
      "unsupported_content_type",
      "invalid_json_resume",
      "content_too_large",
      "unfetchable_url",
      "fetch_refused",
      "unsupported_kind",
      "connector_unauthorized",
      // Registration-time verdicts: a re-run cannot succeed (the format stays
      // wrong; a failed upload stored no bytes), so both stay out of the set.
      "unsupported_format",
      "upload_failed",
    ] as const) {
      expect(importSourceErrorCodeSchema.parse(permanent)).toBe(permanent);
      expect(RETRYABLE_IMPORT_ERROR_CODES.has(permanent)).toBe(false);
    }
  });
});

describe("importSourceThumbnailStatusSchema", () => {
  it("accepts exactly the four thumbnail-lane states", () => {
    expect(importSourceThumbnailStatusSchema.options).toEqual([
      "queued",
      "processing",
      "ready",
      "failed",
    ]);
  });

  it("rejects extraction statuses and free text — the two lanes never share vocabulary", () => {
    for (const value of ["drafted", "reading", "extracting", "", "READY", null]) {
      expect(importSourceThumbnailStatusSchema.safeParse(value).success).toBe(false);
    }
  });
});

describe("importSourceThumbnailKind", () => {
  it("URLs snapshot, .pdf documents render page 1 (extension case-insensitive)", () => {
    expect(importSourceThumbnailKind("url", "https://example.com/portfolio")).toBe("url");
    expect(importSourceThumbnailKind("file_document", "imports/o/p/resume-ab12cd34.pdf")).toBe(
      "pdf",
    );
    expect(importSourceThumbnailKind("file_document", "imports/o/p/RESUME.PDF")).toBe("pdf");
  });

  it("every other kind falls back to the file-kind icon (null)", () => {
    expect(importSourceThumbnailKind("file_document", "imports/o/p/resume-ab12cd34.docx")).toBe(
      null,
    );
    expect(importSourceThumbnailKind("file_document", "imports/o/p/notes-ab12cd34.md")).toBe(null);
    expect(importSourceThumbnailKind("file_json_resume", "imports/o/p/resume-ab12cd34.json")).toBe(
      null,
    );
    expect(importSourceThumbnailKind("file_json_resume", "inline:resume.json")).toBe(null);
    expect(importSourceThumbnailKind("lapras", "lapras")).toBe(null);
  });
});

describe("importFragmentWriteSchema (ADR-0153 final backstop)", () => {
  it("rejects an over-ceiling fragment with the concrete path", () => {
    const rejected = importFragmentWriteSchema.safeParse({
      work: [
        {
          name: "Acme",
          position: "Engineer",
          summary: "a".repeat(RESUME_ENTRY_TEXT_MAX_LENGTH + 1),
          provenance: "provided",
        },
      ],
    });
    expect(rejected.success).toBe(false);
    if (!rejected.success) {
      expect(rejected.error.issues[0]?.path).toEqual(["work", 0, "summary"]);
    }
  });

  it("accepts an at-ceiling fragment, and the READ schema stays untightened", () => {
    const over = {
      basics: { summary: "a".repeat(BASICS_SUMMARY_MAX_LENGTH + 1) },
    };
    expect(importFragmentWriteSchema.safeParse(over).success).toBe(false);
    // Stored legacy drafts must always read back.
    expect(importFragmentSchema.safeParse(over).success).toBe(true);
    expect(
      importFragmentWriteSchema.safeParse({
        basics: { summary: "€".repeat(BASICS_SUMMARY_MAX_LENGTH) },
      }).success,
    ).toBe(true);
  });
});

describe("hasStoredImportOriginal", () => {
  it("is true exactly for refs under the stored-object prefix", () => {
    expect(hasStoredImportOriginal(`${IMPORT_STORED_OBJECT_KEY_PREFIX}p1/resume.pdf`)).toBe(true);
    for (const ref of [
      "",
      "https://example.com/cv",
      "lapras",
      "inline:json",
      "thumbnails/p1/a.jpg",
      "Imports/p1/resume.pdf",
    ]) {
      expect(hasStoredImportOriginal(ref), ref).toBe(false);
    }
  });
});

describe("isDeliverableMaterial", () => {
  const stored = `${IMPORT_STORED_OBJECT_KEY_PREFIX}person/resume.pdf`;
  const statuses = importSourceStatusSchema.options;
  // The judgement takes no status: every case below is spread with each
  // status and an extra-property-tolerant call, so a status sneaking back
  // into the rule would have to change this table.
  const cases: {
    name: string;
    row: { kind: ImportSourceKind; ref: string; content: string | null };
    deliverable: boolean;
  }[] = [
    {
      name: "document with a stored original",
      row: { kind: "file_document", ref: stored, content: null },
      deliverable: true,
    },
    {
      name: "document registered without one",
      row: { kind: "file_document", ref: "inline:rirekisho", content: null },
      deliverable: false,
    },
    {
      name: "JSON Resume with a stored original",
      row: { kind: "file_json_resume", ref: stored, content: null },
      deliverable: true,
    },
    {
      name: "JSON Resume read in place",
      row: { kind: "file_json_resume", ref: "inline:resume.json", content: null },
      deliverable: false,
    },
    {
      name: "paste with a body",
      row: { kind: "pasted_text", ref: "", content: "Experience" },
      deliverable: true,
    },
    {
      name: "paste with a null body",
      row: { kind: "pasted_text", ref: "", content: null },
      deliverable: false,
    },
    {
      name: "paste with an empty body",
      row: { kind: "pasted_text", ref: "", content: "" },
      deliverable: false,
    },
    {
      name: "URL row",
      row: { kind: "url", ref: "https://example.com/me", content: null },
      deliverable: false,
    },
    {
      name: "URL row dressed as a stored original",
      row: { kind: "url", ref: stored, content: "Experience" },
      deliverable: false,
    },
    {
      name: "LAPRAS row",
      row: { kind: "lapras", ref: "lapras", content: null },
      deliverable: false,
    },
  ];

  it.each(cases)("$name → $deliverable, under every status", ({ row, deliverable }) => {
    expect(isDeliverableMaterial(row)).toBe(deliverable);
    for (const status of statuses) {
      const withStatus = { ...row, status };
      expect(isDeliverableMaterial(withStatus), status).toBe(deliverable);
    }
  });

  it("covers every kind and both answers for each kind that has two", () => {
    expect([...new Set(cases.map((entry) => entry.row.kind))].sort()).toEqual(
      [...importSourceKindSchema.options].sort(),
    );
    for (const kind of MATERIAL_DISCLOSURE_SOURCE_KINDS) {
      const answers = cases.filter((entry) => entry.row.kind === kind).map((e) => e.deliverable);
      expect(new Set(answers), kind).toEqual(new Set([true, false]));
    }
  });
});

describe("importFragmentEntryCount", () => {
  it("counts the nine sections plus the four basics singletons, blanks excluded", () => {
    expect(importFragmentEntryCount({})).toBe(0);
    expect(
      importFragmentEntryCount({ basics: { summary: "   ", label: "", name: "", url: "" } }),
    ).toBe(0);
    expect(
      importFragmentEntryCount({
        basics: { summary: "s", label: "l", name: "n", url: "https://e.com" },
      }),
    ).toBe(4);
    expect(
      importFragmentEntryCount({
        basics: { name: "n" },
        skills: [
          { name: "TypeScript", provenance: "provided" },
          { name: "Go", provenance: "provided" },
        ],
      }),
    ).toBe(3);
  });

  it("counts profiles link drafts (blank-url rows excluded) and unclassified basics fields", () => {
    expect(
      importFragmentEntryCount({
        basics: {
          profiles: [
            { network: "GitHub", url: "https://github.com/alpha" },
            { network: "X", username: "alpha" },
          ],
          location: { countryCode: "JP" },
        },
      }),
    ).toBe(2);
    expect(
      importFragmentEntryCount({
        basics: {
          name: "n",
          url: "https://e.com",
          profiles: [
            { network: "GitHub", url: "https://github.com/alpha" },
            { network: "Web", url: "https://portfolio.example.com/" },
          ],
        },
        skills: [{ name: "TypeScript", provenance: "provided" }],
      }),
    ).toBe(5);
  });
});

describe("materialShelfRowSchema", () => {
  const row = {
    id: "11111111-1111-4111-8111-111111111111",
    kind: "file_document" as const,
    label: "resume.pdf",
    status: "drafted" as const,
    stage: null,
    error: null,
    createdAt: "2026-01-02T03:04:05.000Z",
    draftCount: 3,
    resolvedCount: 1,
    hasStoredOriginal: true,
    shareableKind: true,
  };

  it("accepts the owner's shelf projection", () => {
    expect(materialShelfRowSchema.parse(row)).toEqual(row);
  });

  it("REFUSES the fields the projection must never carry", () => {
    for (const forbidden of [
      { ref: "imports/p1/resume.pdf" },
      { content: "pasted body" },
      { draft: { fragment: {}, resolved: {} } },
      { thumbnailRef: "thumbnails/p1/a.jpg" },
      { thumbnailUrl: "https://s3.example.com/signed" },
      { url: "https://example.com/cv" },
      { policy: "private" },
      { shares: [] },
      { disclosure: { policy: "private", shares: [] } },
      { extractedText: "..." },
    ]) {
      const [name] = Object.keys(forbidden);
      expect(materialShelfRowSchema.safeParse({ ...row, ...forbidden }).success, name).toBe(false);
    }
  });

  it("keeps stage/error nullable and the counts non-negative integers", () => {
    expect(
      materialShelfRowSchema.safeParse({ ...row, stage: "reading", error: null }).success,
    ).toBe(true);
    expect(
      materialShelfRowSchema.safeParse({ ...row, status: "failed", error: "fetch_failed" }).success,
    ).toBe(true);
    expect(materialShelfRowSchema.safeParse({ ...row, draftCount: -1 }).success).toBe(false);
    expect(materialShelfRowSchema.safeParse({ ...row, resolvedCount: 1.5 }).success).toBe(false);
  });

  it("derives shareableKind from a vocabulary that excludes the two kinds its description names", () => {
    // The description's wording is pinned by the MCP tool-contract snapshots.
    expect(MATERIAL_DISCLOSURE_SOURCE_KINDS).not.toContain("url");
    expect(MATERIAL_DISCLOSURE_SOURCE_KINDS).not.toContain("lapras");
  });
});
