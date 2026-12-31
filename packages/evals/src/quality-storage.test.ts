import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import {
  CapacityError,
  DOCUMENT_BYTES,
  boundedBytes,
  STORE_BYTES,
  limitsSchema,
  loadJson,
  reserveStore,
  saveJson,
} from "./quality-storage";
const roots: string[] = [];
const root = () => {
  const path = mkdtempSync(join(tmpdir(), "quality-storage-"));
  roots.push(path);
  return path;
};
afterEach(() => {
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});
test("storage: actual UTF-8 bytes use the same save/load limit and preserve the old checkpoint", () => {
  const path = join(root(), "checkpoint.json");
  saveJson(path, { preserved: true }, 128);
  const old = readFileSync(path);
  expect(() => saveJson(path, { value: "€".repeat(50) }, 128)).toThrow(CapacityError);
  expect(readFileSync(path)).toEqual(old);
  expect(loadJson(path, 128)).toEqual({ preserved: true });
  expect(() => loadJson(path, old.length - 1)).toThrow(CapacityError);
  expect(() => limitsSchema.parse({ maxDocumentBytes: 9 * 1024 * 1024 })).toThrow();
});
test("storage: retained store budget counts unknown files and preserves them on saturation", () => {
  const directory = root();
  const prior = join(directory, "7.json");
  const foreign = join(directory, "foreign.bin");
  writeFileSync(prior, "12345");
  writeFileSync(foreign, "67890");
  expect(() => reserveStore(directory, join(directory, "8.json"), 1, 10)).toThrow(CapacityError);
  expect(readFileSync(prior, "utf8")).toBe("12345");
  expect(readFileSync(foreign, "utf8")).toBe("67890");
  expect(() => reserveStore(directory, prior, 5, 10)).not.toThrow();
  expect(readdirSync(directory).sort()).toEqual(["7.json", "foreign.bin"]);
});
test("storage: document and retained staging limits preserve the prior checkpoint", () => {
  const directory = root(),
    path = join(directory, "checkpoint.json");
  saveJson(path, { pending: ["writer"] });
  const before = readFileSync(path);
  expect(() => saveJson(path, "x".repeat(DOCUMENT_BYTES))).toThrow(CapacityError);
  const retained = join(directory, ".partial-retained");
  writeFileSync(retained, Buffer.alloc(STORE_BYTES));
  expect(() => reserveStore(directory, path, before.length, STORE_BYTES)).toThrow(CapacityError);
  expect(readFileSync(path)).toEqual(before);
  expect(readFileSync(retained).length).toBe(STORE_BYTES);
  // The document limit is inclusive: exactly DOCUMENT_BYTES passes, one byte more does not.
  expect(boundedBytes("x".repeat(DOCUMENT_BYTES - 2))).toHaveLength(DOCUMENT_BYTES);
  expect(() => boundedBytes("x".repeat(DOCUMENT_BYTES - 1))).toThrow(CapacityError);
  // Staging a save abandoned in its own directory is retained staging too.
  rmSync(retained);
  const abandoned = join(directory, ".quality-save-abandoned");
  mkdirSync(abandoned);
  writeFileSync(join(abandoned, "result.json"), "1");
  expect(() => reserveStore(directory, path, before.length, before.length)).toThrow(CapacityError);
});
test("storage: atomic rename failure preserves prior bytes and clears owned staging", async () => {
  const directory = root(),
    path = join(directory, "checkpoint.json");
  saveJson(path, { publications: [] });
  const before = readFileSync(path);
  const bytesAt = (dir: string): number =>
    readdirSync(dir, { withFileTypes: true }).reduce(
      (sum, e) =>
        sum + (e.isDirectory() ? bytesAt(join(dir, e.name)) : statSync(join(dir, e.name)).size),
      0,
    );
  // What the store holds while the rename runs: the prior bytes and one staged document.
  let peak = 0;
  vi.resetModules();
  vi.doMock("node:fs", async (importOriginal) => ({
    ...(await importOriginal<typeof import("node:fs")>()),
    renameSync: () => {
      peak = bytesAt(directory);
      throw new Error("rename-failed");
    },
  }));
  try {
    const storage = await import("./quality-storage");
    const next = { publications: [{ jobId: 7 }] };
    expect(() => storage.saveJson(path, next)).toThrow("rename-failed");
    expect(peak).toBe(before.length + Buffer.byteLength(JSON.stringify(next)));
    expect(readFileSync(path)).toEqual(before);
    expect(readdirSync(directory)).toEqual(["checkpoint.json"]);
  } finally {
    vi.doUnmock("node:fs");
    vi.resetModules();
  }
});
