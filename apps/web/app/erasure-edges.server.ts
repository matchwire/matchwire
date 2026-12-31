import type { NonDbErasureEdges } from "@matchwire/db";
import { deleteFile, isStorageConfigured } from "@matchwire/storage";

/**
 * Production `NonDbErasureEdges` (ADR-0092): the deletion `erasePerson`
 * runs against person data living outside the database — stored resume and
 * avatar objects (S3). Runs inside the erasure transaction and is
 * fail-closed: any error propagates and rolls the erasure back (DB intact,
 * retryable; the delete is idempotent, so a partial external delete before
 * the failure is harmless). See `NON_DB_PII_STORE_CLASSIFICATION` for the
 * store registry.
 */

interface ErasureEdgeDeps {
  /** Storage feature gate (defaults to `@matchwire/storage`'s). */
  storageConfigured?: () => boolean;
  /** Object delete (defaults to `@matchwire/storage`'s `deleteFile`). */
  deleteObject?: (key: string) => Promise<void>;
}

/** Build the production edges; tests inject fakes through `deps`. */
export function createNonDbErasureEdges(deps: ErasureEdgeDeps = {}): NonDbErasureEdges {
  const storageConfigured = deps.storageConfigured ?? isStorageConfigured;
  const deleteObject = deps.deleteObject ?? deleteFile;
  return {
    async deleteStoredObjects(keys) {
      if (keys.length === 0) return;
      if (!storageConfigured()) {
        // Refs exist but the store is unreachable: erasing the rows anyway
        // would orphan the objects forever. Fail the erasure instead — the
        // fail-closed posture — and let the operator fix the configuration.
        throw new Error(
          "erasure requires object storage: stored import objects exist but S3 is not configured",
        );
      }
      for (const key of keys) {
        await deleteObject(key);
      }
    },
  };
}
