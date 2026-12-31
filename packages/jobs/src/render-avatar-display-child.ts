import { AVATAR_DISPLAY_JPEG_QUALITY, AVATAR_TARGET_SIZE_PX } from "@matchwire/schema";

/**
 * The avatar render lane's DECODE SANDBOX (ADR-0158): a disposable child
 * program — stdin: the stored original's bytes; stdout: the square display
 * JPEG; exit 0 on success, exit 1 with a stderr line on failure. The native
 * decoder can CRASH (SIGSEGV, measured with @napi-rs/canvas 0.1.100 on
 * malformed PNG bodies whose signature and header pass the upload sniff), so
 * client-produced bytes are never decoded in the worker process itself: the
 * parent maps any child death — clean error, crash, or timeout — to one
 * thrown error on the retry lane, and the worker keeps its other jobs.
 */

async function main(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk as Buffer);
  }
  const input = Buffer.concat(chunks);
  const { createCanvas, loadImage } = await import("@napi-rs/canvas");
  const image = await loadImage(input);
  const hasNoPixels = image.width < 1 || image.height < 1;
  if (hasNoPixels) {
    throw new Error("decoded image has no pixels");
  }
  const canvas = createCanvas(AVATAR_TARGET_SIZE_PX, AVATAR_TARGET_SIZE_PX);
  const context = canvas.getContext("2d");
  // Cover: the shorter axis fills the square, the longer axis center-crops —
  // the same geometry every display surface's `object-cover` mask shows.
  const side = Math.min(image.width, image.height);
  const sourceX = (image.width - side) / 2;
  const sourceY = (image.height - side) / 2;
  context.drawImage(
    image,
    sourceX,
    sourceY,
    side,
    side,
    0,
    0,
    AVATAR_TARGET_SIZE_PX,
    AVATAR_TARGET_SIZE_PX,
  );
  process.stdout.write(canvas.toBuffer("image/jpeg", AVATAR_DISPLAY_JPEG_QUALITY));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
