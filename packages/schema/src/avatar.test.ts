import { describe, expect, it } from "vitest";
import {
  AVATAR_CONTENT_TYPES,
  AVATAR_FILE_EXTENSIONS,
  AVATAR_IMAGE_FORMATS,
  AVATAR_MAX_SOURCE_DIMENSION_PX,
  AVATAR_MAX_UPLOAD_BYTES,
  AVATAR_TARGET_SIZE_PX,
  AVATAR_URL_TTL_S,
  avatarRefSchema,
} from "./avatar";
import { STRING_SHORT_MAX_LENGTH } from "./string-limits";

describe("avatarRefSchema", () => {
  it("accepts a stored-object key up to the one-line ceiling", () => {
    const key = "avatars/11111111-1111-4111-8111-111111111111/avatar-1a2b3c4d.jpg";
    expect(avatarRefSchema.parse(key)).toBe(key);
    expect(avatarRefSchema.safeParse("a".repeat(STRING_SHORT_MAX_LENGTH)).success).toBe(true);
  });

  it("rejects the empty string and anything over the ceiling", () => {
    expect(avatarRefSchema.safeParse("").success).toBe(false);
    expect(avatarRefSchema.safeParse("a".repeat(STRING_SHORT_MAX_LENGTH + 1)).success).toBe(false);
  });
});

describe("avatar format vocabulary", () => {
  it("is closed over jpeg/png/webp with content-type and extension maps aligned", () => {
    expect([...AVATAR_IMAGE_FORMATS]).toEqual(["jpeg", "png", "webp"]);
    for (const format of AVATAR_IMAGE_FORMATS) {
      expect(AVATAR_CONTENT_TYPES[format]).toBe(`image/${format}`);
      expect(AVATAR_FILE_EXTENSIONS[format].length).toBeGreaterThan(0);
    }
  });
});

describe("avatar bounds", () => {
  it("keeps the upload/dimension/TTL constants at their adjudicated values", () => {
    expect(AVATAR_MAX_UPLOAD_BYTES).toBe(5 * 1024 * 1024);
    expect(AVATAR_TARGET_SIZE_PX).toBe(512);
    expect(AVATAR_MAX_SOURCE_DIMENSION_PX).toBe(2048);
    expect(AVATAR_URL_TTL_S).toBe(3600);
  });
});
