import { Readable } from "node:stream";
import { createImportSources, type Database, type ProfileImportSource } from "@matchwire/db";
import { IMPORT_DOCUMENT_MAX_BYTES, IMPORT_JSON_RESUME_MAX_BYTES } from "@matchwire/schema";
import { deleteFile, isStorageConfigured, uploadFile } from "@matchwire/storage";
import { ZipFile } from "yazl";
import { beforeEach, expect, it, vi } from "vitest";
import { registerMaterialFile } from "./register-material-file";
import { runStoredFileSweep } from "./stored-file-sweep";

vi.mock("@matchwire/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/db")>()),
  createImportSources: vi.fn(),
}));
vi.mock("@matchwire/storage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/storage")>()),
  isStorageConfigured: vi.fn(),
  uploadFile: vi.fn(),
  deleteFile: vi.fn(),
}));

const personId = "23089f70-67fc-48f1-9228-06a01081ecea";
const prefix = `imports/${personId}/resume`;
const key = `${prefix}-new.txt`;
const old = `${prefix}-old.txt`;
const row = { id: "id" } as ProfileImportSource;
const transaction = vi.fn(async (write: (tx: Database) => Promise<unknown>) =>
  write({} as Database),
);
const db = { transaction } as unknown as Database;
const encode = (value: string | Buffer) => Buffer.from(value).toString("base64");
const send = (name = "cv.txt", base64 = encode("text")) =>
  registerMaterialFile(db, personId, { name, base64 });
const resume = '{"basics":{"name":"Test"}}';

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(isStorageConfigured).mockReturnValue(true);
  vi.mocked(uploadFile).mockResolvedValue({ key });
  vi.mocked(createImportSources).mockResolvedValue([row]);
  vi.mocked(deleteFile).mockResolvedValue(undefined);
});

async function archive(document = true, duplicate = false) {
  const zip = new ZipFile();
  zip.addBuffer(Buffer.from("<Types/>"), "[Content_Types].xml");
  if (duplicate) zip.addBuffer(Buffer.alloc(0), "word/document.xml");
  if (document) zip.addBuffer(Buffer.from("<document/>"), "word/document.xml");
  zip.end();
  return Buffer.concat(await Readable.from(zip.outputStream).toArray());
}

it("stores the original under a server-selected name and type and registers only its key", async () => {
  for (const [ext, bytes, type] of [
    ["pdf", Buffer.from("%PDF-1.4\n%%EOF\n"), "application/pdf"],
    [
      "docx",
      await archive(),
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ],
    ["md", Buffer.from("# 職歴"), "text/markdown"],
    ["txt", Buffer.from("Hello"), "text/plain"],
    ["json", Buffer.from(resume), "application/json"],
  ] as const) {
    const name = `職歴.${ext.toUpperCase()}`;
    const ref = `${prefix}-new.${ext}`;
    vi.mocked(uploadFile).mockResolvedValueOnce({ key: ref });
    expect(await send(name, encode(bytes))).toEqual({ row });
    expect(uploadFile).toHaveBeenLastCalledWith(
      expect.stringMatching(new RegExp(`^${prefix}-[a-f0-9-]{36}[.]${ext}$`)),
      bytes,
      type,
      "profile_import_sources.ref",
    );
    expect(createImportSources).toHaveBeenLastCalledWith(
      {},
      {
        personId,
        thumbnails: true,
        sources: [
          { kind: ext === "json" ? "file_json_resume" : "file_document", ref, label: name },
        ],
      },
    );
  }
});

it("refuses invalid names, noncanonical encoding and content before any write", async () => {
  for (const name of [
    "",
    "cv.exe",
    "dir/f.txt",
    "dir\\f.txt",
    "x\u0001.txt",
    `${"a".repeat(1021)}.txt`,
    "\ud800.txt",
  ])
    expect(await send(name)).toEqual({ reason: "invalid" });
  for (const text of [
    "",
    "YQ=",
    "YQ===",
    "YR==",
    "YQ==\n",
    "data:text/plain;base64,YQ==",
    "////",
    encode("\0"),
  ])
    expect(await send("cv.txt", text)).toEqual({ reason: "invalid" });
  for (const [name, body] of [
    ["cv.pdf", "%PDF-1.4"],
    ["cv.pdf", "text%%EOF"],
    ["cv.docx", "abc"],
    ["cv.json", "{"],
    ["cv.json", '{"work":true}'],
  ] as const)
    expect(await send(name, encode(body))).toEqual({ reason: "invalid" });
  expect(uploadFile).not.toHaveBeenCalled();
  expect(createImportSources).not.toHaveBeenCalled();
});

it("checks the directory and rejects incomplete, encrypted and unbounded Word archives", async () => {
  const zip = await archive();
  const central = zip.indexOf("PK\x01\x02");
  const end = zip.indexOf("PK\x05\x06");
  for (const [offset, value] of [
    [central, 0],
    [central + 8, 1],
    [central + 27, 8],
    [end + 11, 10],
  ] as const) {
    const bad = Buffer.from(zip);
    bad[offset] = value;
    expect(await send("cv.docx", encode(bad))).toEqual({ reason: "invalid" });
  }
  expect(await send("cv.docx", encode(await archive(true, true)))).toEqual({ reason: "invalid" });
  expect(await send("cv.docx", encode(await archive(false)))).toEqual({ reason: "invalid" });
  expect(uploadFile).not.toHaveBeenCalled();
});

it("checks decoded byte lengths, including an excess hidden by padding", async () => {
  for (const [ext, max, body] of [
    ["txt", IMPORT_DOCUMENT_MAX_BYTES, "x"],
    ["json", IMPORT_JSON_RESUME_MAX_BYTES, resume],
  ] as const) {
    const name = `${"あ".repeat(339) + "a".repeat(1024 - 339 * 3 - ext.length - 1)}.${ext}`;
    const text = body.padEnd(max, " ");
    expect(await send(name, encode(text))).toEqual({ row });
    expect(await send(name, encode(`${text} `))).toEqual({ reason: "invalid" });
  }
  expect(uploadFile).toHaveBeenCalledTimes(2);
});

it("drafts JSON Resume alone on a deployment without storage", async () => {
  vi.mocked(isStorageConfigured).mockReturnValue(false);
  expect(await send()).toEqual({ reason: "storage" });
  expect(await send("cv.json", encode(resume))).toEqual({ row });
  expect(createImportSources).toHaveBeenCalledTimes(1);
  expect(createImportSources).toHaveBeenCalledWith(
    {},
    expect.objectContaining({
      sources: [
        expect.objectContaining({
          ref: "inline:resume.json",
          draft: expect.objectContaining({
            fragment: expect.objectContaining({
              basics: expect.objectContaining({ name: "Test" }),
            }),
          }),
        }),
      ],
    }),
  );
  expect(uploadFile).not.toHaveBeenCalled();
});

it("never deletes a prior original or a possibly committed upload", async () => {
  vi.mocked(uploadFile).mockRejectedValueOnce(new Error("private"));
  expect(await send()).toEqual({ reason: "failed" });
  expect(createImportSources).not.toHaveBeenCalled();
  transaction.mockImplementationOnce(async (write) => {
    await write({} as Database);
    throw new Error("lost commit reply");
  });
  expect(await send()).toEqual({ reason: "failed" });
  expect(deleteFile).not.toHaveBeenCalled();
});

it("deletes only this upload on rollback and leaves failed cleanup to the sweep", async () => {
  vi.mocked(createImportSources).mockRejectedValueOnce(new Error("private"));
  vi.mocked(deleteFile).mockRejectedValueOnce(new Error("private"));
  expect(await send()).toEqual({ reason: "failed" });
  expect(vi.mocked(deleteFile).mock.calls).toEqual([[key]]);
  const lastModified = new Date();
  const remove = vi.fn(async () => {});
  for (const elapsed of [24 * 3600 * 1000, 24 * 3600 * 1000 + 1]) {
    await runStoredFileSweep(
      { hasPersons: async () => true, readNamed: async () => [old] },
      {
        logger: { info: vi.fn(), warn: vi.fn() },
        env: { NODE_ENV: "production" },
        list: async (prefix) => ({
          files: prefix === "imports/" ? [key, old].map((key) => ({ key, lastModified })) : [],
        }),
        deleteObject: remove,
        now: () => new Date(lastModified.getTime() + elapsed),
      },
    );
    expect(remove).toHaveBeenCalledTimes(elapsed > 24 * 3600 * 1000 ? 1 : 0);
  }
  expect(remove).toHaveBeenCalledWith(key);
});
