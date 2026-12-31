import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const publicDir = join(here, "..", "public");

/** Width/height from the PNG IHDR chunk (bytes 16–24, big-endian). */
const pngSize = (path: string): [number, number] => {
  const png = readFileSync(path);
  return [png.readUInt32BE(16), png.readUInt32BE(20)];
};

const PUBLIC_FILES = [
  "og-image.png",
  "og-image-ja.png",
  "og-image-zh-hans.png",
  "og-image-zh-hant.png",
];

describe("app og-image assets", () => {
  it.each(PUBLIC_FILES)("%s is 1200×630", (publicFile) => {
    expect(pngSize(join(publicDir, publicFile))).toEqual([1200, 630]);
  });
});
