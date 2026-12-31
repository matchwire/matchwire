import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type PutObjectCommandInput,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { randomUUID } from "node:crypto";
import type { StoredFileColumn } from "./stored-file-columns";

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} must be set`);
  return value;
}

/** The env vars that gate the storage feature (ADR-0050). */
const REQUIRED_ENV = ["S3_BUCKET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"] as const;

/**
 * Whether object storage is configured in this environment.
 * Never throws — callers use it to DEGRADE features (e.g. the import tray
 * parses JSON Resume files synchronously and disables document upload when
 * self-hosters run without S3), not to fail them.
 */
export function isStorageConfigured(): boolean {
  return REQUIRED_ENV.every((name) => {
    const value = process.env[name];
    return value !== undefined && value !== "";
  });
}

/**
 * An S3-compatible client + bucket, read from the environment. The same code runs
 * against Railway Buckets (managed), a self-hosted S3-compatible server, Cloudflare R2, or AWS S3 —
 * only the env values differ. See ADR-0050. Lazily created ONCE per process
 * because the SDK client is
 * connection-pooling and thread-safe, so per-call construction was waste.
 */
let cachedClient: { s3: S3Client; bucket: string } | null = null;

function client(): { s3: S3Client; bucket: string } {
  if (cachedClient !== null) return cachedClient;
  const bucket = env("S3_BUCKET");
  const s3 = new S3Client({
    // An empty string reads as unset for both (a blank line in an env file).
    region: process.env.S3_REGION || "auto",
    // Unset for AWS; set to the provider endpoint for Railway Buckets / a self-hosted server / R2.
    endpoint: process.env.S3_ENDPOINT || undefined,
    // Path-style addressing works everywhere (self-hosted servers and Railway need it). Opt into
    // virtual-hosted-style with S3_FORCE_PATH_STYLE=false.
    forcePathStyle: process.env.S3_FORCE_PATH_STYLE !== "false",
    credentials: {
      accessKeyId: env("S3_ACCESS_KEY_ID"),
      secretAccessKey: env("S3_SECRET_ACCESS_KEY"),
    },
  });
  cachedClient = { s3, bucket };
  return cachedClient;
}

/** The four calls this module makes on the store. */
export type StorageOperation = "get" | "put" | "delete" | "list";

/**
 * The one error a store call throws. Its sentence is the operation and a
 * closed word — `storage get failed (store_404, NoSuchKey)` — and it carries
 * nothing else: no cause, and no field of the client's error. A store writes
 * its own sentence into the error it answers with and may name the key there;
 * the key names a person's or organization's id and the original file name,
 * and the worker log, the queue row and the monitoring service all copy an
 * exception's message as written (ADR-0020). The caller still holds the key
 * it passed.
 */
export class StorageError extends Error {
  readonly operation: StorageOperation;
  /** What failed, in closed words: see {@link storageFailureWord}. */
  readonly word: string;
  constructor(operation: StorageOperation, word: string) {
    super(`storage ${operation} failed (${word})`);
    this.name = "StorageError";
    this.operation = operation;
    this.word = word;
  }
}

/** A store's error name, when it is nothing but letters and digits. */
const STORE_ERROR_NAME = /^[A-Za-z0-9]{1,64}$/;
/** The names the client gives an answer it could not read: they say nothing. */
const UNREAD_ANSWER_NAMES = new Set(["Unknown", "UnknownError"]);
/** A runtime error code (`ECONNREFUSED`, `ENOTFOUND`, `ERR_…`). */
const RUNTIME_ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

function field(value: unknown, name: string): unknown {
  return value !== null && typeof value === "object" ? Reflect.get(value, name) : undefined;
}

/**
 * Name what the client threw without reading its message.
 *
 * - `store_<status>` — the store answered with an error; its error name
 *   follows when that is letters and digits alone (`store_403, AccessDenied`).
 * - `store_unreachable, <code>` — no answer, or one cut mid-body; the code is
 *   the runtime's (`ECONNREFUSED`), or `timeout` when it gave none and the
 *   error is a timeout by name.
 * - `store_unknown` — anything else.
 */
function storageFailureWord(error: unknown): string {
  const status = field(field(error, "$metadata"), "httpStatusCode");
  if (typeof status === "number" && Number.isInteger(status)) {
    const name = field(error, "name");
    return typeof name === "string" && STORE_ERROR_NAME.test(name) && !UNREAD_ANSWER_NAMES.has(name)
      ? `store_${status}, ${name}`
      : `store_${status}`;
  }
  // The code first: the client renames a dropped connection to a timeout.
  for (const code of [field(error, "code"), field(field(error, "cause"), "code")]) {
    if (typeof code === "string" && RUNTIME_ERROR_CODE.test(code)) {
      return `store_unreachable, ${code}`;
    }
  }
  return field(error, "name") === "TimeoutError" ? "store_unreachable, timeout" : "store_unknown";
}

/** Run one store call; whatever it throws leaves as a {@link StorageError}. */
async function storeCall<T>(operation: StorageOperation, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof StorageError) throw error;
    throw new StorageError(operation, storageFailureWord(error));
  }
}

export type UploadBody = PutObjectCommandInput["Body"];

/**
 * Upload an object (e.g. a resume PDF). A random suffix keeps the key
 * unguessable; the stored key is returned. Objects are private — hand out a
 * presigned URL via {@link getDownloadUrl} only to authorized users (ADR-0050).
 *
 * Name the column that the caller writes the returned key to. Nothing reads the
 * argument at run time: its type refuses a column that the nightly removal of
 * unnamed files does not read, because that run would delete the file a day
 * later.
 */
export async function uploadFile(
  key: string,
  body: UploadBody,
  contentType: string,
  _column: StoredFileColumn,
): Promise<{ key: string }> {
  const { s3, bucket } = client();
  const finalKey = withRandomSuffix(key);
  await storeCall("put", () =>
    s3.send(
      new PutObjectCommand({ Bucket: bucket, Key: finalKey, Body: body, ContentType: contentType }),
    ),
  );
  return { key: finalKey };
}

/**
 * Read an object's body back as UTF-8 text. Import workers re-read uploaded
 * resume files by key; queue payloads contain IDs only, so bodies never ride
 * the queue. Throws a {@link StorageError} when the object is missing, the
 * store is unreachable or the answer has no body; callers map that to their
 * own failure vocabulary.
 */
export async function getFileText(key: string): Promise<string> {
  const { s3, bucket } = client();
  return await storeCall("get", async () => {
    const result = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    if (result.Body === undefined) throw new StorageError("get", "store_no_body");
    return await result.Body.transformToString("utf-8");
  });
}

/**
 * Read an object's body back as raw bytes. Import workers re-read uploaded
 * PDFs by key; queue payloads contain IDs only, so bytes never ride the
 * queue. Unlike {@link getFileText}, this makes no UTF-8 assumption, so it is
 * the correct reader for binary documents (PDF). Throws a {@link StorageError}
 * under the same contract as `getFileText`.
 */
export async function getFileBytes(key: string): Promise<Uint8Array> {
  const { s3, bucket } = client();
  return await storeCall("get", async () => {
    const result = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    if (result.Body === undefined) throw new StorageError("get", "store_no_body");
    return await result.Body.transformToByteArray();
  });
}

/**
 * A time-limited presigned GET URL for an object. Issue only to authorized
 * users. With `attachmentFilename`, the signed response carries a download
 * Content-Disposition under that name (RFC 5987-encoded, so non-ASCII
 * display names survive) instead of rendering inline.
 */
export async function getDownloadUrl(
  key: string,
  expiresInSeconds = 3600,
  options: { attachmentFilename?: string } = {},
): Promise<string> {
  const { s3, bucket } = client();
  return getSignedUrl(
    s3,
    new GetObjectCommand({
      Bucket: bucket,
      Key: key,
      ...(options.attachmentFilename !== undefined && {
        ResponseContentDisposition: attachmentDisposition(options.attachmentFilename),
      }),
    }),
    { expiresIn: expiresInSeconds },
  );
}

/** `attachment` disposition with an ASCII fallback and the RFC 5987 UTF-8 form. */
export function attachmentDisposition(filename: string): string {
  const fallback = filename.replace(/[^\w.-]/g, "_") || "download";
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

export async function deleteFile(key: string): Promise<void> {
  const { s3, bucket } = client();
  await storeCall("delete", () => s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key })));
}

/** One stored object as a listing names it. */
export interface StoredFile {
  key: string;
  /** When the store wrote the object; undefined when the listing gives no time. */
  lastModified: Date | undefined;
}

export interface StoredFileList {
  files: StoredFile[];
}

/**
 * List stored objects, optionally under a prefix. Follows `ListObjectsV2`
 * continuation tokens, so the result is complete even past the API's
 * 1000-keys-per-page limit.
 */
export async function listFiles(prefix?: string): Promise<StoredFileList> {
  const { s3, bucket } = client();
  const files: StoredFile[] = [];
  let continuationToken: string | undefined;
  do {
    const token = continuationToken;
    const res = await storeCall("list", () =>
      s3.send(
        new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }),
      ),
    );
    for (const obj of res.Contents ?? []) {
      if (obj.Key) files.push({ key: obj.Key, lastModified: obj.LastModified });
    }
    continuationToken = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (continuationToken !== undefined);
  return { files };
}

function withRandomSuffix(key: string): string {
  const suffix = randomUUID().slice(0, 8);
  const dot = key.lastIndexOf(".");
  if (dot === -1) return `${key}-${suffix}`;
  return `${key.slice(0, dot)}-${suffix}${key.slice(dot)}`;
}
