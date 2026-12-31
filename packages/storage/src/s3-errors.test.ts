import { S3Client } from "@aws-sdk/client-s3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  deleteFile,
  getFileBytes,
  getFileText,
  listFiles,
  StorageError,
  type StorageOperation,
  uploadFile,
} from "./s3";

// Lives in its own file (own module instance) for the same reason as
// s3-pagination.test.ts: this suite sets the env and so creates the cached S3
// client, which must not leak into s3.test.ts's env-gating assertions.

/** Marker strings standing in for a person's id, an original file name and a bucket. */
const MARK_ID = "marker-person-id-9c1e";
const MARK_NAME = "marker-original-filename";
const MARK_BUCKET = "marker-bucket";
const MARKS = [MARK_ID, MARK_NAME, MARK_BUCKET];
const KEY = `imports/${MARK_ID}/${MARK_NAME}.pdf`;
/** A store's sentence that names who was refused which resource. */
const NAMING = `User is not authorized to perform: s3:GetObject on resource: "arn:aws:s3:::${MARK_BUCKET}/${KEY}"`;

type Send = typeof S3Client.prototype.send;

function sendAnswering(result: unknown) {
  return vi
    .spyOn(S3Client.prototype, "send")
    .mockImplementation((async () => result) as unknown as Send);
}

function sendThrowing(thrown: unknown) {
  return vi.spyOn(S3Client.prototype, "send").mockImplementation((async () => {
    throw thrown;
  }) as unknown as Send);
}

async function rejectionOf(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected the promise to reject");
}

/** Every string an exception carries: message, stack, and every own field, enumerable or not. */
function everyText(error: Error): string {
  const own = Object.fromEntries(
    Object.getOwnPropertyNames(error).map((name) => [name, Reflect.get(error, name)]),
  );
  return [error.message, error.stack ?? "", JSON.stringify(own)].join("\n");
}

/** What the client throws when the store answers with an error: its sentence, name and fields. */
function answered(status: number, name: string, message = NAMING): Error {
  return Object.assign(new Error(message), {
    name,
    $fault: "client",
    $metadata: { httpStatusCode: status, requestId: MARK_ID },
    Code: name,
    Resource: `/${MARK_BUCKET}/${KEY}`,
    BucketName: MARK_BUCKET,
    Key: KEY,
  });
}

/** What the client throws when no answer came: the runtime's error, the host in its sentence. */
function unanswered(code: unknown, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(`connect ${String(code)} ${MARK_BUCKET}.${MARK_ID}:443`), {
    code,
    hostname: `${MARK_BUCKET}.${MARK_ID}`,
    $metadata: { attempts: 3, totalRetryDelay: 120 },
    ...extra,
  });
}

const THROWN: Array<{ shape: string; thrown: unknown; word: string }> = [
  { shape: "404 with a name", thrown: answered(404, "NoSuchKey"), word: "store_404, NoSuchKey" },
  {
    shape: "403 naming the resource",
    thrown: answered(403, "AccessDenied"),
    word: "store_403, AccessDenied",
  },
  {
    shape: "500",
    thrown: answered(500, "InternalError"),
    word: "store_500, InternalError",
  },
  { shape: "503", thrown: answered(503, "SlowDown"), word: "store_503, SlowDown" },
  {
    shape: "an answer the client could not read",
    thrown: answered(502, "Unknown", "UnknownError"),
    word: "store_502",
  },
  {
    shape: "an error name that is not letters and digits",
    thrown: answered(403, `Denied/${KEY}`),
    word: "store_403",
  },
  {
    shape: "an error name longer than a name",
    thrown: answered(400, "A".repeat(65)),
    word: "store_400",
  },
  {
    shape: "a status that is no number",
    thrown: Object.assign(answered(403, "AccessDenied"), {
      $metadata: { httpStatusCode: `403 ${KEY}` },
    }),
    word: "store_unknown",
  },
  {
    shape: "a status that is no whole number",
    thrown: Object.assign(answered(404, "NoSuchKey"), { $metadata: { httpStatusCode: 404.5 } }),
    word: "store_unknown",
  },
  {
    shape: "no answer, the code on the error",
    thrown: unanswered("ECONNREFUSED"),
    word: "store_unreachable, ECONNREFUSED",
  },
  {
    shape: "no answer, the code on the cause",
    thrown: new TypeError(`fetch failed ${MARK_NAME}`, { cause: unanswered("ENOTFOUND") }),
    word: "store_unreachable, ENOTFOUND",
  },
  {
    shape: "no answer in time",
    thrown: Object.assign(new Error(`timed out reading ${KEY}`), { name: "TimeoutError" }),
    word: "store_unreachable, timeout",
  },
  {
    shape: "a dropped connection the client renamed to a timeout",
    thrown: unanswered("ECONNRESET", { name: "TimeoutError" }),
    word: "store_unreachable, ECONNRESET",
  },
  {
    shape: "a code that is no code",
    thrown: unanswered(`refused ${KEY}`),
    word: "store_unknown",
  },
  { shape: "a thrown string", thrown: `could not read ${KEY}`, word: "store_unknown" },
];

const CALLS: Array<{ call: string; operation: StorageOperation; run: () => Promise<unknown> }> = [
  {
    call: "uploadFile",
    operation: "put",
    run: () => uploadFile(KEY, "body", "application/pdf", "profile_import_sources.ref"),
  },
  { call: "getFileText", operation: "get", run: () => getFileText(KEY) },
  { call: "getFileBytes", operation: "get", run: () => getFileBytes(KEY) },
  { call: "deleteFile", operation: "delete", run: () => deleteFile(KEY) },
  { call: "listFiles", operation: "list", run: () => listFiles(`imports/${MARK_ID}/`) },
];

function expectClosed(error: Error, operation: StorageOperation, word: string) {
  expect(error).toBeInstanceOf(StorageError);
  expect(error.message).toBe(`storage ${operation} failed (${word})`);
  expect(error).toMatchObject({ operation, word });
  expect(error.cause).toBeUndefined();
  for (const mark of MARKS) expect(everyText(error)).not.toContain(mark);
}

describe("a store call throws the operation and a closed word, never the store's sentence", () => {
  beforeEach(() => {
    process.env.S3_BUCKET = MARK_BUCKET;
    process.env.S3_ACCESS_KEY_ID = "key";
    process.env.S3_SECRET_ACCESS_KEY = "secret";
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.S3_BUCKET;
    delete process.env.S3_ACCESS_KEY_ID;
    delete process.env.S3_SECRET_ACCESS_KEY;
  });

  for (const { call, operation, run } of CALLS) {
    it.each(THROWN)(`${call}: $shape`, async ({ thrown, word }) => {
      const send = sendThrowing(thrown);
      const error = await rejectionOf(run());

      expect(send).toHaveBeenCalledTimes(1);
      expectClosed(error, operation, word);
    });
  }

  it("an answer without a body is its own word, for both readers", async () => {
    sendAnswering({});

    expectClosed(await rejectionOf(getFileText(KEY)), "get", "store_no_body");
    expectClosed(await rejectionOf(getFileBytes(KEY)), "get", "store_no_body");
  });

  it("a body cut while it is read is named like an answer that never came", async () => {
    const cut = async () => {
      throw unanswered("ECONNRESET");
    };
    sendAnswering({ Body: { transformToString: cut, transformToByteArray: cut } });

    expectClosed(await rejectionOf(getFileText(KEY)), "get", "store_unreachable, ECONNRESET");
    expectClosed(await rejectionOf(getFileBytes(KEY)), "get", "store_unreachable, ECONNRESET");
  });

  it("a body that is present is read through the same substituted path", async () => {
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
    const send = sendAnswering({
      Body: {
        transformToString: async () => "resume text",
        transformToByteArray: async () => bytes,
      },
    });

    await expect(getFileText(KEY)).resolves.toBe("resume text");
    await expect(getFileBytes(KEY)).resolves.toBe(bytes);
    expect(send).toHaveBeenCalledTimes(2);
  });
});
