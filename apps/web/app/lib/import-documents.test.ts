import { describe, expect, it } from "vitest";
import en from "../locales/en/import.json";
import ja from "../locales/ja/import.json";
import zhHans from "../locales/zh-Hans/import.json";
import zhHant from "../locales/zh-Hant/import.json";
import {
  admitImportFiles,
  admitImportSlots,
  IMPORT_DOCUMENT_MAX_BYTES,
  IMPORT_SOURCES_MAX_PER_REQUEST,
  type ImportSeat,
  importFileAccept,
  importFileKind,
  importFileSizeRefusal,
  importSeatExtensions,
  importSeatFormats,
  importSeatTakes,
} from "./import-documents";

const file = (name: string, size = 16) => ({ name, size });
const many = (count: number) =>
  Array.from({ length: count }, (_, index) => file(`f${String(index + 1)}.txt`));

const CANDIDATE_STORED: ImportSeat = { acceptJson: true, storageConfigured: true };
const CANDIDATE_BARE: ImportSeat = { acceptJson: true, storageConfigured: false };
const ORG_STORED: ImportSeat = { acceptJson: false, storageConfigured: true };
const ORG_BARE: ImportSeat = { acceptJson: false, storageConfigured: false };

/** One pick or drop on the candidate's seat with object storage, unless a test names another seat. */
const admit = <T extends { name: string; size: number }>(
  picked: readonly T[],
  stagedCount: number,
  seat: ImportSeat = CANDIDATE_STORED,
) => admitImportFiles(picked, stagedCount, seat);

describe("admitImportFiles", () => {
  it("admits a file at exactly the size limit and refuses one a byte over, by name", () => {
    expect(admit([file("at.pdf", IMPORT_DOCUMENT_MAX_BYTES)], 0)).toEqual({
      admitted: [file("at.pdf", IMPORT_DOCUMENT_MAX_BYTES)],
      refusals: [],
    });
    expect(admit([file("over.pdf", IMPORT_DOCUMENT_MAX_BYTES + 1)], 0)).toEqual({
      admitted: [],
      refusals: [{ kind: "file_too_large", name: "over.pdf" }],
    });
  });

  it("fills the remaining slots in the order given and refuses the rest once", () => {
    const picked = many(4);
    const { admitted, refusals } = admit(picked, IMPORT_SOURCES_MAX_PER_REQUEST - 2);
    expect(admitted).toEqual(picked.slice(0, 2));
    expect(refusals).toEqual([{ kind: "too_many" }]);
  });

  it("admits exactly the limit with no refusal, and nothing once the list is full", () => {
    expect(admit(many(IMPORT_SOURCES_MAX_PER_REQUEST), 0).refusals).toEqual([]);
    expect(admit(many(1), IMPORT_SOURCES_MAX_PER_REQUEST)).toEqual({
      admitted: [],
      refusals: [{ kind: "too_many" }],
    });
  });

  it("an oversized file takes no slot and every one is named", () => {
    const { admitted, refusals } = admit(
      [
        file("big-a.pdf", IMPORT_DOCUMENT_MAX_BYTES + 1),
        file("fits.txt"),
        file("big-b.pdf", IMPORT_DOCUMENT_MAX_BYTES + 1),
      ],
      IMPORT_SOURCES_MAX_PER_REQUEST - 1,
    );
    expect(admitted).toEqual([file("fits.txt")]);
    expect(refusals).toEqual([
      { kind: "file_too_large", name: "big-a.pdf" },
      { kind: "file_too_large", name: "big-b.pdf" },
    ]);
  });

  it("a full list still names an oversized file rather than calling it one too many", () => {
    expect(
      admit([file("big.pdf", IMPORT_DOCUMENT_MAX_BYTES + 1)], IMPORT_SOURCES_MAX_PER_REQUEST)
        .refusals,
    ).toEqual([{ kind: "file_too_large", name: "big.pdf" }]);
  });
});

describe("a file that holds nothing", () => {
  it("is refused at zero bytes alone: one byte passes, and the limit still closes the other end", () => {
    expect(importFileSizeRefusal(0)).toBe("empty_file");
    expect(importFileSizeRefusal(1)).toBeNull();
    expect(importFileSizeRefusal(IMPORT_DOCUMENT_MAX_BYTES)).toBeNull();
    expect(importFileSizeRefusal(IMPORT_DOCUMENT_MAX_BYTES + 1)).toBe("file_too_large");
  });

  it("is left out by name, whatever its format, and a one-byte file is admitted", () => {
    expect(
      admit(
        [file("empty.pdf", 0), file("empty.json", 0), file("one.txt", 1), file("empty.txt", 0)],
        0,
      ),
    ).toEqual({
      admitted: [file("one.txt", 1)],
      refusals: [
        { kind: "empty_file", name: "empty.pdf" },
        { kind: "empty_file", name: "empty.json" },
        { kind: "empty_file", name: "empty.txt" },
      ],
    });
  });

  it("takes no slot: an empty file beside a full batch leaves the batch whole and no one too many", () => {
    const batch = many(IMPORT_SOURCES_MAX_PER_REQUEST);
    const { admitted, refusals } = admit([file("empty.pdf", 0), ...batch], 0);
    expect(admitted).toEqual(batch);
    expect(refusals).toEqual([{ kind: "empty_file", name: "empty.pdf" }]);
  });

  it("is named on a full list rather than called one too many", () => {
    expect(admit([file("empty.pdf", 0)], IMPORT_SOURCES_MAX_PER_REQUEST).refusals).toEqual([
      { kind: "empty_file", name: "empty.pdf" },
    ]);
  });
});

describe("admitImportSlots", () => {
  it("never goes negative when more is staged than the limit", () => {
    expect(admitImportSlots(["a"], IMPORT_SOURCES_MAX_PER_REQUEST + 3)).toEqual([]);
  });
});

describe("importFileKind", () => {
  it.each([
    ["a.json", "file_json_resume"],
    ["a.JSON", "file_json_resume"],
    ["a.pdf", "file_document"],
    ["a.PDF", "file_document"],
    ["a.docx", "file_document"],
    ["a.txt", "file_document"],
    ["a.md", "file_document"],
    ["Résumé.Pdf", "file_document"],
    ["a.heic.pdf", "file_document"],
  ] as const)("recognizes the file format in case %#", (name, kind) => {
    expect(importFileKind(name)).toBe(kind);
  });

  it.each([
    "rirekisho-noext",
    "a.heic",
    "a.pdf.exe",
    "a.json.bak",
    "resume.json ",
    "a.doc",
    "pdf",
    "json",
    ".",
    "a",
  ])("takes %j for no format a registration stores", (name) => {
    expect(importFileKind(name)).toBeNull();
  });
});

describe("a file in a format the seat does not take", () => {
  const unsupported = (name: string) => ({ kind: "unsupported_file", name });

  it("candidate seat with storage: JSON Resume and the four documents pass, whatever the case; anything else is refused by name", () => {
    const taken = ["a.json", "a.pdf", "a.docx", "a.txt", "a.md", "A.PDF"].map((name) => file(name));
    const refused = ["a.png", "a.pptx", "README", "a.pdf.exe"];
    expect(admit([...taken, ...refused.map((name) => file(name))], 0)).toEqual({
      admitted: taken,
      refusals: refused.map(unsupported),
    });
  });

  it("candidate seat without storage: JSON Resume alone passes", () => {
    expect(admit([file("a.json"), file("a.pdf"), file("a.txt")], 0, CANDIDATE_BARE)).toEqual({
      admitted: [file("a.json")],
      refusals: [unsupported("a.pdf"), unsupported("a.txt")],
    });
  });

  it("org seat with storage: the four documents pass and JSON Resume is refused", () => {
    const documents = ["a.pdf", "a.docx", "a.txt", "a.md"].map((name) => file(name));
    expect(admit([...documents, file("a.json")], 0, ORG_STORED)).toEqual({
      admitted: documents,
      refusals: [unsupported("a.json")],
    });
  });

  it("is told its format alone when it is also empty or oversized", () => {
    expect(
      admit([file("empty.heic", 0), file("big.png", IMPORT_DOCUMENT_MAX_BYTES + 1)], 0).refusals,
    ).toEqual([unsupported("empty.heic"), unsupported("big.png")]);
  });

  it("takes no slot: after nine staged, a.png and a.txt leave a.txt the tenth and no one too many", () => {
    expect(admit([file("a.png"), file("a.txt")], IMPORT_SOURCES_MAX_PER_REQUEST - 1)).toEqual({
      admitted: [file("a.txt")],
      refusals: [unsupported("a.png")],
    });
  });

  it("is named on a full list rather than called one too many", () => {
    expect(admit([file("a.png")], IMPORT_SOURCES_MAX_PER_REQUEST).refusals).toEqual([
      unsupported("a.png"),
    ]);
  });
});

describe("what a seat takes is one answer", () => {
  it("lists the formats seat by seat", () => {
    expect(importSeatFormats(CANDIDATE_STORED)).toBe(".json / .pdf / .docx / .txt / .md");
    expect(importSeatFormats(CANDIDATE_BARE)).toBe(".json");
    expect(importSeatFormats(ORG_STORED)).toBe(".pdf / .docx / .txt / .md");
    expect(importSeatExtensions(ORG_BARE)).toEqual([]);
    expect(importFileAccept(ORG_BARE)).toBe("");
  });

  it.each([
    ["candidate, storage", CANDIDATE_STORED],
    ["candidate, no storage", CANDIDATE_BARE],
    ["org, storage", ORG_STORED],
    ["org, no storage", ORG_BARE],
  ] as const)(
    "the accept attribute, the verdict and the listed formats name the same extensions (%s)",
    (_seat, seat) => {
      const listed = importSeatExtensions(seat);
      const inAccept = importFileAccept(seat)
        .split(",")
        .filter((entry) => entry.startsWith("."));
      expect(inAccept).toEqual(listed);
      const every = [".json", ".pdf", ".docx", ".txt", ".md", ".png", ""];
      expect(every.filter((extension) => importSeatTakes(seat, `a${extension}`))).toEqual(listed);
    },
  );

  it("keeps the accept attribute each face had", () => {
    expect(importFileAccept(CANDIDATE_STORED)).toBe(
      ".json,application/json,.pdf,application/pdf,.docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document,.txt,text/plain,.md,text/markdown",
    );
    expect(importFileAccept(CANDIDATE_BARE)).toBe(".json,application/json");
  });
});

describe("the format refusal's sentence", () => {
  it.each([
    ["en", en],
    ["ja", ja],
    ["zh-Hans", zhHans],
    ["zh-Hant", zhHant],
  ] as const)(
    "takes its formats and its name from the seat and lists none of its own (%s)",
    (_locale, catalog) => {
      const sentence = catalog.formError.unsupported_file;
      expect(sentence).toContain("{formats}");
      expect(sentence).toContain("{name}");
      for (const extension of importSeatExtensions(CANDIDATE_STORED)) {
        expect(sentence).not.toContain(extension);
      }
    },
  );
});
