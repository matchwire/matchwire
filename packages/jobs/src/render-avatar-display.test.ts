import { createCanvas, loadImage } from "@napi-rs/canvas";
import { AVATAR_TARGET_SIZE_PX } from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import { renderAvatarDisplayRaster } from "./render-avatar-display";

/** The REAL canvas decode/encode; settling the raster on a row is the integration lane's. */

/** Real encoded PNG bytes at the given dimensions (what the upload lane stores). */
function pngBytes(width: number, height: number): Uint8Array {
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#c04030";
  ctx.fillRect(0, 0, width, height);
  return new Uint8Array(canvas.toBuffer("image/png"));
}

describe("renderAvatarDisplayRaster", () => {
  it("cover-crops a non-square original to a square JPEG at the target size", async () => {
    const raster = await renderAvatarDisplayRaster(pngBytes(800, 600));
    // JPEG magic — the delivered format is fixed regardless of the source's.
    expect([raster[0], raster[1]]).toEqual([0xff, 0xd8]);
    const decoded = await loadImage(Buffer.from(raster));
    expect(decoded.width).toBe(AVATAR_TARGET_SIZE_PX);
    expect(decoded.height).toBe(AVATAR_TARGET_SIZE_PX);
  });

  it("throws on undecodable bytes", async () => {
    await expect(renderAvatarDisplayRaster(new Uint8Array([1, 2, 3, 4]))).rejects.toThrow();
  });
});
