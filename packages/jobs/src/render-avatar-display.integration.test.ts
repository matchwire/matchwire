import { createCanvas, loadImage } from "@napi-rs/canvas";
import { getPersonAvatarDisplayRef, persons, setPersonAvatarRef } from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import type { CandidateProfile } from "@matchwire/schema";
import { AVATAR_TARGET_SIZE_PX, CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { renderAvatarDisplay, type RenderAvatarDisplayDeps } from "./render-avatar-display";

/**
 * A real database and the REAL canvas decode/encode with fake storage seams
 * (no S3) verify the render lane's outcome contract (ADR-0158): original →
 * square JPEG raster stored under the person's `avatars/` prefix and settled
 * into `avatar_display_ref`; a cleared/derived/erased/moved state stands
 * down (with lost-race compensation deleting this run's own upload); and
 * undecodable bytes throw for Graphile's retry — the display column stays
 * NULL (the employer chip keeps initials, fail-closed).
 */

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

let t: TestDb;
let personId: string;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  personId = first(
    await t.db
      .insert(persons)
      .values({ name: "Test Person", resume: resume as CandidateProfile })
      .returning(),
  ).id;
});

/** Real encoded PNG bytes at the given dimensions (what the upload lane stores). */
function pngBytes(width: number, height: number): Uint8Array {
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#c04030";
  ctx.fillRect(0, 0, width, height);
  return new Uint8Array(canvas.toBuffer("image/png"));
}

interface FakeStore {
  objects: Map<string, Uint8Array>;
  uploads: Array<{ key: string; contentType: string }>;
  deletes: string[];
}

function makeDeps(overrides: Partial<RenderAvatarDisplayDeps> = {}): {
  deps: RenderAvatarDisplayDeps;
  store: FakeStore;
} {
  const store: FakeStore = { objects: new Map(), uploads: [], deletes: [] };
  const deps: RenderAvatarDisplayDeps = {
    readFileBytes: async (key) => {
      const bytes = store.objects.get(key);
      if (bytes === undefined) throw new Error(`no object at ${key}`);
      return bytes;
    },
    uploadObject: async (key, bytes, contentType) => {
      // The real `uploadFile` suffixes the key — mirror that so the settled
      // ref is asserted from the RETURNED key, not the requested one.
      const dot = key.lastIndexOf(".");
      const suffixed = `${key.slice(0, dot)}-ab12cd34${key.slice(dot)}`;
      store.objects.set(suffixed, bytes);
      store.uploads.push({ key: suffixed, contentType });
      return { key: suffixed };
    },
    deleteObject: async (key) => {
      store.deletes.push(key);
      store.objects.delete(key);
    },
    ...overrides,
  };
  return { deps, store };
}

async function seedOriginal(store: FakeStore, bytes: Uint8Array): Promise<string> {
  const key = `avatars/${personId}/avatar-1a2b3c4d.png`;
  store.objects.set(key, bytes);
  await setPersonAvatarRef(t.db, { personId, avatarRef: key });
  return key;
}

describe("renderAvatarDisplay", () => {
  it("renders the original to a square JPEG under the person's avatars/ prefix and settles it", async () => {
    const { deps, store } = makeDeps();
    await seedOriginal(store, pngBytes(1024, 768));

    await renderAvatarDisplay(t.db, { personId }, deps);

    expect(store.uploads).toHaveLength(1);
    const upload = store.uploads[0];
    if (upload === undefined) throw new Error("no upload");
    expect(upload.contentType).toBe("image/jpeg");
    // 3-segment `avatars/<personId>/<name>` shape — erasure prefix guard and
    // the nightly run's key shapes cover the raster by construction.
    expect(upload.key).toMatch(new RegExp(`^avatars/${personId}/display-[^/]+\\.jpg$`));
    const raster = store.objects.get(upload.key);
    if (raster === undefined) throw new Error("no raster stored");
    const decoded = await loadImage(Buffer.from(raster));
    expect(decoded.width).toBe(AVATAR_TARGET_SIZE_PX);
    expect(decoded.height).toBe(AVATAR_TARGET_SIZE_PX);
    // The settled canon is the RETURNED (suffixed) key.
    expect(await getPersonAvatarDisplayRef(t.db, personId)).toBe(upload.key);
    expect(store.deletes).toEqual([]);
  });

  it("no-ops when the original was cleared before the run (removal won)", async () => {
    const { deps, store } = makeDeps();
    const key = await seedOriginal(store, pngBytes(512, 512));
    await setPersonAvatarRef(t.db, { personId, avatarRef: null });
    store.objects.set(key, pngBytes(512, 512));

    await renderAvatarDisplay(t.db, { personId }, deps);

    expect(store.uploads).toEqual([]);
    expect(await getPersonAvatarDisplayRef(t.db, personId)).toBeNull();
  });

  it("no-ops when a display raster is already derived from the current original (idempotent echo)", async () => {
    const { deps, store } = makeDeps();
    const key = await seedOriginal(store, pngBytes(512, 512));
    const settled = `avatars/${personId}/display-99999999.jpg`;
    await t.db.update(persons).set({ avatarDisplayRef: settled }).where(eq(persons.id, personId));

    await renderAvatarDisplay(t.db, { personId }, deps);

    expect(store.uploads).toEqual([]);
    expect(await getPersonAvatarDisplayRef(t.db, personId)).toBe(settled);
    expect(store.objects.has(key)).toBe(true);
  });

  it("no-ops when the person does not exist", async () => {
    const { deps, store } = makeDeps();
    await renderAvatarDisplay(t.db, { personId: crypto.randomUUID() }, deps);
    expect(store.uploads).toEqual([]);
    expect(store.deletes).toEqual([]);
  });

  it("deletes its own upload and succeeds when the original swapped mid-render (stale settle)", async () => {
    const { deps, store } = makeDeps();
    await seedOriginal(store, pngBytes(512, 512));
    // The swap lands AFTER the claim read: trigger it from the storage read.
    const swappedKey = `avatars/${personId}/avatar-9f8e7d6c.png`;
    const readFileBytes = deps.readFileBytes;
    if (readFileBytes === undefined) throw new Error("seam missing");
    deps.readFileBytes = async (key) => {
      const bytes = await readFileBytes(key);
      store.objects.set(swappedKey, pngBytes(512, 512));
      await setPersonAvatarRef(t.db, { personId, avatarRef: swappedKey });
      return bytes;
    };

    await renderAvatarDisplay(t.db, { personId }, deps);

    // The loser raster was uploaded, reclaimed, and never settled — the
    // newer swap's own jobKey-merged job owns the current ref.
    expect(store.uploads).toHaveLength(1);
    const upload = store.uploads[0];
    if (upload === undefined) throw new Error("no upload");
    expect(store.deletes).toEqual([upload.key]);
    expect(await getPersonAvatarDisplayRef(t.db, personId)).toBeNull();
  });

  it("deletes its own upload and succeeds when the person was erased mid-render", async () => {
    const { deps, store } = makeDeps();
    await seedOriginal(store, pngBytes(512, 512));
    const readFileBytes = deps.readFileBytes;
    if (readFileBytes === undefined) throw new Error("seam missing");
    deps.readFileBytes = async (key) => {
      const bytes = await readFileBytes(key);
      await t.db.delete(persons).where(eq(persons.id, personId));
      return bytes;
    };

    await renderAvatarDisplay(t.db, { personId }, deps);

    expect(store.uploads).toHaveLength(1);
    const upload = store.uploads[0];
    if (upload === undefined) throw new Error("no upload");
    expect(store.deletes).toEqual([upload.key]);
  });

  it("throws on undecodable original bytes (sniff-passing garbage) — retry lane, display stays NULL", async () => {
    const { deps, store } = makeDeps();
    const key = `avatars/${personId}/avatar-1a2b3c4d.png`;
    // The realistic hostile shape: full PNG signature + a valid IHDR (the
    // upload sniff passes both) + a truncated/garbage body. The native
    // decoder CRASHES on this (SIGSEGV, @napi-rs/canvas 0.1.100) — the
    // child-process sandbox maps that death to this thrown error instead of
    // taking the worker down.
    const corrupt = new Uint8Array(64);
    corrupt.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    corrupt.set([0, 0, 0, 13], 8);
    corrupt.set([0x49, 0x48, 0x44, 0x52], 12);
    corrupt.set([0, 0, 0, 100], 16);
    corrupt.set([0, 0, 0, 100], 20);
    corrupt[24] = 8;
    corrupt[25] = 6;
    store.objects.set(key, corrupt);
    await setPersonAvatarRef(t.db, { personId, avatarRef: key });

    await expect(renderAvatarDisplay(t.db, { personId }, deps)).rejects.toThrow(
      /render child failed/,
    );

    expect(store.uploads).toEqual([]);
    expect(await getPersonAvatarDisplayRef(t.db, personId)).toBeNull();
  });

  it("propagates an upload failure for retry — nothing settled, nothing to reclaim", async () => {
    const { deps, store } = makeDeps({
      uploadObject: async () => {
        throw new Error("storage down");
      },
    });
    await seedOriginal(store, pngBytes(512, 512));

    await expect(renderAvatarDisplay(t.db, { personId }, deps)).rejects.toThrow("storage down");
    expect(await getPersonAvatarDisplayRef(t.db, personId)).toBeNull();
    expect(store.deletes).toEqual([]);
  });
});
