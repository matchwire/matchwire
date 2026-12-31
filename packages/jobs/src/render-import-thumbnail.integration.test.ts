import {
  createImportSources,
  deleteImportSource,
  getImportSourceForProcessing,
  markImportSourceFailed,
  organizations,
  persons,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import type { CandidateProfile } from "@matchwire/schema";
import { THUMBNAIL_MAX_BYTES, CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  renderImportThumbnail,
  type RenderImportThumbnailDeps,
  ThumbnailRenderError,
} from "./render-import-thumbnail";

// The default URL arm probes Chromium locations with `existsSync`; while
// `probing` is on, every probed path is recorded and reported missing.
const chromiumProbe = vi.hoisted(() => ({ probing: false, paths: [] as string[] }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: (path: Parameters<typeof actual.existsSync>[0]) => {
      if (!chromiumProbe.probing) return actual.existsSync(path);
      chromiumProbe.paths.push(String(path));
      return false;
    },
  };
});

/**
 * A real database with fake renderer/storage seams (no Chromium, no S3)
 * verifies the thumbnail lane's outcome contract: render → `ready` with
 * the stored key, permanent failure → immediate `failed`, transient
 * failure → throw-to-retry with final-attempt conversion, deleted row →
 * no-op, and the lost-race compensation that deletes a freshly uploaded
 * object when the settle finds its row gone. The extraction lane must
 * stay untouched throughout (lane independence).
 */

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

let t: TestDb;
let organizationId: string;
let personId: string;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization" }).returning(),
  ).id;
  personId = first(
    await t.db
      .insert(persons)
      .values({ name: "Test Person", resume: resume as CandidateProfile })
      .returning(),
  ).id;
});

async function seedSource(kind: "url" | "file_document" | "file_json_resume", ref: string) {
  const [row] = await createImportSources(t.db, {
    personId,
    sources: [{ kind, ref, label: ref }],
    thumbnails: true,
  });
  if (row === undefined) throw new Error("fixture");
  return row;
}

interface FakeStore {
  uploads: Array<{ key: string; bytes: Uint8Array; contentType: string }>;
  deletes: string[];
}

function makeDeps(overrides: Partial<RenderImportThumbnailDeps> = {}): {
  deps: RenderImportThumbnailDeps;
  store: FakeStore;
} {
  const store: FakeStore = { uploads: [], deletes: [] };
  const deps: RenderImportThumbnailDeps = {
    attempt: 1,
    maxAttempts: 3,
    readFileBytes: async () => new Uint8Array([1, 2, 3]),
    renderPdfThumbnail: async () => new Uint8Array([9, 9, 9]),
    captureUrlScreenshot: async () => new Uint8Array([7, 7]),
    uploadObject: async (key, bytes, contentType) => {
      // The real `uploadFile` suffixes the key — mirror that so the stored
      // ref is asserted from the RETURNED key, not the requested one.
      const dot = key.lastIndexOf(".");
      const suffixed = `${key.slice(0, dot)}-ab12cd34${key.slice(dot)}`;
      store.uploads.push({ key: suffixed, bytes, contentType });
      return { key: suffixed };
    },
    deleteObject: async (key) => {
      store.deletes.push(key);
    },
    ...overrides,
  };
  return { deps, store };
}

describe("renderImportThumbnail", () => {
  it("renders a .pdf row to a PNG under the person's thumbnails/ segment and settles ready", async () => {
    const row = await seedSource(
      "file_document",
      `imports/${organizationId}/${personId}/resume-1a2b3c4d.pdf`,
    );
    const { deps, store } = makeDeps();

    await renderImportThumbnail(t.db, { sourceId: row.id }, deps);

    const settled = await getImportSourceForProcessing(t.db, row.id);
    expect(settled?.thumbnailStatus).toBe("ready");
    expect(store.uploads).toHaveLength(1);
    expect(store.uploads[0]?.contentType).toBe("image/png");
    expect(store.uploads[0]?.key).toBe(`imports/${personId}/thumbnails/${row.id}-ab12cd34.png`);
    expect(settled?.thumbnailRef).toBe(store.uploads[0]?.key);
  });

  it("screenshots a url row to a JPEG; a corrupt PDF fails immediately without spending retries", async () => {
    const urlRow = await seedSource("url", "https://example.com/portfolio");
    const { deps, store } = makeDeps();
    await renderImportThumbnail(t.db, { sourceId: urlRow.id }, deps);
    expect(store.uploads[0]?.contentType).toBe("image/jpeg");
    expect((await getImportSourceForProcessing(t.db, urlRow.id))?.thumbnailStatus).toBe("ready");

    const pdfRow = await seedSource(
      "file_document",
      `imports/${organizationId}/${personId}/broken-1a2b3c4d.pdf`,
    );
    const { deps: failing, store: failStore } = makeDeps({
      renderPdfThumbnail: async () => {
        throw new Error("bad xref");
      },
    });
    // Permanent verdict on attempt 1 of 3: settles failed, never throws.
    await renderImportThumbnail(t.db, { sourceId: pdfRow.id }, failing);
    expect((await getImportSourceForProcessing(t.db, pdfRow.id))?.thumbnailStatus).toBe("failed");
    expect(failStore.uploads).toHaveLength(0);
  });

  it("a transient failure throws for backoff, and the FINAL attempt converts to failed", async () => {
    const row = await seedSource(
      "file_document",
      `imports/${organizationId}/${personId}/resume-1a2b3c4d.pdf`,
    );
    const { deps } = makeDeps({
      readFileBytes: async () => {
        throw new Error("S3 unreachable");
      },
    });

    await expect(renderImportThumbnail(t.db, { sourceId: row.id }, deps)).rejects.toThrow(
      ThumbnailRenderError,
    );
    expect((await getImportSourceForProcessing(t.db, row.id))?.thumbnailStatus).toBe("processing");

    await renderImportThumbnail(t.db, { sourceId: row.id }, { ...deps, attempt: 3 });
    expect((await getImportSourceForProcessing(t.db, row.id))?.thumbnailStatus).toBe("failed");
  });

  it("an oversized image and a guard-refused URL are permanent failures", async () => {
    const bigRow = await seedSource("url", "https://example.com/huge");
    const { deps: big } = makeDeps({
      captureUrlScreenshot: async () => new Uint8Array(THUMBNAIL_MAX_BYTES + 1),
    });
    await renderImportThumbnail(t.db, { sourceId: bigRow.id }, big);
    expect((await getImportSourceForProcessing(t.db, bigRow.id))?.thumbnailStatus).toBe("failed");

    // A URL that stopped passing the guard after registration (e.g. now
    // resolving policy changed) is refused at run time before any fetch.
    const refusedRow = await seedSource("url", "https://example.com/ok");
    // Raw ref rewrite to simulate a stored row whose URL the guard refuses
    // — registration itself would never accept it.
    await t.db.execute(
      sql`UPDATE profile_import_sources SET ref = 'https://127.0.0.1/meta' WHERE id = ${refusedRow.id}`,
    );
    const { deps: refused, store } = makeDeps({
      captureUrlScreenshot: async () => {
        throw new Error("must never be called for a refused URL");
      },
    });
    await renderImportThumbnail(t.db, { sourceId: refusedRow.id }, refused);
    expect((await getImportSourceForProcessing(t.db, refusedRow.id))?.thumbnailStatus).toBe(
      "failed",
    );
    expect(store.uploads).toHaveLength(0);
  });

  it("no-ops on a deleted row and on a settled lane; extraction status is never touched", async () => {
    const row = await seedSource("url", "https://example.com/gone");
    await deleteImportSource(t.db, { personId, sourceId: row.id });
    const { deps, store } = makeDeps();
    await renderImportThumbnail(t.db, { sourceId: row.id }, deps);
    expect(store.uploads).toHaveLength(0);

    // Settled lane: a stale retry after ready must not re-render.
    const settledRow = await seedSource("url", "https://example.com/done");
    await renderImportThumbnail(t.db, { sourceId: settledRow.id }, deps);
    expect(store.uploads).toHaveLength(1);
    await renderImportThumbnail(t.db, { sourceId: settledRow.id }, deps);
    expect(store.uploads).toHaveLength(1);

    // Lane independence: the render left the extraction lane alone, and a
    // failed extraction still renders (independent lifetimes).
    const settled = await getImportSourceForProcessing(t.db, settledRow.id);
    expect(settled?.status).toBe("queued");
    const failedExtraction = await seedSource("url", "https://example.com/failed-extraction");
    await markImportSourceFailed(t.db, failedExtraction.id, "fetch_failed");
    await renderImportThumbnail(t.db, { sourceId: failedExtraction.id }, deps);
    expect((await getImportSourceForProcessing(t.db, failedExtraction.id))?.thumbnailStatus).toBe(
      "ready",
    );
  });

  it("deletes the freshly uploaded object when the settle finds its row deleted (lost race)", async () => {
    const row = await seedSource("url", "https://example.com/race");
    const { deps, store } = makeDeps();
    // The row vanishes between upload and settle: the capture seam deletes
    // it mid-flight to reproduce the race deterministically.
    const racing: RenderImportThumbnailDeps = {
      ...deps,
      captureUrlScreenshot: async () => {
        await deleteImportSource(t.db, { personId, sourceId: row.id });
        return new Uint8Array([7]);
      },
    };
    await renderImportThumbnail(t.db, { sourceId: row.id }, racing);
    expect(store.uploads).toHaveLength(1);
    expect(store.deletes).toEqual([store.uploads[0]?.key]);
  });

  describe("without an injected screenshot seam", () => {
    let savedChromiumPath: string | undefined;
    beforeEach(() => {
      savedChromiumPath = process.env.MW_CHROMIUM_PATH;
      chromiumProbe.paths = [];
      chromiumProbe.probing = true;
    });
    afterEach(() => {
      chromiumProbe.probing = false;
      if (savedChromiumPath === undefined) delete process.env.MW_CHROMIUM_PATH;
      else process.env.MW_CHROMIUM_PATH = savedChromiumPath;
    });

    it("probes MW_CHROMIUM_PATH before the bundled paths and fails the url row permanently when none exists", async () => {
      process.env.MW_CHROMIUM_PATH = "/opt/custom/chromium";
      const row = await seedSource("url", "https://example.com/portfolio");
      const { store, deps } = makeDeps();
      delete deps.captureUrlScreenshot;

      await renderImportThumbnail(t.db, { sourceId: row.id }, deps);

      expect(chromiumProbe.paths).toEqual([
        "/opt/custom/chromium",
        "/usr/bin/chromium-browser",
        "/usr/bin/chromium",
      ]);
      expect((await getImportSourceForProcessing(t.db, row.id))?.thumbnailStatus).toBe("failed");
      expect(store.uploads).toHaveLength(0);
    });

    it("skips an empty or unset MW_CHROMIUM_PATH and probes only the bundled paths", async () => {
      for (const value of ["", undefined]) {
        if (value === undefined) delete process.env.MW_CHROMIUM_PATH;
        else process.env.MW_CHROMIUM_PATH = value;
        chromiumProbe.paths = [];
        const row = await seedSource("url", "https://example.com/portfolio");
        const { store, deps } = makeDeps();
        delete deps.captureUrlScreenshot;

        await renderImportThumbnail(t.db, { sourceId: row.id }, deps);

        expect(chromiumProbe.paths).toEqual(["/usr/bin/chromium-browser", "/usr/bin/chromium"]);
        expect((await getImportSourceForProcessing(t.db, row.id))?.thumbnailStatus).toBe("failed");
        expect(store.uploads).toHaveLength(0);
      }
    });
  });
});
