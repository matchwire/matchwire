import { describe, expect, it } from "vitest";
import type { ImageSize } from "./avatar-crop";
import { sniffAvatarImage, verifyAvatarSource } from "./avatar-image";

/** Structurally minimal headers — the sniffer reads no further than these. */

function writeU32BE(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = (value >>> 24) & 0xff;
  bytes[offset + 1] = (value >>> 16) & 0xff;
  bytes[offset + 2] = (value >>> 8) & 0xff;
  bytes[offset + 3] = value & 0xff;
}

function pngBytes({ width, height }: ImageSize): Uint8Array {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0, 0, 0, 13], 8);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  writeU32BE(bytes, 16, width);
  writeU32BE(bytes, 20, height);
  return bytes;
}

function jpegBytes({ width, height }: ImageSize): Uint8Array {
  // SOI, one APP0 segment, then an SOF0 frame header.
  const bytes = new Uint8Array(2 + 18 + 19);
  bytes.set([0xff, 0xd8], 0);
  bytes.set([0xff, 0xe0, 0x00, 0x10], 2); // APP0, length 16 (14 payload bytes follow)
  bytes.set([0xff, 0xc0, 0x00, 0x11, 0x08], 20); // SOF0, length 17, precision 8
  bytes[25] = (height >>> 8) & 0xff;
  bytes[26] = height & 0xff;
  bytes[27] = (width >>> 8) & 0xff;
  bytes[28] = width & 0xff;
  bytes[29] = 0x03; // three components
  return bytes;
}

function webpShell(chunk: string, payload: number[]): Uint8Array {
  const bytes = new Uint8Array(20 + payload.length);
  bytes.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  bytes[4] = 12 + payload.length; // file size (unchecked by the sniffer)
  bytes.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  for (let i = 0; i < 4; i += 1) bytes[12 + i] = chunk.charCodeAt(i);
  bytes[16] = payload.length;
  bytes.set(payload, 20);
  return bytes;
}

function webpVp8Bytes({ width, height }: ImageSize): Uint8Array {
  return webpShell("VP8 ", [
    0x00,
    0x00,
    0x00, // frame tag
    0x9d,
    0x01,
    0x2a, // start code
    width & 0xff,
    (width >>> 8) & 0x3f,
    height & 0xff,
    (height >>> 8) & 0x3f,
  ]);
}

function webpVp8lBytes({ width, height }: ImageSize): Uint8Array {
  const bits = (width - 1) | ((height - 1) << 14);
  return webpShell("VP8L", [
    0x2f,
    bits & 0xff,
    (bits >>> 8) & 0xff,
    (bits >>> 16) & 0xff,
    (bits >>> 24) & 0xff,
  ]);
}

function webpVp8xBytes({ width, height }: ImageSize): Uint8Array {
  const w = width - 1;
  const h = height - 1;
  return webpShell("VP8X", [
    0x00,
    0x00,
    0x00,
    0x00,
    w & 0xff,
    (w >>> 8) & 0xff,
    (w >>> 16) & 0xff,
    h & 0xff,
    (h >>> 8) & 0xff,
    (h >>> 16) & 0xff,
  ]);
}

const text = (value: string): Uint8Array => new TextEncoder().encode(value);

describe("sniffAvatarImage", () => {
  it.each([
    ["PNG", pngBytes({ width: 640, height: 480 }), { format: "png", width: 640, height: 480 }],
    ["JPEG", jpegBytes({ width: 1024, height: 768 }), { format: "jpeg", width: 1024, height: 768 }],
    [
      "WebP lossy",
      webpVp8Bytes({ width: 800, height: 600 }),
      { format: "webp", width: 800, height: 600 },
    ],
    [
      "WebP lossless",
      webpVp8lBytes({ width: 512, height: 512 }),
      { format: "webp", width: 512, height: 512 },
    ],
    [
      "WebP extended",
      webpVp8xBytes({ width: 2048, height: 1536 }),
      { format: "webp", width: 2048, height: 1536 },
    ],
  ] as const)("reads format and header dimensions from %s", (_name, bytes, expected) => {
    expect(sniffAvatarImage(bytes)).toEqual(expected);
  });

  it.each([
    ["SVG", text('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')],
    ["GIF", text("GIF89a\x10\x00\x10\x00")],
    ["HTML", text("<!doctype html><html><body>not an image</body></html>")],
    ["random bytes", new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])],
    ["empty", new Uint8Array(0)],
    ["JPEG SOI only (truncated)", new Uint8Array([0xff, 0xd8, 0xff])],
    [
      "PNG signature with wrong first chunk",
      (() => {
        const bytes = pngBytes({ width: 10, height: 10 });
        bytes.set([0x49, 0x44, 0x41, 0x54], 12); // IDAT where IHDR must be
        return bytes;
      })(),
    ],
    ["WebP with unknown chunk", webpShell("ALPH", [0, 0, 0, 0, 0, 0, 0, 0, 0, 0])],
    [
      "WebP lossy with a broken start code",
      (() => {
        const bytes = webpVp8Bytes({ width: 64, height: 64 });
        bytes[23] = 0x00;
        return bytes;
      })(),
    ],
  ] as const)("rejects %s as null", (_name, bytes) => {
    expect(sniffAvatarImage(bytes)).toBeNull();
  });

  it("renamed extensions change nothing — only bytes matter", () => {
    // The caller never passes a file name; a GIF pretending to be .png still fails.
    expect(sniffAvatarImage(text("GIF87a whatever"))).toBeNull();
    expect(sniffAvatarImage(pngBytes({ width: 2, height: 2 }))).toMatchObject({ format: "png" });
  });
});

describe("verifyAvatarSource", () => {
  it("accepts images within the source bound", () => {
    expect(verifyAvatarSource(pngBytes({ width: 2048, height: 2048 }))).toEqual({
      ok: true,
      image: { format: "png", width: 2048, height: 2048 },
    });
  });

  it.each([
    ["width", jpegBytes({ width: 2049, height: 100 })],
    ["height", webpVp8xBytes({ width: 100, height: 2049 })],
  ] as const)("refuses a header-declared %s over the bound as image_dimensions", (_axis, bytes) => {
    expect(verifyAvatarSource(bytes)).toEqual({ ok: false, error: "image_dimensions" });
  });

  it("refuses unrecognized content as unsupported_format", () => {
    expect(verifyAvatarSource(text("<svg/>"))).toEqual({
      ok: false,
      error: "unsupported_format",
    });
  });
});
