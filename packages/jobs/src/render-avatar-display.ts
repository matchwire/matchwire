import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type AnyDb, getPersonAvatarRefs, setPersonAvatarDisplayRef } from "@matchwire/db";
import type { RenderAvatarDisplayPayload } from "@matchwire/schema";
import { deleteFile, getFileBytes, type StoredFileColumn, uploadFile } from "@matchwire/storage";

/**
 * The `person_avatar:render_display` task body (ADR-0158): decode the
 * candidate-uploaded original behind `persons.avatar_ref`, cover-draw it to
 * a square `AVATAR_TARGET_SIZE_PX` JPEG, store it, and settle the key into
 * `avatar_display_ref` through the guarded choke. The delivery invariant
 * this lane exists for: bytes an employer surface receives are ALWAYS a
 * server-generated raster — decoding client-produced bytes never happens in
 * a serving tier (the hard precondition ADR-0157 recorded), and inside this
 * worker it is confined further to a disposable CHILD PROCESS
 * (`render-avatar-display-child`): the native decoder can SIGSEGV on
 * malformed bodies whose signature and header pass the upload sniff, and a
 * crash must cost one job attempt, never the worker and its other jobs.
 *
 * Outcome contract:
 * - rendered + stored + settled → done (the employer chip switches from
 *   initials to the image on the next load).
 * - settle answers stale (the original swapped mid-render) or refuses (the
 *   person erased mid-render) → best-effort delete of this run's own upload,
 *   then SUCCESS — the newer swap's jobKey-merged job (or the erasure) owns
 *   the current state.
 * - any failure (storage read, decode of malicious/corrupt bytes — a clean
 *   child error, a child crash, or a child timeout — upload, settle write)
 *   → THROW so Graphile's backoff retries; a spent budget
 *   (`RENDER_AVATAR_DISPLAY_MAX_ATTEMPTS`) leaves `avatar_display_ref` NULL
 *   and the employer chip on initials — fail-closed, no status vocabulary
 *   (nothing polls this lane).
 *
 * Decode allocation is bounded by the upload gate: ≤5 MiB bytes with
 * header-declared dimensions ≤2048/axis, so a decode holds at most
 * 2048²×4B ≈ 16 MiB — inside the child.
 */

/** Storage seams, defaulting to the real clients (the thumbnail-lane shape). */
export interface RenderAvatarDisplayDeps {
  /** Binary storage read seam, defaulting to `getFileBytes`. */
  readFileBytes?: (key: string) => Promise<Uint8Array>;
  /** Storage upload seam, defaulting to `uploadFile` (returns the suffixed key). */
  uploadObject?: (
    key: string,
    body: Uint8Array,
    contentType: string,
    column: StoredFileColumn,
  ) => Promise<{ key: string }>;
  /** Storage delete seam for lost-race compensation, defaulting to `deleteFile`. */
  deleteObject?: (key: string) => Promise<void>;
}

/** A decode/encode slower than this is hostile or hung — kill the child. */
const RENDER_CHILD_TIMEOUT_MS = 30_000;
/** Child stdout ceiling — a 512² JPEG is a few hundred KiB at most. */
const RENDER_CHILD_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

/**
 * The child program ALWAYS sits next to this module — as `…-child.js` when
 * the worker runs the built `dist/`, and as the TypeScript source when a
 * test imports from `src/`. Both are runnable: Node strips the source's
 * types at load time, so the lane never depends on this package having been
 * built (the shared integration precheck rebuilds a package's DEPENDENCIES,
 * not the package itself — a dist-only lookup makes an unbuilt checkout
 * fail as if the code were broken).
 */
function resolveRenderChild(): { path: string; args: string[] } {
  const dir = dirname(fileURLToPath(import.meta.url));
  const built = join(dir, "render-avatar-display-child.js");
  if (existsSync(built)) return { path: built, args: [] };
  const source = join(dir, "render-avatar-display-child.ts");
  if (existsSync(source)) {
    return { path: source, args: ["--experimental-strip-types", "--no-warnings"] };
  }
  throw new Error(`avatar display render child is missing next to ${dir}`);
}

/**
 * Decode → cover-draw → encode in a DISPOSABLE CHILD PROCESS: the original's
 * centered square, scaled to `AVATAR_TARGET_SIZE_PX`², as JPEG
 * `AVATAR_DISPLAY_JPEG_QUALITY` (`render-avatar-display-child`). Throws on
 * ANY child failure — clean decode error, native crash (SIGSEGV), or
 * timeout — so hostile bytes cost one attempt, never the worker process.
 * Exported for direct dimension/format verification in tests.
 */
export async function renderAvatarDisplayRaster(bytes: Uint8Array): Promise<Uint8Array> {
  const program = resolveRenderChild();
  return await new Promise<Uint8Array>((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [...program.args, program.path],
      {
        timeout: RENDER_CHILD_TIMEOUT_MS,
        encoding: "buffer",
        maxBuffer: RENDER_CHILD_MAX_OUTPUT_BYTES,
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          const detail = stderr.toString("utf8").trim();
          reject(
            new Error(
              `avatar display render child failed: ${detail !== "" ? detail : error.message}`,
            ),
          );
          return;
        }
        if (stdout.byteLength === 0) {
          reject(new Error("avatar display render child produced no output"));
          return;
        }
        resolve(new Uint8Array(stdout));
      },
    );
    child.stdin?.on("error", () => {
      // A crashing child tears its stdin pipe down mid-write (EPIPE); the
      // exec callback above owns the resulting error surface.
    });
    child.stdin?.end(bytes);
  });
}

export async function renderAvatarDisplay(
  db: AnyDb,
  payload: RenderAvatarDisplayPayload,
  deps: RenderAvatarDisplayDeps = {},
): Promise<void> {
  // Claim read: both refs in ONE query (their same-transaction pairing is
  // the idempotence invariant below). Person gone → the erasure won.
  const state = await getPersonAvatarRefs(db, payload.personId);
  if (state === null) return;
  // Removal won: the same transaction that cleared `avatar_ref` cleared the
  // display ref too — nothing to render, nothing to reclaim.
  if (state.avatarRef === null) return;
  // Already derived from the CURRENT original (every swap clears the display
  // ref in-transaction, so non-null can only mean this ref's raster): a
  // stale retry or jobKey echo is an idempotent no-op.
  if (state.avatarDisplayRef !== null) return;

  const bytes = await (deps.readFileBytes ?? getFileBytes)(state.avatarRef);
  const raster = await renderAvatarDisplayRaster(bytes);
  // Same 3-segment `avatars/<personId>/<name>` shape as the original — the
  // erasure prefix guard and the nightly run's key shapes cover it by
  // construction. The upload appends a random suffix; the RETURNED key is
  // the canon the settle stores.
  const key = `avatars/${payload.personId}/display.jpg`;
  const uploaded = await (deps.uploadObject ?? uploadFile)(
    key,
    raster,
    "image/jpeg",
    "persons.avatar_display_ref",
  );

  const reclaimOwnUpload = async () => {
    try {
      await (deps.deleteObject ?? deleteFile)(uploaded.key);
    } catch {
      // Best-effort: no row names the object, so the nightly run deletes it.
    }
  };

  let settled: Awaited<ReturnType<typeof setPersonAvatarDisplayRef>>;
  try {
    settled = await setPersonAvatarDisplayRef(db, {
      personId: payload.personId,
      expectedSourceRef: state.avatarRef,
      displayRef: uploaded.key,
    });
  } catch (error) {
    if (error instanceof RangeError) {
      // The person was erased mid-render (the choke's indistinguishable
      // refusal): the erasure already deleted the objects it saw — this
      // run's fresh upload is ours to reclaim. Success, not retry.
      await reclaimOwnUpload();
      return;
    }
    // The settle write itself failed (DB hiccup): a retry re-uploads under a
    // fresh suffixed key, so delete this one first — best-effort, the nightly
    // run stays the backstop for a store that is also failing.
    await reclaimOwnUpload();
    throw error;
  }
  if (settled.stale) {
    // The original swapped mid-render; the newer swap's own enqueued job
    // owns the current ref. Reclaim this run's raster and stand down.
    await reclaimOwnUpload();
  }
}
