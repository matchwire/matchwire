import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IMPORT_PASTE_MAX_CHARS } from "@matchwire/schema";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BODY_LIMIT_CUT, isBodyLimitCut } from "../server-body-limit";
import {
  IMPORT_BODY_FIELD_MAX_BYTES,
  IMPORT_BODY_FIELDS_MAX_BYTES,
  IMPORT_BODY_FIELDS_MAX_COUNT,
  ImportBodyRefusedError,
  openUnnamed,
  readImportBody,
  withImportBody,
} from "./import-body.server";
import {
  appendImportFiles,
  IMPORT_DOCUMENT_MAX_BYTES,
  IMPORT_FILE_FIELD,
  IMPORT_FILE_NAME_MAX_BYTES,
  IMPORT_FILE_NAMES_FIELD,
  IMPORT_SOURCES_MAX_PER_REQUEST,
} from "./lib/import-documents";

/**
 * The import routes' body reader over multipart bodies written by hand, so
 * each case decides its own parts, sizes and where the body breaks. A file
 * part's `file` is the name the submission states for it; the part's header
 * carries a placeholder, as the faces send it. Files
 * are spooled under a directory this file owns; the handles are watched
 * through the reader's `open` seam, which wraps the real opener.
 */

const MIB = 1024 * 1024;
const BOUNDARY = "----probe-boundary";
const TYPE = `multipart/form-data; boundary=${BOUNDARY}`;
/** The size a generated file is sent in. */
const CHUNK_BYTES = 64 * 1024;

type Part =
  | { field: string; value: string }
  | { field: string; file: string; bytes: Uint8Array; type?: string }
  | { field: string; file: string; size: number };

let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "mw-import-body-test-"));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const text = (value: string) => new TextEncoder().encode(value);

/** The name a part states for a file of the batch, or null for a part the reader takes for none. */
const batchFileName = (part: Part): string | null =>
  "file" in part && part.field === IMPORT_FILE_FIELD && part.file !== "" ? part.file : null;

const isBatchFile = (part: Part) => batchFileName(part) !== null;

/** The names field as the faces state it for `parts`. */
const namesOf = (parts: Part[]) =>
  JSON.stringify(parts.map(batchFileName).filter((name) => name !== null));

const field = (name: string, value: string) =>
  text(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);

/**
 * The body's chunks, generated as they are pulled. `names` is the value of
 * the names field, sent ahead of the parts so a body cut short still states
 * it; null leaves the field out.
 */
function* chunksOf(parts: Part[], closing: boolean, names: string | null): Generator<Uint8Array> {
  if (names !== null) yield field(IMPORT_FILE_NAMES_FIELD, names);
  let files = 0;
  for (const part of parts) {
    if ("value" in part) {
      yield text(
        `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${part.field}"\r\n\r\n${part.value}\r\n`,
      );
      continue;
    }
    const type = "type" in part && part.type !== undefined ? part.type : "application/pdf";
    // The header never carries the stated name: a batch file goes under a placeholder.
    const header = isBatchFile(part) ? `f${files++}` : part.file;
    yield text(
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${part.field}"; filename="${header}"\r\nContent-Type: ${type}\r\n\r\n`,
    );
    if ("bytes" in part) yield part.bytes;
    else {
      // Each chunk is its own allocation: a reader that kept them would hold the file.
      for (let left = part.size; left > 0; left -= CHUNK_BYTES) {
        yield new Uint8Array(Math.min(left, CHUNK_BYTES)).fill(0x61);
      }
    }
    yield text("\r\n");
  }
  if (closing) yield text(`--${BOUNDARY}--\r\n`);
}

interface BodyOptions {
  /** Leave the closing boundary out and end the stream: a body cut short. */
  truncated?: boolean;
  /** Fail the stream with this once every part has been sent. */
  failWith?: Error;
  onChunk?: () => void;
  /**
   * The names field's value in place of the one that fits the parts; null
   * sends no names field. A body with no batch file sends none by itself.
   */
  names?: string | null;
}

function post(
  parts: Part[],
  { truncated = false, failWith, onChunk, names }: BodyOptions = {},
): Request {
  const stated = names !== undefined ? names : parts.some(isBatchFile) ? namesOf(parts) : null;
  const chunks = chunksOf(parts, !truncated && failWith === undefined, stated);
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = chunks.next();
      if (!next.done) {
        onChunk?.();
        controller.enqueue(next.value);
      } else if (failWith !== undefined) controller.error(failWith);
      else controller.close();
    },
  });
  return new Request("http://app.test/profile", {
    method: "POST",
    headers: { "Content-Type": TYPE },
    body,
    duplex: "half",
  } as RequestInit);
}

/** The reader's options with every handle it opens kept for the case to look at. */
function watched(open: (dir: string) => Promise<FileHandle> = openUnnamed) {
  const handles: FileHandle[] = [];
  return {
    handles,
    options: {
      dir,
      open: async (where: string) => {
        const handle = await open(where);
        handles.push(handle);
        return handle;
      },
    },
  };
}

/** A closed handle has given its descriptor back. */
const closed = (handle: FileHandle) => handle.fd === -1;
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** A submission as the runtime's own form encoding writes it; each call is a fresh body. */
const submission = (sent: FormData) =>
  new Request("http://app.test/profile", { method: "POST", body: sent });

/** A submission of `names`, as the faces build it; file `index` holds the byte `index`. */
function submissionOf(names: string[]): Request {
  const sent = new FormData();
  appendImportFiles(
    sent,
    names.map((name, index) => new File([new Uint8Array([index])], name)),
  );
  return submission(sent);
}

/** U+0001 to U+001F and U+007F. */
const CONTROL_CHARACTERS = [
  ...Array.from({ length: 0x1f }, (_, index) => String.fromCharCode(index + 1)),
  "\u007f",
];

/** A name as it is kept: a lone surrogate reads as the replacement character. */
const kept = (name: string) => new TextDecoder().decode(new TextEncoder().encode(name));

/** Names made mostly of what a header, a quoted string or JSON treats specially. */
const awkwardName = fc
  .array(
    fc.oneof(
      { weight: 4, arbitrary: fc.constantFrom("\\", '"', "%", ";", "=", " ", "/", "%22", "%0A") },
      { weight: 2, arbitrary: fc.constantFrom(...CONTROL_CHARACTERS) },
      { weight: 2, arbitrary: fc.string({ unit: "binary", maxLength: 3 }) },
      { weight: 1, arbitrary: fc.constantFrom("Resume", "é", "😀", "\ud83d", "\ude00") },
      { weight: 1, arbitrary: fc.constantFrom("a", ".pdf") },
    ),
    { minLength: 1, maxLength: 12 },
  )
  .map((pieces) => pieces.join(""))
  .filter((name) => name !== "" && !name.includes("\u0000"));

describe("a file of a multipart body", () => {
  it("is spooled whole at exactly the document limit and read back as it was sent", async () => {
    const bytes = new Uint8Array(IMPORT_DOCUMENT_MAX_BYTES);
    for (let index = 0; index < bytes.byteLength; index += 4093) bytes[index] = index % 251;
    const { handles, options } = watched();
    const body = await readImportBody(
      post([
        { field: "_action", value: "register-imports" },
        { field: "file", file: "Résumé.pdf", bytes },
      ]),
      options,
    );
    expect(body.files.map(({ name, size }) => ({ name, size }))).toEqual([
      { name: "Résumé.pdf", size: IMPORT_DOCUMENT_MAX_BYTES },
    ]);
    expect(body.filesBeyondBatch).toBe(0);
    expect([...body.form.entries()]).toEqual([["_action", "register-imports"]]);
    const read = await body.files[0]?.read();
    expect(read?.byteLength).toBe(IMPORT_DOCUMENT_MAX_BYTES);
    expect(sha(read ?? new Uint8Array())).toBe(sha(bytes));
    // Reading does not consume the file: the registration may read it once, a retry again.
    expect(sha((await body.files[0]?.read()) ?? new Uint8Array())).toBe(sha(bytes));
    expect(handles).toHaveLength(1);
    await body.close();
  });

  it("is counted whole over the limit, and no more than the limit and one byte of it is written", async () => {
    const { handles, options } = watched();
    const body = await readImportBody(
      post([{ field: "file", file: "over.pdf", size: IMPORT_DOCUMENT_MAX_BYTES + 2 }]),
      options,
    );
    expect(body.files[0]?.size).toBe(IMPORT_DOCUMENT_MAX_BYTES + 2);
    expect((await handles[0]?.stat())?.size).toBe(IMPORT_DOCUMENT_MAX_BYTES + 1);
    expect((await body.files[0]?.read())?.byteLength).toBe(IMPORT_DOCUMENT_MAX_BYTES + 1);
    await body.close();
  });

  it("is counted whole far over the limit while the reader holds none of it", async () => {
    const size = 512 * MIB;
    const { handles, options } = watched();
    global.gc?.();
    const before = process.memoryUsage().arrayBuffers;
    let peak = before;
    const body = await readImportBody(
      post([{ field: "file", file: "huge.pdf", size }], {
        onChunk: () => {
          peak = Math.max(peak, process.memoryUsage().arrayBuffers);
        },
      }),
      options,
    );
    expect(body.files[0]?.size).toBe(size);
    // What is on disk is the limit and one byte of the 512 MiB.
    expect((await handles[0]?.stat())?.size).toBe(IMPORT_DOCUMENT_MAX_BYTES + 1);
    // The body's bytes went through the reader without piling up in it.
    expect(peak - before).toBeLessThan(size / 2);
    await body.close();
  });

  it("keeps the order files were sent in, and each file's own bytes", async () => {
    const parts: Part[] = Array.from({ length: 5 }, (_, index) => ({
      field: "file",
      file: `cv-${index}.pdf`,
      bytes: new Uint8Array(100_000 + index).fill(index + 1),
    }));
    const body = await readImportBody(post(parts), { dir });
    expect(body.files.map(({ name, size }) => [name, size])).toEqual(
      parts.map((_part, index) => [`cv-${index}.pdf`, 100_000 + index]),
    );
    for (const [index, file] of body.files.entries()) {
      const read = await file.read();
      expect(read.every((byte) => byte === index + 1)).toBe(true);
    }
    await body.close();
  });

  it("has the name the submission states for it: backslashes, quotes and line breaks stay", async () => {
    const names = [
      "tail\\",
      "\\",
      "a\\\\b.pdf",
      "a\\\\\\b",
      "one\\slash.txt",
      'a\\\\"b\\.pdf',
      'q"\\.pdf',
      '\\"q.pdf',
      'my "final" cv.pdf',
      "two\nlines\r.pdf",
    ];
    const body = await readImportBody(submissionOf(names), { dir });
    expect(body.files.map(({ name }) => name)).toEqual(names);
    // Each name is on the file it was sent with.
    expect(await Promise.all(body.files.map((file) => file.read()))).toEqual(
      names.map((_, index) => new Uint8Array([index])),
    );
    await body.close();
  });

  it("has the name the submission states for it when the name carries a control character", async () => {
    for (const character of CONTROL_CHARACTERS) {
      const names = [`a${character}b.pdf`, "after.pdf"];
      const body = await readImportBody(submissionOf(names), { dir });
      expect(body.files.map(({ name }) => name)).toEqual(names);
      await body.close();
    }
  });

  it("has the name the submission states for it, whatever a file can be called", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(awkwardName, { minLength: 1, maxLength: 3 }), async (names) => {
        const body = await readImportBody(submissionOf(names), { dir });
        try {
          expect(body.files.map(({ name }) => name)).toEqual(names.map(kept));
        } finally {
          await body.close();
        }
      }),
      { numRuns: 500 },
    );
  });

  it("never takes its name from the part's header", async () => {
    const sent = new FormData();
    sent.append(IMPORT_FILE_FIELD, new File([new Uint8Array([1])], "ignored.pdf"), "header.exe");
    sent.set(IMPORT_FILE_NAMES_FIELD, JSON.stringify(["stated.pdf"]));
    const body = await readImportBody(submission(sent), { dir });
    expect(body.files.map(({ name }) => name)).toEqual(["stated.pdf"]);
    await body.close();
  });

  it("takes a name of the longest size and refuses one byte more", async () => {
    const longest = "€"
      .repeat(Math.floor(IMPORT_FILE_NAME_MAX_BYTES / 3))
      .padEnd(Math.floor(IMPORT_FILE_NAME_MAX_BYTES / 3) + (IMPORT_FILE_NAME_MAX_BYTES % 3), "a");
    expect(Buffer.byteLength(longest)).toBe(IMPORT_FILE_NAME_MAX_BYTES);
    const body = await readImportBody(submissionOf([longest]), { dir });
    expect(body.files.map(({ name }) => name)).toEqual([longest]);
    await body.close();
    await expect(readImportBody(submissionOf([`${longest}a`]), { dir })).rejects.toBeInstanceOf(
      ImportBodyRefusedError,
    );
  });

  it("is no file when it has no name or comes in another field, and none of it is kept", async () => {
    const { handles, options } = watched();
    const body = await readImportBody(
      post([
        // A file input left empty, as a browser sends it.
        { field: "file", file: "", bytes: new Uint8Array(), type: "application/octet-stream" },
        { field: "avatar", file: "face.png", size: 2 * MIB },
        { field: "file", file: "kept.pdf", bytes: new Uint8Array([1, 2, 3]) },
      ]),
      options,
    );
    expect(body.files.map(({ name, size }) => [name, size])).toEqual([["kept.pdf", 3]]);
    expect(body.filesBeyondBatch).toBe(0);
    expect([...body.form.keys()]).toEqual([]);
    expect(handles).toHaveLength(1);
    await body.close();
  });
});

describe("the files of one batch", () => {
  it("are spooled up to the batch count; the rest are counted and none of them kept", async () => {
    const { handles, options } = watched();
    const parts: Part[] = Array.from({ length: 12 }, (_, index) => ({
      field: "file",
      file: `cv-${index}.pdf`,
      size: MIB,
    }));
    const body = await readImportBody(post(parts), options);
    expect(IMPORT_SOURCES_MAX_PER_REQUEST).toBe(10);
    expect(body.files.map(({ name }) => name)).toEqual(
      Array.from({ length: 10 }, (_, index) => `cv-${index}.pdf`),
    );
    expect(body.filesBeyondBatch).toBe(2);
    expect(handles).toHaveLength(10);
    await body.close();
  });

  it("are refused, with every file let go, unless the body states one name for each", async () => {
    const parts: Part[] = [
      { field: "file", file: "a.pdf", bytes: new Uint8Array([1]) },
      { field: "file", file: "b.pdf", bytes: new Uint8Array([2]) },
    ];
    const statements: Array<[string, string | null]> = [
      ["no names field", null],
      ["not JSON", "a.pdf,b.pdf"],
      ["JSON cut short", '["a.pdf","b.p'],
      ["not an array", '{"0":"a.pdf","1":"b.pdf"}'],
      ["a name too few", '["a.pdf"]'],
      ["a name too many", '["a.pdf","b.pdf","c.pdf"]'],
      ["a name that is no string", '["a.pdf",2]'],
      ["an empty name", '["a.pdf",""]'],
      ["a name with a NUL", '["a.pdf","b\\u0000.pdf"]'],
    ];
    for (const [what, names] of statements) {
      const { handles, options } = watched();
      await expect(readImportBody(post(parts, { names }), options), what).rejects.toBeInstanceOf(
        ImportBodyRefusedError,
      );
      expect(handles, what).toHaveLength(2);
      expect(handles.every(closed), what).toBe(true);
    }
  });

  it("are refused when the stated names were cut at the field limit, though what is left still reads", async () => {
    const { handles, options } = watched();
    const parts: Part[] = [{ field: "file", file: "a.pdf", bytes: new Uint8Array([1]) }];
    // JSON may end in whitespace: the cut leaves a list that still names the file.
    const names = `["a.pdf"]${" ".repeat(IMPORT_BODY_FIELD_MAX_BYTES)}`;
    await expect(readImportBody(post(parts, { names }), options)).rejects.toBeInstanceOf(
      ImportBodyRefusedError,
    );
    expect(handles.every(closed)).toBe(true);
    const inside = await readImportBody(post(parts, { names: '["a.pdf"]   ' }), { dir });
    expect(inside.files.map(({ name }) => name)).toEqual(["a.pdf"]);
    await inside.close();
  });

  it("read half a surrogate pair in a stated name as the replacement character", async () => {
    const parts: Part[] = [{ field: "file", file: "x", bytes: new Uint8Array([1]) }];
    const body = await readImportBody(post(parts, { names: '["a\\ud83db.pdf"]' }), { dir });
    expect(body.files.map(({ name }) => name)).toEqual(["a\ufffdb.pdf"]);
    await body.close();
  });

  it("are refused when the names are stated twice, or stated for a body with no file", async () => {
    const twice = new FormData();
    appendImportFiles(twice, [new File([new Uint8Array([1])], "a.pdf")]);
    twice.append(IMPORT_FILE_NAMES_FIELD, JSON.stringify(["b.pdf"]));
    await expect(readImportBody(submission(twice), { dir })).rejects.toBeInstanceOf(
      ImportBodyRefusedError,
    );
    await expect(
      readImportBody(
        post([{ field: "url", value: "https://example.com" }], { names: '["a.pdf"]' }),
        {
          dir,
        },
      ),
    ).rejects.toBeInstanceOf(ImportBodyRefusedError);
  });

  it("count a file past the batch among the names, and take a body with no file and no names", async () => {
    const eleven = Array.from({ length: 11 }, (_, index) => `cv-${index}.pdf`);
    const body = await readImportBody(submissionOf(eleven), { dir });
    expect(body.files.map(({ name }) => name)).toEqual(eleven.slice(0, 10));
    expect(body.filesBeyondBatch).toBe(1);
    await body.close();

    const none = new FormData();
    appendImportFiles(none, []);
    none.set("url", "https://example.com");
    const empty = await readImportBody(submission(none), { dir });
    expect(empty.files).toEqual([]);
    expect([...empty.form.keys()]).toEqual(["url"]);
    const bare = await readImportBody(post([{ field: "url", value: "https://example.com" }]), {
      dir,
    });
    expect(bare.files).toEqual([]);
  });
});

describe("the temp area", () => {
  const batch: Part[] = [
    { field: "file", file: "a.pdf", size: 300_000 },
    { field: "file", file: "b.pdf", size: 300_000 },
  ];

  it("holds no named file while a body is in use, and no open file once it is closed", async () => {
    const { handles, options } = watched();
    const body = await readImportBody(post(batch), options);
    expect(await readdir(dir)).toEqual([]);
    expect(handles).toHaveLength(2);
    expect(handles.some(closed)).toBe(false);
    expect((await body.files[1]?.read())?.byteLength).toBe(300_000);

    await body.close();
    expect(handles.every(closed)).toBe(true);
    expect(await readdir(dir)).toEqual([]);
    await expect(body.files[0]?.read()).rejects.toThrow();
    // Closing again is nothing.
    await body.close();
  });

  it("is let go of when the action throws, returns or answers with a thrown response", async () => {
    for (const outcome of ["throws", "returns", "responds"] as const) {
      const { handles, options } = watched();
      const response = new Response(null, { status: 302 });
      const settled = await withImportBody(
        post(batch),
        async (body) => {
          expect(body.files).toHaveLength(2);
          if (outcome === "throws") throw new Error("the action failed");
          if (outcome === "responds") throw response;
          return "done";
        },
        options,
      ).then(
        (value) => ({ value }),
        (thrown: unknown) => ({ thrown }),
      );
      expect(settled).toEqual(
        outcome === "returns"
          ? { value: "done" }
          : { thrown: outcome === "responds" ? response : new Error("the action failed") },
      );
      expect(handles).toHaveLength(2);
      expect(handles.every(closed)).toBe(true);
      expect(await readdir(dir)).toEqual([]);
    }
  });

  it("is let go of when the body ends before its closing boundary", async () => {
    const { handles, options } = watched();
    await expect(readImportBody(post(batch, { truncated: true }), options)).rejects.toThrow(
      "Unexpected end of form",
    );
    expect(handles).toHaveLength(2);
    expect(handles.every(closed)).toBe(true);
    expect(await readdir(dir)).toEqual([]);
  });

  it("is let go of when the body ends inside a file", async () => {
    const { handles, options } = watched();
    const request = new Request("http://app.test/profile", {
      method: "POST",
      headers: { "Content-Type": TYPE },
      body: text(
        `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="cut.pdf"\r\nContent-Type: application/pdf\r\n\r\nhalf a fi`,
      ),
    });
    await expect(readImportBody(request, options)).rejects.toThrow(/Unexpected end/);
    expect(handles).toHaveLength(1);
    expect(handles.every(closed)).toBe(true);
  });

  it("is let go of when the server cuts the body, and the cut stays the error the app knows", async () => {
    const { handles, options } = watched();
    const cut = new Error("request body over the route's limit");
    cut.name = BODY_LIMIT_CUT;
    const failure = await readImportBody(post(batch, { failWith: cut }), options).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBe(cut);
    expect(isBodyLimitCut(failure)).toBe(true);
    expect(handles).toHaveLength(2);
    expect(handles.every(closed)).toBe(true);
    expect(await readdir(dir)).toEqual([]);
  });

  it("fails the read when a file cannot be opened there, with the files before it let go", async () => {
    const full = Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    let opened = 0;
    const { handles, options } = watched(async (where) => {
      opened += 1;
      if (opened === 2) throw full;
      return await openUnnamed(where);
    });
    await expect(
      readImportBody(post([...batch, { field: "file", file: "c.pdf", size: 10 }]), options),
    ).rejects.toBe(full);
    expect(handles).toHaveLength(1);
    expect(handles.every(closed)).toBe(true);
  });

  it("fails the read when a file cannot be written there", async () => {
    const full = Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    const { handles, options } = watched(async (where) => {
      const handle = await openUnnamed(where);
      handle.write = (() => Promise.reject(full)) as unknown as FileHandle["write"];
      return handle;
    });
    await expect(readImportBody(post(batch), options)).rejects.toBe(full);
    expect(handles.length).toBeGreaterThan(0);
    expect(handles.every(closed)).toBe(true);
  });

  it("refuses a directory that does not exist instead of writing anywhere else", async () => {
    await expect(
      readImportBody(post(batch), { dir: join(dir, "no-such-directory") }),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("the text fields of a multipart body", () => {
  it("arrive as the form a browser's own encoding of them gives", async () => {
    const sent = new FormData();
    sent.append("_action", "register-imports");
    sent.append("url", "https://example.com/a");
    sent.append("paste", "First line\r\nSecond line");
    sent.append("url", "https://example.com/b");
    appendImportFiles(sent, [new File([new Uint8Array([1, 2, 3])], "Resume final.pdf")]);
    sent.append("empty", "");
    // The files and the field that states their names are not part of the form.
    const expected = [...sent.entries()].filter(
      ([name, value]) => typeof value === "string" && name !== IMPORT_FILE_NAMES_FIELD,
    );
    const body = await readImportBody(
      new Request("http://app.test/profile", { method: "POST", body: sent }),
      { dir },
    );
    expect([...body.form.entries()]).toEqual(expected);
    expect(body.form.getAll("url")).toEqual(["https://example.com/a", "https://example.com/b"]);
    expect(body.files.map(({ name, size }) => [name, size])).toEqual([["Resume final.pdf", 3]]);
    await body.close();
  });

  it("are cut at the field limit: an over-long paste stays over the paste limit", async () => {
    const body = await readImportBody(
      post([{ field: "paste", value: "€".repeat(IMPORT_BODY_FIELD_MAX_BYTES / 3 + 10) }]),
      { dir },
    );
    const kept = String(body.form.get("paste"));
    expect(Buffer.byteLength(kept)).toBeLessThanOrEqual(IMPORT_BODY_FIELD_MAX_BYTES + 3);
    expect(kept.length).toBeGreaterThan(IMPORT_PASTE_MAX_CHARS);
    await body.close();
  });

  it("are refused past the total limit, with the files before them let go", async () => {
    const { handles, options } = watched();
    const value = "x".repeat(IMPORT_BODY_FIELD_MAX_BYTES);
    const parts: Part[] = [
      { field: "file", file: "a.pdf", size: 1000 },
      ...Array.from({ length: 4 }, (): Part => ({ field: "paste", value })),
    ];
    // Four full fields and their names pass the total by the names alone.
    await expect(readImportBody(post(parts), options)).rejects.toBeInstanceOf(
      ImportBodyRefusedError,
    );
    expect(handles).toHaveLength(1);
    expect(handles.every(closed)).toBe(true);

    // Under the total the same fields are the form.
    const inside = await readImportBody(post(parts.slice(0, 4)), { dir });
    expect(inside.form.getAll("paste").map((kept) => String(kept).length)).toEqual([
      IMPORT_BODY_FIELD_MAX_BYTES,
      IMPORT_BODY_FIELD_MAX_BYTES,
      IMPORT_BODY_FIELD_MAX_BYTES,
    ]);
    await inside.close();
  });

  it("are refused past the field count", async () => {
    const parts = Array.from(
      { length: IMPORT_BODY_FIELDS_MAX_COUNT + 1 },
      (): Part => ({ field: "f", value: "" }),
    );
    await expect(readImportBody(post(parts), { dir })).rejects.toBeInstanceOf(
      ImportBodyRefusedError,
    );
    const inside = await readImportBody(post(parts.slice(1)), { dir });
    expect(inside.form.getAll("f")).toHaveLength(IMPORT_BODY_FIELDS_MAX_COUNT);
  });

  it("have limits over what the forms of the import routes can send", () => {
    /** One UTF-16 code unit is at most three UTF-8 bytes. */
    const BYTES_PER_CHAR = 3;
    // A paste at its limit is never cut, and a full batch of them fits the total.
    expect(IMPORT_BODY_FIELD_MAX_BYTES).toBeGreaterThanOrEqual(
      IMPORT_PASTE_MAX_CHARS * BYTES_PER_CHAR,
    );
    expect(IMPORT_BODY_FIELDS_MAX_BYTES).toBeGreaterThanOrEqual(
      IMPORT_SOURCES_MAX_PER_REQUEST * IMPORT_PASTE_MAX_CHARS * BYTES_PER_CHAR,
    );
    // The job brief's four long texts of ten thousand characters each.
    expect(IMPORT_BODY_FIELDS_MAX_BYTES).toBeGreaterThanOrEqual(4 * 10_000 * BYTES_PER_CHAR);
    // The names of a full batch, each at its limit and every byte of it
    // written as a six-character JSON escape, are never cut.
    expect(IMPORT_BODY_FIELD_MAX_BYTES).toBeGreaterThanOrEqual(
      IMPORT_SOURCES_MAX_PER_REQUEST * (IMPORT_FILE_NAME_MAX_BYTES * 6 + 3),
    );
  });
});

describe("a body that is not multipart", () => {
  it("is the form `request.formData()` gives, key for key and in order", async () => {
    const encoded = "_action=save&tag=a&note=%E4%B8%80%0D%0A%E4%BA%8C&tag=b&tag=&empty=";
    const request = () =>
      new Request("http://app.test/profile", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
        body: encoded,
      });
    const body = await readImportBody(request(), { dir });
    expect([...body.form.entries()]).toEqual([...(await request().formData()).entries()]);
    expect(body.form.getAll("tag")).toEqual(["a", "b", ""]);
    expect(body.files).toEqual([]);
    expect(body.filesBeyondBatch).toBe(0);
    await body.close();
  });

  it("keeps the names field out of the form, and is refused when it names a file", async () => {
    const urlencoded = (body: string) =>
      new Request("http://app.test/profile", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
        body,
      });
    const body = await readImportBody(urlencoded("_action=save&fileNames=%5B%5D"), { dir });
    expect([...body.form.keys()]).toEqual(["_action"]);
    await expect(
      readImportBody(urlencoded("_action=save&fileNames=%5B%22a.pdf%22%5D"), { dir }),
    ).rejects.toBeInstanceOf(ImportBodyRefusedError);
    await expect(
      readImportBody(urlencoded("fileNames=%5B%5D&fileNames=%5B%5D"), { dir }),
    ).rejects.toBeInstanceOf(ImportBodyRefusedError);
  });

  it("fails as `request.formData()` does for a body that is no form", async () => {
    const request = new Request("http://app.test/profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    await expect(readImportBody(request, { dir })).rejects.toBeInstanceOf(TypeError);
  });
});
