import { z } from "zod";
import { STRING_SHORT_MAX_LENGTH } from "./string-limits";

/**
 * Person avatar vocabulary (ADR-0157). The avatar is a person SETTING —
 * never part of the profile contract (`basics.image` stays deliberately
 * unmodeled). The stored original is shown to its owner only; any other
 * viewer gets the display raster (ADR-0158).
 */

/** Stored-object-key ceiling (ADR-0153): avatar keys are one-line values. */
export const avatarRefSchema = z.string().min(1).max(STRING_SHORT_MAX_LENGTH);

/**
 * The only accepted source formats. SVG is a scripting vector and GIF's
 * animation would not survive the canvas normalization — both stay rejected.
 */
export const AVATAR_IMAGE_FORMATS = ["jpeg", "png", "webp"] as const;

export type AvatarImageFormat = (typeof AVATAR_IMAGE_FORMATS)[number];

/** Content type handed to storage — derived from sniffed bytes, never the file name. */
export const AVATAR_CONTENT_TYPES: Record<AvatarImageFormat, string> = {
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
};

/** Stored-object key extension per format (`avatars/<personId>/avatar.<ext>`). */
export const AVATAR_FILE_EXTENSIONS: Record<AvatarImageFormat, string> = {
  jpeg: "jpg",
  png: "png",
  webp: "webp",
};

/** An upload larger than this is refused before any storage write. */
export const AVATAR_MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
/** Square edge of the client-side crop output (the stored raster). */
export const AVATAR_TARGET_SIZE_PX = 512;
/** A source whose header declares a larger axis is refused — a decode-free bound. */
export const AVATAR_MAX_SOURCE_DIMENSION_PX = 2048;
/**
 * JPEG quality of the worker-rendered display raster (ADR-0158) —
 * a square `AVATAR_TARGET_SIZE_PX` re-encode of the stored original; the
 * ONLY bytes that a viewer other than the owner ever gets.
 */
export const AVATAR_DISPLAY_JPEG_QUALITY = 90;
/** Presigned-GET lifetime of avatar images (loader-embedded). */
export const AVATAR_URL_TTL_S = 3600;
