import { randomUUID } from "node:crypto";
import {
  createImportSources,
  type Database,
  type NewImportSourceSpec,
  type ProfileImportSource,
  withTransaction,
} from "@matchwire/db";
import {
  fromJsonResume,
  IMPORT_DOCUMENT_MAX_BYTES,
  IMPORT_FILE_NAME_MAX_BYTES,
  IMPORT_JSON_RESUME_EXTENSION,
  IMPORT_JSON_RESUME_MAX_BYTES,
  IMPORT_SEAT_CONTENT_TYPES,
  IMPORT_STORED_OBJECT_KEY_PREFIX,
  importDocumentExtension,
  profileToImportFragment,
} from "@matchwire/schema";
import { deleteFile, isStorageConfigured, uploadFile } from "@matchwire/storage";
import { fromBufferPromise } from "yauzl";

interface MaterialFile {
  name: string;
  base64: string;
}

// Identify a Word document without inflating any entry on the request path.
// Cap both directory work and the declared size of the worker's later input.
async function isDocx(bytes: Buffer): Promise<boolean> {
  const zip = await fromBufferPromise(bytes, { lazyEntries: true, strictFileNames: true });
  try {
    if (zip.entryCount > 2048) return false;
    let total = 0;
    const sizes = new Map<string, number>();
    for await (const entry of zip.eachEntry()) {
      total += entry.uncompressedSize;
      if (
        entry.isEncrypted() ||
        !entry.canDecodeFileData() ||
        total > 64 * 1024 * 1024 ||
        sizes.has(entry.fileName)
      )
        return false;
      const header = await zip.readLocalFileHeaderPromise(entry);
      if (
        !header.fileName.equals(entry.fileNameRaw) ||
        header.generalPurposeBitFlag !== entry.generalPurposeBitFlag ||
        header.compressionMethod !== entry.compressionMethod
      )
        return false;
      sizes.set(entry.fileName, entry.uncompressedSize);
    }
    return Boolean(sizes.get("[Content_Types].xml") && sizes.get("word/document.xml"));
  } finally {
    zip.close();
  }
}

async function readMaterialFile({ name, base64 }: MaterialFile) {
  if (
    !name ||
    Buffer.byteLength(name) > IMPORT_FILE_NAME_MAX_BYTES ||
    /[\p{Cs}\p{Cc}/\\]/u.test(name)
  )
    return null;
  const ext = name.toLowerCase().endsWith(IMPORT_JSON_RESUME_EXTENSION)
    ? IMPORT_JSON_RESUME_EXTENSION
    : importDocumentExtension(name);
  if (!ext) return null;
  const limit = ext === ".json" ? IMPORT_JSON_RESUME_MAX_BYTES : IMPORT_DOCUMENT_MAX_BYTES;
  if (!base64.length || base64.length > 4 * Math.ceil(limit / 3) || base64.length % 4) return null;
  const bytes = Buffer.from(base64, "base64");
  if (!bytes.length || bytes.length > limit || bytes.toString("base64") !== base64) return null;
  if (ext === ".pdf") {
    if (
      !bytes.subarray(0, 5).equals(Buffer.from("%PDF-")) ||
      !/%%EOF\s*$/.test(bytes.subarray(-1024).toString("latin1"))
    )
      return null;
  } else if (ext === ".docx") {
    if (!(await isDocx(bytes))) return null;
  } else {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (text.includes("\0")) return null;
    if (ext === ".json") return { bytes, ext, profile: fromJsonResume(JSON.parse(text)) };
  }
  return { bytes, ext };
}

type Registration = { row: ProfileImportSource } | { reason: "invalid" | "storage" | "failed" };

/** Save the selected original under a fresh key. Only the label uses the caller's name. */
export async function registerMaterialFile(
  db: Database,
  personId: string,
  file: MaterialFile,
): Promise<Registration> {
  const checked = await readMaterialFile(file).catch(() => null);
  if (!checked) return { reason: "invalid" };
  const { bytes, ext, profile } = checked;
  let key: string | undefined;
  let readyToCommit = false;
  try {
    const source: NewImportSourceSpec = {
      kind: profile ? "file_json_resume" : "file_document",
      label: file.name,
      ref: "inline:resume.json",
    };
    if (isStorageConfigured()) {
      const target = `${IMPORT_STORED_OBJECT_KEY_PREFIX}${personId}/resume-${randomUUID()}${ext}`;
      const uploaded = await uploadFile(
        target,
        bytes,
        IMPORT_SEAT_CONTENT_TYPES[ext],
        "profile_import_sources.ref",
      );
      key = uploaded.key;
      source.ref = key;
    } else if (profile) {
      source.draft = { fragment: profileToImportFragment(profile), resolved: {} };
    } else return { reason: "storage" };

    // The inner writer runs in a savepoint. Until this callback returns
    // successfully, the outer transaction cannot have attempted COMMIT.
    const row = await withTransaction(db, async (tx) => {
      const [created] = await createImportSources(tx, {
        personId,
        sources: [source],
        thumbnails: true,
      });
      if (!created) throw new Error("material registration returned no row");
      readyToCommit = true;
      return created;
    });
    return { row };
  } catch {
    // A lost PUT or COMMIT reply leaves the outcome unknown. The nightly
    // sweep also picks up failed deletes, only after checking live references.
    if (key && !readyToCommit) await deleteFile(key).catch(() => {});
    return { reason: "failed" };
  }
}
