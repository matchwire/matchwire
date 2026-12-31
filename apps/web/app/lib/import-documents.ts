/**
 * The one vocabulary of document formats the import trays stage as
 * `file_document` sources — shared by both registration servers (the real
 * gate), the file seat (its honest mirror), and mirrored by the worker's
 * extension-dispatched text extraction (`import-source-shared.ts`), so the
 * four surfaces move together. All of these require object storage: the
 * worker re-reads bytes by key, and there is no synchronous direct-parse
 * path (bytes must never ride the request or the queue).
 */
export const IMPORT_DOCUMENT_EXTENSIONS = [".pdf", ".docx", ".txt", ".md"] as const;

const IMPORT_DOCUMENT_CONTENT_TYPES: Record<(typeof IMPORT_DOCUMENT_EXTENSIONS)[number], string> = {
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".txt": "text/plain",
  ".md": "text/markdown",
};

export const IMPORT_JSON_RESUME_EXTENSION = ".json" as const;

/** Every extension a file seat can take, each with the MIME type its picker also lists. */
const IMPORT_SEAT_CONTENT_TYPES: Record<ImportSeatExtension, string> = {
  [IMPORT_JSON_RESUME_EXTENSION]: "application/json",
  ...IMPORT_DOCUMENT_CONTENT_TYPES,
};

export type ImportSeatExtension =
  | typeof IMPORT_JSON_RESUME_EXTENSION
  | (typeof IMPORT_DOCUMENT_EXTENSIONS)[number];

/**
 * One file seat: the face it is on and the deployment it runs in. JSON Resume
 * is taken where the face stages it (the candidate's faces), documents only
 * where there is object storage to keep them.
 */
export interface ImportSeat {
  acceptJson: boolean;
  storageConfigured: boolean;
}

/**
 * The extensions one seat takes, in the order they are said. Empty means the
 * face has no file seat at all. The seat's `accept`, the verdict on a picked
 * or dropped name and the formats a refusal lists are all read from this one
 * answer, so none of the three can name a format the others do not.
 */
export function importSeatExtensions(seat: ImportSeat): ImportSeatExtension[] {
  return [
    ...(seat.acceptJson ? ([IMPORT_JSON_RESUME_EXTENSION] as const) : []),
    ...(seat.storageConfigured ? IMPORT_DOCUMENT_EXTENSIONS : []),
  ];
}

/** The seat's `accept` attribute: each extension it takes, then that extension's MIME type. */
export function importFileAccept(seat: ImportSeat): string {
  return importSeatExtensions(seat)
    .flatMap((extension) => [extension, IMPORT_SEAT_CONTENT_TYPES[extension]])
    .join(",");
}

/** The formats a seat takes as a refusal lists them: `.json / .pdf / …`. */
export function importSeatFormats(seat: ImportSeat): string {
  return importSeatExtensions(seat).join(" / ");
}

/** Whether a seat takes a file of this name — the name alone decides, never the content. */
export function importSeatTakes(seat: ImportSeat, name: string): boolean {
  const kind = importFileKind(name);
  if (kind === "file_json_resume") return seat.acceptJson;
  return kind === "file_document" && seat.storageConfigured;
}

/** Lowercased extension of a display name when it is a document format, else null. */
export function importDocumentExtension(
  name: string,
): (typeof IMPORT_DOCUMENT_EXTENSIONS)[number] | null {
  const lower = name.toLowerCase();
  return IMPORT_DOCUMENT_EXTENSIONS.find((extension) => lower.endsWith(extension)) ?? null;
}

/**
 * What a registration takes a staged file's name for: JSON Resume when it
 * ends in `.json`, a document when it ends in one of
 * {@link IMPORT_DOCUMENT_EXTENSIONS}, and nothing (null) otherwise — a name
 * with no extension included. The registration server's verdict and a face
 * that turns a file away before the send both read this one function, so no
 * name passes one and is refused for its format by the other.
 */
export function importFileKind(name: string): "file_json_resume" | "file_document" | null {
  if (name.toLowerCase().endsWith(IMPORT_JSON_RESUME_EXTENSION)) return "file_json_resume";
  return importDocumentExtension(name) === null ? null : "file_document";
}

/** The stored object's content type for a document display name. */
export function importDocumentContentType(name: string): string {
  const extension = importDocumentExtension(name);
  return extension === null ? "application/octet-stream" : IMPORT_DOCUMENT_CONTENT_TYPES[extension];
}

/**
 * Document size cap (.pdf/.docx/.txt/.md — 10 MB: résumé PDFs embed images
 * and routinely exceed the JSON cap; 10 MB is the realistic S3-upload
 * ceiling, and the worker truncates extracted text anyway). Here, beside the
 * extension vocabulary, so a face that stages one file can say so before the
 * send; the server's check stays authoritative.
 */
export const IMPORT_DOCUMENT_MAX_BYTES = 10 * 1024 * 1024;

/**
 * How many sources — files, URLs, pasted texts and connector picks together —
 * one registration takes. Here so the staging face and both registration
 * servers read one number; the servers' count stays authoritative.
 */
export const IMPORT_SOURCES_MAX_PER_REQUEST = 10;

/**
 * One file of a submission as a registration server takes it: the name the
 * person gave it, the bytes counted as it arrived, and the way to its content.
 * A registration judges on `name` and `size` and calls `read` only for a file
 * it is about to store, one at a time, letting the bytes go before the next —
 * so what a batch holds in memory is one file, never the batch.
 */
export interface StagedImportFile {
  name: string;
  size: number;
  read(): Promise<Uint8Array>;
}

export const IMPORT_FILE_FIELD = "file";

/**
 * The text field that carries the names of a submission's files: one JSON
 * array of strings, in the order of the `file` parts.
 *
 * A file's name does not travel in its part's header. The browser writes a
 * name there with only a line break and a double quote escaped, and the
 * router reads the body back inside the browser before it is sent — with a
 * reader that takes a backslash for an escape. A name ending in a backslash
 * stops the send, and any other backslash is lost or halved before the server
 * sees it. A text field's value is not in a header, and JSON carries every
 * character of a name through any reader on the way.
 */
export const IMPORT_FILE_NAMES_FIELD = "fileNames";

/**
 * The most bytes of one file's name. Over what a file system lets a name be;
 * a longer one was not picked from a disk.
 */
export const IMPORT_FILE_NAME_MAX_BYTES = 1024;

/**
 * Put `files` into `form` the way the import routes read them: each under a
 * placeholder header name that says nothing, and their real names together in
 * {@link IMPORT_FILE_NAMES_FIELD}. The one way a submission is given files,
 * called once for a form with all of them.
 */
export function appendImportFiles(form: FormData, files: readonly File[]): void {
  files.forEach((file, index) => {
    form.append(IMPORT_FILE_FIELD, file, `f${index}`);
  });
  form.set(IMPORT_FILE_NAMES_FIELD, JSON.stringify(files.map((file) => file.name)));
}

/**
 * The names a submission states for its `count` files, or null when what it
 * states cannot be taken: not the JSON array of that many names, a name that
 * is empty, too long or carries a NUL. `stated` is the field's value, absent
 * when the field was. Nothing is guessed from a null — the submission is
 * refused. A lone surrogate is read as the replacement character, as a form
 * encoding would have sent it.
 */
export function readImportFileNames(stated: string | undefined, count: number): string[] | null {
  if (stated === undefined) return count === 0 ? [] : null;
  let names: unknown;
  try {
    names = JSON.parse(stated);
  } catch {
    return null;
  }
  if (!Array.isArray(names) || names.length !== count) return null;
  const read: string[] = [];
  for (const name of names) {
    if (typeof name !== "string" || name === "" || name.includes("\u0000")) return null;
    // Encoding replaces a lone surrogate; decoding gives the name back whole.
    const bytes = new TextEncoder().encode(name);
    if (bytes.byteLength > IMPORT_FILE_NAME_MAX_BYTES) return null;
    read.push(new TextDecoder().decode(bytes));
  }
  return read;
}

/**
 * Why a face turns a picked file away for its size alone, before anything is
 * sent: it holds no bytes at all, or more than the per-file limit. Null when
 * the size passes. Every face that stages a file reads this one function, so
 * the card and the rail refuse the same files; the registration servers
 * refuse them too, for a page that did not ask.
 */
export function importFileSizeRefusal(size: number): "empty_file" | "file_too_large" | null {
  if (size === 0) return "empty_file";
  return size > IMPORT_DOCUMENT_MAX_BYTES ? "file_too_large" : null;
}

/** Why the staging face left something out, in the order it happened. */
export type ImportStagingRefusal =
  | { kind: "unsupported_file" | "empty_file" | "file_too_large"; name: string }
  | { kind: "too_many" };

/**
 * Decide what one pick or drop adds to `seat`'s staging list, which already
 * holds `stagedCount` sources. Each file is judged on its format first, then
 * on its size, and is refused for the first of the two it fails — a file in a
 * format the seat does not take is told so and nothing else. A refused file
 * never takes a slot; the rest fill the remaining slots in the order given
 * and everything past the last slot is left out under one `too_many`.
 */
export function admitImportFiles<T extends { name: string; size: number }>(
  picked: readonly T[],
  stagedCount: number,
  seat: ImportSeat,
): { admitted: T[]; refusals: ImportStagingRefusal[] } {
  const refusals: ImportStagingRefusal[] = [];
  const sized: T[] = [];
  for (const file of picked) {
    const kind = importSeatTakes(seat, file.name)
      ? importFileSizeRefusal(file.size)
      : "unsupported_file";
    if (kind !== null) {
      refusals.push({ kind, name: file.name });
    } else {
      sized.push(file);
    }
  }
  const admitted = admitImportSlots(sized, stagedCount);
  if (admitted.length < sized.length) refusals.push({ kind: "too_many" });
  return { admitted, refusals };
}

/** The leading part of `added` that still fits beside `stagedCount` staged sources. */
export function admitImportSlots<T>(added: readonly T[], stagedCount: number): T[] {
  return added.slice(0, Math.max(0, IMPORT_SOURCES_MAX_PER_REQUEST - stagedCount));
}
