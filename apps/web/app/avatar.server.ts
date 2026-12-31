import { createSoftRateLimit } from "./rate-limit-fail-open.server";
import {
  CANDIDATE_PROFILE_KEYED_FETCH_MAX_IDS,
  getDb,
  getPersonAvatarDisplayRef,
  getPersonAvatarDisplayRefsByIds,
  getPersonAvatarRef,
  getPersonAvatarRefs,
  setPersonAvatarRef,
} from "@matchwire/db";
import {
  AVATAR_CONTENT_TYPES,
  AVATAR_FILE_EXTENSIONS,
  AVATAR_MAX_UPLOAD_BYTES,
  AVATAR_URL_TTL_S,
} from "@matchwire/schema";
import { deleteFile, getDownloadUrl, isStorageConfigured, uploadFile } from "@matchwire/storage";
import { verifyAvatarSource } from "./lib/avatar-image";

/**
 * The avatar's whole storage surface (ADR-0157) — the ONLY web module that
 * touches `@matchwire/storage` for `avatars/` objects, so the non-DB PII
 * registry's writer declaration stays one file wide. Content is verified
 * from bytes (magic + header dimensions) and the stored content type derives
 * from the sniff, never the client file name. Removal is fail-closed
 * (object first, ref only after); a replaced object is deleted at once, best
 * effort, and one that stays is deleted by the worker's nightly
 * `storage:sweep_unnamed_files`.
 */

/**
 * `persons.avatar_ref` values that name a stored object all live under this
 * key prefix — the same guard `erasePerson` applies, duplicated per tier
 * because the db package must not depend on storage vocabulary.
 */
const AVATAR_OBJECT_KEY_PREFIX = "avatars/";

/** Allow 10 uploads per five minutes per person (the bucket IS the person — a candidate has no organization, ADR-0070); skip softly without Redis. */
const checkAvatarRateLimit = createSoftRateLimit({
  requests: 10,
  window: "5 m",
  prefix: "mw:rl:avatar",
});

/** Storage/limiter seams, defaulting to the real clients. */
export interface AvatarStorageDeps {
  storageConfigured?: () => boolean;
  presignUrl?: typeof getDownloadUrl;
  upload?: typeof uploadFile;
  deleteObject?: (key: string) => Promise<void>;
  rateLimit?: (key: string) => Promise<boolean>;
}

export interface AvatarView {
  /** Presigned GET (TTL `AVATAR_URL_TTL_S`), or null without a ref/storage. */
  url: string | null;
  /** False hides the whole avatar section (the storage degrade). */
  storageConfigured: boolean;
}

/** The profile page's avatar projection: presigned URL + the degrade flag. */
export async function loadAvatarView(
  personId: string,
  deps: AvatarStorageDeps = {},
): Promise<AvatarView> {
  const storageConfigured = (deps.storageConfigured ?? isStorageConfigured)();
  if (!storageConfigured) return { url: null, storageConfigured };
  const ref = await getPersonAvatarRef(getDb(), personId);
  if (ref === null) return { url: null, storageConfigured };
  return {
    url: await (deps.presignUrl ?? getDownloadUrl)(ref, AVATAR_URL_TTL_S),
    storageConfigured,
  };
}

/** The shell chip's URL: non-null only with a ref AND configured storage. */
export async function presignAvatarUrl(
  personId: string,
  deps: AvatarStorageDeps = {},
): Promise<string | null> {
  return (await loadAvatarView(personId, deps)).url;
}

/**
 * The EMPLOYER-facing chip URL (ADR-0158): presigns `avatar_display_ref` —
 * the worker-generated raster — and NOTHING else. The read goes through
 * `getPersonAvatarDisplayRef` so no employer code path can reach the
 * client-produced original behind `avatar_ref`; while the display seat is
 * NULL (render pending, budget spent, no avatar) or storage is off, the
 * answer is null and the surface shows the initials chip.
 */
export async function presignCandidateAvatarUrl(
  personId: string,
  deps: AvatarStorageDeps = {},
): Promise<string | null> {
  if (!(deps.storageConfigured ?? isStorageConfigured)()) return null;
  const displayRef = await getPersonAvatarDisplayRef(getDb(), personId);
  if (displayRef === null) return null;
  return await (deps.presignUrl ?? getDownloadUrl)(displayRef, AVATAR_URL_TTL_S);
}

/**
 * The staff-chip batch URLs: person id → presigned
 * display-raster URL for every chip on one surface, one bounded db read per
 * {@link CANDIDATE_PROFILE_KEYED_FETCH_MAX_IDS}-id slice. This reads
 * `avatar_display_ref` ONLY (`getPersonAvatarDisplayRefsByIds`) — the
 * ADR-0158 posture applied between staff: another person's client-produced
 * original is structurally unreachable, and the shell's own-avatar pill stays
 * the single original-presigning seat. No ref (none uploaded / render
 * pending), storage off, and an unknown id all answer `null` — the initials
 * chip.
 */
export async function presignPersonAvatarUrls(
  personIds: readonly string[],
  deps: AvatarStorageDeps = {},
): Promise<Map<string, string | null>> {
  const unique = [...new Set(personIds)];
  const urls = new Map<string, string | null>(unique.map((id) => [id, null] as const));
  if (unique.length === 0) return urls;
  if (!(deps.storageConfigured ?? isStorageConfigured)()) return urls;
  const presign = deps.presignUrl ?? getDownloadUrl;
  for (let start = 0; start < unique.length; start += CANDIDATE_PROFILE_KEYED_FETCH_MAX_IDS) {
    const slice = unique.slice(start, start + CANDIDATE_PROFILE_KEYED_FETCH_MAX_IDS);
    const refs = await getPersonAvatarDisplayRefsByIds(getDb(), slice);
    // One surface's chips presign together — the latency is one round trip,
    // not one per owner.
    await Promise.all(
      [...refs].map(async ([personId, ref]) => {
        if (ref !== null) urls.set(personId, await presign(ref, AVATAR_URL_TTL_S));
      }),
    );
  }
  return urls;
}

export type UploadAvatarResult =
  | { ok: true }
  | {
      ok: false;
      error:
        | "file_too_large"
        | "image_dimensions"
        | "rate_limited"
        | "storage_unconfigured"
        | "unsupported_format"
        | "upload_failed";
    };

/**
 * Validate-then-write upload: rate limit → storage gate → size (declared AND
 * actual bytes) → magic/dimension verdict → upload → ref swap → best-effort
 * delete of the replaced object.
 */
export async function uploadAvatar(
  personId: string,
  file: { size: number; bytes: Uint8Array },
  deps: AvatarStorageDeps = {},
): Promise<UploadAvatarResult> {
  const allowed = await (deps.rateLimit ?? checkAvatarRateLimit)(personId);
  if (!allowed) return { ok: false, error: "rate_limited" };
  if (!(deps.storageConfigured ?? isStorageConfigured)()) {
    return { ok: false, error: "storage_unconfigured" };
  }
  const isFileTooLarge =
    file.size > AVATAR_MAX_UPLOAD_BYTES || file.bytes.byteLength > AVATAR_MAX_UPLOAD_BYTES;
  if (isFileTooLarge) {
    return { ok: false, error: "file_too_large" };
  }
  const verdict = verifyAvatarSource(file.bytes);
  if (!verdict.ok) return { ok: false, error: verdict.error };
  const { format } = verdict.image;
  const key = `${AVATAR_OBJECT_KEY_PREFIX}${personId}/avatar.${AVATAR_FILE_EXTENSIONS[format]}`;
  let storedKey: string;
  try {
    // The upload appends a random suffix; the RETURNED key is the canon.
    const uploaded = await (deps.upload ?? uploadFile)(
      key,
      file.bytes,
      AVATAR_CONTENT_TYPES[format],
      "persons.avatar_ref",
    );
    storedKey = uploaded.key;
  } catch (error) {
    console.warn("avatar: upload failed", error);
    return { ok: false, error: "upload_failed" };
  }
  let previousRef: string | null;
  let previousDisplayRef: string | null;
  try {
    ({ previousRef, previousDisplayRef } = await setPersonAvatarRef(getDb(), {
      personId,
      avatarRef: storedKey,
    }));
  } catch (error) {
    // The swap lost (person erased mid-flight): no row names the uploaded
    // object, so the nightly run deletes it.
    console.warn("avatar: ref swap failed after upload", error);
    return { ok: false, error: "upload_failed" };
  }
  // Both replaced objects — the original AND its worker-rendered display
  // raster (the swap cleared that column in-transaction, ADR-0158).
  for (const replaced of [previousRef, previousDisplayRef]) {
    const isNotReplacementResidue =
      replaced === null || replaced === storedKey || !replaced.startsWith(AVATAR_OBJECT_KEY_PREFIX);
    if (isNotReplacementResidue) continue;
    try {
      await (deps.deleteObject ?? deleteFile)(replaced);
    } catch (error) {
      // Best-effort only: the swap already committed, the user cannot see the
      // old object, and the nightly run deletes it. User-visible guarantees
      // stay fail-closed (see removeAvatar).
      console.warn("avatar: previous object delete failed (the nightly run deletes it)", error);
    }
  }
  return { ok: true };
}

export type RemoveAvatarResult =
  | { ok: true }
  | { ok: false; error: "object_delete_failed" | "storage_unconfigured" };

/**
 * Fail-closed removal: BOTH objects — the display raster first, then the
 * original — are deleted BEFORE the refs clear; a failed delete keeps the
 * refs (retryable, never a silent orphan). The order keeps the invariant "a
 * live display ref names a live object derived from a live original" through
 * every failure point. No avatar = ok.
 */
export async function removeAvatar(
  personId: string,
  deps: AvatarStorageDeps = {},
): Promise<RemoveAvatarResult> {
  const refs = await getPersonAvatarRefs(getDb(), personId);
  const hasNothingToRemove =
    refs === null || (refs.avatarRef === null && refs.avatarDisplayRef === null);
  if (hasNothingToRemove) {
    return { ok: true };
  }
  if (!(deps.storageConfigured ?? isStorageConfigured)()) {
    // With a ref but no storage the objects cannot be deleted, so the refs
    // must not be cleared either.
    return { ok: false, error: "storage_unconfigured" };
  }
  // The prefix guard keeps a corrupted ref from steering the delete outside
  // the avatar namespace; such a ref clears without an object delete.
  for (const ref of [refs.avatarDisplayRef, refs.avatarRef]) {
    if (!ref?.startsWith(AVATAR_OBJECT_KEY_PREFIX)) continue;
    try {
      await (deps.deleteObject ?? deleteFile)(ref);
    } catch (error) {
      console.warn("avatar: object delete failed — refs retained for retry", error);
      return { ok: false, error: "object_delete_failed" };
    }
  }
  // One swap clears both columns (`avatar_display_ref` rides every
  // `avatar_ref` write); a null set enqueues nothing.
  await setPersonAvatarRef(getDb(), { personId, avatarRef: null });
  return { ok: true };
}
