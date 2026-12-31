import { describe, expect, it } from "vitest";
import { createNonDbErasureEdges } from "./erasure-edges.server";

/**
 * The production non-DB erasure edge: S3 deletes are ref-driven and
 * fail-closed on missing configuration.
 */

function fakeStorage(configured: boolean) {
  const deleted: string[] = [];
  return {
    deleted,
    deps: {
      storageConfigured: () => configured,
      deleteObject: async (key: string) => {
        deleted.push(key);
      },
    },
  };
}

describe("deleteStoredObjects", () => {
  it("no keys → no-op success even without storage configured", async () => {
    const storage = fakeStorage(false);
    const edges = createNonDbErasureEdges(storage.deps);
    await expect(edges.deleteStoredObjects([])).resolves.toBeUndefined();
    expect(storage.deleted).toEqual([]);
  });

  it("keys WITHOUT storage configured → throws (fail-closed, no silent orphans)", async () => {
    const storage = fakeStorage(false);
    const edges = createNonDbErasureEdges(storage.deps);
    await expect(edges.deleteStoredObjects(["imports/org/person/a.pdf"])).rejects.toThrow(
      /storage/,
    );
    expect(storage.deleted).toEqual([]);
  });

  it("configured → deletes each key; a delete failure propagates", async () => {
    const storage = fakeStorage(true);
    const edges = createNonDbErasureEdges(storage.deps);
    await edges.deleteStoredObjects(["imports/o/p/a.pdf", "imports/o/p/b.json"]);
    expect(storage.deleted).toEqual(["imports/o/p/a.pdf", "imports/o/p/b.json"]);

    const failing = createNonDbErasureEdges({
      storageConfigured: () => true,
      deleteObject: async () => {
        throw new Error("delete failed");
      },
    });
    await expect(failing.deleteStoredObjects(["imports/o/p/a.pdf"])).rejects.toThrow(
      "delete failed",
    );
  });
});
