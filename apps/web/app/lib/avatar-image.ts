import { AVATAR_MAX_SOURCE_DIMENSION_PX, type AvatarImageFormat } from "@matchwire/schema";

/**
 * Decode-free avatar source inspection: magic bytes decide the format and the
 * header's declared dimensions bound the size — the stored content type is
 * derived from these bytes, never from the client's file name (ADR-0157).
 * Pure functions so the whole matrix is table-testable.
 */

export interface SniffedAvatarImage {
  format: AvatarImageFormat;
  width: number;
  height: number;
}

export type AvatarSourceVerdict =
  | { ok: true; image: SniffedAvatarImage }
  | { ok: false; error: "unsupported_format" | "image_dimensions" };

function isOverSourceBound(image: SniffedAvatarImage) {
  return (
    image.width > AVATAR_MAX_SOURCE_DIMENSION_PX || image.height > AVATAR_MAX_SOURCE_DIMENSION_PX
  );
}

/** Sniff + bound in one verdict, mapping straight onto the action's error vocabulary. */
export function verifyAvatarSource(bytes: Uint8Array): AvatarSourceVerdict {
  const image = sniffAvatarImage(bytes);
  if (image === null) return { ok: false, error: "unsupported_format" };
  if (isOverSourceBound(image)) {
    return { ok: false, error: "image_dimensions" };
  }
  return { ok: true, image };
}

/**
 * The sniffed format + header dimensions of a JPEG/PNG/WebP byte stream, or
 * `null` for anything else (SVG, GIF, HTML, truncated or malformed headers).
 */
export function sniffAvatarImage(bytes: Uint8Array): SniffedAvatarImage | null {
  return sniffPng(bytes) ?? sniffJpeg(bytes) ?? sniffWebp(bytes);
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function sniffPng(bytes: Uint8Array): SniffedAvatarImage | null {
  const hasNoPngHeader =
    bytes.length < 24 ||
    !PNG_SIGNATURE.every((byte, index) => bytes[index] === byte) ||
    // The first chunk must be IHDR: width and height are its first two fields.
    readAscii(bytes, 12, 4) !== "IHDR";
  if (hasNoPngHeader) return null;
  const width = readU32BE(bytes, 16);
  const height = readU32BE(bytes, 20);
  if (width === 0 || height === 0) return null;
  return { format: "png", width, height };
}

function isStandaloneMarker(marker: number) {
  return marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8);
}

function sniffJpeg(bytes: Uint8Array): SniffedAvatarImage | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  // Walk the segment chain to the first frame header (SOFn) and read its
  // declared dimensions; give up cleanly on any malformed structure.
  let offset = 2;
  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    const marker = bytes[offset + 1];
    if (marker === undefined) return null;
    if (marker === 0xff) {
      // Fill byte padding before a marker.
      offset += 1;
      continue;
    }
    // Standalone markers carry no length field.
    if (isStandaloneMarker(marker)) {
      offset += 2;
      continue;
    }
    if (marker === 0xd9 || offset + 3 >= bytes.length) return null;
    const length = readU16BE(bytes, offset + 2);
    if (length < 2) return null;
    const isSof =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      if (offset + 8 >= bytes.length) return null;
      const height = readU16BE(bytes, offset + 5);
      const width = readU16BE(bytes, offset + 7);
      if (width === 0 || height === 0) return null;
      return { format: "jpeg", width, height };
    }
    offset += 2 + length;
  }
  return null;
}

function sniffWebp(bytes: Uint8Array): SniffedAvatarImage | null {
  const hasNoWebpHeader =
    bytes.length < 16 || readAscii(bytes, 0, 4) !== "RIFF" || readAscii(bytes, 8, 4) !== "WEBP";
  if (hasNoWebpHeader) return null;
  const chunk = readAscii(bytes, 12, 4);
  if (chunk === "VP8 ") {
    // Lossy: 3-byte frame tag, 3-byte start code, then 14-bit dimensions.
    if (bytes.length < 30 || bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a)
      return null;
    const width = readU16LE(bytes, 26) & 0x3fff;
    const height = readU16LE(bytes, 28) & 0x3fff;
    if (width === 0 || height === 0) return null;
    return { format: "webp", width, height };
  }
  if (chunk === "VP8L") {
    // Lossless: signature byte, then two 14-bit dimension-minus-one fields.
    if (bytes.length < 25 || bytes[20] !== 0x2f) return null;
    const bits = readU32LE(bytes, 21);
    const width = (bits & 0x3fff) + 1;
    const heightMinusOne = (bits >>> 14) & 0x3fff;
    const height = heightMinusOne + 1;
    return { format: "webp", width, height };
  }
  if (chunk === "VP8X") {
    // Extended: 4 flag/reserved bytes, then 24-bit canvas-size-minus-one fields.
    if (bytes.length < 30) return null;
    const width = readU24LE(bytes, 24) + 1;
    const height = readU24LE(bytes, 27) + 1;
    return { format: "webp", width, height };
  }
  return null;
}

function readAscii(bytes: Uint8Array, offset: number, length: number): string {
  let out = "";
  for (let i = 0; i < length; i += 1) {
    const byte = bytes[offset + i];
    if (byte === undefined) return "";
    out += String.fromCharCode(byte);
  }
  return out;
}

function readU16BE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
}

function readU16LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);
}

function readU24LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8) | ((bytes[offset + 2] ?? 0) << 16);
}

function readU32BE(bytes: Uint8Array, offset: number): number {
  return (
    (((bytes[offset] ?? 0) << 24) |
      ((bytes[offset + 1] ?? 0) << 16) |
      ((bytes[offset + 2] ?? 0) << 8) |
      (bytes[offset + 3] ?? 0)) >>>
    0
  );
}

function readU32LE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] ?? 0) |
      ((bytes[offset + 1] ?? 0) << 8) |
      ((bytes[offset + 2] ?? 0) << 16) |
      ((bytes[offset + 3] ?? 0) << 24)) >>>
    0
  );
}
