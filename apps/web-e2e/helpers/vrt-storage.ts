import {
  CreateBucketCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { crc32, deflateSync } from "node:zlib";
import { VRT_STORAGE_S3 } from "./storage.ts";

/**
 * The VRT lane's object store: fixed-key fixtures in the dev object
 * store the lane's web servers read through the SAME `VRT_STORAGE_S3` values
 * (helpers/storage.ts), so the seed and the server cannot disagree on
 * endpoint, bucket or credentials.
 *
 * Why not `@matchwire/storage`'s `uploadFile`: it appends a random suffix to
 * every key (unguessable objects are the product's contract), while a VRT
 * fixture must sit at the exact ref the seeded row names — the presigned
 * `<img src>` and the download redirect are computed from that ref. So this
 * file talks to the SDK directly, and only ever to the loopback endpoint the
 * shared pin declares.
 */

let cachedClient: S3Client | null = null;

function client(): S3Client {
  if (cachedClient !== null) return cachedClient;
  cachedClient = new S3Client({
    endpoint: VRT_STORAGE_S3.S3_ENDPOINT,
    region: VRT_STORAGE_S3.S3_REGION,
    forcePathStyle: VRT_STORAGE_S3.S3_FORCE_PATH_STYLE === "true",
    credentials: {
      accessKeyId: VRT_STORAGE_S3.S3_ACCESS_KEY_ID,
      secretAccessKey: VRT_STORAGE_S3.S3_SECRET_ACCESS_KEY,
    },
  });
  return cachedClient;
}

/**
 * Get-or-create the lane's bucket. The CI object store boots bare (no
 * `objectstore-init` one-shot), and a dev machine's only carries the buckets
 * compose provisioned — neither knows `mw-vrt` until the seed asks for it.
 */
export async function ensureVrtBucket(): Promise<void> {
  const Bucket = VRT_STORAGE_S3.S3_BUCKET;
  try {
    await client().send(new HeadBucketCommand({ Bucket }));
    return;
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
  // The SDK stamps the client's region (`auto`) as the LocationConstraint.
  // The dev server accepts any location; a server configured with one region
  // would have to be mirrored in VRT_STORAGE_S3.S3_REGION.
  await client().send(new CreateBucketCommand({ Bucket }));
}

/** Put `body` at exactly `key` (idempotent: a re-run overwrites the same bytes). */
export async function putVrtObject(
  key: string,
  body: Uint8Array,
  contentType: string,
): Promise<void> {
  await client().send(
    new PutObjectCommand({
      Bucket: VRT_STORAGE_S3.S3_BUCKET,
      Key: key,
      Body: body,
      ContentType: contentType,
    }),
  );
}

/** The stored object's content type and size — the seed's presence assertion. */
export async function headVrtObject(
  key: string,
): Promise<{ contentType: string | undefined; contentLength: number | undefined }> {
  const head = await client().send(
    new HeadObjectCommand({ Bucket: VRT_STORAGE_S3.S3_BUCKET, Key: key }),
  );
  return { contentType: head.ContentType, contentLength: head.ContentLength };
}

function isNotFound(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { name, $metadata } = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  return name === "NotFound" || name === "NoSuchBucket" || $metadata?.httpStatusCode === 404;
}

// ---- fixtures ---------------------------------------------------------------
// Generated, not committed: a binary PNG in git is unreviewable, and the
// pixels the shots pin are a function of this code alone. The bytes may
// differ across zlib versions; the decoded image never does.

/** A4 proportions (1 : 1.414) at a width close to the shelf card's box. */
const THUMBNAIL_WIDTH = 320;
const THUMBNAIL_HEIGHT = 452;

/**
 * A page-one crop of a "résumé": white paper, a dark title bar, a lighter
 * subtitle, then body lines of varying length. `MaterialVisual` shows the top
 * 96px band (`object-cover object-top`), so the title sits inside it.
 */
export function vrtThumbnailPng(): Uint8Array {
  const bars: Array<{ y: number; h: number; x: number; w: number; tone: number }> = [
    { y: 28, h: 16, x: 24, w: 156, tone: 80 },
    { y: 56, h: 6, x: 24, w: 116, tone: 150 },
  ];
  const bodyWidths = [272, 240, 256, 200, 272, 224, 264, 176, 248, 272, 232, 208, 272, 160];
  bodyWidths.forEach((w, index) => {
    bars.push({ y: 84 + index * 16, h: 5, x: 24, w, tone: 196 });
  });
  return encodeGrayPng(THUMBNAIL_WIDTH, THUMBNAIL_HEIGHT, (x, y) => {
    for (const bar of bars) {
      if (y >= bar.y && y < bar.y + bar.h && x >= bar.x && x < bar.x + bar.w) return bar.tone;
    }
    return 255;
  });
}

/**
 * The stored original: the smallest document PDF readers accept (one empty
 * A4 page, no xref — readers rebuild it). Never rendered by a shot; the
 * download link is a route on the app that 302s to this object's presign.
 */
export const VRT_ORIGINAL_PDF: Uint8Array = new TextEncoder().encode(
  [
    "%PDF-1.4",
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
    "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >> endobj",
    "trailer << /Root 1 0 R >>",
    "%%EOF",
    "",
  ].join("\n"),
);

const PNG_SIGNATURE = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** 8-bit greyscale PNG (colour type 0), filter 0 on every scanline. */
function encodeGrayPng(
  width: number,
  height: number,
  pixel: (x: number, y: number) => number,
): Uint8Array {
  const scanlineBytes = width + 1;
  const raw = Buffer.alloc(scanlineBytes * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * scanlineBytes;
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) raw[row + 1 + x] = pixel(x, y);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // greyscale
  ihdr[10] = 0; // deflate
  ihdr[11] = 0; // adaptive filtering (every line declares filter 0)
  ihdr[12] = 0; // no interlace
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function pngChunk(type: string, data: Buffer): Buffer {
  const lengthBytes = Buffer.alloc(4);
  lengthBytes.writeUInt32BE(data.length, 0);
  const typeBytes = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])) >>> 0, 0);
  return Buffer.concat([lengthBytes, typeBytes, data, crc]);
}
