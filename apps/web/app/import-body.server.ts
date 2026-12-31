import { randomUUID } from "node:crypto";
import { type FileHandle, open, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import busboy from "busboy";
import {
  IMPORT_DOCUMENT_MAX_BYTES,
  IMPORT_FILE_FIELD,
  IMPORT_FILE_NAMES_FIELD,
  IMPORT_SOURCES_MAX_PER_REQUEST,
  readImportFileNames,
  type StagedImportFile,
} from "./lib/import-documents";

/**
 * How the four import routes (`/profile`, `/company`, `/jobs/new`,
 * `/jobs/:jobId/brief`) read a request body, in place of
 * `request.formData()`.
 *
 * `formData()` holds the whole body in memory before an action sees any of
 * it, and an import batch is up to ten files of 10 MiB. Here a multipart
 * body is parsed as it arrives: text fields are collected into a `FormData`,
 * and each file is written to the server's temp area chunk by chunk and read
 * back only when the registration stores it — one file at a time, so what a
 * batch holds in memory is one file and the fields.
 *
 * A spooled file has no name. It is opened, and its directory entry removed
 * before the first byte is written; the open handle is the only way to it.
 * Nothing readable is left in the temp area while the request runs, and
 * nothing at all once the handle is closed — by {@link ImportBody.close}, or
 * by the process ending, however it ends.
 *
 * A file's name is not read from its part's header. The submission states
 * the names of its files in one text field (`IMPORT_FILE_NAMES_FIELD`), in
 * the order of the parts, and a body whose statement does not fit its files
 * is refused: no name is ever guessed, and the header's own is never used
 * for a label or a storage key.
 *
 * A body in any other encoding carries no file and is read with
 * `formData()` as before; the production server holds such a body to the
 * default ceiling (`server-body-limit.ts`).
 */

const MIB = 1024 * 1024;

/** The most bytes kept of one text field; the rest of a longer value is dropped. */
export const IMPORT_BODY_FIELD_MAX_BYTES = MIB;

/**
 * The most bytes of text fields one body may carry, names and kept values
 * together. Immediate, never derived from the product's limits, for the
 * reason the route ceilings are: its test holds it over what the forms of
 * these routes can send.
 */
export const IMPORT_BODY_FIELDS_MAX_BYTES = 4 * MIB;

export const IMPORT_BODY_FIELDS_MAX_COUNT = 10_000;

/**
 * The most bytes written of one file: the document limit and one byte, so a
 * file over the limit is known to be over it. What follows is counted and
 * dropped.
 */
const SPOOL_MAX_BYTES = IMPORT_DOCUMENT_MAX_BYTES + 1;

/**
 * A body these routes do not take: text fields over their limits, or files
 * whose names it does not state one for one. The route answers 400.
 */
export class ImportBodyRefusedError extends Error {
  override name = "ImportBodyRefusedError";
}

export interface ImportBody {
  /**
   * The text fields, in the order they arrived. File parts are not in it,
   * nor is the field that states their names.
   */
  form: FormData;
  /**
   * The files of the `file` field, in the order they arrived — the first
   * {@link IMPORT_SOURCES_MAX_PER_REQUEST} of them — each under the name the
   * submission states for it. Each carries its whole counted size, though no
   * more than the document limit and one byte of it was kept.
   */
  files: StagedImportFile[];
  /** How many more such files the body carried; none of their bytes was kept. */
  filesBeyondBatch: number;
  /** Let go of every spooled file. Safe to call more than once. */
  close(): Promise<void>;
}

export interface ImportBodyOptions {
  /** Where files are spooled; the system temp area (`TMPDIR`) by default. */
  dir?: string;
  /** How a spool file is opened — the seam a test watches the handles through. */
  open?: (dir: string) => Promise<FileHandle>;
}

function statesMultipart(request: Request): boolean {
  const type = request.headers.get("content-type") ?? "";
  return type.split(";", 1)[0]?.trim().toLowerCase() === "multipart/form-data";
}

/** Open a file in `dir` and remove its name at once: from here the handle is the file. */
export async function openUnnamed(dir: string): Promise<FileHandle> {
  const path = join(dir, `mw-import-${randomUUID()}`);
  const handle = await open(path, "wx+", 0o600);
  try {
    await unlink(path);
  } catch (error) {
    await handle.close();
    throw error;
  }
  return handle;
}

async function writeAll(handle: FileHandle, bytes: Uint8Array, position: number): Promise<void> {
  let written = 0;
  while (written < bytes.byteLength) {
    const { bytesWritten } = await handle.write(
      bytes,
      written,
      bytes.byteLength - written,
      position + written,
    );
    written += bytesWritten;
  }
}

/** Write a file part to `handle` as it arrives, up to the spool limit, and count all of it. */
async function spool(part: Readable, handle: FileHandle): Promise<number> {
  let size = 0;
  for await (const chunk of part as AsyncIterable<Buffer>) {
    if (size < SPOOL_MAX_BYTES) {
      await writeAll(handle, chunk.subarray(0, SPOOL_MAX_BYTES - size), size);
    }
    size += chunk.byteLength;
  }
  return size;
}

/** A file as it was spooled: counted and kept, not yet under a name. */
interface Spooled {
  size: number;
  handle: FileHandle;
}

function stagedFile(name: string, { size, handle }: Spooled): StagedImportFile {
  return {
    name,
    size,
    read: async () => {
      const bytes = new Uint8Array(Math.min(size, SPOOL_MAX_BYTES));
      let read = 0;
      while (read < bytes.byteLength) {
        const { bytesRead } = await handle.read(bytes, read, bytes.byteLength - read, read);
        if (bytesRead === 0) throw new Error("import body: a spooled file ended early");
        read += bytesRead;
      }
      return bytes;
    },
  };
}

/**
 * A field's name as the browser's form encoding wrote it into a part's
 * header: a line feed, a carriage return and a double quote are sent as
 * `%0A`, `%0D` and `%22`. `request.formData()` reads them back; so does this.
 * The fields these routes read have plain names; a file's name does not come
 * this way at all.
 */
function unescapeName(name: string): string {
  return name.replace(/%0A/g, "\n").replace(/%0D/g, "\r").replace(/%22/g, '"');
}

/** Let a file part nothing will read flow away. */
function drop(part: Readable): void {
  part.resume();
}

/**
 * Read a request body the way the import routes need it. Call it after the
 * session check, and {@link ImportBody.close} the result when the action is
 * done with it — {@link withImportBody} does both ends.
 *
 * Rejects with {@link ImportBodyRefusedError} for text fields over the
 * limits above and for files the body does not name one for one, and with
 * the body's own failure otherwise: a malformed or
 * truncated body, the server's cut of a body over its ceiling (kept as it
 * is, so the app's error handler still knows it), or a temp area that cannot
 * be written. Nothing stays spooled after a rejection.
 */
export async function readImportBody(
  request: Request,
  { dir = tmpdir(), open: openSpool = openUnnamed }: ImportBodyOptions = {},
): Promise<ImportBody> {
  if (!statesMultipart(request) || request.body === null) {
    // No file comes this way, so names stated here are names for nothing.
    const form = await request.formData();
    const stated = form.getAll(IMPORT_FILE_NAMES_FIELD);
    form.delete(IMPORT_FILE_NAMES_FIELD);
    const [only] = stated;
    if (
      stated.length > 1 ||
      readImportFileNames(typeof only === "string" ? only : undefined, 0) === null
    ) {
      throw new ImportBodyRefusedError("import body: file names stated for a body with no file");
    }
    return { form, files: [], filesBeyondBatch: 0, close: async () => {} };
  }

  const handles: FileHandle[] = [];
  const close = async () => {
    await Promise.allSettled(handles.splice(0).map((handle) => handle.close()));
  };

  const form = new FormData();
  const slots: Array<Spooled | undefined> = [];
  let statedNames: string | undefined;
  const spooling: Promise<void>[] = [];
  let filesBeyondBatch = 0;
  let fieldBytes = 0;
  let failure: unknown;

  const parser = busboy({
    headers: { "content-type": request.headers.get("content-type") ?? "" },
    // A browser sends a file's name as the UTF-8 bytes it is, and whole.
    defParamCharset: "utf8",
    preservePath: true,
    limits: { fieldSize: IMPORT_BODY_FIELD_MAX_BYTES, fields: IMPORT_BODY_FIELDS_MAX_COUNT },
  });
  const fail = (error: unknown) => {
    failure ??= error;
    parser.destroy(error instanceof Error ? error : new Error(String(error)));
  };

  parser.on("field", (escapedName, value, info) => {
    const name = unescapeName(escapedName);
    fieldBytes += Buffer.byteLength(name) + Buffer.byteLength(value);
    if (fieldBytes > IMPORT_BODY_FIELDS_MAX_BYTES) {
      fail(new ImportBodyRefusedError("import body: text fields over the total limit"));
      return;
    }
    if (name !== IMPORT_FILE_NAMES_FIELD) {
      form.append(name, value);
      return;
    }
    // Stated once and whole: a second statement, or one cut at the field
    // limit, is not one to pair files with.
    if (statedNames !== undefined || info.valueTruncated) {
      fail(new ImportBodyRefusedError("import body: file names stated twice or cut short"));
      return;
    }
    statedNames = value;
  });
  parser.on("fieldsLimit", () => {
    fail(new ImportBodyRefusedError("import body: more text fields than the limit"));
  });
  parser.on("file", (field, part, info) => {
    // A body that breaks destroys the part it broke in with the body's error,
    // possibly before anything reads the part. The failure is reported once,
    // by the read of the body below; here it must only not go unheard.
    part.on("error", () => {});
    // A part whose header names nothing is no file; a file input left empty
    // is one such. That is all the header's name is read for.
    if (unescapeName(field) !== IMPORT_FILE_FIELD || (info.filename ?? "") === "") {
      drop(part);
      return;
    }
    if (slots.length >= IMPORT_SOURCES_MAX_PER_REQUEST) {
      filesBeyondBatch += 1;
      drop(part);
      return;
    }
    const slot = slots.length;
    slots.push(undefined);
    spooling.push(
      (async () => {
        const handle = await openSpool(dir);
        handles.push(handle);
        slots[slot] = { size: await spool(part, handle), handle };
      })().catch((error: unknown) => {
        // The part must not be left waiting for a reader that has gone.
        drop(part);
        fail(error);
      }),
    );
  });

  try {
    await pipeline(Readable.fromWeb(request.body as unknown as NodeWebReadableStream), parser);
  } catch (error) {
    failure ??= error;
  }
  await Promise.all(spooling);
  if (failure !== undefined) {
    await close();
    throw failure;
  }
  const spooled = slots.filter((file): file is Spooled => file !== undefined);
  // One name for every file the body carried, the ones past the batch too.
  const names = readImportFileNames(statedNames, spooled.length + filesBeyondBatch);
  if (names === null) {
    await close();
    throw new ImportBodyRefusedError("import body: files and their stated names do not pair");
  }
  return {
    form,
    files: spooled.map((file, index) => stagedFile(names[index] as string, file)),
    filesBeyondBatch,
    close,
  };
}

/** Read the body, hand it to `use`, and let go of every spooled file whatever `use` does. */
export async function withImportBody<T>(
  request: Request,
  use: (body: ImportBody) => Promise<T>,
  options?: ImportBodyOptions,
): Promise<T> {
  const body = await readImportBody(request, options);
  try {
    return await use(body);
  } finally {
    await body.close();
  }
}
